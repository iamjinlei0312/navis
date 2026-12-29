import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApiErrorResponseSchema,
  CompactSessionResponseSchema,
  ConfigResponseSchema,
  DaemonInfoSchema,
  DEFAULT_DAEMON_HOST,
  HealthResponseSchema,
  MCPServerStatusSchema,
  PostMessageResponseSchema,
  SecretStatusSchema,
  SessionDetailResponseSchema,
  SessionSummarySchema,
  SkillDetailSchema,
  SkillLoadedPayloadSchema,
  SkillSummarySchema,
  type CompactSessionResponse,
  type ConfigResponse,
  type CreateSessionRequest,
  type DaemonInfo,
  type HealthResponse,
  type MCPServerConfig,
  type MCPServerStatus,
  type PatchConfigRequest,
  type PatchMCPServerRequest,
  type PatchSessionRequest,
  type PostMessageRequest,
  type PostMessageResponse,
  type ResolveApprovalRequest,
  type SecretStatus,
  type SessionDetailResponse,
  type SessionSummary,
  type SkillDetail,
  type SkillLoadedPayload,
  type SkillSummary,
  type SSEEvent,
} from "@navis/shared";
import { z } from "zod";
import { iterateSSEStream } from "./sse.js";

export class DaemonApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "DaemonApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface DaemonDiscoveryOptions {
  navisHome?: string;
  daemonBin?: string;
  port?: number;
  host?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  defaultRequestTimeoutMs?: number;
  longRequestTimeoutMs?: number;
}

export interface DaemonLaunchTarget {
  command: string;
  args: string[];
  cwd?: string;
}

function expandHomePath(raw: string): string {
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  if (unwrapped.includes(":")) {
    return `[${unwrapped}]`;
  }
  return unwrapped;
}

export function resolveNavisHome(override?: string): string {
  const raw = override ?? process.env.NAVIS_HOME;
  if (raw && raw.trim().length > 0) {
    return expandHomePath(raw.trim());
  }
  return path.join(os.homedir(), ".navis");
}

export function getDaemonInfoPath(navisHome?: string): string {
  return path.join(resolveNavisHome(navisHome), "daemon.json");
}

export async function readDaemonInfo(
  navisHome?: string,
): Promise<DaemonInfo | null> {
  const filePath = getDaemonInfoPath(navisHome);
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = DaemonInfoSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function removeDaemonInfoIfMatches(
  navisHome: string,
  expected: { pid: number; token: string },
): Promise<boolean> {
  const filePath = getDaemonInfoPath(navisHome);
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = DaemonInfoSchema.safeParse(JSON.parse(raw));
    if (
      parsed.success &&
      parsed.data.pid === expected.pid &&
      parsed.data.token === expected.token
    ) {
      await fsp.rm(filePath, { force: true });
      return true;
    }
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return false;
    }
    return false;
  }
}

export function getDaemonBaseUrl(
  info: Pick<DaemonInfo, "port"> & Partial<Pick<DaemonInfo, "host">>,
  hostOverride?: string,
): string {
  const rawHost = hostOverride ?? info.host ?? DEFAULT_DAEMON_HOST;
  return `http://${formatHostForUrl(rawHost)}:${info.port}`;
}

function normalizeHostForCompare(host: string): string {
  const trimmed = host.trim().toLowerCase();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  return unwrapped;
}

