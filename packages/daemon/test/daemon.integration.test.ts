import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NavisRuntime,
  type LLMAdapter,
  type LLMRequest,
  type LLMStreamChunk,
} from "@navis/core";
import type {
  CompactSessionResponse,
  ConfigResponse,
  HealthResponse,
  MCPServerStatus,
  PendingApproval,
  SecretStatus,
  SessionDetailResponse,
  SessionSummary,
  SkillDetail,
  SkillSummary,
  SSEEvent,
} from "@navis/shared";
import { createDaemonServer, type DaemonServer } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface TestHarness {
  navisHome: string;
  workspaceDir: string;
  outsideFile: string;
  runtime: NavisRuntime;
  daemon: DaemonServer;
  token: string;
  url: string;
  authHeaders: Record<string, string>;
}

async function setupHarness(adapter: LLMAdapter): Promise<TestHarness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "navis-daemon-int-"));
  const navisHome = path.join(root, "navis-home");
  const workspaceDir = path.join(root, "workspace");
  const outsideFile = path.join(root, "outside-secret.txt");
  await fs.mkdir(navisHome, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(outsideFile, "TOP_SECRET_OUTSIDE_DATA\n", "utf8");

  const runtime = new NavisRuntime({
    navisHome,
    defaultAdapter: adapter,
  });
  await runtime.init();

  const daemon = createDaemonServer({
    runtime,
    navisHome,
    port: 0,
    keepAliveIntervalMs: 60_000,
  });
  await daemon.start();

  cleanups.push(async () => {
    await daemon.close();
    await runtime.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  });

  return {
    navisHome,
    workspaceDir,
    outsideFile,
    runtime,
    daemon,
    token: daemon.token,
    url: daemon.url,
    authHeaders: {
      Authorization: `Bearer ${daemon.token}`,
      "Content-Type": "application/json",
    },
  };
}

interface ParsedWireFrame {
  id?: string;
  event?: string;
  data: string;
  parsed: SSEEvent;
}

