import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavisRuntime } from "@navis/core";
import type {
  DurableSessionEvent,
  PendingApproval,
  SessionDetailResponse,
  SSEEvent,
} from "@navis/shared";
import {
  checkRequestHost,
  checkRequestOrigin,
  constantTimeTokenEqual,
  extractBearerToken,
  formatHostForUrl,
  generateDaemonToken,
  isLoopbackHost,
  isValidBearerAuth,
  normalizeListenHost,
} from "../src/auth.js";
import { DaemonHttpError, decodePathSegment, validateSecretKey } from "../src/http-utils.js";
import { startDaemon } from "../src/index.js";
import {
  acquireDaemonStartupLock,
  DaemonAlreadyRunningError,
  getDaemonLockPath,
  parseDaemonCliArgs,
  removeDaemonInfoOwned,
  writeDaemonInfoAtomic,
} from "../src/lifecycle.js";
import type { DaemonRuntime } from "../src/runtime-interface.js";
import { createDaemonServer } from "../src/server.js";
import { parseAfterSeq } from "../src/sse.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "navis-daemon-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeStubRuntime(overrides: Partial<DaemonRuntime> = {}): DaemonRuntime {
  return {
    init: async () => {},
    shutdown: async () => {},
    getHealthStats: () => ({
      activeSessions: 0,
      mcpSummary: { total: 0, connected: 0, errored: 0 },
    }),
    listSessions: async () => [],
    createSession: async () => {
      throw new DaemonHttpError(501, "NOT_IMPLEMENTED", "stub");
    },
    getSessionDetail: async (id: string) => {
      throw new DaemonHttpError(404, "SESSION_NOT_FOUND", `Missing ${id}`);
    },
    patchSession: async () => {
      throw new DaemonHttpError(501, "NOT_IMPLEMENTED", "stub");
    },
    deleteSession: async () => {},
    postMessage: async () => ({ accepted: true, mode: "followup", turnId: "t1" }),
    cancelSession: async () => {},
    compactSession: async () => ({
      compacted: false,
      contextUsage: { usedTokens: 0, contextWindow: 128000, ratio: 0 },
    }),
    resolveApproval: async () => {},
    subscribeSession: () => () => {},
    listSkills: async () => [],
    getSkill: async () => null,
    toggleSkill: async () => null,
    listMCPServers: () => [],
    addMCPServer: async () => {
      throw new DaemonHttpError(501, "NOT_IMPLEMENTED", "stub");
    },
    patchMCPServer: async () => {
      throw new DaemonHttpError(501, "NOT_IMPLEMENTED", "stub");
    },
    deleteMCPServer: async () => {},
    reconnectMCPServer: async () => null,
    getConfigResponse: () => ({
      config: {
        providers: [],
        mcpServers: [],
        skillPaths: [],
        disabledSkills: [],
        defaultAutoApprove: false,
      },
      secrets: [],
    }),
    patchConfig: async () => {
      throw new DaemonHttpError(501, "NOT_IMPLEMENTED", "stub");
    },
    putSecret: async (key: string) => ({
      key,
      configured: true,
      last4: "1234",
    }),
    deleteSecret: async () => {},
    ...overrides,
  };
}