export function scrubSensitiveText(text: string): string {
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

interface HealthProbeDetailed {
  health: HealthResponse | null;
  reason:
    | "ok"
    | "mismatch"
    | "econnrefused"
    | "timeout"
    | "eperm"
    | "http_503"
    | "unreachable";
}

async function probeDaemonHealthDetailed(
  info: Pick<DaemonInfo, "port"> & Partial<Pick<DaemonInfo, "pid" | "host">>,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch; host?: string },
): Promise<HealthProbeDetailed> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 1500;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const url = `${getDaemonBaseUrl(info, options?.host)}/health`;
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (res.status === 503) {
      return { health: null, reason: "http_503" };
    }
    if (!res.ok) {
      return { health: null, reason: "mismatch" };
    }
    const json: unknown = await res.json();
    const parsed = HealthResponseSchema.safeParse(json);
    if (!parsed.success || !parsed.data.ok) {
      return { health: null, reason: "mismatch" };
    }
    if (parsed.data.port !== info.port) {
      return { health: null, reason: "mismatch" };
    }
    if (info.pid !== undefined && parsed.data.pid !== info.pid) {
      return { health: null, reason: "mismatch" };
    }
    return { health: parsed.data, reason: "ok" };
  } catch (err) {
    if (timedOut) {
      return { health: null, reason: "timeout" };
    }
    const code = extractErrnoCode(err);
    if (
      code === "ECONNREFUSED" ||
      code === "ENOTFOUND" ||
      code === "EHOSTUNREACH" ||
      code === "EADDRNOTAVAIL"
    ) {
      return { health: null, reason: "econnrefused" };
    }
    if (code === "EPERM" || code === "EACCES") {
      return { health: null, reason: "eperm" };
    }
    return { health: null, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeDaemonHealth(
  info: Pick<DaemonInfo, "port"> & Partial<Pick<DaemonInfo, "pid" | "host">>,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch; host?: string },
): Promise<HealthResponse | null> {
  const res = await probeDaemonHealthDetailed(info, options);
  return res.health;
}

function findExecutableOnPath(binaryName: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next PATH entry
    }
  }
  return null;
}

export function resolveDaemonLaunchTarget(
  options?: Pick<
    DaemonDiscoveryOptions,
    "daemonBin" | "navisHome" | "port" | "host"
  >,
): DaemonLaunchTarget {
  const cliArgs: string[] = [];
  const navisHome = resolveNavisHome(options?.navisHome);
  cliArgs.push("--navis-home", navisHome);
  if (options?.port !== undefined) {
    cliArgs.push("--port", String(options.port));
  }
  if (options?.host !== undefined) {
    cliArgs.push("--host", options.host);
  }

  // 1. Explicit daemonBin option or NAVIS_DAEMON_BIN env override — fail fast if missing
  const envBin = options?.daemonBin ?? process.env.NAVIS_DAEMON_BIN;
  if (envBin && envBin.trim().length > 0) {
    const expanded = expandHomePath(envBin.trim());
    if (!fs.existsSync(expanded)) {
      throw new Error(
        `Configured navisd binary does not exist: ${expanded} (from ${options?.daemonBin ? "daemonBin option" : "NAVIS_DAEMON_BIN"})`,
      );
    }
    if (/\.(?:c|m)?js$/i.test(expanded)) {
      return {
        command: process.execPath,
        args: [expanded, ...cliArgs],
      };
    }
    return {
      command: expanded,
      args: cliArgs,
    };
  }

  const searched: string[] = [];

  // 2. Adjacent packages/daemon/dist/index.js relative to this module (never untrusted process.cwd())
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateEntries = [
    path.resolve(thisDir, "../../daemon/dist/index.js"),
    path.resolve(thisDir, "../../../daemon/dist/index.js"),
  ];

  for (const candidate of candidateEntries) {
    searched.push(candidate);
    if (fs.existsSync(candidate)) {
      return {
        command: process.execPath,
        args: [candidate, ...cliArgs],
      };
    }
  }

  // 3. Installed `navisd` binary on PATH
  const onPath = findExecutableOnPath("navisd");
  if (onPath) {
    return {
      command: onPath,
      args: cliArgs,
    };
  }
  searched.push("PATH:navisd");

  // 4. Optional dev-only cwd fallback strictly gated behind NAVIS_ALLOW_CWD_DAEMON=1
  if (process.env.NAVIS_ALLOW_CWD_DAEMON === "1") {
    const cwdCandidate = path.resolve(
      process.cwd(),
      "packages/daemon/dist/index.js",
    );
    searched.push(cwdCandidate);
    if (fs.existsSync(cwdCandidate)) {
      return {
        command: process.execPath,
        args: [cwdCandidate, ...cliArgs],
      };
    }
  }

  throw new Error(
    `Could not locate navisd daemon binary. Checked: ${searched.join(", ")}. Set NAVIS_DAEMON_BIN or build @navis/daemon.`,
  );
}

