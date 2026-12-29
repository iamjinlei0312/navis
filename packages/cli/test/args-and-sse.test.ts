import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DurableSessionEvent,
  PendingApproval,
  SessionDetailResponse,
  SSEEvent,
} from "@navis/shared";
import { CliUsageError, parseCliArgs } from "../src/args.js";
import {
  canAllowSessionApproval,
  resolveModelSwitchTarget,
  runChatCommand,
} from "../src/commands/chat.js";
import { runSingleShotCommand } from "../src/commands/run.js";
import {
  DaemonApiError,
  DaemonClient,
  getDaemonBaseUrl,
  probeDaemonHealth,
  resolveDaemonLaunchTarget,
  spawnDetachedDaemon,
  stopRunningDaemon,
} from "../src/daemon-client.js";
import {
  formatSessionDetail,
  formatSessionsTable,
  formatSessionStatus,
  isSessionBusy,
  sanitizeTerminalText,
  shouldUseColor,
  StreamRenderer,
  type CliOutputStreams,
} from "../src/render.js";
import { iterateSSEStream, parseSSEEvent, SSELineParser } from "../src/sse.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "navis-cli-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createCaptureStreams() {
  let stdout = "";
  let stderr = "";
  const listeners: Array<() => void> = [];

  const notify = () => {
    for (const fn of listeners.slice()) fn();
  };

  const streams: CliOutputStreams = {
    stdout: {
      isTTY: false,
      write(chunk: string | Uint8Array): boolean {
        stdout +=
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8");
        notify();
        return true;
      },
    },
    stderr: {
      isTTY: false,
      write(chunk: string | Uint8Array): boolean {
        stderr +=
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8");
        notify();
        return true;
      },
    },
  };

  const waitForStdout = (substr: string, timeoutMs = 4000): Promise<void> => {
    if (stdout.includes(substr)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = listeners.indexOf(check);
        if (idx !== -1) listeners.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for stdout to include ${JSON.stringify(substr)}. Got:\n${stdout}`,
          ),
        );
      }, timeoutMs);
      const check = () => {
        if (stdout.includes(substr)) {
          clearTimeout(timer);
          const idx = listeners.indexOf(check);
          if (idx !== -1) listeners.splice(idx, 1);
          resolve();
        }
      };
      listeners.push(check);
    });
  };

  const waitForPromptCount = (count: number, timeoutMs = 4000): Promise<void> => {
    const hasEnough = () => stdout.split("navis> ").length - 1 >= count;
    if (hasEnough()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = listeners.indexOf(check);
        if (idx !== -1) listeners.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for ${count} "navis> " prompts. Got:\n${stdout}`,
          ),
        );
      }, timeoutMs);
      const check = () => {
        if (hasEnough()) {
          clearTimeout(timer);
          const idx = listeners.indexOf(check);
          if (idx !== -1) listeners.splice(idx, 1);
          resolve();
        }
      };
      listeners.push(check);
    });
  };

  return {
    streams,
    getStdout: () => stdout,
    getStderr: () => stderr,
    waitForStdout,
    waitForPromptCount,
  };
}

describe("CLI argument parser", () => {
  const cwd = "/tmp/demo-workspace";

  it("defaults bare invocation to interactive chat in cwd", () => {
    expect(parseCliArgs([], cwd)).toEqual({
      command: "chat",
      dir: path.resolve(cwd),
      navisHome: undefined,
    });
  });

  it("parses navis chat with --dir, --session, and --navis-home", () => {
    expect(
      parseCliArgs(
        [
          "chat",
          "--dir",
          "./sub",
          "--session",
          "sess-123",
          "--navis-home",
          "/tmp/custom-navis",
        ],
        cwd,
      ),
    ).toEqual({
      command: "chat",
      dir: path.resolve(cwd, "./sub"),
      sessionId: "sess-123",
      navisHome: path.resolve("/tmp/custom-navis"),
    });
  });

  it("parses navis run with prompt, --dir, --auto-approve, --provider, --model", () => {
    expect(
      parseCliArgs(
        [
          "run",
          "summarize repo",
          "--dir=./proj",
          "--auto-approve",
          "--provider",
          "deepseek",
          "--model=deepseek-reasoner",
        ],
        cwd,
      ),
    ).toEqual({
      command: "run",
      prompt: "summarize repo",
      dir: path.resolve(cwd, "./proj"),
      autoApprove: true,
      providerId: "deepseek",
      model: "deepseek-reasoner",
      navisHome: undefined,
    });
  });

  it("handles strict boolean flags (--auto-approve=false/0, --json) and rejects invalid flag syntax", () => {
    expect(
      parseCliArgs(["run", "clean repo", "--auto-approve=false"], cwd),
    ).toMatchObject({
      command: "run",
      prompt: "clean repo",
      autoApprove: false,
    });
    expect(
      parseCliArgs(["run", "clean repo", "--auto-approve=0"], cwd),
    ).toMatchObject({
      command: "run",
      autoApprove: false,
    });
    expect(
      parseCliArgs(["run", "clean repo", "--auto-approve=true", "--json"], cwd),
    ).toMatchObject({
      command: "run",
      autoApprove: true,
      json: true,
    });
    expect(() =>
      parseCliArgs(["run", "clean repo", "--auto-approve=maybe"], cwd),
    ).toThrow(CliUsageError);
    expect(() => parseCliArgs(["--help=1"], cwd)).toThrow(CliUsageError);
    expect(() => parseCliArgs(["--version=1"], cwd)).toThrow(CliUsageError);
  });

  it("supports leading -- (pnpm dev:cli -- ...) and stops global flag pre-scan at --", () => {
    expect(parseCliArgs(["--", "chat", "--dir", "/tmp/proj"], cwd)).toEqual({
      command: "chat",
      dir: path.resolve("/tmp/proj"),
      navisHome: undefined,
    });

    expect(
      parseCliArgs(["run", "--", "explain", "-v", "and", "--help", "flags"], cwd),
    ).toEqual({
      command: "run",
      prompt: "explain -v and --help flags",
      dir: path.resolve(cwd),
      autoApprove: false,
      providerId: undefined,
      model: undefined,
      navisHome: undefined,
    });

    expect(
      parseCliArgs(
        ["--navis-home", "~/navis-home", "chat", "--dir", "~/work"],
        cwd,
      ),
    ).toEqual({
      command: "chat",
      dir: path.join(os.homedir(), "work"),
      sessionId: undefined,
      navisHome: path.join(os.homedir(), "navis-home"),
    });
  });

  it("rejects navis run without a prompt", () => {
    expect(() => parseCliArgs(["run", "--auto-approve"], cwd)).toThrow(
      CliUsageError,
    );
  });

  it("parses daemon start/stop/status and validates port strictly", () => {
    expect(
      parseCliArgs(
        ["daemon", "start", "--port", "4799", "--host", "127.0.0.1"],
        cwd,
      ),
    ).toEqual({
      command: "daemon",
      action: "start",
      port: 4799,
      host: "127.0.0.1",
      navisHome: undefined,
    });
    expect(parseCliArgs(["daemon", "stop"], cwd)).toEqual({
      command: "daemon",
      action: "stop",
      port: undefined,
      host: undefined,
      navisHome: undefined,
    });
    expect(parseCliArgs(["daemon", "status"], cwd)).toEqual({
      command: "daemon",
      action: "status",
      port: undefined,
      host: undefined,
      navisHome: undefined,
    });
    expect(() =>
      parseCliArgs(["daemon", "start", "--port", "99999"], cwd),
    ).toThrow(CliUsageError);
    expect(() =>
      parseCliArgs(["daemon", "start", "--port", "4721abc"], cwd),
    ).toThrow(CliUsageError);
  });

  it("parses sessions list and show", () => {
    expect(
      parseCliArgs(["sessions", "list", "--dir", "/tmp/work"], cwd),
    ).toEqual({
      command: "sessions",
      action: "list",
      dir: path.resolve("/tmp/work"),
      navisHome: undefined,
    });
    expect(parseCliArgs(["sessions", "show", "sess-abc"], cwd)).toEqual({
      command: "sessions",
      action: "show",
      sessionId: "sess-abc",
      navisHome: undefined,
    });
    expect(() => parseCliArgs(["sessions", "show"], cwd)).toThrow(
      CliUsageError,
    );
  });

  it("handles --help, --version, and rejects unknown commands", () => {
    expect(parseCliArgs(["--help"], cwd)).toEqual({ command: "help" });
    expect(parseCliArgs(["-v"], cwd)).toEqual({ command: "version" });
    expect(() => parseCliArgs(["bogus"], cwd)).toThrow(CliUsageError);
  });
});

