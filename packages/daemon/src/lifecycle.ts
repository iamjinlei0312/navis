import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DAEMON_HOST,
  DaemonInfoSchema,
  HealthResponseSchema,
  type DaemonInfo,
  type HealthResponse,
} from "@navis/shared";
import { formatHostForUrl } from "./auth.js";
import { DaemonHttpError } from "./http-utils.js";

export function expandHomePath(raw: string): string {
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export function resolveNavisHome(override?: string): string {
  const raw = override ?? process.env.NAVIS_HOME;
  if (raw && raw.trim().length > 0) {
    return expandHomePath(raw.trim());
  }
  return path.join(os.homedir(), ".navis");
}

export function getDaemonFilePath(navisHome: string): string {
  return path.join(navisHome, "daemon.json");
}

export function getDaemonLockPath(navisHome: string): string {
  return path.join(navisHome, "daemon.lock");
}

export class DaemonAlreadyRunningError extends DaemonHttpError {
  readonly existingInfo: DaemonInfo;
  readonly health: HealthResponse;

  constructor(existingInfo: DaemonInfo, health: HealthResponse) {
    const host = formatHostForUrl(existingInfo.host ?? DEFAULT_DAEMON_HOST);
    super(
      409,
      "DAEMON_ALREADY_RUNNING",
      `navisd is already running on http://${host}:${existingInfo.port} (pid ${existingInfo.pid})`,
      { pid: existingInfo.pid, port: existingInfo.port, host: existingInfo.host },
    );
    this.name = "DaemonAlreadyRunningError";
    this.existingInfo = existingInfo;
    this.health = health;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists under another user
    return code === "EPERM";
  }
}

export async function readDaemonInfoFile(
  navisHome: string,
): Promise<DaemonInfo | null> {
  const filePath = getDaemonFilePath(navisHome);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = DaemonInfoSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type LiveDaemonProbeResult =
  | { status: "alive"; health: HealthResponse }
  | {
      status: "stale";
      reason: "dead_pid" | "econnrefused" | "mismatch" | "http_error";
    }
  | {
      status: "indeterminate";
      reason: "timeout" | "eperm" | "http_503" | "network_error";
      message: string;
    };

export interface ProbeLiveDaemonOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function extractErrnoCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string" && record.code.length > 0) {
      return record.code;
    }
    current = record.cause;
  }
  return undefined;
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "Operation aborted",
  );
  err.name = "AbortError";
  return err;
}

export async function probeLiveDaemonInfoDetailed(
  info: DaemonInfo,
  options?: ProbeLiveDaemonOptions,
): Promise<LiveDaemonProbeResult> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
  if (!isProcessAlive(info.pid)) {
    return { status: "stale", reason: "dead_pid" };
  }

  const timeoutMs = options?.timeoutMs ?? 1200;
  const fetchFn = options?.fetchImpl ?? fetch;
  const host = formatHostForUrl(info.host ?? DEFAULT_DAEMON_HOST);
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => controller.abort(signal?.reason);
  if (signal) {
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(`http://${host}:${info.port}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (res.status === 503) {
      return {
        status: "indeterminate",
        reason: "http_503",
        message: `Existing navisd (pid ${info.pid}) at http://${host}:${info.port} returned 503 Service Unavailable`,
      };
    }
    if (!res.ok) {
      return { status: "stale", reason: "http_error" };
    }
    const json: unknown = await res.json();
    const parsed = HealthResponseSchema.safeParse(json);
    if (!parsed.success || !parsed.data.ok) {
      return { status: "stale", reason: "mismatch" };
    }
    if (parsed.data.pid !== info.pid || parsed.data.port !== info.port) {
      return { status: "stale", reason: "mismatch" };
    }
    return { status: "alive", health: parsed.data };
  } catch (err) {
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    if (timedOut) {
      return {
        status: "indeterminate",
        reason: "timeout",
        message: `Timed out probing live pid ${info.pid} at http://${host}:${info.port}/health after ${timeoutMs}ms`,
      };
    }
    const code = extractErrnoCode(err);
    if (
      code === "ECONNREFUSED" ||
      code === "ENOTFOUND" ||
      code === "EHOSTUNREACH" ||
      code === "EADDRNOTAVAIL"
    ) {
      return { status: "stale", reason: "econnrefused" };
    }
    if (code === "EPERM" || code === "EACCES") {
      return {
        status: "indeterminate",
        reason: "eperm",
        message: `Permission error (${code}) probing live pid ${info.pid} at http://${host}:${info.port}/health`,
      };
    }
    if (!isProcessAlive(info.pid)) {
      return { status: "stale", reason: "dead_pid" };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: "indeterminate",
      reason: "network_error",
      message: `Unable to verify live pid ${info.pid} at http://${host}:${info.port}/health: ${msg}`,
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onOuterAbort);
    }
  }
}