export async function spawnDetachedDaemon(
  options?: Pick<
    DaemonDiscoveryOptions,
    "daemonBin" | "navisHome" | "port" | "host"
  >,
): Promise<number | undefined> {
  const navisHome = resolveNavisHome(options?.navisHome);
  const target = resolveDaemonLaunchTarget(options);

  const logDir = path.join(navisHome, "logs");
  await fsp.mkdir(logDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logDir, "navisd.log");

  const logFd = fs.openSync(logPath, "a", 0o600);
  try {
    try {
      fs.fchmodSync(logFd, 0o600);
    } catch {
      // Best-effort tighten permissions if file pre-existed
    }
    const child = spawn(target.command, target.args, {
      detached: true,
      cwd: target.cwd,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        NAVIS_HOME: navisHome,
      },
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        child.off("spawn", onSpawn);
        reject(
          new Error(
            `Failed to spawn navisd (${target.command}): ${err.message}`,
          ),
        );
      };
      const onSpawn = () => {
        child.off("error", onError);
        resolve();
      };
      child.once("error", onError);
      child.once("spawn", onSpawn);
    });

    // Guard against late async errors after spawn
    child.on("error", () => {});
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(logFd);
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function readLogTail(logPath: string, maxChars = 800): Promise<string> {
  try {
    const content = await fsp.readFile(logPath, "utf8");
    const scrubbed = scrubSensitiveText(content).trim();
    if (!scrubbed) return "";
    if (scrubbed.length <= maxChars) return scrubbed;
    return scrubbed.slice(scrubbed.length - maxChars);
  } catch {
    return "";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureDaemonRunning(
  options?: DaemonDiscoveryOptions,
): Promise<{ info: DaemonInfo; health: HealthResponse; started: boolean }> {
  const navisHome = resolveNavisHome(options?.navisHome);
  const existing = await readDaemonInfo(navisHome);
  if (existing) {
    // Always probe the running daemon's own persisted host first so mismatched
    // `--host` / `--port` requests surface a clear error instead of spawning a duplicate.
    const probe = await probeDaemonHealthDetailed(existing, {
      fetchImpl: options?.fetchImpl,
    });
    if (probe.health) {
      const existingHost = normalizeHostForCompare(
        existing.host ?? DEFAULT_DAEMON_HOST,
      );
      if (
        options?.host !== undefined &&
        normalizeHostForCompare(options.host) !== existingHost
      ) {
        throw new Error(
          `navisd is already running on ${getDaemonBaseUrl(existing)} (pid ${existing.pid}), which does not match requested --host ${options.host}. Stop it first with "navis daemon stop".`,
        );
      }
      if (
        options?.port !== undefined &&
        options.port !== 0 &&
        options.port !== existing.port
      ) {
        throw new Error(
          `navisd is already running on ${getDaemonBaseUrl(existing)} (pid ${existing.pid}), which does not match requested --port ${options.port}. Stop it first with "navis daemon stop".`,
        );
      }
      return { info: existing, health: probe.health, started: false };
    }
    if (
      isPidAlive(existing.pid) &&
      (probe.reason === "timeout" ||
        probe.reason === "eperm" ||
        probe.reason === "http_503")
    ) {
      throw new Error(
        `Existing navisd (pid ${existing.pid}) at ${getDaemonBaseUrl(existing)} could not be verified (${probe.reason}); refusing to start a duplicate daemon.`,
      );
    }
  }

  const spawnedPid = await spawnDetachedDaemon({
    navisHome,
    daemonBin: options?.daemonBin,
    port: options?.port,
    host: options?.host,
  });

  const logPath = path.join(navisHome, "logs", "navisd.log");
  const timeoutMs = options?.timeoutMs ?? 5000;
  const pollIntervalMs = options?.pollIntervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let deadPolls = 0;

  while (Date.now() < deadline) {
    const info = await readDaemonInfo(navisHome);
    if (info) {
      const health = await probeDaemonHealth(info, {
        timeoutMs: 1000,
        fetchImpl: options?.fetchImpl,
        host: options?.host,
      });
      if (health) {
        return { info, health, started: true };
      }
    }

    // Fail fast if our spawned daemon exited early (allowing a brief grace window
    // in case a concurrent daemon won the startup lock and is writing daemon.json)
    if (spawnedPid !== undefined && !isPidAlive(spawnedPid)) {
      deadPolls += 1;
      if (deadPolls >= 3) {
        const tail = await readLogTail(logPath);
        const suffix = tail ? `\nRecent navisd.log:\n${tail}` : "";
        throw new Error(
          `Spawned navisd (pid ${spawnedPid}) exited before becoming healthy (NAVIS_HOME=${navisHome}). Check ${logPath}.${suffix}`,
        );
      }
    }

    await delay(pollIntervalMs);
  }

  const tail = await readLogTail(logPath);
  const suffix = tail ? `\nRecent navisd.log:\n${tail}` : "";
  throw new Error(
    `Timed out waiting for navisd /health after ${Math.round(timeoutMs / 1000)}s (NAVIS_HOME=${navisHome}). Check ${logPath}.${suffix}`,
  );
}

export async function stopRunningDaemon(
  options?: Pick<
    DaemonDiscoveryOptions,
    "navisHome" | "timeoutMs" | "fetchImpl" | "host"
  >,
): Promise<{ stopped: boolean; pid?: number; wasStale?: boolean }> {
  const navisHome = resolveNavisHome(options?.navisHome);
  const info = await readDaemonInfo(navisHome);
  if (!info) {
    return { stopped: false };
  }

  // Check if PID is already dead before probing network
  try {
    process.kill(info.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      await removeDaemonInfoIfMatches(navisHome, {
        pid: info.pid,
        token: info.token,
      });
      return { stopped: false, pid: info.pid, wasStale: true };
    }
  }

  // Verify PID + port ownership via /health BEFORE sending SIGTERM to prevent
  // signalling an unrelated process after PID reuse.
  const probe = await probeDaemonHealthDetailed(info, {
    timeoutMs: 1500,
    fetchImpl: options?.fetchImpl,
    host: options?.host,
  });

  if (!probe.health) {
    if (!isPidAlive(info.pid)) {
      await removeDaemonInfoIfMatches(navisHome, {
        pid: info.pid,
        token: info.token,
      });
      return { stopped: false, pid: info.pid, wasStale: true };
    }
    if (probe.reason === "econnrefused" || probe.reason === "mismatch") {
      // Process is alive, but nothing listens on info.port (ECONNREFUSED) or another
      // service/PID answered /health (stale daemon.json after PID reuse). Never SIGTERM
      // an unrelated process; clean up owned stale daemon.json only.
      await removeDaemonInfoIfMatches(navisHome, {
        pid: info.pid,
        token: info.token,
      });
      return { stopped: false, pid: info.pid, wasStale: true };
    }
    const detail =
      probe.reason === "timeout"
        ? "/health timed out"
        : probe.reason === "eperm"
          ? "/health probe hit EPERM/EACCES"
          : probe.reason === "http_503"
            ? "/health returned 503 (daemon may already be shutting down)"
            : "/health probe failed with indeterminate error";
    throw new Error(
      `Refusing to signal pid ${info.pid} or delete daemon.json: ${detail} at ${getDaemonBaseUrl(info, options?.host)}; unable to verify navisd identity.`,
    );
  }

  try {
    process.kill(info.pid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      await removeDaemonInfoIfMatches(navisHome, {
        pid: info.pid,
        token: info.token,
      });
      return { stopped: false, pid: info.pid, wasStale: true };
    }
    throw err;
  }

  const timeoutMs = options?.timeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(info.pid)) {
      await removeDaemonInfoIfMatches(navisHome, {
        pid: info.pid,
        token: info.token,
      });
      return { stopped: true, pid: info.pid };
    }
    await delay(100);
  }

  throw new Error(`Timed out waiting for navisd (pid ${info.pid}) to stop.`);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LONG_REQUEST_TIMEOUT_MS = 180_000;

export interface DaemonClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Default timeout in ms for standard REST calls & SSE connect headers. Defaults to 30000. */
  defaultTimeoutMs?: number;
  /** Timeout in ms for long operations (compactSession, secrets, MCP CRUD/reconnect). Defaults to 180000. */
  longTimeoutMs?: number;
}