function sendRawHttpRequest(options: {
  host: string;
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: options.host,
        port: options.port,
        method: options.method ?? "GET",
        path: options.path ?? "/health",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("daemon auth, host, origin, and path security", () => {
  it("generates 32-byte random hex tokens and compares them in constant time", () => {
    const token1 = generateDaemonToken();
    const token2 = generateDaemonToken();
    expect(token1).toMatch(/^[0-9a-f]{64}$/);
    expect(token2).toMatch(/^[0-9a-f]{64}$/);
    expect(token1).not.toBe(token2);

    expect(constantTimeTokenEqual(token1, token1)).toBe(true);
    expect(constantTimeTokenEqual(token1, token2)).toBe(false);
    expect(constantTimeTokenEqual("short", token1)).toBe(false);

    expect(extractBearerToken(`Bearer ${token1}`)).toBe(token1);
    expect(extractBearerToken(`bearer ${token1}`)).toBe(token1);
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();

    expect(isValidBearerAuth(`Bearer ${token1}`, token1)).toBe(true);
    expect(isValidBearerAuth(`Bearer ${token2}`, token1)).toBe(false);
    expect(isValidBearerAuth(undefined, token1)).toBe(false);
  });

  it("allows absent or localhost origins and rejects non-localhost origins", () => {
    expect(checkRequestOrigin(undefined)).toEqual({ allowed: true });
    expect(checkRequestOrigin("http://127.0.0.1:4721")).toEqual({
      allowed: true,
      origin: "http://127.0.0.1:4721",
    });
    expect(checkRequestOrigin("http://localhost:5173")).toEqual({
      allowed: true,
      origin: "http://localhost:5173",
    });
    expect(checkRequestOrigin("http://[::1]:4721")).toEqual({
      allowed: true,
      origin: "http://[::1]:4721",
    });

    expect(checkRequestOrigin("https://evil.example")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://127.0.0.1.evil.example")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://localhost:3000/evil")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://localhost:3000/")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://localhost:3000?a=1")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://localhost:3000#frag")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://user@localhost:3000")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("http://user:pass@127.0.0.1:4721")).toEqual({
      allowed: false,
    });
    expect(checkRequestOrigin("null")).toEqual({ allowed: false });
    expect(checkRequestOrigin("file:///etc/passwd")).toEqual({ allowed: false });
    expect(checkRequestOrigin("not-a-url")).toEqual({ allowed: false });
  });

  it("restricts bind host strictly to loopback addresses and formats IPv6 cleanly", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.5")).toBe(false);

    expect(normalizeListenHost("[::1]")).toBe("::1");
    expect(normalizeListenHost("::1")).toBe("::1");
    expect(normalizeListenHost("127.0.0.1")).toBe("127.0.0.1");

    expect(formatHostForUrl("::1")).toBe("[::1]");
    expect(formatHostForUrl("[::1]")).toBe("[::1]");
    expect(formatHostForUrl("127.0.0.1")).toBe("127.0.0.1");
  });

  it("validates Host header against DNS rebinding", () => {
    expect(checkRequestHost("127.0.0.1:4721", 4721)).toBe(true);
    expect(checkRequestHost("localhost:4721", 4721)).toBe(true);
    expect(checkRequestHost("[::1]:4721", 4721)).toBe(true);
    // Portless Host is allowed when expectedPort is omitted or a default HTTP/HTTPS port
    expect(checkRequestHost("localhost")).toBe(true);
    expect(checkRequestHost("[::1]")).toBe(true);
    expect(checkRequestHost("127.0.0.1")).toBe(true);
    expect(checkRequestHost("localhost", 80)).toBe(true);
    expect(checkRequestHost("[::1]", 443)).toBe(true);

    // Portless Host MUST be rejected on non-80/non-443 ports
    expect(checkRequestHost("localhost", 4721)).toBe(false);
    expect(checkRequestHost("[::1]", 4721)).toBe(false);
    expect(checkRequestHost("127.0.0.1", 4721)).toBe(false);

    expect(checkRequestHost("attacker.example:4721", 4721)).toBe(false);
    expect(checkRequestHost("127.0.0.1.attacker.example:4721", 4721)).toBe(false);
    expect(checkRequestHost("127.0.0.1:9999", 4721)).toBe(false);
    expect(checkRequestHost("localhost:4721", 80)).toBe(false);
    expect(checkRequestHost("::1:4721", 4721)).toBe(false);
    expect(checkRequestHost("localhost:abc", 4721)).toBe(false);
    expect(checkRequestHost("", 4721)).toBe(false);
    expect(checkRequestHost(undefined, 4721)).toBe(false);
    expect(checkRequestHost(["localhost:4721"], 4721)).toBe(false);
  });

  it("validates decoded path segments and secret keys", () => {
    expect(decodePathSegment("sess_123")).toBe("sess_123");
    expect(decodePathSegment("repo-audit")).toBe("repo-audit");
    expect(validateSecretKey("DEEPSEEK_API_KEY")).toBe("DEEPSEEK_API_KEY");
    expect(validateSecretKey("my.secret-1")).toBe("my.secret-1");

    for (const bad of [
      "__proto__",
      "constructor",
      "prototype",
      "..%2Fsecret",
      "a%2Fb",
      "a%5Cb",
      "bad%00null",
      "%20%20",
      "%E0%A4%A",
    ]) {
      expect(() => decodePathSegment(bad)).toThrow(DaemonHttpError);
    }

    for (const badKey of ["__proto__", "constructor", "bad key", "123BAD", "a".repeat(130)]) {
      expect(() => validateSecretKey(badKey)).toThrow(DaemonHttpError);
    }
  });

  it("parses afterSeq with Last-Event-ID fallback and safe-integer bounds", () => {
    const makeReq = (lastEventId?: string) =>
      ({ headers: lastEventId !== undefined ? { "last-event-id": lastEventId } : {} }) as http.IncomingMessage;

    expect(
      parseAfterSeq(new URL("http://127.0.0.1:4721/sessions/s1/stream?afterSeq="), makeReq("42")),
    ).toBe(42);
    expect(
      parseAfterSeq(new URL("http://127.0.0.1:4721/sessions/s1/stream?afterSeq=7"), makeReq("42")),
    ).toBe(7);
    expect(
      parseAfterSeq(new URL("http://127.0.0.1:4721/sessions/s1/stream"), makeReq(undefined)),
    ).toBe(0);
    expect(() =>
      parseAfterSeq(new URL("http://127.0.0.1:4721/sessions/s1/stream?afterSeq=-1"), makeReq()),
    ).toThrow(DaemonHttpError);
    expect(() =>
      parseAfterSeq(
        new URL("http://127.0.0.1:4721/sessions/s1/stream?afterSeq=999999999999999999999"),
        makeReq(),
      ),
    ).toThrow(DaemonHttpError);
  });
});

