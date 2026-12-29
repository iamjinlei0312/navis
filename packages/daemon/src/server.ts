import http from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import {
  CreateSessionRequestSchema,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  MCPServerConfigSchema,
  NAVIS_VERSION,
  PatchConfigRequestSchema,
  PatchMCPServerRequestSchema,
  PatchSessionRequestSchema,
  PatchSkillRequestSchema,
  PostMessageRequestSchema,
  PutSecretRequestSchema,
  ResolveApprovalRequestSchema,
  type DaemonInfo,
  type HealthResponse,
  type SessionDetailResponse,
  type SessionSummary,
} from "@navis/shared";
import {
  checkRequestHost,
  checkRequestOrigin,
  formatHostForUrl,
  generateDaemonToken,
  isLoopbackHost,
  isValidBearerAuth,
  normalizeListenHost,
} from "./auth.js";
import {
  DaemonHttpError,
  decodePathSegment,
  handleRouteError,
  readJsonBody,
  sendError,
  sendJson,
  validateSecretKey,
} from "./http-utils.js";
import {
  acquireDaemonStartupLock,
  DaemonAlreadyRunningError,
  probeLiveDaemonInfo,
  readDaemonInfoFile,
  removeDaemonInfoOwned,
  resolveNavisHome,
  type StartupLockHandle,
  writeDaemonInfoAtomic,
} from "./lifecycle.js";
import type { DaemonRuntime } from "./runtime-interface.js";
import { handleSessionStream } from "./sse.js";

export interface CreateDaemonServerOptions {
  runtime: DaemonRuntime;
  navisHome?: string;
  host?: string;
  port?: number;
  /**
   * When true, automatically falls back to ephemeral port `0` if the target port is in use (`EADDRINUSE`).
   * Defaults to `true` when `port` is omitted, and `false` when `port` is explicitly provided.
   */
  allowPortFallback?: boolean;
  /** Override Bearer token (useful in tests); defaults to random 32-byte hex. */
  token?: string;
  /** Whether to write/clean `$NAVIS_HOME/daemon.json` and enforce `$NAVIS_HOME/daemon.lock`. Defaults to `true`. */
  writeDaemonFile?: boolean;
  /** Periodic SSE `: keepalive\n\n` interval in ms. Defaults to 15000. */
  keepAliveIntervalMs?: number;
  /** Max buffered bytes on an SSE response before disconnecting slow clients. Defaults to 4MB. */
  sseMaxBufferedBytes?: number;
  /** Grace window in ms for active SSE streams and HTTP server to finish before closeAllConnections(). Defaults to 500. */
  closeGraceMs?: number;
}

const LoadSessionSkillRequestSchema = z
  .object({
    name: z.string().trim().min(1),
  })
  .strict();

export interface DaemonCloseOptions {
  /**
   * Hook executed after stopping new connections / closing idle keep-alive sockets
   * and BEFORE tearing down active SSE streams (e.g. `runtime.shutdown()`).
   */
  beforeCloseStreams?: () => Promise<void>;
}

export interface DaemonStartOptions {
  /**
   * Optional already-held exclusive startup lock acquired by the caller
   * (e.g. `startDaemon` holding `daemon.lock` across `runtime.init()`).
   */
  startupLock?: StartupLockHandle;
  /** Optional abort signal cancelling startup lock wait / live-daemon probe. */
  signal?: AbortSignal;
}

export interface DaemonServer {
  readonly server: http.Server;
  readonly host: string;
  readonly token: string;
  readonly navisHome: string;
  readonly port: number;
  readonly url: string;
  readonly info: DaemonInfo | null;
  readonly daemonFilePath: string | null;
  start(options?: DaemonStartOptions): Promise<DaemonInfo>;
  close(options?: DaemonCloseOptions): Promise<void>;
}

function isSessionDetail(
  value: SessionDetailResponse | SessionSummary,
): value is SessionDetailResponse {
  return "meta" in value && "events" in value;
}

function listenOnPort(
  server: http.Server,
  host: string,
  port: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Daemon server failed to obtain TCP address"));
        return;
      }
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function methodNotAllowed(
  res: http.ServerResponse,
  allowed: string[],
  corsHeaders?: Record<string, string>,
): void {
  sendError(
    res,
    405,
    "METHOD_NOT_ALLOWED",
    `Method not allowed. Allowed: ${allowed.join(", ")}`,
    undefined,
    { ...(corsHeaders ?? {}), Allow: allowed.join(", ") },
  );
}