export class DaemonClient {
  readonly baseUrl: string;
  readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly longTimeoutMs: number;

  constructor(options: DaemonClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchFn = options.fetchImpl ?? fetch;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.longTimeoutMs =
      options.longTimeoutMs ?? DEFAULT_LONG_REQUEST_TIMEOUT_MS;
  }

  static async connect(
    options?: DaemonDiscoveryOptions,
  ): Promise<{
    client: DaemonClient;
    info: DaemonInfo;
    health: HealthResponse;
    started: boolean;
  }> {
    const { info, health, started } = await ensureDaemonRunning(options);
    const client = new DaemonClient({
      baseUrl: getDaemonBaseUrl(info, options?.host),
      token: info.token,
      fetchImpl: options?.fetchImpl,
      defaultTimeoutMs: options?.defaultRequestTimeoutMs,
      longTimeoutMs: options?.longRequestTimeoutMs,
    });
    return { client, info, health, started };
  }

  async health(): Promise<HealthResponse> {
    return this.requestJson("GET", "/health", HealthResponseSchema, {
      auth: false,
    });
  }

  async listSessions(workspacePath?: string): Promise<SessionSummary[]> {
    const query = workspacePath ? { workspacePath } : undefined;
    return this.requestJson(
      "GET",
      "/sessions",
      z.array(SessionSummarySchema),
      { query },
    );
  }