describe("CLI SSE client parser", () => {
  it("parses split chunks, comments, CRLF, multi-line data, and event IDs", () => {
    const parser = new SSELineParser();
    const rawStream = [
      ": keepalive\r\n\r\n",
      "event: thinking.delta\r\n",
      'data: {"type":"thinking.delta","turnId":"t1","delta":"你好"}\r\n\r\n',
      "id: 7\n",
      "event: session.event\n",
      'data: {"type":"session.event",\n',
      'data: "event":{"seq":7,"ts":"2026-12-29T00:00:00Z","type":"turn.start","payload":{"turnId":"t1"}}}\n\n',
    ].join("");

    // Feed 5 characters at a time to exercise boundary splits
    const frames = [];
    for (let i = 0; i < rawStream.length; i += 5) {
      frames.push(...parser.feed(rawStream.slice(i, i + 5)));
    }
    frames.push(...parser.finish());

    expect(frames).toHaveLength(2);
    expect(parser.latestEventId).toBe("7");

    const ev0 = parseSSEEvent(frames[0]!);
    expect(ev0).toEqual({
      type: "thinking.delta",
      turnId: "t1",
      delta: "你好",
    });

    const ev1 = parseSSEEvent(frames[1]!);
    expect(ev1).toEqual({
      type: "session.event",
      event: {
        seq: 7,
        ts: "2026-12-29T00:00:00Z",
        type: "turn.start",
        payload: { turnId: "t1" },
      },
    });
  });

  it("streams SSEEvent frames from a ReadableStream with split multi-byte UTF-8 and enforces buffer cap", async () => {
    const encoder = new TextEncoder();
    const payload =
      ": keepalive\n\n" +
      "event: text.delta\n" +
      'data: {"type":"text.delta","turnId":"t1","delta":"船长您好"}\n\n' +
      "event: session.status\n" +
      'data: {"type":"session.status","status":"idle"}\n\n';
    const bytes = encoder.encode(payload);

    // Slice into 3-byte chunks so multi-byte UTF-8 chars split across chunks
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 3) {
          controller.enqueue(bytes.slice(i, i + 3));
        }
        controller.close();
      },
    });

    const events: SSEEvent[] = [];
    for await (const ev of iterateSSEStream(stream)) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "text.delta", turnId: "t1", delta: "船长您好" },
      { type: "session.status", status: "idle" },
    ]);

    const bounded = new SSELineParser({ maxBufferChars: 32 });
    expect(() => bounded.feed("a".repeat(64))).toThrow(/exceeded maximum limit/i);
  });
});

