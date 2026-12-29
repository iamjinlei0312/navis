import crypto from "node:crypto";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_HOST_HEADERS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function generateDaemonToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Strips IPv6 brackets for `net.Server.listen` (e.g. `"[::1]"` -> `"::1"`).
 */
export function normalizeListenHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Wraps bare IPv6 literals in brackets for HTTP URLs (e.g. `"::1"` -> `"[::1]"`).
 */
export function formatHostForUrl(host: string): string {
  const normalized = normalizeListenHost(host);
  if (normalized.includes(":")) {
    return `[${normalized}]`;
  }
  return normalized;
}

/**
 * Validates the HTTP `Host` header against strictly loopback hostnames
 * (`127.0.0.1`, `localhost`, `[::1]`) with optional matching port to mitigate
 * DNS rebinding attacks against local endpoints (including `GET /health`).
 */
export function checkRequestHost(
  hostHeader: string | string[] | undefined,
  expectedPort?: number,
): boolean {
  if (typeof hostHeader !== "string") {
    return false;
  }
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@\\?#\x00-\x1f\x7f]/.test(trimmed)) {
    return false;
  }

  let hostname: string;
  let portStr: string | undefined;

  if (trimmed.startsWith("[")) {
    const match = /^(\[[^\]]+\])(?::(\d+))?$/.exec(trimmed);
    if (!match) return false;
    hostname = match[1]!.toLowerCase();
    portStr = match[2];
  } else {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) {
      hostname = trimmed.toLowerCase();
    } else {
      // Reject multiple colons (unbracketed IPv6 or malformed port)
      if (trimmed.indexOf(":", colonIdx + 1) !== -1) {
        return false;
      }
      hostname = trimmed.slice(0, colonIdx).toLowerCase();
      portStr = trimmed.slice(colonIdx + 1);
      if (!/^\d+$/.test(portStr)) {
        return false;
      }
    }
  }

  if (!LOOPBACK_HOST_HEADERS.has(hostname)) {
    return false;
  }

  if (portStr !== undefined) {
    const port = Number.parseInt(portStr, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
    if (expectedPort !== undefined && expectedPort > 0 && port !== expectedPort) {
      return false;
    }
  } else if (
    expectedPort !== undefined &&
    expectedPort > 0 &&
    expectedPort !== 80 &&
    expectedPort !== 443
  ) {
    return false;
  }

  return true;
}

/**
 * Constant-time token comparison using unconditional SHA-256 digests and
 * `crypto.timingSafeEqual`, avoiding length-mismatch branches.
 */
export function constantTimeTokenEqual(
  provided: string,
  expected: string,
): boolean {
  const providedHash = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedHash = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

export function extractBearerToken(
  authHeader: string | string[] | undefined,
): string | null {
  if (typeof authHeader !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}

export function isValidBearerAuth(
  authHeader: string | string[] | undefined,
  expectedToken: string,
): boolean {
  const token = extractBearerToken(authHeader);
  if (!token) return false;
  return constantTimeTokenEqual(token, expectedToken);
}

export interface OriginCheckResult {
  allowed: boolean;
  origin?: string;
}

/**
 * Allows requests with no `Origin` header (native SwiftUI, Node CLI, curl)
 * or strictly localhost HTTP/HTTPS origins. Rejects all non-localhost origins.
 */
export function checkRequestOrigin(
  originHeader: string | string[] | undefined,
): OriginCheckResult {
  if (originHeader === undefined) {
    return { allowed: true };
  }
  if (Array.isArray(originHeader)) {
    return { allowed: false };
  }
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return { allowed: false };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { allowed: false };
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return { allowed: false };
    }
    if (trimmed !== parsed.origin) {
      return { allowed: false };
    }
    return { allowed: true, origin: parsed.origin };
  } catch {
    return { allowed: false };
  }
}