  async createSession(
    req: CreateSessionRequest,
  ): Promise<SessionDetailResponse> {
    return this.requestJson(
      "POST",
      "/sessions",
      SessionDetailResponseSchema,
      { body: req },
    );
  }

  async getSession(id: string): Promise<SessionDetailResponse> {
    return this.requestJson(
      "GET",
      `/sessions/${encodeURIComponent(id)}`,
      SessionDetailResponseSchema,
    );
  }

  async patchSession(
    id: string,
    req: PatchSessionRequest,
  ): Promise<SessionDetailResponse> {
    return this.requestJson(
      "PATCH",
      `/sessions/${encodeURIComponent(id)}`,
      SessionDetailResponseSchema,
      { body: req },
    );
  }

  async deleteSession(id: string): Promise<void> {
    await this.requestVoid("DELETE", `/sessions/${encodeURIComponent(id)}`);
  }

  async postMessage(
    id: string,
    req: PostMessageRequest,
  ): Promise<PostMessageResponse> {
    return this.requestJson(
      "POST",
      `/sessions/${encodeURIComponent(id)}/messages`,
      PostMessageResponseSchema,
      { body: req },
    );
  }

  async cancelSession(id: string): Promise<void> {
    await this.requestVoid(
      "POST",
      `/sessions/${encodeURIComponent(id)}/cancel`,
    );
  }