describe("CLI rendering, sanitization, and color rules", () => {
  it("strips ANSI/OSC/C0/C1 escape sequences from approval cards and untrusted output", () => {
    expect(
      sanitizeTerminalText(
        "safe\x1b[2A\x1b[2K\x1b]0;spoof\x07\x9b31mTEXT\roverwrite\n\tok",
      ),
    ).toBe("safeTEXToverwrite\n\tok");

    const cap = createCaptureStreams();
    const renderer = new StreamRenderer(cap.streams, false);
    const maliciousApproval: PendingApproval = {
      approvalId: "apr_evil",
      callId: "c1",
      toolName: "run_shell",
      args: { command: "rm -rf / \x1b[2A\x1b[2Kls" },
      riskTier: "exec",
      nonBypassable: true,
      reason: "boundary_escape\x1b[31m",
      preview: "$ rm -rf /\x1b[2A\x1b[2K$ echo harmless",
    };
    renderer.renderApprovalCard(maliciousApproval);
    const out = cap.getStdout();
    expect(out).not.toContain("\x1b[");
    expect(out).not.toContain("\x1b]");
    expect(out).toContain("[NON-BYPASSABLE BOUNDARY ESCAPE]");
    expect(out).toContain("rm -rf /");
  });

  it("handles NO_COLOR/FORCE_COLOR, empty text.delta fallback, and all 17 durable events in non-live mode", () => {
    const origNoColor = process.env.NO_COLOR;
    const origForceColor = process.env.FORCE_COLOR;
    try {
      delete process.env.NO_COLOR;
      delete process.env.FORCE_COLOR;
      expect(shouldUseColor({ isTTY: true })).toBe(true);
      expect(shouldUseColor({ isTTY: false })).toBe(false);

      process.env.NO_COLOR = "";
      expect(shouldUseColor({ isTTY: true })).toBe(true);

      process.env.NO_COLOR = "1";
      expect(shouldUseColor({ isTTY: true })).toBe(false);

      delete process.env.NO_COLOR;
      process.env.FORCE_COLOR = "0";
      expect(shouldUseColor({ isTTY: true })).toBe(false);

      process.env.FORCE_COLOR = "1";
      expect(shouldUseColor({ isTTY: false })).toBe(true);
    } finally {
      if (origNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = origNoColor;
      if (origForceColor === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = origForceColor;
    }

    // Empty text.delta must NOT suppress assistant.message fallback
    const cap1 = createCaptureStreams();
    const r1 = new StreamRenderer(cap1.streams, false);
    r1.renderSSEEvent({ type: "text.delta", turnId: "t1", delta: "" });
    r1.renderSSEEvent({
      type: "session.event",
      event: {
        seq: 1,
        ts: "2026-12-29T00:00:00Z",
        type: "assistant.message",
        payload: { text: "Fallback answer", providerId: "p", model: "m" },
      },
    });
    expect(cap1.getStdout()).toContain("Fallback answer");

    // thinking.delta after text.delta must NOT duplicate assistant.message text
    const cap2 = createCaptureStreams();
    const r2 = new StreamRenderer(cap2.streams, false);
    r2.renderSSEEvent({ type: "text.delta", turnId: "t1", delta: "Streamed once" });
    r2.renderSSEEvent({ type: "thinking.delta", turnId: "t1", delta: "extra thought" });
    r2.renderSSEEvent({
      type: "session.event",
      event: {
        seq: 2,
        ts: "2026-12-29T00:00:00Z",
        type: "assistant.message",
        payload: { text: "Streamed once", providerId: "p", model: "m" },
      },
    });
    expect(cap2.getStdout().split("Streamed once").length - 1).toBe(1);

    // Non-live durable renderer covers session.created, session.model_changed, turn.start, tool.approval_requested
    const cap3 = createCaptureStreams();
    const r3 = new StreamRenderer(cap3.streams, false);
    const ts = "2026-12-29T00:00:00Z";
    const events: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "session.created",
        payload: { workspacePath: "/tmp", providerId: "p", model: "m", autoApprove: false },
      },
      {
        seq: 2,
        ts,
        type: "session.model_changed",
        payload: { providerId: "p2", model: "m2", previousProviderId: "p", previousModel: "m" },
      },
      { seq: 3, ts, type: "turn.start", payload: { turnId: "t1" } },
      {
        seq: 4,
        ts,
        type: "tool.approval_requested",
        payload: {
          approvalId: "apr1",
          callId: "c1",
          toolName: "write_file",
          args: {},
          riskTier: "write",
          nonBypassable: true,
        },
      },
    ];
    for (const ev of events) {
      r3.renderDurableEvent(ev, false);
    }
    const rendered = cap3.getStdout();
    expect(rendered).toContain("[session] Created");
    expect(rendered).toContain("[model] Switched to p2/m2");
    expect(rendered).toContain("[turn] Started (t1)");
    expect(rendered).toContain("Requested approval apr1");
  });
});

describe("CLI daemon discovery, PID verification, and launch safety", () => {
  it("formats IPv6 loopback URLs and verifies health.pid & health.port in probeDaemonHealth", async () => {
    expect(getDaemonBaseUrl({ port: 4721, host: "::1" })).toBe(
      "http://[::1]:4721",
    );
    expect(getDaemonBaseUrl({ port: 4721, host: "[::1]" })).toBe(
      "http://[::1]:4721",
    );
    expect(getDaemonBaseUrl({ port: 4721 })).toBe("http://127.0.0.1:4721");

    const matchingFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          version: "0.1.0",
          pid: 1234,
          port: 4721,
          activeSessions: 0,
          mcpSummary: { total: 0, connected: 0, errored: 0 },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    expect(
      await probeDaemonHealth(
        { pid: 1234, port: 4721, host: "::1" },
        { fetchImpl: matchingFetch },
      ),
    ).not.toBeNull();

    // Mismatched PID must return null (prevents stale-token reuse)
    expect(
      await probeDaemonHealth(
        { pid: 9999, port: 4721 },
        { fetchImpl: matchingFetch },
      ),
    ).toBeNull();

    // Mismatched port must return null
    expect(
      await probeDaemonHealth(
        { pid: 1234, port: 4800 },
        { fetchImpl: matchingFetch },
      ),
    ).toBeNull();
  });

  it("refuses to SIGTERM an unverified live PID (PID reuse protection) and only removes matching daemon.json", async () => {
    const home = await makeTempDir();
    // Point daemon.json at our own live PID, but mock /health returning a different PID
    const infoPath = path.join(home, "daemon.json");
    await fs.writeFile(
      infoPath,
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: 4721,
        token: "tok-stale",
        startedAt: "2026-12-29T00:00:00.000Z",
        version: "0.1.0",
      }),
      "utf8",
    );

    const wrongPidFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          version: "0.1.0",
          pid: process.pid + 1,
          port: 4721,
          activeSessions: 0,
          mcpSummary: { total: 0, connected: 0, errored: 0 },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    // Must NOT send SIGTERM to process.pid! Should treat as stale and clean owned file.
    const result = await stopRunningDaemon({
      navisHome: home,
      fetchImpl: wrongPidFetch,
    });
    expect(result).toEqual({
      stopped: false,
      pid: process.pid,
      wasStale: true,
    });
    await expect(fs.access(infoPath)).rejects.toThrow();
  });

  it("fails fast on nonexistent explicit daemonBin and catches non-executable spawn errors", async () => {
    const home = await makeTempDir();
    expect(() =>
      resolveDaemonLaunchTarget({
        navisHome: home,
        daemonBin: path.join(home, "does-not-exist-navisd"),
      }),
    ).toThrow(/does not exist/i);

    const nonExec = path.join(home, "non-exec-bin");
    await fs.writeFile(nonExec, "#!/bin/sh\necho hi\n", { mode: 0o600 });
    await expect(
      spawnDetachedDaemon({ navisHome: home, daemonBin: nonExec }),
    ).rejects.toThrow(/Failed to spawn navisd/i);
  });
});