export async function probeLiveDaemonInfo(
  info: DaemonInfo,
  timeoutMs = 1200,
  options?: Omit<ProbeLiveDaemonOptions, "timeoutMs">,
): Promise<HealthResponse | null> {
  const result = await probeLiveDaemonInfoDetailed(info, {
    timeoutMs,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  if (result.status === "alive") {
    return result.health;
  }
  if (result.status === "stale") {
    return null;
  }
  throw new DaemonHttpError(
    409,
    "DAEMON_UNREACHABLE",
    `Refusing to overwrite active daemon.json: ${result.message}`,
    {
      pid: info.pid,
      port: info.port,
      host: info.host,
      reason: result.reason,
    },
  );
}

export interface StartupLockHandle {
  readonly lockPath: string;
  release(): Promise<void>;
}

interface LockPayload {
  pid: number;
  token: string;
  createdAt: string;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Acquires an exclusive startup lockfile (`$NAVIS_HOME/daemon.lock`) using
 * `O_CREAT | O_EXCL` (`wx`) so concurrent daemon launches cannot race to bind
 * ephemeral fallback ports and split-brain `$NAVIS_HOME`.
 */
export async function acquireDaemonStartupLock(
  navisHome: string,
  options?: { timeoutMs?: number; staleMs?: number; signal?: AbortSignal },
): Promise<StartupLockHandle> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
  await fs.mkdir(navisHome, { recursive: true, mode: 0o700 });
  const lockPath = getDaemonLockPath(navisHome);
  const lockToken = crypto.randomBytes(16).toString("hex");
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const staleMs = options?.staleMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;

  const payload: LockPayload = {
    pid: process.pid,
    token: lockToken,
    createdAt: new Date().toISOString(),
  };
  const payloadText = `${JSON.stringify(payload)}\n`;

  while (true) {
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      let ownStat: Awaited<ReturnType<typeof handle.stat>>;
      try {
        await handle.writeFile(payloadText, "utf8");
        await fs.chmod(lockPath, 0o600).catch(() => {});
        ownStat = await handle.stat();
      } catch (err) {
        await handle.close().catch(() => {});
        await fs.rm(lockPath, { force: true }).catch(() => {});
        throw err;
      }
      await handle.close();

      let released = false;
      return {
        lockPath,
        async release(): Promise<void> {
          if (released) return;
          released = true;
          try {
            const currentStat = await fs.stat(lockPath);
            if (
              currentStat.ino !== ownStat.ino ||
              currentStat.dev !== ownStat.dev
            ) {
              return;
            }
            const tombstonePath = path.join(
              navisHome,
              `.daemon.lock.rel.${process.pid}.${crypto.randomBytes(6).toString("hex")}`,
            );
            await fs.rename(lockPath, tombstonePath);
            const tombFd = await fs.open(tombstonePath, "r");
            let tombStat: Awaited<ReturnType<typeof tombFd.stat>>;
            let tombRaw: string;
            try {
              tombStat = await tombFd.stat();
              tombRaw = await tombFd.readFile("utf8");
            } finally {
              await tombFd.close().catch(() => {});
            }
            let sameOwner =
              tombStat.ino === ownStat.ino && tombStat.dev === ownStat.dev;
            if (sameOwner) {
              try {
                const parsedTomb = JSON.parse(tombRaw) as Partial<LockPayload>;
                sameOwner = parsedTomb.token === lockToken;
              } catch {
                sameOwner = false;
              }
            }
            if (sameOwner) {
              await fs.rm(tombstonePath, { force: true }).catch(() => {});
            } else {
              // Competitor replaced lockPath before our rename; restore safely without overwriting
              await fs.link(tombstonePath, lockPath).catch(() => {});
              await fs.rm(tombstonePath, { force: true }).catch(() => {});
            }
          } catch {
            // Lock already removed or unreadable
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }

      // Inspect existing lock for stale/crashed holder from a single open fd
      try {
        const inspectFd = await fs.open(lockPath, "r");
        let raw: string;
        let stat: Awaited<ReturnType<typeof inspectFd.stat>>;
        try {
          raw = await inspectFd.readFile("utf8");
          stat = await inspectFd.stat();
        } finally {
          await inspectFd.close().catch(() => {});
        }

        let isStale = false;
        try {
          const existing = JSON.parse(raw) as Partial<LockPayload> & {
            startedAt?: string;
          };
          const tsField =
            typeof existing.createdAt === "string"
              ? existing.createdAt
              : typeof existing.startedAt === "string"
                ? existing.startedAt
                : undefined;
          const parsedStartedAtMs = tsField ? Date.parse(tsField) : Number.NaN;
          const ageAnchorMs = Number.isFinite(parsedStartedAtMs)
            ? Math.max(stat.mtimeMs, parsedStartedAtMs)
            : stat.mtimeMs;

          if (
            (typeof existing.pid === "number" && !isProcessAlive(existing.pid)) ||
            Date.now() - ageAnchorMs > staleMs
          ) {
            isStale = true;
          }
        } catch {
          if (Date.now() - stat.mtimeMs > Math.min(staleMs, 2000)) {
            isStale = true;
          }
        }

        if (isStale) {
          // Verify file identity and atomically rename to a unique tombstone before unlinking
          // so a competitor's freshly created live lock can never be deleted.
          const currentStat = await fs.stat(lockPath).catch(() => null);
          if (
            currentStat &&
            currentStat.ino === stat.ino &&
            currentStat.dev === stat.dev
          ) {
            const tombstonePath = path.join(
              navisHome,
              `.daemon.lock.stale.${process.pid}.${crypto.randomBytes(6).toString("hex")}`,
            );
            try {
              await fs.rename(lockPath, tombstonePath);
              const tombFd = await fs.open(tombstonePath, "r");
              let tombStat: Awaited<ReturnType<typeof tombFd.stat>>;
              let tombRaw: string;
              try {
                tombStat = await tombFd.stat();
                tombRaw = await tombFd.readFile("utf8");
              } finally {
                await tombFd.close().catch(() => {});
              }
              if (
                tombStat.ino === stat.ino &&
                tombStat.dev === stat.dev &&
                tombRaw === raw
              ) {
                await fs.rm(tombstonePath, { force: true }).catch(() => {});
                continue;
              }
              // Competitor swapped in a new lock right before our rename; restore via link
              await fs.link(tombstonePath, lockPath).catch(() => {});
              await fs.rm(tombstonePath, { force: true }).catch(() => {});
              continue;
            } catch (reclaimErr) {
              if ((reclaimErr as NodeJS.ErrnoException)?.code === "ENOENT") {
                continue;
              }
            }
          }
        }
      } catch (inspectErr) {
        if ((inspectErr as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new DaemonHttpError(
          409,
          "DAEMON_LOCK_TIMEOUT",
          `Timed out acquiring daemon startup lock at ${lockPath}`,
        );
      }

      await delay(40 + Math.floor(Math.random() * 40), signal);
    }
  }
}

/**
 * Atomically writes `$NAVIS_HOME/daemon.json` with `0600` permissions.
 * Cleans up the temporary file if any step fails.
 */
export async function writeDaemonInfoAtomic(
  navisHome: string,
  info: DaemonInfo,
): Promise<string> {
  const validated = DaemonInfoSchema.parse(info);
  await fs.mkdir(navisHome, { recursive: true, mode: 0o700 });

  const filePath = getDaemonFilePath(navisHome);
  const tmpPath = path.join(
    navisHome,
    `.daemon.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );

  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, filePath);
    return filePath;
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Removes `$NAVIS_HOME/daemon.json` only if it still belongs to this daemon instance.
 */
export async function removeDaemonInfoOwned(
  navisHome: string,
  expected: { pid: number; token: string },
): Promise<void> {
  const filePath = getDaemonFilePath(navisHome);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = DaemonInfoSchema.safeParse(JSON.parse(raw));
    if (
      parsed.success &&
      parsed.data.pid === expected.pid &&
      parsed.data.token === expected.token
    ) {
      await fs.rm(filePath, { force: true });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
  }
}

export interface ParsedDaemonArgs {
  port?: number;
  host?: string;
  navisHome?: string;
  help?: boolean;
}

export const DAEMON_HELP_TEXT = `navisd — Local HTTP + SSE daemon for navis

Usage:
  navisd [--port <port>] [--host <127.0.0.1>] [--navis-home <dir>]

Options:
  --port <port>         Port to bind (default: 4721 with ephemeral fallback when omitted)
  --host <host>         Loopback bind host (default: 127.0.0.1)
  --navis-home <dir>    Override NAVIS_HOME directory (default: ~/.navis)
  -h, --help            Show this help
`;

export function parseDaemonCliArgs(argv: string[]): ParsedDaemonArgs {
  const result: ParsedDaemonArgs = {};
  const args = argv[0] === "--" ? argv.slice(1) : argv;

  const takeValue = (
    index: number,
    flag: string,
  ): { value: string; next: number } => {
    const token = args[index]!;
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const value = token.slice(eq + 1);
      if (!value) throw new Error(`Missing value for ${flag}`);
      return { value, next: index };
    }
    const nextVal = args[index + 1];
    if (nextVal === undefined || nextVal.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: nextVal, next: index + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      result.help = true;
      return result;
    }

    const eq = token.indexOf("=");
    const flag = eq !== -1 ? token.slice(0, eq) : token;

    if (flag === "--port") {
      const { value, next } = takeValue(i, "--port");
      if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid --port value: ${value}`);
      }
      const port = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port value: ${value}`);
      }
      result.port = port;
      i = next;
    } else if (flag === "--host") {
      const { value, next } = takeValue(i, "--host");
      result.host = value;
      i = next;
    } else if (flag === "--navis-home") {
      const { value, next } = takeValue(i, "--navis-home");
      result.navisHome = expandHomePath(value);
      i = next;
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  return result;
}