describe("daemon lifecycle, lockfile, and CLI args", () => {
  it("writes daemon.json atomically with 0600 permissions, cleans up .tmp on error, and removes only if owned", async () => {
    const home = await makeTempDir();
    const token = generateDaemonToken();
    const info = {
      pid: process.pid,
      host: "127.0.0.1",
      port: 4721,
      token,
      startedAt: new Date().toISOString(),
      version: "0.1.0",
    };

    const filePath = await writeDaemonInfoAtomic(home, info);
    const stat = await fs.stat(filePath);
    expect(stat.mode & 0o777).toBe(0o600);

    const parsed = JSON.parse(await fs.readFile(filePath, "utf8"));
    expect(parsed).toEqual(info);

    // Must NOT remove if token does not match
    await removeDaemonInfoOwned(home, { pid: process.pid, token: "other" });
    await expect(fs.access(filePath)).resolves.toBeUndefined();

    // Removes cleanly when pid and token match
    await removeDaemonInfoOwned(home, { pid: process.pid, token });
    await expect(fs.access(filePath)).rejects.toThrow();

    // Verify failed atomic rename cleans up .tmp file
    await fs.mkdir(filePath, { recursive: true }); // Make daemon.json a directory so rename fails
    await expect(writeDaemonInfoAtomic(home, info)).rejects.toThrow();
    const entries = await fs.readdir(home);
    expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });

  it("recovers stale daemon.lock owned by a dead PID", async () => {
    const home = await makeTempDir();
    const lockPath = getDaemonLockPath(home);
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, token: "stale", createdAt: new Date(0).toISOString() }),
      "utf8",
    );

    const lock = await acquireDaemonStartupLock(home, { timeoutMs: 2000 });
    try {
      const content = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid: number };
      expect(content.pid).toBe(process.pid);
    } finally {
      await lock.release();
    }
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it("parses --port, --host, --navis-home strictly and expands ~/", () => {
    expect(
      parseDaemonCliArgs([
        "--port",
        "4722",
        "--host=127.0.0.1",
        "--navis-home",
        "/tmp/navis-test",
      ]),
    ).toEqual({
      port: 4722,
      host: "127.0.0.1",
      navisHome: path.resolve("/tmp/navis-test"),
    });
    expect(parseDaemonCliArgs(["--", "--port", "4722"])).toEqual({ port: 4722 });
    expect(parseDaemonCliArgs(["--navis-home=~/custom-navis"])).toEqual({
      navisHome: path.join(os.homedir(), "custom-navis"),
    });
    expect(parseDaemonCliArgs(["--help"])).toEqual({ help: true });
    expect(() => parseDaemonCliArgs(["--help=foo"])).toThrow();
    expect(() => parseDaemonCliArgs(["--port", "4721abc"])).toThrow();
    expect(() => parseDaemonCliArgs(["--port", "70000"])).toThrow();
    expect(() => parseDaemonCliArgs(["--unknown"])).toThrow();
  });

  it("rejects non-loopback host in createDaemonServer", () => {
    expect(() =>
      createDaemonServer({
        runtime: makeStubRuntime(),
        host: "0.0.0.0",
        writeDaemonFile: false,
      }),
    ).toThrow(DaemonHttpError);
  });

  it("binds an ephemeral port if another listener holds the requested fallback port", async () => {
    const blocker = http.createServer();
    const blockedPort = await new Promise<number>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        const addr = blocker.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("no addr"));
          return;
        }
        resolve(addr.port);
      });
    });

    try {
      const home = await makeTempDir();
      const daemon = createDaemonServer({
        runtime: makeStubRuntime(),
        navisHome: home,
        port: blockedPort,
        allowPortFallback: true,
      });

      const info = await daemon.start();
      try {
        expect(info.port).toBeGreaterThan(0);
        expect(info.port).not.toBe(blockedPort);
        expect(info.host).toBe("127.0.0.1");
        const res = await fetch(`${daemon.url}/health`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; port: number };
        expect(body.ok).toBe(true);
        expect(body.port).toBe(info.port);

        // Non-localhost origin rejected cleanly without wildcard CORS
        const evilRes = await fetch(`${daemon.url}/health`, {
          headers: { Origin: "https://evil.example" },
        });
        expect(evilRes.status).toBe(403);
        expect(evilRes.headers.get("access-control-allow-origin")).toBeNull();
      } finally {
        await daemon.close();
      }

      // allowPortFallback: false must throw EADDRINUSE instead of falling back
      const strictDaemon = createDaemonServer({
        runtime: makeStubRuntime(),
        navisHome: home,
        port: blockedPort,
        allowPortFallback: false,
      });
      await expect(strictDaemon.start()).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("prevents concurrent duplicate daemons in the same NAVIS_HOME via daemon.lock", async () => {
    const home = await makeTempDir();
    const d1 = createDaemonServer({
      runtime: makeStubRuntime(),
      navisHome: home,
      port: 0,
    });
    const d2 = createDaemonServer({
      runtime: makeStubRuntime(),
      navisHome: home,
      port: 0,
    });

    const results = await Promise.allSettled([d1.start(), d2.start()]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      DaemonAlreadyRunningError,
    );

    const winner = results[0]!.status === "fulfilled" ? d1 : d2;
    try {
      const persisted = JSON.parse(
        await fs.readFile(path.join(home, "daemon.json"), "utf8"),
      ) as { port: number; token: string };
      expect(persisted.port).toBe(winner.port);
      expect(persisted.token).toBe(winner.token);
    } finally {
      await d1.close();
      await d2.close();
    }
  });

  it("supports IPv6 loopback (--host ::1 and [::1]) end-to-end", async () => {
    for (const rawHost of ["::1", "[::1]"]) {
      const home = await makeTempDir();
      const daemon = createDaemonServer({
        runtime: makeStubRuntime(),
        navisHome: home,
        host: rawHost,
        port: 0,
      });

      const info = await daemon.start();
      try {
        expect(daemon.host).toBe("::1");
        expect(daemon.url).toBe(`http://[::1]:${info.port}`);
        expect(info.host).toBe("::1");

        const healthRes = await fetch(`${daemon.url}/health`);
        expect(healthRes.status).toBe(200);
        const health = (await healthRes.json()) as { ok: boolean; port: number };
        expect(health.ok).toBe(true);
        expect(health.port).toBe(info.port);

        const cfgRes = await fetch(`${daemon.url}/config`, {
          headers: { Authorization: `Bearer ${daemon.token}` },
        });
        expect(cfgRes.status).toBe(200);
      } finally {
        await daemon.close();
      }
    }
  });

  it("enforces Host header guard, 413 Connection: close, 405 Method Not Allowed, CORS on errors, and path validation", async () => {
    const home = await makeTempDir();
    const daemon = createDaemonServer({
      runtime: makeStubRuntime(),
      navisHome: home,
      port: 0,
    });
    await daemon.start();

    try {
      // DNS rebinding Host header rejected on /health and OPTIONS
      const reboundHealth = await sendRawHttpRequest({
        host: "127.0.0.1",
        port: daemon.port,
        path: "/health",
        headers: { Host: `attacker.example:${daemon.port}` },
      });
      expect(reboundHealth.statusCode).toBe(403);
      expect(JSON.parse(reboundHealth.body).error.code).toBe("FORBIDDEN_HOST");

      const reboundOptions = await sendRawHttpRequest({
        host: "127.0.0.1",
        port: daemon.port,
        method: "OPTIONS",
        path: "/health",
        headers: { Host: `attacker.example:${daemon.port}` },
      });
      expect(reboundOptions.statusCode).toBe(403);

      // Portless Host header rejected on non-80/non-443 daemon port
      const portlessHost = await sendRawHttpRequest({
        host: "127.0.0.1",
        port: daemon.port,
        path: "/health",
        headers: { Host: "localhost" },
      });
      expect(portlessHost.statusCode).toBe(403);
      expect(JSON.parse(portlessHost.body).error.code).toBe("FORBIDDEN_HOST");

      // Origin with path or userinfo rejected with 403 FORBIDDEN_ORIGIN
      const badPathOrigin = await fetch(`${daemon.url}/health`, {
        headers: { Origin: `http://localhost:${daemon.port}/evil` },
      });
      expect(badPathOrigin.status).toBe(403);
      expect(
        ((await badPathOrigin.json()) as { error: { code: string } }).error.code,
      ).toBe("FORBIDDEN_ORIGIN");

      const badUserinfoOrigin = await fetch(`${daemon.url}/health`, {
        headers: { Origin: `http://user@localhost:${daemon.port}` },
      });
      expect(badUserinfoOrigin.status).toBe(403);

      // Localhost Origin receives CORS headers even on 401/405/400 errors + WWW-Authenticate on 401
      const unauthCors = await fetch(`${daemon.url}/config`, {
        headers: { Origin: "http://localhost:5173" },
      });
      expect(unauthCors.status).toBe(401);
      expect(unauthCors.headers.get("access-control-allow-origin")).toBe(
        "http://localhost:5173",
      );
      expect(unauthCors.headers.get("www-authenticate")).toBe("Bearer");

      // Unsupported method on valid route returns 405 with Allow header
      const wrongMethod = await fetch(`${daemon.url}/secrets/MY_KEY`, {
        method: "GET",
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(wrongMethod.status).toBe(405);
      expect(wrongMethod.headers.get("allow")).toContain("PUT");

      // Secret key validation rejects prototype keys and whitespace
      const protoSecret = await fetch(`${daemon.url}/secrets/__proto__`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ value: "bad" }),
      });
      expect(protoSecret.status).toBe(400);

      // Encoded traversal rejected at HTTP boundary
      const badSeg = await fetch(`${daemon.url}/sessions/..%2Fescape`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(badSeg.status).toBe(400);
      expect(((await badSeg.json()) as { error: { code: string } }).error.code).toBe(
        "INVALID_PATH",
      );

      // Malformed JSON and empty body -> 400 INVALID_JSON
      const badJson = await fetch(`${daemon.url}/config`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          "Content-Type": "application/json",
        },
        body: "{bad json",
      });
      expect(badJson.status).toBe(400);
      expect(((await badJson.json()) as { error: { code: string } }).error.code).toBe(
        "INVALID_JSON",
      );

      // Oversized payload (>2MB) returns 413 PAYLOAD_TOO_LARGE with Connection: close
      const hugeRes = await sendRawHttpRequest({
        host: "127.0.0.1",
        port: daemon.port,
        method: "PATCH",
        path: "/config",
        headers: {
          Host: `127.0.0.1:${daemon.port}`,
          Authorization: `Bearer ${daemon.token}`,
          "Content-Type": "application/json",
          "Content-Length": String(3 * 1024 * 1024),
        },
        body: "{}",
      });
      expect(hugeRes.statusCode).toBe(413);
      expect(hugeRes.headers.connection).toBe("close");
      expect(JSON.parse(hugeRes.body).error.code).toBe("PAYLOAD_TOO_LARGE");
    } finally {
      await daemon.close();
    }
  });

  it("SSE reads snapshot once, drops stale pre-snapshot deltas, emits status+pendingApprovals, and closes streams on DELETE", async () => {
    const home = await makeTempDir();
    let getDetailCalls = 0;
    const listeners = new Set<(ev: SSEEvent) => void>();

    const ts = "2026-12-29T05:00:00.000Z";
    const snapshotEvents: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "turn.start",
        payload: { turnId: "t1" },
      },
      {
        seq: 2,
        ts,
        type: "assistant.message",
        payload: { text: "done", providerId: "p", model: "m" },
      },
      {
        seq: 3,
        ts,
        type: "turn.end",
        payload: { turnId: "t1", steps: 1 },
      },
    ];
    const pendingApproval: PendingApproval = {
      approvalId: "apr_resumed",
      callId: "c1",
      toolName: "write_file",
      args: { path: "a.txt", content: "hi" },
      riskTier: "write",
      nonBypassable: false,
    };

    const mockRuntime = makeStubRuntime({
      subscribeSession(_id, listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async getSessionDetail(id): Promise<SessionDetailResponse> {
        getDetailCalls += 1;
        // Simulate live events racing during snapshot fetch:
        // stale t1 delta + duplicate turn.end (seq 3), followed by fresh t2 delta + seq 4!
        for (const fn of listeners) {
          fn({ type: "text.delta", turnId: "t1", delta: "STALE_DELTA" });
          fn({ type: "session.event", event: snapshotEvents[2]! });
          fn({ type: "text.delta", turnId: "t2", delta: "FRESH_DELTA" });
          fn({
            type: "session.event",
            event: { seq: 4, ts, type: "turn.start", payload: { turnId: "t2" } },
          });
        }
        return {
          meta: {
            id,
            title: "Test",
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            createdAt: ts,
            updatedAt: ts,
          },
          status: "awaiting_approval",
          pendingApprovals: [pendingApproval],
          contextUsage: { usedTokens: 10, contextWindow: 1000, ratio: 0.01 },
          events: snapshotEvents,
        };
      },
      async deleteSession() {},
    });

    const daemon = createDaemonServer({
      runtime: mockRuntime,
      navisHome: home,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });
    await daemon.start();

    try {
      const res = await fetch(`${daemon.url}/sessions/sess_race/stream?afterSeq=1`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Accept: "text/event-stream",
        },
      });
      expect(res.status).toBe(200);
      expect(getDetailCalls).toBe(1); // Single getSessionDetail read (no double read!)

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const frames: SSEEvent[] = [];

      // Read frames until seq 4 arrives
      while (!frames.some((f) => f.type === "session.event" && f.event.seq === 4)) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
          if (dataLine) {
            frames.push(JSON.parse(dataLine.slice(5).trim()) as SSEEvent);
          }
        }
      }

      // Stale t1 delta MUST have been dropped!
      expect(
        frames.some((f) => f.type === "text.delta" && f.delta === "STALE_DELTA"),
      ).toBe(false);
      // Fresh t2 delta MUST be present after replay!
      expect(
        frames.some((f) => f.type === "text.delta" && f.delta === "FRESH_DELTA"),
      ).toBe(true);
      // Current session.status + pending approval MUST be emitted after replay!
      expect(frames).toContainEqual({
        type: "session.status",
        status: "awaiting_approval",
      });
      expect(frames).toContainEqual({
        type: "approval.required",
        approval: pendingApproval,
      });

      // DELETE /sessions/sess_race MUST immediately close the active SSE stream
      const delRes = await fetch(`${daemon.url}/sessions/sess_race`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(delRes.status).toBe(200);

      const nextRead = await Promise.race([
        reader.read(),
        new Promise<{ done: boolean }>((r) => setTimeout(() => r({ done: false }), 1500)),
      ]);
      expect(nextRead.done).toBe(true);
      expect(listeners.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it("closes idle keep-alive connections promptly and runs beforeCloseStreams before closing SSE", async () => {
    const home = await makeTempDir();
    const listeners = new Set<(ev: SSEEvent) => void>();
    const ts = "2026-12-29T05:00:00.000Z";
    const mockRuntime = makeStubRuntime({
      subscribeSession(_id, listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async getSessionDetail(id) {
        return {
          meta: {
            id,
            title: "T",
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            createdAt: ts,
            updatedAt: ts,
          },
          status: "running",
          pendingApprovals: [],
          contextUsage: { usedTokens: 1, contextWindow: 1000, ratio: 0.001 },
          events: [],
        };
      },
    });

    const daemon = createDaemonServer({
      runtime: mockRuntime,
      navisHome: home,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });
    await daemon.start();

    // Open an HTTP/1.1 keep-alive connection and an SSE stream
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      http
        .get(`${daemon.url}/health`, { agent }, (res) => {
          res.resume();
          res.on("end", resolve);
        })
        .on("error", reject);
    });

    const sseRes = await fetch(`${daemon.url}/sessions/s_shut/stream`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    const reader = sseRes.body!.getReader();
    // Wait for initial session.status frame so stream is fully attached
    await reader.read();

    const decoder = new TextDecoder();
    const tailPromise = (async () => {
      let text = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text;
    })();

    const closeStart = Date.now();
    await daemon.close({
      beforeCloseStreams: async () => {
        for (const fn of listeners) {
          fn({
            type: "session.event",
            event: {
              seq: 1,
              ts,
              type: "turn.cancelled",
              payload: { turnId: "t_shut", reason: "Daemon shutting down" },
            },
          });
        }
      },
    });
    const elapsedMs = Date.now() - closeStart;
    agent.destroy();

    // Must NOT hang on Node's 5s keepAliveTimeout
    expect(elapsedMs).toBeLessThan(1500);
    // Active SSE client MUST have received `turn.cancelled` before stream EOF
    const tail = await tailPromise;
    expect(tail).toContain("turn.cancelled");
    expect(tail).toContain("Daemon shutting down");
    // daemon.json cleaned up
    await expect(fs.access(path.join(home, "daemon.json"))).rejects.toThrow();
  });

  it("reclaims stale daemon.lock by staleMs even when pid is alive (PID reuse / EPERM) and avoids TOCTOU split-brain", async () => {
    const home = await makeTempDir();
    const lockPath = getDaemonLockPath(home);
    const oldDate = new Date(Date.now() - 60_000);

    // 1. Live PID (process.pid!) with stale createdAt + mtime MUST be reclaimed
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: "stale-live-pid-token",
        createdAt: oldDate.toISOString(),
      }),
      { mode: 0o600 },
    );
    await fs.utimes(lockPath, oldDate, oldDate);

    const reclaimed = await acquireDaemonStartupLock(home, {
      staleMs: 100,
      timeoutMs: 2_000,
    });
    try {
      const content = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
        token: string;
      };
      expect(content.token).not.toBe("stale-live-pid-token");
    } finally {
      await reclaimed.release();
    }

    // 2. Concurrent stale reclaimers MUST preserve mutual exclusion without deleting a live competitor's lock
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: 99999999,
        token: "dead-stale-token",
        createdAt: oldDate.toISOString(),
      }),
      { mode: 0o600 },
    );
    await fs.utimes(lockPath, oldDate, oldDate);

    let activeHolders = 0;
    let maxConcurrentHolders = 0;
    const compete = async () => {
      const lock = await acquireDaemonStartupLock(home, {
        staleMs: 5_000,
        timeoutMs: 5_000,
      });
      activeHolders += 1;
      maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
      const beforeStat = await fs.stat(lockPath);
      await new Promise((r) => setTimeout(r, 80));
      const afterStat = await fs.stat(lockPath);
      // Our live lock inode MUST NOT have been unlinked by a racing reclaimer
      expect(afterStat.ino).toBe(beforeStat.ino);
      activeHolders -= 1;
      await lock.release();
    };

    await Promise.all([compete(), compete(), compete()]);
    expect(maxConcurrentHolders).toBe(1);

    // No stale tombstone files left behind
    const entries = await fs.readdir(home);
    expect(entries.filter((e) => e.startsWith(".daemon.lock."))).toEqual([]);
  });

  it("startDaemon acquires daemon.lock and probes live daemon BEFORE calling runtime.init()", async () => {
    const home = await makeTempDir();
    const { daemon: firstDaemon, runtime: firstRuntime } = await startDaemon({
      navisHome: home,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });

    try {
      const contendingRuntime = new NavisRuntime({ navisHome: home });
      const initSpy = vi.spyOn(contendingRuntime, "init");

      await expect(
        startDaemon({
          navisHome: home,
          port: 0,
          runtime: contendingRuntime,
        }),
      ).rejects.toBeInstanceOf(DaemonAlreadyRunningError);

      // Contending daemon MUST fail fast before initializing MCP/runtime
      expect(initSpy).not.toHaveBeenCalled();
      // Lock MUST have been cleanly released in finally
      await expect(fs.access(getDaemonLockPath(home))).rejects.toThrow();
    } finally {
      await firstDaemon.close();
      await firstRuntime.shutdown();
    }
  });

  it("SSE drops stale pre-commit deltas after snapshot-committed assistant.message and allows next-step deltas after tool.result", async () => {
    const home = await makeTempDir();
    const listeners = new Set<(ev: SSEEvent) => void>();
    const ts = "2026-12-29T05:00:00.000Z";

    const snapshotEvents: DurableSessionEvent[] = [
      { seq: 1, ts, type: "turn.start", payload: { turnId: "t1" } },
      {
        seq: 2,
        ts,
        type: "user.message",
        payload: { text: "Check file", source: "user" },
      },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "Reading file...",
          toolCalls: [{ callId: "c1", toolName: "read_file", args: { path: "a.txt" } }],
          providerId: "p",
          model: "m",
        },
      },
    ];

    const mockRuntime = makeStubRuntime({
      subscribeSession(_id, listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async getSessionDetail(id): Promise<SessionDetailResponse> {
        // Simulate pre-commit deltas still buffered when assistant.message (seq 3) is already in snapshot
        // (even without turn.end and without seq 3 appearing in pendingLive!)
        for (const fn of listeners) {
          fn({ type: "text.delta", turnId: "t1", delta: "STALE_PRE_COMMIT" });
          fn({
            type: "session.event",
            event: {
              seq: 4,
              ts,
              type: "tool.call",
              payload: {
                callId: "c1",
                toolName: "read_file",
                args: { path: "a.txt" },
                source: "builtin",
                riskTier: "read",
              },
            },
          });
          fn({ type: "text.delta", turnId: "t1", delta: "STALE_DURING_TOOL" });
          fn({
            type: "session.event",
            event: {
              seq: 5,
              ts,
              type: "tool.result",
              payload: {
                callId: "c1",
                toolName: "read_file",
                ok: true,
                output: "hello",
                durationMs: 2,
              },
            },
          });
          fn({ type: "text.delta", turnId: "t1", delta: "FRESH_STEP2_DELTA" });
          fn({
            type: "session.event",
            event: { seq: 6, ts, type: "turn.end", payload: { turnId: "t1", steps: 2 } },
          });
        }
        return {
          meta: {
            id,
            title: "T",
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            createdAt: ts,
            updatedAt: ts,
          },
          status: "running",
          pendingApprovals: [],
          contextUsage: { usedTokens: 10, contextWindow: 1000, ratio: 0.01 },
          events: snapshotEvents,
        };
      },
    });

    const daemon = createDaemonServer({
      runtime: mockRuntime,
      navisHome: home,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });
    await daemon.start();

    try {
      const res = await fetch(`${daemon.url}/sessions/s_step/stream?afterSeq=0`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const frames: SSEEvent[] = [];

      while (!frames.some((f) => f.type === "session.event" && f.event.seq === 6)) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
          if (dataLine) frames.push(JSON.parse(dataLine.slice(5).trim()) as SSEEvent);
        }
      }
      await reader.cancel();

      const textDeltas = frames
        .filter((f): f is Extract<SSEEvent, { type: "text.delta" }> => f.type === "text.delta")
        .map((f) => f.delta);
      expect(textDeltas).not.toContain("STALE_PRE_COMMIT");
      expect(textDeltas).not.toContain("STALE_DURING_TOOL");
      expect(textDeltas).toEqual(["FRESH_STEP2_DELTA"]);
    } finally {
      await daemon.close();
    }
  });

  it("SSE suppresses zombie approval.required when turn terminates during snapshot window, clamps afterSeq > snapshotMaxSeq, and enforces pendingLive maxBufferedBytes", async () => {
    const home = await makeTempDir();
    const ts = "2026-12-29T05:00:00.000Z";

    // Part A: zombie approval suppressed on turn.cancelled during snapshot window
    const cancelListeners = new Set<(ev: SSEEvent) => void>();
    const pendingApproval: PendingApproval = {
      approvalId: "apr_zombie",
      callId: "c_z",
      toolName: "run_shell",
      args: { command: "rm -rf /tmp/x" },
      riskTier: "exec",
      nonBypassable: false,
    };

    const zombieRuntime = makeStubRuntime({
      subscribeSession(_id, listener) {
        cancelListeners.add(listener);
        return () => cancelListeners.delete(listener);
      },
      async getSessionDetail(id): Promise<SessionDetailResponse> {
        // Turn cancels during snapshot window (no tool.approval_resolved emitted)
        for (const fn of cancelListeners) {
          fn({
            type: "session.event",
            event: {
              seq: 3,
              ts,
              type: "turn.cancelled",
              payload: { turnId: "t_z", reason: "Cancelled by user" },
            },
          });
          fn({ type: "session.status", status: "idle" });
        }
        return {
          meta: {
            id,
            title: "Zombie Test",
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            createdAt: ts,
            updatedAt: ts,
          },
          status: "awaiting_approval",
          pendingApprovals: [pendingApproval],
          contextUsage: { usedTokens: 10, contextWindow: 1000, ratio: 0.01 },
          events: [
            { seq: 1, ts, type: "turn.start", payload: { turnId: "t_z" } },
            {
              seq: 2,
              ts,
              type: "tool.approval_requested",
              payload: {
                approvalId: "apr_zombie",
                callId: "c_z",
                toolName: "run_shell",
                args: { command: "rm -rf /tmp/x" },
                riskTier: "exec",
              },
            },
          ],
        };
      },
    });

    const dZombie = createDaemonServer({
      runtime: zombieRuntime,
      navisHome: home,
      writeDaemonFile: false,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });
    await dZombie.start();

    try {
      const res = await fetch(`${dZombie.url}/sessions/s_z/stream`, {
        headers: { Authorization: `Bearer ${dZombie.token}` },
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const frames: SSEEvent[] = [];
      while (!frames.some((f) => f.type === "session.status" && f.status === "idle")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
          if (dataLine) frames.push(JSON.parse(dataLine.slice(5).trim()) as SSEEvent);
        }
      }
      await reader.cancel();
      expect(frames.some((f) => f.type === "approval.required")).toBe(false);
      expect(
        frames.some((f) => f.type === "session.event" && f.event.type === "turn.cancelled"),
      ).toBe(true);
    } finally {
      await dZombie.close();
    }

    // Part B: afterSeq > snapshotMaxSeq clamps maxSentSeq to snapshotMaxSeq so live events still arrive
    const clampListeners = new Set<(ev: SSEEvent) => void>();
    const clampRuntime = makeStubRuntime({
      subscribeSession(_id, listener) {
        clampListeners.add(listener);
        return () => clampListeners.delete(listener);
      },
      async getSessionDetail(id): Promise<SessionDetailResponse> {
        return {
          meta: {
            id,
            title: "Clamp Test",
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            createdAt: ts,
            updatedAt: ts,
          },
          status: "idle",
          pendingApprovals: [],
          contextUsage: { usedTokens: 5, contextWindow: 1000, ratio: 0.005 },
          events: [
            { seq: 1, ts, type: "turn.start", payload: { turnId: "t1" } },
            { seq: 2, ts, type: "turn.end", payload: { turnId: "t1", steps: 1 } },
          ],
        };
      },
    });

    const dClamp = createDaemonServer({
      runtime: clampRuntime,
      navisHome: home,
      writeDaemonFile: false,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });
    await dClamp.start();

    try {
      const res = await fetch(`${dClamp.url}/sessions/s_clamp/stream?afterSeq=999`, {
        headers: { Authorization: `Bearer ${dClamp.token}` },
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const frames: SSEEvent[] = [];

      // Wait for initial session.status frame so stream is live
      while (!frames.some((f) => f.type === "session.status")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
          if (dataLine) frames.push(JSON.parse(dataLine.slice(5).trim()) as SSEEvent);
        }
      }

      // Emit seq 3 live — MUST NOT be swallowed despite afterSeq=999!
      for (const fn of clampListeners) {
        fn({
          type: "session.event",
          event: { seq: 3, ts, type: "turn.start", payload: { turnId: "t2" } },
        });
      }

      while (!frames.some((f) => f.type === "session.event" && f.event.seq === 3)) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
          if (dataLine) frames.push(JSON.parse(dataLine.slice(5).trim()) as SSEEvent);
        }
      }
      await reader.cancel();

      const seqs = frames
        .filter((f): f is Extract<SSEEvent, { type: "session.event" }> => f.type === "session.event")
        .map((f) => f.event.seq);
      expect(seqs).toEqual([3]);
    } finally {
      await dClamp.close();
    }

    // Part C: pendingLive exceeding sseMaxBufferedBytes during snapshot window drops slow client cleanly
    const overflowListeners = new Set<(ev: SSEEvent) => void>();
    const overflowRuntime = makeStubRuntime({
      subscribeSession(_id, listener) {
        overflowListeners.add(listener);
        return () => overflowListeners.delete(listener);
      },
      async getSessionDetail(id): Promise<SessionDetailResponse> {
        for (let i = 0; i < 16; i++) {
          for (const fn of overflowListeners) {
            fn({ type: "text.delta", turnId: "t_ov", delta: "X".repeat(128) });
          }
        }
        return {
          meta: {
            id,
            title: "Overflow",
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            createdAt: ts,
            updatedAt: ts,
          },
          status: "running",
          pendingApprovals: [],
          contextUsage: { usedTokens: 1, contextWindow: 1000, ratio: 0.001 },
          events: [],
        };
      },
    });

    const dOverflow = createDaemonServer({
      runtime: overflowRuntime,
      navisHome: home,
      writeDaemonFile: false,
      port: 0,
      keepAliveIntervalMs: 60_000,
      sseMaxBufferedBytes: 512,
    });
    await dOverflow.start();

    try {
      await expect(
        fetch(`${dOverflow.url}/sessions/s_ov/stream`, {
          headers: { Authorization: `Bearer ${dOverflow.token}` },
        }),
      ).rejects.toThrow();
      expect(overflowListeners.size).toBe(0);
    } finally {
      await dOverflow.close();
    }
  });

  it("DELETE /sessions/:id closes SSE streams for parent and all cascaded child deletedIds", async () => {
    const home = await makeTempDir();
    const ts = "2026-12-29T05:00:00.000Z";
    const listenersBySession = new Map<string, Set<(ev: SSEEvent) => void>>();

    const mockRuntime = makeStubRuntime({
      subscribeSession(id, listener) {
        let set = listenersBySession.get(id);
        if (!set) {
          set = new Set();
          listenersBySession.set(id, set);
        }
        set.add(listener);
        return () => {
          set!.delete(listener);
        };
      },
      async getSessionDetail(id): Promise<SessionDetailResponse> {
        return {
          meta: {
            id,
            title: id,
            workspacePath: "/tmp",
            providerId: "p",
            model: "m",
            autoApprove: false,
            parentSessionId: id === "parent_1" ? undefined : "parent_1",
            createdAt: ts,
            updatedAt: ts,
          },
          status: "idle",
          pendingApprovals: [],
          contextUsage: { usedTokens: 1, contextWindow: 1000, ratio: 0.001 },
          events: [],
        };
      },
      async deleteSession(id) {
        if (id === "parent_1") {
          return ["parent_1", "child_1", "child_2"];
        }
        return [id];
      },
    });

    const daemon = createDaemonServer({
      runtime: mockRuntime,
      navisHome: home,
      writeDaemonFile: false,
      port: 0,
      keepAliveIntervalMs: 60_000,
    });
    await daemon.start();

    try {
      const openAndAttach = async (sid: string) => {
        const res = await fetch(`${daemon.url}/sessions/${sid}/stream`, {
          headers: { Authorization: `Bearer ${daemon.token}` },
        });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        // Read initial session.status frame so stream is registered
        const first = await reader.read();
        expect(first.done).toBe(false);
        return reader;
      };

      const parentReader = await openAndAttach("parent_1");
      const child1Reader = await openAndAttach("child_1");
      const child2Reader = await openAndAttach("child_2");

      const delRes = await fetch(`${daemon.url}/sessions/parent_1`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(delRes.status).toBe(200);

      for (const reader of [parentReader, child1Reader, child2Reader]) {
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: boolean }>((r) =>
            setTimeout(() => r({ done: false }), 1500),
          ),
        ]);
        expect(next.done).toBe(true);
      }

      expect(listenersBySession.get("parent_1")?.size ?? 0).toBe(0);
      expect(listenersBySession.get("child_1")?.size ?? 0).toBe(0);
      expect(listenersBySession.get("child_2")?.size ?? 0).toBe(0);
    } finally {
      await daemon.close();
    }
  });
});