async function readSSEFrames(
  url: string,
  headers: Record<string, string>,
  stopWhen: (frames: ParsedWireFrame[], latest: ParsedWireFrame) => boolean,
  timeoutMs = 8000,
): Promise<ParsedWireFrame[]> {
  const ac = new AbortController();
  let stoppedByCondition = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const frames: ParsedWireFrame[] = [];

  try {
    const res = await fetch(url, {
      headers: { Accept: "text/event-stream", ...headers },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-cache");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sepIdx: number;
      while ((sepIdx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, sepIdx);
        buf = buf.slice(sepIdx + 2);
        if (!block.trim() || block.trim().startsWith(":")) {
          continue;
        }
        let id: string | undefined;
        let event: string | undefined;
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) {
          const data = dataLines.join("\n");
          const frame: ParsedWireFrame = {
            id,
            event,
            data,
            parsed: JSON.parse(data) as SSEEvent,
          };
          frames.push(frame);
          if (stopWhen(frames, frame)) {
            stoppedByCondition = true;
            ac.abort();
            return frames;
          }
        }
      }
    }
    return frames;
  } catch (err) {
    if (stoppedByCondition) {
      return frames;
    }
    if (timedOut) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for SSE condition (received ${frames.length} frames)`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function makeScriptedAdapter(
  handler: (req: LLMRequest, callCount: number, signal: AbortSignal) => AsyncIterable<LLMStreamChunk>,
): LLMAdapter {
  let calls = 0;
  return {
    providerType: "openai-compat",
    streamChat(req, signal) {
      calls += 1;
      return handler(req, calls, signal);
    },
  };
}

describe("navisd HTTP + SSE integration with NavisRuntime", () => {
  it("enforces Bearer auth 401, allows unauthenticated /health, writes/removes 0600 daemon.json", async () => {
    const adapter = makeScriptedAdapter(async function* () {
      yield { type: "text_delta", delta: "ok" };
      yield { type: "finish", finishReason: "stop" };
    });
    const h = await setupHarness(adapter);

    // daemon.json exists with 0600 permissions
    const daemonJsonPath = path.join(h.navisHome, "daemon.json");
    const st = await fs.stat(daemonJsonPath);
    expect(st.mode & 0o777).toBe(0o600);
    const daemonInfo = JSON.parse(await fs.readFile(daemonJsonPath, "utf8")) as {
      pid: number;
      port: number;
      token: string;
      version: string;
    };
    expect(daemonInfo.pid).toBe(process.pid);
    expect(daemonInfo.port).toBe(h.daemon.port);
    expect(daemonInfo.token).toBe(h.token);

    // GET /health works without auth
    const healthRes = await fetch(`${h.url}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.ok).toBe(true);
    expect(health.port).toBe(h.daemon.port);
    expect(health.activeSessions).toBe(0);

    // Every other route rejects missing/invalid Bearer token with 401 ApiErrorResponse
    const noAuth = await fetch(`${h.url}/sessions`);
    expect(noAuth.status).toBe(401);
    const noAuthBody = (await noAuth.json()) as { error: { code: string } };
    expect(noAuthBody.error.code).toBe("UNAUTHORIZED");

    const badAuth = await fetch(`${h.url}/config`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);

    // Rejects non-localhost Origin with 403 and no wildcard CORS
    const evil = await fetch(`${h.url}/sessions`, {
      headers: {
        Authorization: `Bearer ${h.token}`,
        Origin: "https://attacker.example",
      },
    });
    expect(evil.status).toBe(403);
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();

    // Closing removes daemon.json cleanly
    await h.daemon.close();
    await expect(fs.access(daemonJsonPath)).rejects.toThrow();
  });

  it("supports session CRUD and rejects immutable workspacePath patch with 400", async () => {
    const adapter = makeScriptedAdapter(async function* () {
      yield { type: "text_delta", delta: "hi" };
      yield { type: "finish", finishReason: "stop" };
    });
    const h = await setupHarness(adapter);

    const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), "navis-other-ws-"));
    cleanups.push(() => fs.rm(otherDir, { recursive: true, force: true }));

    // POST /sessions
    const createRes = await fetch(`${h.url}/sessions`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({
        workspacePath: h.workspaceDir,
        title: "Initial Session",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as SessionDetailResponse;
    expect(created.meta.title).toBe("Initial Session");
    expect(created.meta.workspacePath).toBe(path.resolve(h.workspaceDir));
    expect(created.events.some((e) => e.type === "session.created")).toBe(true);

    // Create second session in another workspace to verify ?workspacePath filtering
    const createRes2 = await fetch(`${h.url}/sessions`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ workspacePath: otherDir, title: "Other" }),
    });
    expect(createRes2.status).toBe(201);

    const filteredRes = await fetch(
      `${h.url}/sessions?workspacePath=${encodeURIComponent(h.workspaceDir)}`,
      { headers: h.authHeaders },
    );
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as SessionSummary[];
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.id).toBe(created.meta.id);

    // PATCH /sessions/:id with workspacePath MUST be rejected with 400 IMMUTABLE_WORKSPACE_PATH
    const badPatch = await fetch(`${h.url}/sessions/${created.meta.id}`, {
      method: "PATCH",
      headers: h.authHeaders,
      body: JSON.stringify({ workspacePath: otherDir }),
    });
    expect(badPatch.status).toBe(400);
    const badPatchErr = (await badPatch.json()) as { error: { code: string } };
    expect(badPatchErr.error.code).toBe("IMMUTABLE_WORKSPACE_PATH");

    // PATCH mutable fields succeeds and logs session.model_changed
    const goodPatch = await fetch(`${h.url}/sessions/${created.meta.id}`, {
      method: "PATCH",
      headers: h.authHeaders,
      body: JSON.stringify({
        title: "Renamed",
        providerId: "anthropic",
        model: "claude-sonnet-4-5",
        autoApprove: true,
      }),
    });
    expect(goodPatch.status).toBe(200);
    const patched = (await goodPatch.json()) as SessionDetailResponse;
    expect(patched.meta.title).toBe("Renamed");
    expect(patched.meta.model).toBe("claude-sonnet-4-5");
    expect(patched.meta.autoApprove).toBe(true);
    expect(patched.events.some((e) => e.type === "session.model_changed")).toBe(true);

    // DELETE /sessions/:id
    const delRes = await fetch(`${h.url}/sessions/${created.meta.id}`, {
      method: "DELETE",
      headers: h.authHeaders,
    });
    expect(delRes.status).toBe(200);

    const afterDel = await fetch(`${h.url}/sessions/${created.meta.id}`, {
      headers: h.authHeaders,
    });
    expect(afterDel.status).toBe(404);
  });

  it("streams live SSE deltas + durable events and replays losslessly via ?afterSeq=N and Last-Event-ID", async () => {
    const adapter = makeScriptedAdapter(async function* () {
      yield { type: "thinking_delta", delta: "analyzing..." };
      yield { type: "text_delta", delta: "Hello " };
      yield { type: "text_delta", delta: "captain!" };
      yield {
        type: "usage",
        usage: { promptTokens: 42, completionTokens: 12, totalTokens: 54 },
      };
      yield { type: "finish", finishReason: "stop" };
    });
    const h = await setupHarness(adapter);

    const created = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ workspacePath: h.workspaceDir }),
      })
    ).json()) as SessionDetailResponse;
    const sessionId = created.meta.id;

    // Start live stream with ?afterSeq=1 (skipping initial session.created)
    const streamPromise = readSSEFrames(
      `${h.url}/sessions/${sessionId}/stream?afterSeq=1`,
      { Authorization: `Bearer ${h.token}` },
      (_frames, latest) =>
        latest.parsed.type === "session.event" &&
        latest.parsed.event.type === "turn.end",
    );

    // Give the SSE listener a tick to attach before posting
    await new Promise((r) => setTimeout(r, 40));

    const postRes = await fetch(`${h.url}/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "Say hello", mode: "followup" }),
    });
    expect(postRes.status).toBe(200);

    const liveFrames = await streamPromise;
    expect(
      liveFrames.some((f) => f.parsed.type === "thinking.delta"),
    ).toBe(true);
    expect(
      liveFrames
        .filter((f) => f.parsed.type === "text.delta")
        .map((f) => (f.parsed.type === "text.delta" ? f.parsed.delta : ""))
        .join(""),
    ).toBe("Hello captain!");

    const durableLive = liveFrames.filter(
      (f) => f.parsed.type === "session.event",
    );
    expect(durableLive.length).toBeGreaterThanOrEqual(4); // turn.start, user.message, assistant.message, turn.end
    for (const df of durableLive) {
      if (df.parsed.type === "session.event") {
        expect(df.event).toBe("session.event");
        expect(df.id).toBe(String(df.parsed.event.seq));
      }
    }

    const detail = (await (
      await fetch(`${h.url}/sessions/${sessionId}`, { headers: h.authHeaders })
    ).json()) as SessionDetailResponse;
    const totalEvents = detail.events.length;
    const cutoffSeq = detail.events[totalEvents - 3]!.seq;
    const expectedTailSeqs = detail.events
      .filter((e) => e.seq > cutoffSeq)
      .map((e) => e.seq);

    // Replay via ?afterSeq=N
    const replayQuery = await readSSEFrames(
      `${h.url}/sessions/${sessionId}/stream?afterSeq=${cutoffSeq}`,
      { Authorization: `Bearer ${h.token}` },
      (frames) => frames.length >= expectedTailSeqs.length,
    );
    expect(
      replayQuery.map((f) =>
        f.parsed.type === "session.event" ? f.parsed.event.seq : -1,
      ),
    ).toEqual(expectedTailSeqs);

    // Replay via Last-Event-ID header
    const replayHeader = await readSSEFrames(
      `${h.url}/sessions/${sessionId}/stream`,
      {
        Authorization: `Bearer ${h.token}`,
        "Last-Event-ID": String(cutoffSeq),
      },
      (frames) => frames.length >= expectedTailSeqs.length,
    );
    expect(
      replayHeader.map((f) =>
        f.parsed.type === "session.event" ? f.parsed.event.seq : -1,
      ),
    ).toEqual(expectedTailSeqs);
  });

  it("enforces seraph approvals, 409 while awaiting_approval, and non-bypassable boundary escapes", async () => {
    let scenario: "write" | "escape" = "write";
    let harnessRef!: TestHarness;

    const adapter = makeScriptedAdapter(async function* (req, callCount) {
      if (scenario === "write") {
        if (callCount === 1) {
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "call_write_1",
            toolName: "write_file",
            argsDelta: JSON.stringify({
              path: "note.txt",
              content: "approved content\n",
            }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", delta: "Wrote note.txt." };
        yield { type: "finish", finishReason: "stop" };
        return;
      }

      // Boundary escape scenario
      const hasToolMsg = req.messages.some((m) => m.role === "tool");
      if (!hasToolMsg) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "call_escape_1",
          toolName: "read_file",
          argsDelta: JSON.stringify({ path: harnessRef.outsideFile }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      const toolResult = req.messages.find((m) => m.role === "tool");
      const denialEcho =
        toolResult && toolResult.role === "tool" ? toolResult.content : "";
      yield { type: "text_delta", delta: `Understood: ${denialEcho}` };
      yield { type: "finish", finishReason: "stop" };
    });

    const h = await setupHarness(adapter);
    harnessRef = h;

    // --- Part A: Workspace write requires approval, 409 while waiting, allow_once executes ---
    const created = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({
          workspacePath: h.workspaceDir,
          autoApprove: false,
        }),
      })
    ).json()) as SessionDetailResponse;
    const sessionId = created.meta.id;

    let capturedApproval: PendingApproval | undefined;
    const approvalStream = readSSEFrames(
      `${h.url}/sessions/${sessionId}/stream?afterSeq=1`,
      { Authorization: `Bearer ${h.token}` },
      (_frames, latest) => {
        if (latest.parsed.type === "approval.required") {
          capturedApproval = latest.parsed.approval;
          return true;
        }
        return false;
      },
    );
    await new Promise((r) => setTimeout(r, 40));

    await fetch(`${h.url}/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "Write note.txt", mode: "followup" }),
    });

    await approvalStream;
    expect(capturedApproval).toBeDefined();
    expect(capturedApproval!.toolName).toBe("write_file");
    expect(capturedApproval!.nonBypassable).toBe(false);

    // While awaiting_approval, POST /messages MUST return 409 Conflict
    const busyFollowup = await fetch(`${h.url}/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "another prompt", mode: "followup" }),
    });
    expect(busyFollowup.status).toBe(409);

    const busySteer = await fetch(`${h.url}/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "steer attempt", mode: "steer" }),
    });
    expect(busySteer.status).toBe(409);

    // Resolve with allow_once
    const resolveRes = await fetch(
      `${h.url}/sessions/${sessionId}/approvals/${capturedApproval!.approvalId}`,
      {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ decision: "allow_once" }),
      },
    );
    expect(resolveRes.status).toBe(200);

    await h.runtime.waitForSessionIdle(sessionId);
    const written = await fs.readFile(path.join(h.workspaceDir, "note.txt"), "utf8");
    expect(written).toBe("approved content\n");

    // --- Part B: Non-bypassable workspace escape ignores autoApprove & rejects allow_session with 400 ---
    scenario = "escape";
    const autoSession = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({
          workspacePath: h.workspaceDir,
          autoApprove: true,
        }),
      })
    ).json()) as SessionDetailResponse;

    let escapeApproval: PendingApproval | undefined;
    const escapeStream = readSSEFrames(
      `${h.url}/sessions/${autoSession.meta.id}/stream?afterSeq=1`,
      { Authorization: `Bearer ${h.token}` },
      (_frames, latest) => {
        if (latest.parsed.type === "approval.required") {
          escapeApproval = latest.parsed.approval;
          return true;
        }
        return false;
      },
    );
    await new Promise((r) => setTimeout(r, 40));

    await fetch(`${h.url}/sessions/${autoSession.meta.id}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "Read outside file", mode: "followup" }),
    });

    await escapeStream;
    expect(escapeApproval).toBeDefined();
    expect(escapeApproval!.nonBypassable).toBe(true);

    // allow_session MUST be rejected with 400 on non-bypassable prompts
    const badDecision = await fetch(
      `${h.url}/sessions/${autoSession.meta.id}/approvals/${escapeApproval!.approvalId}`,
      {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ decision: "allow_session" }),
      },
    );
    expect(badDecision.status).toBe(400);

    // Deny with note completes turn cleanly
    const denyRes = await fetch(
      `${h.url}/sessions/${autoSession.meta.id}/approvals/${escapeApproval!.approvalId}`,
      {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({
          decision: "deny",
          note: "Stay inside workspace only",
        }),
      },
    );
    expect(denyRes.status).toBe(200);

    await h.runtime.waitForSessionIdle(autoSession.meta.id);
    const finalDetail = (await (
      await fetch(`${h.url}/sessions/${autoSession.meta.id}`, {
        headers: h.authHeaders,
      })
    ).json()) as SessionDetailResponse;
    expect(
      finalDetail.events.some(
        (e) =>
          e.type === "assistant.message" &&
          e.payload.text.includes("Stay inside workspace only"),
      ),
    ).toBe(true);
  });

  it("supports manual compaction, skills inspect/toggle, MCP CRUD, and masked secrets", async () => {
    const adapter = makeScriptedAdapter(async function* (req) {
      if (req.systemPrompt?.toLowerCase().includes("summar")) {
        yield {
          type: "text_delta",
          delta: "## Handoff Summary\n- Goal: test compaction\n- Done: 3 turns",
        };
        yield { type: "finish", finishReason: "stop" };
        return;
      }
      yield { type: "text_delta", delta: "Acknowledged turn." };
      yield {
        type: "usage",
        usage: { promptTokens: 500, completionTokens: 50, totalTokens: 550 },
      };
      yield { type: "finish", finishReason: "stop" };
    });
    const h = await setupHarness(adapter);

    // 1. Manual compaction after 3 completed turns
    const session = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ workspacePath: h.workspaceDir }),
      })
    ).json()) as SessionDetailResponse;

    for (let i = 1; i <= 3; i++) {
      await fetch(`${h.url}/sessions/${session.meta.id}/messages`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ text: `Turn ${i}`, mode: "followup" }),
      });
      await h.runtime.waitForSessionIdle(session.meta.id);
    }

    const compactRes = await fetch(
      `${h.url}/sessions/${session.meta.id}/compact`,
      { method: "POST", headers: h.authHeaders },
    );
    expect(compactRes.status).toBe(200);
    const compacted = (await compactRes.json()) as CompactSessionResponse;
    expect(compacted.compacted).toBe(true);
    expect(compacted.event?.type).toBe("context.compacted");
    expect(compacted.event?.payload.summary).toContain("Handoff Summary");

    // 2. Skills inspect & toggle
    const skillDir = path.join(h.workspaceDir, ".navis", "skills", "repo-audit");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: repo-audit\ndescription: Audit repo layout\n---\n# Audit Steps\nInspect package.json.\n",
      "utf8",
    );

    const skillsRes = await fetch(
      `${h.url}/skills?workspacePath=${encodeURIComponent(h.workspaceDir)}`,
      { headers: h.authHeaders },
    );
    expect(skillsRes.status).toBe(200);
    const skills = (await skillsRes.json()) as SkillSummary[];
    expect(skills.some((s) => s.name === "repo-audit" && s.enabled)).toBe(true);

    const skillDetailRes = await fetch(
      `${h.url}/skills/repo-audit?workspacePath=${encodeURIComponent(h.workspaceDir)}`,
      { headers: h.authHeaders },
    );
    expect(skillDetailRes.status).toBe(200);
    const skillDetail = (await skillDetailRes.json()) as SkillDetail;
    expect(skillDetail.content).toContain("Inspect package.json.");

    const toggleOffRes = await fetch(
      `${h.url}/skills/repo-audit?workspacePath=${encodeURIComponent(h.workspaceDir)}`,
      {
        method: "PATCH",
        headers: h.authHeaders,
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(toggleOffRes.status).toBe(200);
    const toggled = (await toggleOffRes.json()) as SkillSummary;
    expect(toggled.enabled).toBe(false);

    // 3. MCP CRUD (disabled stdio server -> patch -> reconnect -> delete)
    const addMcpRes = await fetch(`${h.url}/mcp/servers`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({
        id: "local-demo",
        transport: "stdio",
        command: "node",
        args: ["-v"],
        enabled: false,
      }),
    });
    expect(addMcpRes.status).toBe(201);
    const addedMcp = (await addMcpRes.json()) as MCPServerStatus;
    expect(addedMcp.config.id).toBe("local-demo");
    expect(addedMcp.status).toBe("disconnected");

    const listMcpRes = await fetch(`${h.url}/mcp/servers`, {
      headers: h.authHeaders,
    });
    expect(listMcpRes.status).toBe(200);
    const mcpList = (await listMcpRes.json()) as MCPServerStatus[];
    expect(mcpList).toHaveLength(1);

    const patchMcpRes = await fetch(`${h.url}/mcp/servers/local-demo`, {
      method: "PATCH",
      headers: h.authHeaders,
      body: JSON.stringify({ args: ["-e", "process.exit(0)"] }),
    });
    expect(patchMcpRes.status).toBe(200);

    const reconnectRes = await fetch(
      `${h.url}/mcp/servers/local-demo/reconnect`,
      { method: "POST", headers: h.authHeaders },
    );
    expect(reconnectRes.status).toBe(200);

    const delMcpRes = await fetch(`${h.url}/mcp/servers/local-demo`, {
      method: "DELETE",
      headers: h.authHeaders,
    });
    expect(delMcpRes.status).toBe(200);

    const listAfterDel = (await (
      await fetch(`${h.url}/mcp/servers`, { headers: h.authHeaders })
    ).json()) as MCPServerStatus[];
    expect(listAfterDel).toHaveLength(0);

    // 4. Config & masked secrets (PUT/DELETE /secrets/:key)
    const patchCfgRes = await fetch(`${h.url}/config`, {
      method: "PATCH",
      headers: h.authHeaders,
      body: JSON.stringify({
        providers: [
          {
            id: "deepseek",
            name: "DeepSeek",
            type: "openai-compat",
            baseUrl: "https://api.deepseek.com/v1",
            apiKeySecret: "DEEPSEEK_API_KEY",
            models: [{ id: "deepseek-chat", contextWindow: 64000 }],
          },
        ],
        defaultProviderId: "deepseek",
        defaultModelId: "deepseek-chat",
      }),
    });
    expect(patchCfgRes.status).toBe(200);

    const putSecretRes = await fetch(`${h.url}/secrets/DEEPSEEK_API_KEY`, {
      method: "PUT",
      headers: h.authHeaders,
      body: JSON.stringify({ value: "sk-live-secret-4321" }),
    });
    expect(putSecretRes.status).toBe(200);
    const secretStatus = (await putSecretRes.json()) as SecretStatus;
    expect(secretStatus).toEqual({
      key: "DEEPSEEK_API_KEY",
      configured: true,
      last4: "4321",
    });

    const getCfgRes = await fetch(`${h.url}/config`, {
      headers: h.authHeaders,
    });
    expect(getCfgRes.status).toBe(200);
    const rawCfgText = await getCfgRes.text();
    // Plaintext secret MUST NEVER appear in GET /config response
    expect(rawCfgText).not.toContain("sk-live-secret-4321");
    const cfg = JSON.parse(rawCfgText) as ConfigResponse;
    expect(cfg.secrets).toContainEqual({
      key: "DEEPSEEK_API_KEY",
      configured: true,
      last4: "4321",
    });

    const delSecretRes = await fetch(`${h.url}/secrets/DEEPSEEK_API_KEY`, {
      method: "DELETE",
      headers: h.authHeaders,
    });
    expect(delSecretRes.status).toBe(200);

    const cfgAfterDel = (await (
      await fetch(`${h.url}/config`, { headers: h.authHeaders })
    ).json()) as ConfigResponse;
    expect(cfgAfterDel.secrets).toContainEqual({
      key: "DEEPSEEK_API_KEY",
      configured: false,
    });
  });

  it("cancels an active turn via POST /sessions/:id/cancel and returns to idle", async () => {
    const adapter = makeScriptedAdapter(async function* (_req, _count, signal) {
      yield { type: "thinking_delta", delta: "starting slow work..." };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    });
    const h = await setupHarness(adapter);

    const session = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ workspacePath: h.workspaceDir }),
      })
    ).json()) as SessionDetailResponse;

    await fetch(`${h.url}/sessions/${session.meta.id}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "Take forever", mode: "followup" }),
    });

    await new Promise((r) => setTimeout(r, 40));

    const cancelRes = await fetch(`${h.url}/sessions/${session.meta.id}/cancel`, {
      method: "POST",
      headers: h.authHeaders,
    });
    expect(cancelRes.status).toBe(200);

    await h.runtime.waitForSessionIdle(session.meta.id);
    const detail = (await (
      await fetch(`${h.url}/sessions/${session.meta.id}`, {
        headers: h.authHeaders,
      })
    ).json()) as SessionDetailResponse;
    expect(detail.status).toBe("idle");
    expect(detail.events.some((e) => e.type === "turn.cancelled")).toBe(true);
  });

  it("rejects child-session write endpoints with 400 CHILD_SESSION_READ_ONLY and cascades DELETE to child SSE streams", async () => {
    const adapter = makeScriptedAdapter(async function* (req) {
      const hasDelegateTool = (req.tools ?? []).some((t) => t.name === "delegate_task");
      const lastMsg = req.messages[req.messages.length - 1];
      if (hasDelegateTool && lastMsg?.role === "user") {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "call_delegate_1",
          toolName: "delegate_task",
          argsDelta: JSON.stringify({
            crewMember: "trinity",
            task: "Summarize workspace",
          }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", delta: "Done." };
      yield { type: "finish", finishReason: "stop" };
    });

    const h = await setupHarness(adapter);

    const parent = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ workspacePath: h.workspaceDir, title: "Parent" }),
      })
    ).json()) as SessionDetailResponse;

    await fetch(`${h.url}/sessions/${parent.meta.id}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "Delegate a read-only scout task" }),
    });

    await h.runtime.waitForSessionIdle(parent.meta.id);

    const parentDetail = (await (
      await fetch(`${h.url}/sessions/${parent.meta.id}`, {
        headers: h.authHeaders,
      })
    ).json()) as SessionDetailResponse;

    const spawned = parentDetail.events.find((e) => e.type === "subagent.spawned");
    expect(spawned).toBeDefined();
    const childId =
      spawned && spawned.type === "subagent.spawned"
        ? spawned.payload.childSessionId
        : "";
    expect(childId.length).toBeGreaterThan(0);

    // Child session read-only inspection (GET + SSE stream) succeeds
    const childGet = await fetch(`${h.url}/sessions/${childId}`, {
      headers: h.authHeaders,
    });
    expect(childGet.status).toBe(200);

    const childStreamRes = await fetch(`${h.url}/sessions/${childId}/stream`, {
      headers: { Authorization: `Bearer ${h.token}`, Accept: "text/event-stream" },
    });
    expect(childStreamRes.status).toBe(200);
    const childReader = childStreamRes.body!.getReader();
    const firstChunk = await childReader.read();
    expect(firstChunk.done).toBe(false);

    // All 5 direct write endpoints on child session MUST return 400 CHILD_SESSION_READ_ONLY
    const writeChecks: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: `/sessions/${childId}/messages`, body: { text: "hi" } },
      { method: "PATCH", path: `/sessions/${childId}`, body: { title: "nope" } },
      { method: "POST", path: `/sessions/${childId}/compact` },
      { method: "POST", path: `/sessions/${childId}/cancel` },
      { method: "DELETE", path: `/sessions/${childId}` },
    ];

    for (const check of writeChecks) {
      const res = await fetch(`${h.url}${check.path}`, {
        method: check.method,
        headers: h.authHeaders,
        ...(check.body !== undefined ? { body: JSON.stringify(check.body) } : {}),
      });
      expect(res.status).toBe(400);
      const errBody = (await res.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("CHILD_SESSION_READ_ONLY");
    }

    // Deleting the parent MUST cascade and close the child's active SSE stream
    const delParentRes = await fetch(`${h.url}/sessions/${parent.meta.id}`, {
      method: "DELETE",
      headers: h.authHeaders,
    });
    expect(delParentRes.status).toBe(200);

    const childNext = await Promise.race([
      childReader.read(),
      new Promise<{ done: boolean }>((r) => setTimeout(() => r({ done: false }), 1500)),
    ]);
    expect(childNext.done).toBe(true);

    // Cascaded child session MUST also be gone on GET
    const childAfterDelete = await fetch(`${h.url}/sessions/${childId}`, {
      headers: h.authHeaders,
    });
    expect(childAfterDelete.status).toBe(404);
  });

  it("exposes 'compacting' session status over HTTP and SSE during POST /sessions/:id/compact", async () => {
    let releaseCompaction!: () => void;
    let enteredCompaction!: () => void;
    const compactionEnteredPromise = new Promise<void>((resolve) => {
      enteredCompaction = resolve;
    });
    const compactionGate = new Promise<void>((resolve) => {
      releaseCompaction = resolve;
    });

    const adapter = makeScriptedAdapter(async function* (req) {
      const isSummaryCall =
        (req.systemPrompt ?? "").toLowerCase().includes("compact") ||
        (req.systemPrompt ?? "").toLowerCase().includes("summar");
      if (isSummaryCall) {
        enteredCompaction();
        await compactionGate;
        yield { type: "text_delta", delta: "Compacted conversation summary." };
        yield { type: "finish", finishReason: "stop" };
        return;
      }
      yield { type: "text_delta", delta: "Long reply ".repeat(40) };
      yield { type: "finish", finishReason: "stop" };
    });

    const h = await setupHarness(adapter);

    const session = (await (
      await fetch(`${h.url}/sessions`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ workspacePath: h.workspaceDir, title: "Compact Status" }),
      })
    ).json()) as SessionDetailResponse;

    // Seed enough turns so compaction summarizes prior events instead of short-circuiting
    for (let i = 1; i <= 5; i++) {
      const postRes = await fetch(`${h.url}/sessions/${session.meta.id}/messages`, {
        method: "POST",
        headers: h.authHeaders,
        body: JSON.stringify({ text: `Turn ${i}: ${"detail ".repeat(40)}` }),
      });
      expect(postRes.status).toBe(200);
      await h.runtime.waitForSessionIdle(session.meta.id);
    }

    // Attach SSE listener BEFORE starting compaction
    const ssePromise = readSSEFrames(
      `${h.url}/sessions/${session.meta.id}/stream`,
      { Authorization: `Bearer ${h.token}` },
      (frames) => {
        const sawCompacting = frames.some(
          (f) => f.parsed.type === "session.status" && f.parsed.status === "compacting",
        );
        const sawCompacted = frames.some(
          (f) =>
            f.parsed.type === "session.event" &&
            f.parsed.event.type === "context.compacted",
        );
        const lastStatus = [...frames]
          .reverse()
          .find((f) => f.parsed.type === "session.status");
        return (
          sawCompacting &&
          sawCompacted &&
          lastStatus?.parsed.type === "session.status" &&
          lastStatus.parsed.status === "idle"
        );
      },
      10_000,
    );

    // Trigger compaction without awaiting completion yet
    const compactPromise = fetch(`${h.url}/sessions/${session.meta.id}/compact`, {
      method: "POST",
      headers: h.authHeaders,
    });

    await compactionEnteredPromise;

    // HTTP GET /sessions/:id MUST report status === "compacting"
    const midDetail = (await (
      await fetch(`${h.url}/sessions/${session.meta.id}`, {
        headers: h.authHeaders,
      })
    ).json()) as SessionDetailResponse;
    expect(midDetail.status).toBe("compacting");

    // Submitting a message while compacting MUST return 409 SESSION_BUSY
    const busyRes = await fetch(`${h.url}/sessions/${session.meta.id}/messages`, {
      method: "POST",
      headers: h.authHeaders,
      body: JSON.stringify({ text: "Too early" }),
    });
    expect(busyRes.status).toBe(409);

    releaseCompaction();

    const compactRes = await compactPromise;
    expect(compactRes.status).toBe(200);
    const compactBody = (await compactRes.json()) as CompactSessionResponse;
    expect(compactBody.compacted).toBe(true);

    const sseFrames = await ssePromise;
    const statusFrames = sseFrames
      .filter((f) => f.parsed.type === "session.status")
      .map((f) => (f.parsed.type === "session.status" ? f.parsed.status : ""));
    expect(statusFrames).toContain("compacting");
    expect(statusFrames[statusFrames.length - 1]).toBe("idle");
  });
});