export function createDaemonServer(
  options: CreateDaemonServerOptions,
): DaemonServer {
  const rawHost = options.host ?? DEFAULT_DAEMON_HOST;
  if (!isLoopbackHost(rawHost)) {
    throw new DaemonHttpError(
      400,
      "INVALID_HOST",
      `navisd must bind strictly to a loopback host (127.0.0.1 / localhost / ::1), got "${rawHost}"`,
    );
  }
  const listenHost = normalizeListenHost(rawHost);
  const urlHost = formatHostForUrl(listenHost);

  const requestedPort = options.port ?? DEFAULT_DAEMON_PORT;
  const allowPortFallback =
    options.allowPortFallback ?? options.port === undefined;
  const token = options.token ?? generateDaemonToken();
  const navisHome = resolveNavisHome(options.navisHome);
  const writeDaemonFile = options.writeDaemonFile ?? true;
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? 15_000;
  const sseMaxBufferedBytes = options.sseMaxBufferedBytes;
  const closeGraceMs = options.closeGraceMs ?? 500;
  const runtime = options.runtime;

  const activeStreams = new Map<string, Set<http.ServerResponse>>();
  const deletingSessions = new Set<string>();
  let boundPort = 0;
  let startedInfo: DaemonInfo | null = null;
  let daemonFilePath: string | null = null;
  let shuttingDown = false;
  let closed = false;

  const assertNotDeleting = (sessionId: string): void => {
    if (deletingSessions.has(sessionId)) {
      throw new DaemonHttpError(
        409,
        "SESSION_BUSY",
        `Session "${sessionId}" is being deleted`,
      );
    }
  };

  const closeSessionStreams = (
    sessionId: string,
    preHeaderError?: { statusCode: number; code: string; message: string },
  ): Promise<void>[] => {
    const streams = activeStreams.get(sessionId);
    if (!streams) return [];
    activeStreams.delete(sessionId);
    const pendingEnds: Promise<void>[] = [];
    for (const streamRes of streams) {
      try {
        if (streamRes.writableEnded || streamRes.destroyed) {
          continue;
        }
        const waitFinish = new Promise<void>((resolve) => {
          if (streamRes.writableFinished || streamRes.destroyed) {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            streamRes.off("finish", finish);
            streamRes.off("close", finish);
            streamRes.off("error", finish);
            resolve();
          };
          streamRes.once("finish", finish);
          streamRes.once("close", finish);
          streamRes.once("error", finish);
        });
        pendingEnds.push(waitFinish);
        if (!streamRes.headersSent && preHeaderError) {
          sendError(
            streamRes,
            preHeaderError.statusCode,
            preHeaderError.code,
            preHeaderError.message,
            undefined,
            { Connection: "close" },
          );
        } else {
          streamRes.end();
        }
      } catch {
        // Ignore stream teardown errors
      }
    }
    return pendingEnds;
  };

  const closeAllActiveStreams = (
    preHeaderError?: { statusCode: number; code: string; message: string },
  ): Promise<void>[] => {
    const pendingEnds: Promise<void>[] = [];
    for (const [sessionId] of Array.from(activeStreams.entries())) {
      pendingEnds.push(...closeSessionStreams(sessionId, preHeaderError));
    }
    activeStreams.clear();
    return pendingEnds;
  };

  const requestHandler = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();

    // 0. Reject new requests once shutdown has begun
    if (shuttingDown) {
      sendError(
        res,
        503,
        "SERVICE_UNAVAILABLE",
        "Daemon is shutting down",
        undefined,
        { Connection: "close" },
      );
      return;
    }

    // 1. Strict loopback Host header guard (mitigates DNS rebinding on all routes incl. /health & OPTIONS)
    if (!checkRequestHost(req.headers.host, boundPort || undefined)) {
      sendError(
        res,
        403,
        "FORBIDDEN_HOST",
        "Requests with non-loopback or mismatched Host header are forbidden",
      );
      return;
    }

    // 2. Strict localhost Origin guard (blocks cross-origin browser requests; never wildcard CORS)
    const originCheck = checkRequestOrigin(req.headers.origin);
    if (!originCheck.allowed) {
      sendError(
        res,
        403,
        "FORBIDDEN_ORIGIN",
        "Cross-origin requests from non-localhost origins are forbidden",
      );
      return;
    }

    const corsHeaders: Record<string, string> | undefined = originCheck.origin
      ? {
          "Access-Control-Allow-Origin": originCheck.origin,
          Vary: "Origin",
        }
      : undefined;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...(corsHeaders ?? {}),
        "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Last-Event-ID",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(
        req.url ?? "/",
        `http://${urlHost}:${boundPort || requestedPort}`,
      );
    } catch {
      sendError(
        res,
        400,
        "INVALID_URL",
        "Malformed request URL",
        undefined,
        corsHeaders,
      );
      return;
    }

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const isUnauthenticatedHealth = pathname === "/health";

    try {
      // 3. Unauthenticated health endpoint
      if (isUnauthenticatedHealth) {
        if (method !== "GET") {
          methodNotAllowed(res, ["GET", "OPTIONS"], corsHeaders);
          return;
        }
        const stats = await runtime.getHealthStats();
        const health: HealthResponse = {
          ok: true,
          version: NAVIS_VERSION,
          pid: process.pid,
          port: boundPort,
          activeSessions: stats.activeSessions,
          mcpSummary: stats.mcpSummary,
        };
        sendJson(res, 200, health, corsHeaders);
        return;
      }

      // 4. Bearer auth middleware for every route except GET /health
      if (!isValidBearerAuth(req.headers.authorization, token)) {
        sendError(
          res,
          401,
          "UNAUTHORIZED",
          "Missing or invalid Authorization Bearer token",
          undefined,
          { ...(corsHeaders ?? {}), "WWW-Authenticate": "Bearer" },
        );
        return;
      }

      const segments = pathname.split("/").filter(Boolean);

      // 5. Route dispatch matching Spec Section 7
      // --- /sessions ---
      if (segments[0] === "sessions") {
        if (segments.length === 1) {
          if (method === "GET") {
            const workspacePath =
              url.searchParams.get("workspacePath") ?? undefined;
            const sessions = await runtime.listSessions(
              workspacePath && workspacePath.length > 0
                ? workspacePath
                : undefined,
            );
            sendJson(res, 200, sessions, corsHeaders);
            return;
          }
          if (method === "POST") {
            const rawBody = await readJsonBody(req);
            const parsed = CreateSessionRequestSchema.parse(rawBody);
            const created = await runtime.createSession(parsed);
            const detail = isSessionDetail(created)
              ? created
              : await runtime.getSessionDetail(created.id);
            sendJson(res, 201, detail, corsHeaders);
            return;
          }
          methodNotAllowed(res, ["GET", "POST", "OPTIONS"], corsHeaders);
          return;
        }

        if (segments.length === 2) {
          const sessionId = decodePathSegment(segments[1]!);
          if (method === "GET") {
            const detail = await runtime.getSessionDetail(sessionId);
            sendJson(res, 200, detail, corsHeaders);
            return;
          }
          if (method === "PATCH") {
            assertNotDeleting(sessionId);
            const rawBody = await readJsonBody(req);
            if (
              rawBody &&
              typeof rawBody === "object" &&
              !Array.isArray(rawBody) &&
              "workspacePath" in rawBody
            ) {
              throw new DaemonHttpError(
                400,
                "IMMUTABLE_WORKSPACE_PATH",
                "Session workspacePath is immutable",
              );
            }
            const parsed = PatchSessionRequestSchema.parse(rawBody);
            assertNotDeleting(sessionId);
            const updated = await runtime.patchSession(sessionId, parsed);
            const detail = isSessionDetail(updated)
              ? updated
              : await runtime.getSessionDetail(updated.id);
            sendJson(res, 200, detail, corsHeaders);
            return;
          }
          if (method === "DELETE") {
            assertNotDeleting(sessionId);
            const idsToClose = new Set<string>([sessionId]);
            deletingSessions.add(sessionId);
            try {
              const deletedIds = await runtime.deleteSession(sessionId);
              if (Array.isArray(deletedIds)) {
                for (const deletedId of deletedIds) {
                  if (typeof deletedId === "string" && deletedId.length > 0) {
                    idsToClose.add(deletedId);
                    deletingSessions.add(deletedId);
                  }
                }
              }
              for (const idToClose of idsToClose) {
                closeSessionStreams(idToClose, {
                  statusCode: 404,
                  code: "SESSION_NOT_FOUND",
                  message: `Session "${idToClose}" was deleted`,
                });
              }
              sendJson(res, 200, { ok: true }, corsHeaders);
              return;
            } finally {
              for (const idToRelease of idsToClose) {
                deletingSessions.delete(idToRelease);
              }
            }
          }
          methodNotAllowed(
            res,
            ["GET", "PATCH", "DELETE", "OPTIONS"],
            corsHeaders,
          );
          return;
        }

        if (segments.length === 3) {
          const sessionId = decodePathSegment(segments[1]!);
          const action = segments[2]!;

          if (action === "messages") {
            if (method !== "POST") {
              methodNotAllowed(res, ["POST", "OPTIONS"], corsHeaders);
              return;
            }
            assertNotDeleting(sessionId);
            const rawBody = await readJsonBody(req);
            const parsed = PostMessageRequestSchema.parse(rawBody);
            assertNotDeleting(sessionId);
            const result = await runtime.postMessage(sessionId, parsed);
            sendJson(res, 200, result, corsHeaders);
            return;
          }
          if (action === "cancel") {
            if (method !== "POST") {
              methodNotAllowed(res, ["POST", "OPTIONS"], corsHeaders);
              return;
            }
            assertNotDeleting(sessionId);
            await runtime.cancelSession(sessionId);
            sendJson(res, 200, { ok: true }, corsHeaders);
            return;
          }
          if (action === "compact") {
            if (method !== "POST") {
              methodNotAllowed(res, ["POST", "OPTIONS"], corsHeaders);
              return;
            }
            assertNotDeleting(sessionId);
            const result = await runtime.compactSession(sessionId);
            sendJson(res, 200, result, corsHeaders);
            return;
          }
          if (action === "skills") {
            if (method !== "POST") {
              methodNotAllowed(res, ["POST", "OPTIONS"], corsHeaders);
              return;
            }
            assertNotDeleting(sessionId);
            const rawBody = await readJsonBody(req);
            const parsed = LoadSessionSkillRequestSchema.parse(rawBody);
            assertNotDeleting(sessionId);
            const loaded = await runtime.loadSkill(sessionId, parsed.name);
            sendJson(res, 200, loaded, corsHeaders);
            return;
          }
          if (action === "stream") {
            if (method !== "GET") {
              methodNotAllowed(res, ["GET", "OPTIONS"], corsHeaders);
              return;
            }
            assertNotDeleting(sessionId);
            await handleSessionStream(
              req,
              res,
              url,
              sessionId,
              runtime,
              {
                keepAliveIntervalMs,
                activeStreams,
                maxBufferedBytes: sseMaxBufferedBytes,
                isSessionDeleting: (id) => deletingSessions.has(id),
              },
              corsHeaders,
            );
            return;
          }
        }

        if (segments.length === 4 && segments[2] === "approvals") {
          const sessionId = decodePathSegment(segments[1]!);
          const approvalId = decodePathSegment(segments[3]!);
          if (method !== "POST") {
            methodNotAllowed(res, ["POST", "OPTIONS"], corsHeaders);
            return;
          }
          assertNotDeleting(sessionId);
          const rawBody = await readJsonBody(req);
          const parsed = ResolveApprovalRequestSchema.parse(rawBody);
          assertNotDeleting(sessionId);
          await runtime.resolveApproval(sessionId, approvalId, parsed);
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }
      }

      // --- /skills ---
      if (segments[0] === "skills") {
        if (segments.length === 1) {
          if (method !== "GET") {
            methodNotAllowed(res, ["GET", "OPTIONS"], corsHeaders);
            return;
          }
          const workspacePath =
            url.searchParams.get("workspacePath") ?? undefined;
          const skills = await runtime.listSkills(
            workspacePath && workspacePath.length > 0
              ? workspacePath
              : undefined,
          );
          sendJson(res, 200, skills, corsHeaders);
          return;
        }
        if (segments.length === 2) {
          const skillName = decodePathSegment(segments[1]!);
          if (method === "GET") {
            const workspacePath =
              url.searchParams.get("workspacePath") ?? undefined;
            const skill = await runtime.getSkill(
              skillName,
              workspacePath && workspacePath.length > 0
                ? workspacePath
                : undefined,
            );
            if (!skill) {
              throw new DaemonHttpError(
                404,
                "SKILL_NOT_FOUND",
                `Skill "${skillName}" not found`,
              );
            }
            sendJson(res, 200, skill, corsHeaders);
            return;
          }
          if (method === "PATCH") {
            const rawBody = await readJsonBody(req);
            const parsed = PatchSkillRequestSchema.parse(rawBody);
            const workspacePath =
              url.searchParams.get("workspacePath") ?? undefined;
            const updated = await runtime.toggleSkill(
              skillName,
              parsed.enabled,
              workspacePath && workspacePath.length > 0
                ? workspacePath
                : undefined,
            );
            if (!updated) {
              throw new DaemonHttpError(
                404,
                "SKILL_NOT_FOUND",
                `Skill "${skillName}" not found`,
              );
            }
            sendJson(res, 200, updated, corsHeaders);
            return;
          }
          methodNotAllowed(res, ["GET", "PATCH", "OPTIONS"], corsHeaders);
          return;
        }
      }

      // --- /mcp/servers ---
      if (segments[0] === "mcp" && segments[1] === "servers") {
        if (segments.length === 2) {
          if (method === "GET") {
            const servers = await runtime.listMCPServers();
            sendJson(res, 200, servers, corsHeaders);
            return;
          }
          if (method === "POST") {
            const rawBody = await readJsonBody(req);
            const parsed = MCPServerConfigSchema.parse(rawBody);
            const status = await runtime.addMCPServer(parsed);
            sendJson(res, 201, status, corsHeaders);
            return;
          }
          methodNotAllowed(res, ["GET", "POST", "OPTIONS"], corsHeaders);
          return;
        }

        if (segments.length === 3) {
          const serverId = decodePathSegment(segments[2]!);
          if (method === "PATCH") {
            const rawBody = await readJsonBody(req);
            const parsed = PatchMCPServerRequestSchema.parse(rawBody);
            const status = await runtime.patchMCPServer(serverId, parsed);
            sendJson(res, 200, status, corsHeaders);
            return;
          }
          if (method === "DELETE") {
            await runtime.deleteMCPServer(serverId);
            sendJson(res, 200, { ok: true }, corsHeaders);
            return;
          }
          methodNotAllowed(res, ["PATCH", "DELETE", "OPTIONS"], corsHeaders);
          return;
        }

        if (segments.length === 4 && segments[3] === "reconnect") {
          const serverId = decodePathSegment(segments[2]!);
          if (method !== "POST") {
            methodNotAllowed(res, ["POST", "OPTIONS"], corsHeaders);
            return;
          }
          const status = await runtime.reconnectMCPServer(serverId);
          if (!status) {
            throw new DaemonHttpError(
              404,
              "MCP_SERVER_NOT_FOUND",
              `MCP server "${serverId}" not found`,
            );
          }
          sendJson(res, 200, status, corsHeaders);
          return;
        }
      }

      // --- /config ---
      if (segments.length === 1 && segments[0] === "config") {
        if (method === "GET") {
          const cfg = await runtime.getConfigResponse();
          sendJson(res, 200, cfg, corsHeaders);
          return;
        }
        if (method === "PATCH") {
          const rawBody = await readJsonBody(req);
          const parsed = PatchConfigRequestSchema.parse(rawBody);
          const cfg = await runtime.patchConfig(parsed);
          sendJson(res, 200, cfg, corsHeaders);
          return;
        }
        methodNotAllowed(res, ["GET", "PATCH", "OPTIONS"], corsHeaders);
        return;
      }

      // --- /secrets/:key ---
      if (segments.length === 2 && segments[0] === "secrets") {
        const key = validateSecretKey(segments[1]!);
        if (method === "PUT") {
          const rawBody = await readJsonBody(req);
          const parsed = PutSecretRequestSchema.parse(rawBody);
          const status = await runtime.putSecret(key, parsed.value);
          sendJson(res, 200, status, corsHeaders);
          return;
        }
        if (method === "DELETE") {
          await runtime.deleteSecret(key);
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }
        methodNotAllowed(res, ["PUT", "DELETE", "OPTIONS"], corsHeaders);
        return;
      }

      sendError(
        res,
        404,
        "NOT_FOUND",
        `Route not found: ${method} ${pathname}`,
        undefined,
        corsHeaders,
      );
    } catch (err) {
      handleRouteError(res, err, corsHeaders, {
        sanitizeAll: isUnauthenticatedHealth,
      });
    }
  };

  const server = http.createServer((req, res) => {
    void requestHandler(req, res).catch((err) => {
      try {
        handleRouteError(res, err);
      } catch {
        if (!res.destroyed) {
          res.destroy();
        }
      }
    });
  });

  const bindAndPersist = async (): Promise<DaemonInfo> => {
    try {
      boundPort = await listenOnPort(server, listenHost, requestedPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" && allowPortFallback && requestedPort !== 0) {
        boundPort = await listenOnPort(server, listenHost, 0);
      } else {
        throw err;
      }
    }

    const info: DaemonInfo = {
      pid: process.pid,
      host: listenHost,
      port: boundPort,
      token,
      startedAt: new Date().toISOString(),
      version: NAVIS_VERSION,
    };

    if (writeDaemonFile) {
      try {
        daemonFilePath = await writeDaemonInfoAtomic(navisHome, info);
      } catch (err) {
        server.closeAllConnections?.();
        await closeHttpServer(server).catch(() => {});
        boundPort = 0;
        startedInfo = null;
        daemonFilePath = null;
        throw err;
      }
    }

    startedInfo = info;
    return info;
  };

  return {
    server,
    host: listenHost,
    token,
    navisHome,
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${urlHost}:${boundPort}`;
    },
    get info() {
      return startedInfo;
    },
    get daemonFilePath() {
      return daemonFilePath;
    },
    async start(startOptions?: DaemonStartOptions): Promise<DaemonInfo> {
      if (!writeDaemonFile) {
        return bindAndPersist();
      }

      const checkAndBind = async (): Promise<DaemonInfo> => {
        const existing = await readDaemonInfoFile(navisHome);
        if (existing) {
          const health = await probeLiveDaemonInfo(existing, 1200, {
            signal: startOptions?.signal,
          });
          if (health) {
            throw new DaemonAlreadyRunningError(existing, health);
          }
        }
        return await bindAndPersist();
      };

      if (startOptions?.startupLock) {
        return await checkAndBind();
      }

      const lock = await acquireDaemonStartupLock(navisHome, {
        signal: startOptions?.signal,
      });
      try {
        return await checkAndBind();
      } finally {
        await lock.release();
      }
    },
    async close(closeOptions?: DaemonCloseOptions): Promise<void> {
      if (closed) return;
      closed = true;
      shuttingDown = true;

      let closeError: unknown;

      // 1. Stop accepting new requests & immediately close idle keep-alive sockets
      const serverClosePromise = closeHttpServer(server);
      server.closeIdleConnections?.();

      // 2. Run optional runtime shutdown BEFORE tearing down active SSE streams
      // so connected clients observe `turn.cancelled` instead of premature EOF.
      if (closeOptions?.beforeCloseStreams) {
        try {
          await closeOptions.beforeCloseStreams();
        } catch (err) {
          closeError = err;
        }
      }

      // 3. Close active SSE streams cleanly and wait up to `closeGraceMs` for
      // final SSE frames (e.g. `turn.cancelled`) and HTTP close to flush before
      // falling back to `closeAllConnections()`.
      const streamFinishPromises = closeAllActiveStreams({
        statusCode: 503,
        code: "SERVICE_UNAVAILABLE",
        message: "Daemon is shutting down",
      });
      const streamsDrained = Promise.allSettled(streamFinishPromises);
      let serverClosed = false;
      const trackedServerClose = serverClosePromise.then(
        () => {
          serverClosed = true;
        },
        (err) => {
          serverClosed = true;
          throw err;
        },
      );

      let graceTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([streamsDrained, trackedServerClose]),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, closeGraceMs);
            graceTimer.unref?.();
          }),
        ]);
      } finally {
        if (graceTimer) {
          clearTimeout(graceTimer);
        }
      }

      if (!serverClosed) {
        server.closeAllConnections?.();
      }

      try {
        await trackedServerClose;
      } catch (err) {
        if (!closeError) closeError = err;
      }

      // 4. Always clean up owned daemon.json even if shutdown threw an error
      if (writeDaemonFile && startedInfo) {
        try {
          await removeDaemonInfoOwned(navisHome, {
            pid: startedInfo.pid,
            token: startedInfo.token,
          });
        } catch (err) {
          if (!closeError) closeError = err;
        }
      }

      if (closeError) {
        throw closeError;
      }
    },
  };
}
