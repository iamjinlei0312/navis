import type http from "node:http";
import { SECRET_KEY_PATTERN, type ApiErrorResponse } from "@navis/shared";
import { ZodError } from "zod";

const FORBIDDEN_SEGMENT_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export { SECRET_KEY_PATTERN };

export class DaemonHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: unknown,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "DaemonHttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.headers = headers;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function normalizeHttpStatusCode(statusCode: unknown): number {
  if (
    typeof statusCode === "number" &&
    Number.isInteger(statusCode) &&
    statusCode >= 100 &&
    statusCode <= 599
  ) {
    return statusCode;
  }
  return 500;
}

export function scrubSensitiveErrorText(text: string): string {
  if (!text) return text;
  return text
    .replace(/\b(Bearer|Basic|Token|ApiKey)\s+[^\s"',;}\]]+/gi, "$1 [REDACTED]")
    .replace(
      /\b(?:sk-(?:ant-|proj-|or-)?|ghp_|gho_|ghu_|ghs_|xox[baprs]-|AIza)[A-Za-z0-9_\-]{8,}\b/g,
      "[REDACTED]",
    )
    .replace(
      /((?:"?(?:api[_-]?key|token|secret|password|authorization|cookie)"?)\s*[:=]\s*"?)([^\s"',;}\]]+)/gi,
      "$1[REDACTED]",
    );
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const safeStatus = normalizeHttpStatusCode(statusCode);
  const payload = JSON.stringify(body);
  res.writeHead(safeStatus, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendError(
  res: http.ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload: ApiErrorResponse = {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
  sendJson(res, statusCode, payload, extraHeaders);
}

interface StatusCodedError {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
  headers?: Record<string, string>;
}

function isValidHttpStatusCode(statusCode: unknown): statusCode is number {
  return (
    typeof statusCode === "number" &&
    Number.isInteger(statusCode) &&
    statusCode >= 100 &&
    statusCode <= 599
  );
}

function isStatusCodedError(err: unknown): err is StatusCodedError {
  if (!err || typeof err !== "object") return false;
  const candidate = err as Record<string, unknown>;
  return (
    typeof candidate.statusCode === "number" &&
    typeof candidate.code === "string" &&
    typeof candidate.message === "string"
  );
}

export interface HandleRouteErrorOptions {
  /** When true (e.g. unauthenticated /health), never echo raw error details or messages. */
  sanitizeAll?: boolean;
}

export function handleRouteError(
  res: http.ServerResponse,
  err: unknown,
  extraHeaders?: Record<string, string>,
  options?: HandleRouteErrorOptions,
): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    return;
  }

  if (options?.sanitizeAll) {
    sendError(
      res,
      500,
      "INTERNAL_ERROR",
      "Internal server error",
      undefined,
      extraHeaders,
    );
    return;
  }

  if (err instanceof ZodError) {
    sendError(
      res,
      400,
      "VALIDATION_ERROR",
      err.issues
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; "),
      err.flatten(),
      extraHeaders,
    );
    return;
  }

  if (err instanceof DaemonHttpError || isStatusCodedError(err)) {
    const mergedHeaders =
      extraHeaders || err.headers
        ? { ...(extraHeaders ?? {}), ...(err.headers ?? {}) }
        : undefined;
    if (!isValidHttpStatusCode(err.statusCode)) {
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        "Internal server error",
        undefined,
        mergedHeaders,
      );
      return;
    }
    if (err.statusCode === 500) {
      sendError(
        res,
        500,
        err.code || "INTERNAL_ERROR",
        err.code === "INTERNAL_ERROR"
          ? "Internal server error"
          : scrubSensitiveErrorText(err.message) || "Internal server error",
        undefined,
        mergedHeaders,
      );
      return;
    }
    const safeMessage =
      err.statusCode >= 500
        ? scrubSensitiveErrorText(err.message)
        : err.message;
    sendError(
      res,
      err.statusCode,
      err.code,
      safeMessage,
      err.statusCode >= 500 ? undefined : err.details,
      mergedHeaders,
    );
    return;
  }

  sendError(
    res,
    500,
    "INTERNAL_ERROR",
    "Internal server error",
    undefined,
    extraHeaders,
  );
}

export async function readJsonBody(
  req: http.IncomingMessage,
  options?: { maxBytes?: number; allowEmpty?: boolean },
): Promise<unknown> {
  const maxBytes = options?.maxBytes ?? 2 * 1024 * 1024;

  // Reject oversized payloads upfront when Content-Length is declared
  const contentLengthRaw = req.headers["content-length"];
  if (
    typeof contentLengthRaw === "string" &&
    /^\d+$/.test(contentLengthRaw.trim())
  ) {
    const declaredLength = Number.parseInt(contentLengthRaw.trim(), 10);
    if (declaredLength > maxBytes) {
      req.pause();
      throw new DaemonHttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds limit of ${maxBytes} bytes`,
        undefined,
        { Connection: "close" },
      );
    }
  }

  const rawBuffer = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        // Pause rather than destroy so the server can flush a clean 413 + Connection: close
        req.pause();
        reject(
          new DaemonHttpError(
            413,
            "PAYLOAD_TOO_LARGE",
            `Request body exceeds limit of ${maxBytes} bytes`,
            undefined,
            { Connection: "close" },
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new DaemonHttpError(400, "REQUEST_ABORTED", "Request stream aborted"),
      );
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });

  const raw = rawBuffer.toString("utf8").trim();
  if (!raw) {
    if (options?.allowEmpty) {
      return {};
    }
    throw new DaemonHttpError(400, "INVALID_JSON", "Request body is required");
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new DaemonHttpError(400, "INVALID_JSON", "Malformed JSON request body");
  }
}

export function decodePathSegment(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new DaemonHttpError(
      400,
      "INVALID_PATH",
      `Invalid URI component: ${raw}`,
    );
  }

  if (
    decoded.trim().length === 0 ||
    decoded === "." ||
    decoded.includes("..") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(decoded) ||
    FORBIDDEN_SEGMENT_NAMES.has(decoded)
  ) {
    throw new DaemonHttpError(
      400,
      "INVALID_PATH",
      `Invalid path segment: ${raw}`,
    );
  }

  return decoded;
}

export function validateSecretKey(raw: string): string {
  const key = decodePathSegment(raw);
  if (!SECRET_KEY_PATTERN.test(key) || FORBIDDEN_SEGMENT_NAMES.has(key)) {
    throw new DaemonHttpError(
      400,
      "INVALID_SECRET_KEY",
      `Invalid secret key "${key}". Must match ${SECRET_KEY_PATTERN.source}`,
    );
  }
  return key;
}