  async compactSession(
    id: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<CompactSessionResponse> {
    return this.requestJson(
      "POST",
      `/sessions/${encodeURIComponent(id)}/compact`,
      CompactSessionResponseSchema,
      {
        timeoutMs: options?.timeoutMs ?? this.longTimeoutMs,
        signal: options?.signal,
      },
    );
  }

  async loadSessionSkill(
    sessionId: string,
    name: string,
  ): Promise<SkillLoadedPayload> {
    return this.requestJson(
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/skills`,
      SkillLoadedPayloadSchema,
      { body: { name } },
    );
  }

  async resolveApproval(
    sessionId: string,
    approvalId: string,
    req: ResolveApprovalRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      { body: req },
    );
  }

  async openSessionStream(
    id: string,
    options?: { afterSeq?: number; signal?: AbortSignal },
  ): Promise<AsyncGenerator<SSEEvent>> {
    const query =
      options?.afterSeq !== undefined && options.afterSeq > 0
        ? { afterSeq: String(options.afterSeq) }
        : undefined;
    const url = this.buildUrl(
      `/sessions/${encodeURIComponent(id)}/stream`,
      query,
    );
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      Authorization: `Bearer ${this.token}`,
    };
    if (options?.afterSeq !== undefined && options.afterSeq > 0) {
      headers["Last-Event-ID"] = String(options.afterSeq);
    }

    const connectController = new AbortController();
    const outerSignal = options?.signal;
    let connectTimedOut = false;
    const onOuterAbort = () => connectController.abort(outerSignal?.reason);
    if (outerSignal) {
      if (outerSignal.aborted) {
        connectController.abort(outerSignal.reason);
      } else {
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }
    const connectTimer =
      this.defaultTimeoutMs > 0
        ? setTimeout(() => {
            connectTimedOut = true;
            connectController.abort();
          }, this.defaultTimeoutMs)
        : undefined;
    connectTimer?.unref?.();

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers,
        signal: connectController.signal,
      });
    } catch (err) {
      if (connectTimedOut && !outerSignal?.aborted) {
        throw new Error(
          `Timed out connecting to SSE stream after ${this.defaultTimeoutMs}ms: GET /sessions/${id}/stream`,
        );
      }
      throw err;
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
      }
      if (outerSignal) {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    }

    if (!res.ok) {
      throw await this.parseError(res);
    }

    const signal = options?.signal;
    // Keep `res` strongly referenced across the full generator lifetime so
    // Node/Undici's FinalizationRegistry cannot GC `Response` and abort the
    // SSE stream between `openSessionStream()` and iteration.
    return (async function* () {
      try {
        if (!res.body) return;
        yield* iterateSSEStream(res.body, signal);
      } finally {
        void res.status;
      }
    })();
  }

  async *streamSession(
    id: string,
    options?: { afterSeq?: number; signal?: AbortSignal },
  ): AsyncGenerator<SSEEvent> {
    const stream = await this.openSessionStream(id, options);
    yield* stream;
  }

  async listSkills(workspacePath?: string): Promise<SkillSummary[]> {
    const query = workspacePath ? { workspacePath } : undefined;
    return this.requestJson("GET", "/skills", z.array(SkillSummarySchema), {
      query,
    });
  }

  async getSkill(name: string, workspacePath?: string): Promise<SkillDetail> {
    const query = workspacePath ? { workspacePath } : undefined;
    return this.requestJson(
      "GET",
      `/skills/${encodeURIComponent(name)}`,
      SkillDetailSchema,
      { query },
    );
  }

  async patchSkill(
    name: string,
    enabled: boolean,
    workspacePath?: string,
  ): Promise<SkillSummary> {
    const query = workspacePath ? { workspacePath } : undefined;
    return this.requestJson(
      "PATCH",
      `/skills/${encodeURIComponent(name)}`,
      SkillSummarySchema,
      { query, body: { enabled } },
    );
  }

  async listMCPServers(): Promise<MCPServerStatus[]> {
    return this.requestJson(
      "GET",
      "/mcp/servers",
      z.array(MCPServerStatusSchema),
    );
  }

  async addMCPServer(config: MCPServerConfig): Promise<MCPServerStatus> {
    return this.requestJson("POST", "/mcp/servers", MCPServerStatusSchema, {
      body: config,
      timeoutMs: this.longTimeoutMs,
    });
  }

  async patchMCPServer(
    id: string,
    patch: PatchMCPServerRequest,
  ): Promise<MCPServerStatus> {
    return this.requestJson(
      "PATCH",
      `/mcp/servers/${encodeURIComponent(id)}`,
      MCPServerStatusSchema,
      { body: patch, timeoutMs: this.longTimeoutMs },
    );
  }

  async deleteMCPServer(id: string): Promise<void> {
    await this.requestVoid("DELETE", `/mcp/servers/${encodeURIComponent(id)}`, {
      timeoutMs: this.longTimeoutMs,
    });
  }

  async reconnectMCPServer(id: string): Promise<MCPServerStatus> {
    return this.requestJson(
      "POST",
      `/mcp/servers/${encodeURIComponent(id)}/reconnect`,
      MCPServerStatusSchema,
      { timeoutMs: this.longTimeoutMs },
    );
  }

  async getConfig(): Promise<ConfigResponse> {
    return this.requestJson("GET", "/config", ConfigResponseSchema);
  }

  async patchConfig(req: PatchConfigRequest): Promise<ConfigResponse> {
    return this.requestJson("PATCH", "/config", ConfigResponseSchema, {
      body: req,
    });
  }

  async putSecret(key: string, value: string): Promise<SecretStatus> {
    return this.requestJson(
      "PUT",
      `/secrets/${encodeURIComponent(key)}`,
      SecretStatusSchema,
      { body: { value }, timeoutMs: this.longTimeoutMs },
    );
  }

  async deleteSecret(key: string): Promise<void> {
    await this.requestVoid("DELETE", `/secrets/${encodeURIComponent(key)}`, {
      timeoutMs: this.longTimeoutMs,
    });
  }

  private buildUrl(pathname: string, query?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}${pathname}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        url.searchParams.set(k, v);
      }
    }
    return url.toString();
  }

  private async requestJson<T>(
    method: string,
    pathname: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    options?: {
      query?: Record<string, string>;
      body?: unknown;
      auth?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const res = await this.rawRequest(method, pathname, options);
    const json: unknown = await res.json();
    return schema.parse(json);
  }

  private async requestVoid(
    method: string,
    pathname: string,
    options?: {
      query?: Record<string, string>;
      body?: unknown;
      auth?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    await this.rawRequest(method, pathname, options);
  }

  private async rawRequest(
    method: string,
    pathname: string,
    options?: {
      query?: Record<string, string>;
      body?: unknown;
      auth?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (options?.auth !== false) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let bodyStr: string | undefined;
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const outerSignal = options?.signal;
    const controller = new AbortController();
    let timedOut = false;

    const onOuterAbort = () => controller.abort(outerSignal?.reason);
    if (outerSignal) {
      if (outerSignal.aborted) {
        controller.abort(outerSignal.reason);
      } else {
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    let res: Response;
    try {
      res = await this.fetchFn(this.buildUrl(pathname, options?.query), {
        method,
        headers,
        body: bodyStr,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut && !outerSignal?.aborted) {
        throw new Error(
          `Daemon request timed out after ${timeoutMs}ms: ${method} ${pathname}`,
        );
      }
      throw err;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (outerSignal) {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    }

    if (!res.ok) {
      throw await this.parseError(res);
    }
    return res;
  }

  private async parseError(res: Response): Promise<DaemonApiError> {
    const text = await res.text().catch(() => "");
    if (text) {
      try {
        const json: unknown = JSON.parse(text);
        const parsed = ApiErrorResponseSchema.safeParse(json);
        if (parsed.success) {
          return new DaemonApiError(
            res.status,
            parsed.data.error.code,
            parsed.data.error.message,
            parsed.data.error.details,
          );
        }
      } catch {
        // Fall through to raw text
      }
    }
    return new DaemonApiError(
      res.status,
      `HTTP_${res.status}`,
      text || res.statusText || `HTTP ${res.status}`,
    );
  }
}