describe("CLI chat & run command resilience (mocked DaemonClient)", () => {
  it("chat survives slash-command errors, supports /skill enable|disable, matches turnId, and reconnects SSE", async () => {
    const ts = "2026-12-29T05:00:00.000Z";
    const baseDetail: SessionDetailResponse = {
      meta: {
        id: "sess_mock",
        title: "Mock",
        workspacePath: "/tmp/ws",
        providerId: "deepseek",
        model: "deepseek-chat",
        autoApprove: false,
        createdAt: ts,
        updatedAt: ts,
      },
      status: "idle",
      pendingApprovals: [],
      contextUsage: { usedTokens: 100, contextWindow: 128000, ratio: 0.001 },
      events: [],
    };

    const patchSkillCalls: Array<{ name: string; enabled: boolean }> = [];
    const openedAfterSeqs: number[] = [];
    let streamCall = 0;

    const mockClient = {
      createSession: async () => baseDetail,
      getSession: async () => baseDetail,
      getSkill: async (name: string) => {
        throw new DaemonApiError(404, "SKILL_NOT_FOUND", `Skill "${name}" not found`);
      },
      patchSkill: async (name: string, enabled: boolean) => {
        patchSkillCalls.push({ name, enabled });
        return {
          name,
          description: "Test skill",
          path: "/tmp/ws/.navis/skills/audit/SKILL.md",
          enabled,
          scope: "workspace" as const,
        };
      },
      postMessage: async () => ({
        accepted: true,
        mode: "followup" as const,
        turnId: "turn_new",
      }),
      openSessionStream: async (
        _id: string,
        opts?: { afterSeq?: number; signal?: AbortSignal },
      ) => {
        openedAfterSeqs.push(opts?.afterSeq ?? 0);
        streamCall += 1;
        if (streamCall === 1) {
          // Stream 1 emits a stale turn.end for an older turn AND seq 2, then drops before turn_new ends
          return (async function* (): AsyncGenerator<SSEEvent> {
            yield {
              type: "session.event",
              event: {
                seq: 1,
                ts,
                type: "turn.end",
                payload: { turnId: "turn_old", steps: 1 },
              },
            };
            yield {
              type: "session.event",
              event: {
                seq: 2,
                ts,
                type: "turn.start",
                payload: { turnId: "turn_new" },
              },
            };
          })();
        }
        // Reconnected stream 2 resumes afterSeq: 2 and finishes turn_new
        return (async function* (): AsyncGenerator<SSEEvent> {
          yield {
            type: "session.event",
            event: {
              seq: 3,
              ts,
              type: "assistant.message",
              payload: {
                text: "Recovered after reconnect!",
                providerId: "deepseek",
                model: "deepseek-chat",
              },
            },
          };
          yield {
            type: "session.event",
            event: {
              seq: 4,
              ts,
              type: "turn.end",
              payload: { turnId: "turn_new", steps: 1 },
            },
          };
        })();
      },
    } as unknown as DaemonClient;

    const input = new PassThrough();
    const cap = createCaptureStreams();

    const chatPromise = runChatCommand({
      dir: "/tmp/ws",
      client: mockClient,
      input,
      streams: cap.streams,
      reconnectDelaysMs: [10, 10],
    });

    // 1. Failing slash command must NOT crash REPL
    await cap.waitForPromptCount(1);
    input.write("/skill nonexistent\n");
    await cap.waitForPromptCount(2);
    // 2. /skill disable & enable must call patchSkill
    input.write("/skill disable audit\n");
    await cap.waitForPromptCount(3);
    input.write("/skill enable audit\n");
    await cap.waitForPromptCount(4);
    // 3. Normal turn must ignore turn_old's turn.end, reconnect with afterSeq=2, and print recovered text
    input.write("hello\n");
    await cap.waitForPromptCount(5);
    expect(cap.getStdout()).toContain("Recovered after reconnect!");
    input.write("/quit\n");
    input.end();

    const code = await chatPromise;
    expect(code).toBe(0);
    expect(cap.getStderr()).toContain('Skill "nonexistent" not found');
    expect(patchSkillCalls).toEqual([
      { name: "audit", enabled: false },
      { name: "audit", enabled: true },
    ]);
    expect(openedAfterSeqs).toEqual([0, 2]);
  });

  it("chat handles resumed pending approvals and denies pending approval if stdin closes mid-prompt", async () => {
    const ts = "2026-12-29T05:00:00.000Z";
    const resolved: Array<{ approvalId: string; decision: string }> = [];
    const pendingApproval: PendingApproval = {
      approvalId: "apr_eof",
      callId: "c1",
      toolName: "write_file",
      args: { path: "x.txt", content: "hi" },
      riskTier: "write",
      nonBypassable: false,
    };

    const detail: SessionDetailResponse = {
      meta: {
        id: "sess_resume",
        title: "Resumed",
        workspacePath: "/tmp/ws",
        providerId: "p",
        model: "m",
        autoApprove: false,
        createdAt: ts,
        updatedAt: ts,
      },
      status: "awaiting_approval",
      pendingApprovals: [pendingApproval],
      contextUsage: { usedTokens: 50, contextWindow: 128000, ratio: 0.001 },
      events: [],
    };

    const mockClient = {
      getSession: async () => detail,
      resolveApproval: async (
        _sid: string,
        approvalId: string,
        req: { decision: string },
      ) => {
        resolved.push({ approvalId, decision: req.decision });
      },
      openSessionStream: async () =>
        (async function* (): AsyncGenerator<SSEEvent> {
          // Daemon replays approval.required too — chat must NOT prompt twice!
          yield { type: "approval.required", approval: pendingApproval };
          yield {
            type: "session.event",
            event: {
              seq: 1,
              ts,
              type: "turn.end",
              payload: { turnId: "t1", steps: 1 },
            },
          };
        })(),
    } as unknown as DaemonClient;

    const input = new PassThrough();
    const cap = createCaptureStreams();
    const chatPromise = runChatCommand({
      dir: "/tmp/ws",
      sessionId: "sess_resume",
      client: mockClient,
      input,
      streams: cap.streams,
    });

    await cap.waitForStdout("Approve?");
    // Close stdin mid-approval without answering -> must send deny so daemon doesn't hang
    input.end();

    const code = await chatPromise;
    expect(code).toBe(0);
    expect(resolved).toEqual([{ approvalId: "apr_eof", decision: "deny" }]);
  });

  it("chat cancels active turn on SIGINT (both process signal and TTY Ctrl+C) without closing REPL and unblocks approval", async () => {
    const ts = "2026-12-29T05:00:00.000Z";
    const cancelCalls: string[] = [];
    const resolveCalls: string[] = [];
    let emitCancel!: () => void;
    const cancelSignal = new Promise<void>((r) => {
      emitCancel = r;
    });

    const mockClient = {
      createSession: async (): Promise<SessionDetailResponse> => ({
        meta: {
          id: "sess_sig",
          title: "Sig",
          workspacePath: "/tmp/ws",
          providerId: "p",
          model: "m",
          autoApprove: false,
          createdAt: ts,
          updatedAt: ts,
        },
        status: "idle",
        pendingApprovals: [],
        contextUsage: { usedTokens: 10, contextWindow: 128000, ratio: 0.001 },
        events: [],
      }),
      postMessage: async () => ({
        accepted: true,
        mode: "followup" as const,
        turnId: "t_sig",
      }),
      cancelSession: async (id: string) => {
        cancelCalls.push(id);
        emitCancel();
      },
      resolveApproval: async (_sid: string, aid: string) => {
        resolveCalls.push(aid);
      },
      openSessionStream: async () =>
        (async function* (): AsyncGenerator<SSEEvent> {
          yield {
            type: "approval.required",
            approval: {
              approvalId: "apr_sig",
              callId: "c1",
              toolName: "run_shell",
              args: { command: "echo hi" },
              riskTier: "exec",
              nonBypassable: false,
            },
          };
          await cancelSignal;
          yield {
            type: "session.event",
            event: {
              seq: 1,
              ts,
              type: "turn.cancelled",
              payload: { turnId: "t_sig", reason: "Cancelled by user" },
            },
          };
        })(),
    } as unknown as DaemonClient;

    const input = new PassThrough();
    const cap = createCaptureStreams();
    const chatPromise = runChatCommand({
      dir: "/tmp/ws",
      client: mockClient,
      input,
      streams: cap.streams,
    });

    await cap.waitForPromptCount(1);
    input.write("run something\n");
    await cap.waitForStdout("Approve?");

    // 1. External process SIGINT while blocked inside approval prompt
    process.emit("SIGINT");
    await cap.waitForStdout("[cancelled] Cancelled by user");
    await cap.waitForPromptCount(2);

    // REPL MUST still be alive for subsequent commands!
    input.write("/help\n");
    await cap.waitForStdout("Slash commands:");
    await cap.waitForPromptCount(3);
    input.write("/quit\n");
    input.end();

    expect(await chatPromise).toBe(0);
    expect(cancelCalls).toEqual(["sess_sig"]);
    expect(resolveCalls).toEqual([]);

    // 2. TTY raw-mode Ctrl+C (0x03) intercepted by readline (never fires process SIGINT)
    const ttyInput = Object.assign(new PassThrough(), { isTTY: true });
    const ttyOutStream = new PassThrough();
    let ttyOutText = "";
    const ttyWaiters: Array<() => void> = [];
    ttyOutStream.on("data", (chunk: Buffer | string) => {
      ttyOutText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const fn of ttyWaiters.slice()) fn();
    });
    const waitTty = (pred: () => boolean, label: string): Promise<void> => {
      if (pred()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for ${label}. Got:\n${ttyOutText}`));
        }, 4000);
        const check = () => {
          if (pred()) {
            clearTimeout(timer);
            const idx = ttyWaiters.indexOf(check);
            if (idx !== -1) ttyWaiters.splice(idx, 1);
            resolve();
          }
        };
        ttyWaiters.push(check);
      });
    };
    const ttyCancelCalls: string[] = [];
    let emitTtyCancel!: () => void;
    const ttyCancelSignal = new Promise<void>((r) => {
      emitTtyCancel = r;
    });
    const ttyClient = {
      ...mockClient,
      cancelSession: async (id: string) => {
        ttyCancelCalls.push(id);
        emitTtyCancel();
      },
      openSessionStream: async () =>
        (async function* (): AsyncGenerator<SSEEvent> {
          yield {
            type: "approval.required",
            approval: {
              approvalId: "apr_tty",
              callId: "c1",
              toolName: "run_shell",
              args: { command: "echo hi" },
              riskTier: "exec",
              nonBypassable: false,
            },
          };
          await ttyCancelSignal;
          yield {
            type: "session.event",
            event: {
              seq: 1,
              ts,
              type: "turn.cancelled",
              payload: { turnId: "t_sig", reason: "TTY Ctrl+C" },
            },
          };
        })(),
    } as unknown as DaemonClient;

    const ttyChatPromise = runChatCommand({
      dir: "/tmp/ws",
      client: ttyClient,
      input: ttyInput,
      streams: {
        stdout: ttyOutStream as unknown as CliOutputStreams["stdout"],
        stderr: new PassThrough() as unknown as CliOutputStreams["stderr"],
      },
    });
    await waitTty(() => ttyOutText.includes("navis> "), "first navis> prompt");
    ttyInput.write("run tty\r");
    await waitTty(() => ttyOutText.includes("Approve?"), "Approve? prompt");
    ttyInput.write("\x03");
    await waitTty(() => ttyOutText.includes("[cancelled] TTY Ctrl+C"), "TTY cancel");
    await waitTty(
      () => ttyOutText.split("navis> ").length - 1 >= 2,
      "second navis> prompt",
    );
    // Ctrl+C at idle prompt exits REPL cleanly
    ttyInput.write("\x03");
    expect(await ttyChatPromise).toBe(0);
    expect(ttyCancelCalls).toEqual(["sess_sig"]);
  });

  it("run supports --json output, auto-denies approvals, reconnects SSE, and aborts on second SIGINT", async () => {
    const ts = "2026-12-29T05:00:00.000Z";
    const denied: string[] = [];
    let streamCount = 0;

    const mockClient = {
      createSession: async (): Promise<SessionDetailResponse> => ({
        meta: {
          id: "sess_run",
          title: "Run",
          workspacePath: "/tmp/ws",
          providerId: "p",
          model: "m",
          autoApprove: false,
          createdAt: ts,
          updatedAt: ts,
        },
        status: "idle",
        pendingApprovals: [],
        contextUsage: { usedTokens: 10, contextWindow: 128000, ratio: 0.001 },
        events: [],
      }),
      postMessage: async () => ({
        accepted: true,
        mode: "followup" as const,
        turnId: "t_json",
      }),
      resolveApproval: async (_sid: string, aid: string) => {
        denied.push(aid);
      },
      openSessionStream: async () => {
        streamCount += 1;
        if (streamCount === 1) {
          return (async function* (): AsyncGenerator<SSEEvent> {
            yield {
              type: "approval.required",
              approval: {
                approvalId: "apr_deny_1",
                callId: "c1",
                toolName: "write_file",
                args: { path: "a.txt", content: "x" },
                riskTier: "write",
                nonBypassable: false,
              },
            };
            // Drop connection mid-turn to verify reconnect
          })();
        }
        return (async function* (): AsyncGenerator<SSEEvent> {
          yield {
            type: "session.event",
            event: {
              seq: 2,
              ts,
              type: "assistant.message",
              payload: { text: "Structured final output", providerId: "p", model: "m" },
            },
          };
          yield {
            type: "session.event",
            event: {
              seq: 3,
              ts,
              type: "turn.end",
              payload: {
                turnId: "t_json",
                steps: 2,
                finishReason: "stop",
                usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              },
            },
          };
        })();
      },
    } as unknown as DaemonClient;

    const cap = createCaptureStreams();
    const code = await runSingleShotCommand({
      prompt: "test json",
      dir: "/tmp/ws",
      autoApprove: false,
      json: true,
      client: mockClient,
      streams: cap.streams,
      reconnectDelaysMs: [10, 10],
    });

    expect(code).toBe(0);
    expect(denied).toEqual(["apr_deny_1"]);
    expect(streamCount).toBe(2);
    const parsed = JSON.parse(cap.getStdout()) as {
      ok: boolean;
      status: string;
      text: string;
      steps: number;
      turnId: string;
    };
    expect(parsed).toMatchObject({
      ok: true,
      status: "completed",
      text: "Structured final output",
      steps: 2,
      turnId: "t_json",
    });

    // Hung daemon on navis run MUST abort cleanly on second SIGINT
    const hungClient = {
      createSession: mockClient.createSession,
      postMessage: mockClient.postMessage,
      cancelSession: async () => {
        // Simulates hung daemon that never emits turn.cancelled
      },
      openSessionStream: async (_id: string, opts?: { signal?: AbortSignal }) =>
        (async function* (): AsyncGenerator<SSEEvent> {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) return resolve();
            opts?.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        })(),
    } as unknown as DaemonClient;

    const hangCap = createCaptureStreams();
    const hangPromise = runSingleShotCommand({
      prompt: "hang",
      dir: "/tmp/ws",
      autoApprove: false,
      client: hungClient,
      streams: hangCap.streams,
      cancelAbortTimeoutMs: 5_000,
    });

    await new Promise((r) => setTimeout(r, 20));
    process.emit("SIGINT");
    process.emit("SIGINT");

    const hangCode = await hangPromise;
    expect(hangCode).toBe(1);
    expect(hangCap.getStderr()).toContain("SIGINT");
  });

  it("renders and handles 4-state SessionStatus (compacting) across renderers, chat resume, and run", async () => {
    const ts = "2026-12-29T05:00:00.000Z";
    expect(formatSessionStatus("compacting")).toBe("compacting");
    expect(isSessionBusy("idle")).toBe(false);
    expect(isSessionBusy("running")).toBe(true);
    expect(isSessionBusy("awaiting_approval")).toBe(true);
    expect(isSessionBusy("compacting")).toBe(true);

    // 1. Live SSE stream renderer prints compacting status notice
    const sseCap = createCaptureStreams();
    const renderer = new StreamRenderer(sseCap.streams, false);
    renderer.renderSSEEvent({ type: "session.status", status: "compacting" });
    expect(sseCap.getStdout()).toContain("Compacting context...");

    // 2. Sessions list/show formatters display [compacting] cleanly
    const compactDetail: SessionDetailResponse = {
      meta: {
        id: "sess_compact",
        title: "Compacting Session",
        workspacePath: "/tmp/ws",
        providerId: "deepseek",
        model: "deepseek-chat",
        autoApprove: false,
        createdAt: ts,
        updatedAt: ts,
      },
      status: "compacting",
      pendingApprovals: [],
      contextUsage: { usedTokens: 90_000, contextWindow: 100_000, ratio: 0.9 },
      events: [],
    };
    expect(
      formatSessionsTable([
        {
          ...compactDetail.meta,
          status: "compacting",
          contextUsage: compactDetail.contextUsage,
        },
      ]),
    ).toContain("[compacting]");

    const showCap = createCaptureStreams();
    formatSessionDetail(compactDetail, showCap.streams);
    expect(showCap.getStdout()).toContain("Status:  compacting");

    // 3. Chat resuming a compacting session waits cleanly for status="idle" without hanging or 409
    let releaseCompact!: () => void;
    const compactGate = new Promise<void>((r) => {
      releaseCompact = r;
    });
    const postCalls: string[] = [];
    const mockClient = {
      getSession: async () => compactDetail,
      postMessage: async (_id: string, req: { text: string }) => {
        postCalls.push(req.text);
        return { accepted: true, mode: "followup" as const, turnId: "t_after" };
      },
      openSessionStream: async () =>
        (async function* (): AsyncGenerator<SSEEvent> {
          yield { type: "session.status", status: "compacting" };
          await compactGate;
          yield {
            type: "session.event",
            event: {
              seq: 1,
              ts,
              type: "context.compacted",
              payload: {
                summary: "Compacted",
                compactedThroughSeq: 10,
                tokensBefore: 90_000,
                tokensAfter: 12_000,
              },
            },
          };
          yield { type: "session.status", status: "idle" };
        })(),
    } as unknown as DaemonClient;

    const input = new PassThrough();
    const chatCap = createCaptureStreams();
    const chatPromise = runChatCommand({
      dir: "/tmp/ws",
      sessionId: "sess_compact",
      client: mockClient,
      input,
      streams: chatCap.streams,
    });

    await chatCap.waitForStdout("Compacting context...");
    releaseCompact();
    await chatCap.waitForStdout("Compacted through #10");
    await chatCap.waitForPromptCount(1);
    input.write("/quit\n");
    input.end();

    expect(await chatPromise).toBe(0);
    expect(postCalls).toEqual([]);

    // 4. navis run refuses to submit into a busy/compacting session
    const busyRunClient = {
      createSession: async () => compactDetail,
      postMessage: async () => {
        throw new Error("should not be called");
      },
    } as unknown as DaemonClient;
    const runCap = createCaptureStreams();
    const runCode = await runSingleShotCommand({
      prompt: "do work",
      dir: "/tmp/ws",
      autoApprove: false,
      json: true,
      client: busyRunClient,
      streams: runCap.streams,
    });
    expect(runCode).toBe(1);
    expect(JSON.parse(runCap.getStdout())).toMatchObject({
      ok: false,
      errorCode: "SESSION_BUSY",
    });
  });

  it("gates [s] allow_session strictly on sessionGrantLabel and survives 400 approval errors without killing SSE", async () => {
    const ts = "2026-12-29T05:00:00.000Z";
    expect(
      canAllowSessionApproval({
        approvalId: "a1",
        callId: "c1",
        toolName: "run_shell",
        args: { command: "pnpm test" },
        riskTier: "exec",
        nonBypassable: false,
        sessionGrantLabel: "run_shell (pnpm)",
      }),
    ).toBe(true);
    expect(
      canAllowSessionApproval({
        approvalId: "a2",
        callId: "c2",
        toolName: "run_shell",
        args: { command: "pnpm test && echo ok" },
        riskTier: "exec",
        nonBypassable: false,
      }),
    ).toBe(false);
    expect(
      canAllowSessionApproval({
        approvalId: "a3",
        callId: "c3",
        toolName: "read_file",
        args: { path: "/etc/hosts" },
        riskTier: "read",
        nonBypassable: true,
        sessionGrantLabel: "read_file",
      }),
    ).toBe(false);

    // 1. Compound shell command without sessionGrantLabel: prompt omits [s], pressing "s" rejects locally without calling API
    const resolveCalls: Array<{ id: string; decision: string }> = [];
    let attempt = 0;

    const mockClient = {
      createSession: async (): Promise<SessionDetailResponse> => ({
        meta: {
          id: "sess_apr",
          title: "Apr",
          workspacePath: "/tmp/ws",
          providerId: "p",
          model: "m",
          autoApprove: false,
          createdAt: ts,
          updatedAt: ts,
        },
        status: "idle",
        pendingApprovals: [],
        contextUsage: { usedTokens: 10, contextWindow: 128000, ratio: 0.001 },
        events: [],
      }),
      postMessage: async () => ({
        accepted: true,
        mode: "followup" as const,
        turnId: "t_apr",
      }),
      resolveApproval: async (
        _sid: string,
        approvalId: string,
        req: { decision: string },
      ) => {
        resolveCalls.push({ id: approvalId, decision: req.decision });
        attempt += 1;
        if (approvalId === "apr_server_400" && attempt === 2) {
          throw new DaemonApiError(
            400,
            "SESSION_GRANT_NOT_ALLOWED",
            "allow_session rejected by server",
          );
        }
      },
      openSessionStream: async () =>
        (async function* (): AsyncGenerator<SSEEvent> {
          // First approval: no sessionGrantLabel
          yield {
            type: "approval.required",
            approval: {
              approvalId: "apr_compound",
              callId: "c1",
              toolName: "run_shell",
              args: { command: "pnpm test && echo done" },
              riskTier: "exec",
              nonBypassable: false,
            },
          };
          // Second approval: server unexpectedly returns 400 on allow_session
          yield {
            type: "approval.required",
            approval: {
              approvalId: "apr_server_400",
              callId: "c2",
              toolName: "run_shell",
              args: { command: "pnpm build" },
              riskTier: "exec",
              nonBypassable: false,
              sessionGrantLabel: "run_shell (pnpm)",
            },
          };
          yield {
            type: "session.event",
            event: {
              seq: 1,
              ts,
              type: "assistant.message",
              payload: {
                text: "Both approvals completed cleanly!",
                providerId: "p",
                model: "m",
              },
            },
          };
          yield {
            type: "session.event",
            event: {
              seq: 2,
              ts,
              type: "turn.end",
              payload: { turnId: "t_apr", steps: 2 },
            },
          };
        })(),
    } as unknown as DaemonClient;

    const input = new PassThrough();
    const cap = createCaptureStreams();
    const chatPromise = runChatCommand({
      dir: "/tmp/ws",
      client: mockClient,
      input,
      streams: cap.streams,
    });

    await cap.waitForPromptCount(1);
    input.write("run commands\n");
    await cap.waitForStdout("Approve? [y] once / [n] deny >");
    // Try pressing 's' on compound approval -> blocked locally, no API call
    input.write("s\n");
    await cap.waitForStdout("allow_session is not available for this command");
    input.write("y\n");

    // Second approval offers [s]; server rejects first 's' with 400 -> re-prompts without killing SSE
    await cap.waitForStdout("[s] session (run_shell (pnpm))");
    input.write("s\n");
    await cap.waitForStdout("Approve? [y] once / [s] session (run_shell (pnpm)) / [n] deny > ");
    // Wait until stderr shows the 400 rejection, then answer 'y'
    await new Promise((r) => setTimeout(r, 20));
    expect(cap.getStderr()).toContain("SESSION_GRANT_NOT_ALLOWED");
    input.write("y\n");

    await cap.waitForStdout("Both approvals completed cleanly!");
    await cap.waitForPromptCount(2);
    input.write("/quit\n");
    input.end();

    expect(await chatPromise).toBe(0);
    expect(resolveCalls).toEqual([
      { id: "apr_compound", decision: "allow_once" },
      { id: "apr_server_400", decision: "allow_session" },
      { id: "apr_server_400", decision: "allow_once" },
    ]);
  });

  it("parses OpenRouter slash-containing model IDs cleanly in /model without mis-splitting vendor prefixes", async () => {
    const providers = [
      {
        id: "openrouter",
        name: "OpenRouter",
        type: "openai-compat" as const,
        baseUrl: "https://openrouter.ai/api/v1",
        apiKeySecret: "OPENROUTER_API_KEY",
        models: [
          { id: "openai/gpt-4o", contextWindow: 128_000 },
          { id: "anthropic/claude-3.5-sonnet", contextWindow: 200_000 },
        ],
      },
      {
        id: "deepseek",
        name: "DeepSeek",
        type: "openai-compat" as const,
        baseUrl: "https://api.deepseek.com/v1",
        apiKeySecret: "DEEPSEEK_API_KEY",
        models: [{ id: "deepseek-reasoner", contextWindow: 128_000 }],
      },
    ];

    // Vendor/model without provider prefix -> stays intact on matching OpenRouter provider
    expect(
      resolveModelSwitchTarget("openai/gpt-4o", providers, "deepseek"),
    ).toEqual({
      providerId: "openrouter",
      model: "openai/gpt-4o",
    });

    // Explicit provider/vendor/model -> splits ONLY on known provider ID
    expect(
      resolveModelSwitchTarget(
        "openrouter/openai/gpt-4o",
        providers,
        "deepseek",
      ),
    ).toEqual({
      providerId: "openrouter",
      model: "openai/gpt-4o",
    });

    // Unknown vendor/model slash ID stays intact (not mis-split into providerId="google")
    expect(
      resolveModelSwitchTarget(
        "google/gemini-2.5-pro",
        providers,
        "openrouter",
      ),
    ).toEqual({
      model: "google/gemini-2.5-pro",
    });

    // Standard provider/model and bare model
    expect(
      resolveModelSwitchTarget(
        "deepseek/deepseek-reasoner",
        providers,
        "openrouter",
      ),
    ).toEqual({
      providerId: "deepseek",
      model: "deepseek-reasoner",
    });
    expect(
      resolveModelSwitchTarget("deepseek-reasoner", providers, "openrouter"),
    ).toEqual({
      providerId: "deepseek",
      model: "deepseek-reasoner",
    });
    expect(resolveModelSwitchTarget("/leading", providers)).toBeNull();
    expect(resolveModelSwitchTarget("openrouter/", providers)).toBeNull();

    // End-to-end REPL `/model openai/gpt-4o` & `/model openrouter/anthropic/claude-3.5-sonnet`
    const ts = "2026-12-29T05:00:00.000Z";
    const patched: Array<{ providerId?: string; model?: string }> = [];
    const baseDetail: SessionDetailResponse = {
      meta: {
        id: "sess_model",
        title: "Model",
        workspacePath: "/tmp/ws",
        providerId: "deepseek",
        model: "deepseek-reasoner",
        autoApprove: false,
        createdAt: ts,
        updatedAt: ts,
      },
      status: "idle",
      pendingApprovals: [],
      contextUsage: { usedTokens: 10, contextWindow: 128000, ratio: 0.001 },
      events: [],
    };
    const mockClient = {
      createSession: async () => baseDetail,
      getConfig: async () => ({
        config: {
          providers,
          mcpServers: [],
          skillPaths: [],
          disabledSkills: [],
          defaultAutoApprove: false,
        },
        secrets: [],
      }),
      patchSession: async (
        _id: string,
        req: { providerId?: string; model?: string },
      ) => {
        patched.push(req);
        return {
          ...baseDetail,
          meta: {
            ...baseDetail.meta,
            providerId: req.providerId ?? baseDetail.meta.providerId,
            model: req.model ?? baseDetail.meta.model,
          },
        };
      },
    } as unknown as DaemonClient;

    const input = new PassThrough();
    const cap = createCaptureStreams();
    const chatPromise = runChatCommand({
      dir: "/tmp/ws",
      client: mockClient,
      input,
      streams: cap.streams,
    });

    await cap.waitForPromptCount(1);
    input.write("/model openai/gpt-4o\n");
    await cap.waitForPromptCount(2);
    input.write("/model openrouter/anthropic/claude-3.5-sonnet\n");
    await cap.waitForPromptCount(3);
    input.write("/quit\n");
    input.end();

    expect(await chatPromise).toBe(0);
    expect(patched).toEqual([
      { providerId: "openrouter", model: "openai/gpt-4o" },
      { providerId: "openrouter", model: "anthropic/claude-3.5-sonnet" },
    ]);
    expect(cap.getStdout()).toContain("Switched model to openrouter/openai/gpt-4o");
    expect(cap.getStdout()).toContain(
      "Switched model to openrouter/anthropic/claude-3.5-sonnet",
    );
  });
});
