import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SSEEvent } from "@navis/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalGate } from "../../src/approval/index.js";
import {
  compactEvents,
  computeContextUsage,
  shouldAutoCompact,
} from "../../src/context/index.js";
import { MATRIX_CREW_PRESETS } from "../../src/crew/index.js";
import type {
  LLMAdapter,
  LLMRequest,
  LLMStreamChunk,
} from "../../src/llm/types.js";
import { AgentSessionRuntime } from "../../src/loop/index.js";
import { NavisRuntime } from "../../src/runtime.js";
import { SessionStore } from "../../src/session/store.js";
import type { RegisteredTool } from "../../src/tools/types.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function createScriptedAdapter(
  handler: (
    req: LLMRequest,
    callIndex: number,
    signal: AbortSignal,
  ) => AsyncIterable<LLMStreamChunk>,
): LLMAdapter {
  let calls = 0;
  return {
    providerType: "openai-compat",
    streamChat(req, signal) {
      const idx = calls++;
      return handler(req, idx, signal);
    },
  };
}

describe("AgentSessionRuntime (morpheus) & NavisRuntime integration", () => {
  let navisHome: string;
  let workspace: string;

  beforeEach(async () => {
    navisHome = await makeTempDir("navis-loop-home-");
    workspace = await makeTempDir("navis-loop-ws-");
    await fs.writeFile(
      path.join(workspace, "readme.txt"),
      "hello navis workspace",
      "utf8",
    );
  });

  afterEach(async () => {
    await fs.rm(navisHome, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it("handles streaming tool loop, seraph approval, 409 while busy/awaiting_approval, deny+note, and steering", async () => {
    const requests: LLMRequest[] = [];
    let unblockStep1!: () => void;
    const step1Gate = new Promise<void>((r) => {
      unblockStep1 = r;
    });

    const adapter = createScriptedAdapter(async function* (req, idx) {
      requests.push(req);

      if (idx === 0) {
        // Pause briefly so test can verify 409 on followup AND queue a steer!
        yield { type: "thinking_delta", delta: "Planning..." };
        await step1Gate;
        yield { type: "text_delta", delta: "Reading and writing." };
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_read",
          toolName: "read_file",
          argsDelta: JSON.stringify({ path: "readme.txt" }),
        };
        yield {
          type: "tool_call_delta",
          index: 1,
          callId: "c_write",
          toolName: "write_file",
          argsDelta: JSON.stringify({ path: "out.txt", content: "v1" }),
        };
        yield {
          type: "usage",
          usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }

      if (idx === 1) {
        // Model sees read_file result, denial note on write_file, AND queued steer message!
        yield { type: "text_delta", delta: "Adjusted per denial and steer." };
        yield {
          type: "usage",
          usage: { promptTokens: 90, completionTokens: 15, totalTokens: 105 },
        };
        yield { type: "finish", finishReason: "stop" };
        return;
      }
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();

    const session = await runtime.createSession({
      workspacePath: workspace,
      title: "Loop test",
    });

    const sseEvents: SSEEvent[] = [];
    const unsubscribe = runtime.subscribeSession(session.id, (ev) =>
      sseEvents.push(ev),
    );

    const postRes = await runtime.postMessage(session.id, {
      text: "Check readme and write out.txt",
      mode: "followup",
    });
    expect(postRes.accepted).toBe(true);
    expect(postRes.turnId).toBeTruthy();

    // Wait for streaming step 1 to begin
    await new Promise((r) => setTimeout(r, 20));

    // While running: followup -> 409, steer -> accepted
    await expect(
      runtime.postMessage(session.id, {
        text: "duplicate followup",
        mode: "followup",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });

    const steerRes = await runtime.postMessage(session.id, {
      text: "Also keep it brief",
      mode: "steer",
    });
    expect(steerRes).toMatchObject({ accepted: true, mode: "steer" });

    // Unblock step 1 -> read_file auto-executes, write_file triggers seraph approval!
    unblockStep1();

    // Wait for awaiting_approval
    let detail = await runtime.getSessionDetail(session.id);
    for (let i = 0; i < 40 && detail.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      detail = await runtime.getSessionDetail(session.id);
    }
    expect(detail.status).toBe("awaiting_approval");
    expect(detail.pendingApprovals).toHaveLength(1);
    expect(detail.pendingApprovals[0]?.toolName).toBe("write_file");

    // While awaiting_approval: both followup and steer MUST return 409
    await expect(
      runtime.postMessage(session.id, { text: "nope", mode: "followup" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
    await expect(
      runtime.postMessage(session.id, { text: "nope", mode: "steer" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });

    // Deny with user feedback note
    await runtime.resolveApproval(
      session.id,
      detail.pendingApprovals[0]!.approvalId,
      { decision: "deny", note: "Do not create out.txt yet" },
    );

    await runtime.waitForSessionIdle(session.id);
    unsubscribe();

    const finalDetail = await runtime.getSessionDetail(session.id);
    expect(finalDetail.status).toBe("idle");
    expect(requests).toHaveLength(2);

    // Step 2 messages include read_file output, denial note, and steer message
    const step2Serialized = JSON.stringify(requests[1]!.messages);
    expect(step2Serialized).toContain("hello navis workspace");
    expect(step2Serialized).toContain("Do not create out.txt yet");
    expect(step2Serialized).toContain("Also keep it brief");

    // Verify SSE frames emitted
    expect(sseEvents.some((e) => e.type === "thinking.delta")).toBe(true);
    expect(sseEvents.some((e) => e.type === "text.delta")).toBe(true);
    expect(sseEvents.some((e) => e.type === "approval.required")).toBe(true);
    expect(
      finalDetail.events.some(
        (e) => e.type === "user.message" && e.payload.source === "steer",
      ),
    ).toBe(true);
    expect(finalDetail.events.some((e) => e.type === "turn.end")).toBe(true);

    await runtime.shutdown();
  });

  it("cancels cleanly during awaiting_approval and records turn.cancelled", async () => {
    const adapter = createScriptedAdapter(async function* () {
      yield {
        type: "tool_call_delta",
        index: 0,
        callId: "c_shell",
        toolName: "run_shell",
        argsDelta: JSON.stringify({ command: "echo hi" }),
      };
      yield { type: "finish", finishReason: "tool_calls" };
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();
    const session = await runtime.createSession({ workspacePath: workspace });

    await runtime.postMessage(session.id, { text: "Run echo", mode: "followup" });

    let detail = await runtime.getSessionDetail(session.id);
    for (let i = 0; i < 40 && detail.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      detail = await runtime.getSessionDetail(session.id);
    }
    expect(detail.status).toBe("awaiting_approval");

    await runtime.cancelSession(session.id);

    const after = await runtime.getSessionDetail(session.id);
    expect(after.status).toBe("idle");
    expect(after.pendingApprovals).toEqual([]);
    expect(after.events.some((e) => e.type === "turn.cancelled")).toBe(true);

    await runtime.shutdown();
  });

  it("delegates to Matrix Crew child subagent, bubbles approvals to parent, and shares root allow_session grant", async () => {
    const adapter = createScriptedAdapter(async function* (req) {
      const isChildTrinity =
        Boolean(req.systemPrompt?.includes("Trinity")) &&
        !req.tools?.some((t) => t.name === "delegate_task");

      if (!isChildTrinity) {
        // Parent morpheus: step 1 delegates to trinity, step 2 writes a file (testing shared allow_session!), step 3 finishes
        const hasToolResults = req.messages.some((m) => m.role === "tool");
        const toolResultCount = req.messages.filter((m) => m.role === "tool").length;
        if (!hasToolResults) {
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "call_del",
            toolName: "delegate_task",
            argsDelta: JSON.stringify({
              crewMember: "trinity",
              task: "Create child.txt in workspace",
            }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        if (toolResultCount === 1) {
          // Now parent calls write_file — should be auto-approved via root allow_session granted during child approval!
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "call_parent_write",
            toolName: "write_file",
            argsDelta: JSON.stringify({
              path: "parent.txt",
              content: "from parent",
            }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", delta: "All done with trinity!" };
        yield { type: "finish", finishReason: "stop" };
        return;
      }

      // Child trinity: step 1 calls write_file (triggers bubbled approval), step 2 summarizes
      const childHasTool = req.messages.some((m) => m.role === "tool");
      if (!childHasTool) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "call_child_write",
          toolName: "write_file",
          argsDelta: JSON.stringify({
            path: "child.txt",
            content: "from trinity",
          }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }

      yield { type: "text_delta", delta: "Created child.txt cleanly." };
      yield { type: "finish", finishReason: "stop" };
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();
    const rootSession = await runtime.createSession({ workspacePath: workspace });

    const parentSse: SSEEvent[] = [];
    runtime.subscribeSession(rootSession.id, (e) => parentSse.push(e));

    await runtime.postMessage(rootSession.id, {
      text: "Delegate creation of child.txt to trinity",
      mode: "followup",
    });

    // Wait for bubbled approval on root session
    let rootDetail = await runtime.getSessionDetail(rootSession.id);
    for (let i = 0; i < 60 && rootDetail.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      rootDetail = await runtime.getSessionDetail(rootSession.id);
    }

    expect(rootDetail.status).toBe("awaiting_approval");
    expect(rootDetail.pendingApprovals).toHaveLength(1);
    const bubbled = rootDetail.pendingApprovals[0]!;
    expect(bubbled.toolName).toBe("write_file");
    expect(bubbled.crewMember).toBe("trinity");
    expect(bubbled.childSessionId).toBeTruthy();

    // Grant allow_session on the bubbled child approval -> persists on root session!
    await runtime.resolveApproval(rootSession.id, bubbled.approvalId, {
      decision: "allow_session",
    });

    await runtime.waitForSessionIdle(rootSession.id);

    // Both child.txt and parent.txt should exist (parent write_file did NOT prompt a second time!)
    expect(await fs.readFile(path.join(workspace, "child.txt"), "utf8")).toBe(
      "from trinity",
    );
    expect(await fs.readFile(path.join(workspace, "parent.txt"), "utf8")).toBe(
      "from parent",
    );

    const finalRoot = await runtime.getSessionDetail(rootSession.id);
    expect(finalRoot.status).toBe("idle");
    expect(finalRoot.events.some((e) => e.type === "subagent.spawned")).toBe(
      true,
    );
    expect(finalRoot.events.some((e) => e.type === "subagent.progress")).toBe(
      true,
    );
    expect(finalRoot.events.some((e) => e.type === "subagent.completed")).toBe(
      true,
    );

    // Child session detail is inspectable independently
    const childDetail = await runtime.getSessionDetail(bubbled.childSessionId!);
    expect(childDetail.meta.parentSessionId).toBe(rootSession.id);
    expect(childDetail.meta.crewMember).toBe("trinity");
    expect(
      childDetail.events.some(
        (e) => e.type === "tool.result" && e.payload.toolName === "write_file",
      ),
    ).toBe(true);

    // Parent SSE received the bubbled approval.required frame
    expect(
      parentSse.some(
        (e) =>
          e.type === "approval.required" &&
          e.approval.crewMember === "trinity" &&
          e.approval.childSessionId === bubbled.childSessionId,
      ),
    ).toBe(true);

    await runtime.shutdown();
  });

  it("loads SKILL.md via load_skill tool and triggers manual compaction cleanly", async () => {
    // Seed a workspace skill
    const skillDir = path.join(workspace, ".navis", "skills", "repo-audit");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: repo-audit\ndescription: Audit repository setup.\n---\n# Audit Steps\nCheck readme.txt first.\n",
      "utf8",
    );

    const seenSystemPrompts: string[] = [];
    const adapter = createScriptedAdapter(async function* (req, idx) {
      if (req.systemPrompt) seenSystemPrompts.push(req.systemPrompt);

      // Compaction request
      if (req.systemPrompt?.includes("context compaction assistant")) {
        yield {
          type: "text_delta",
          delta: "## Goal\nAudited repo.\n## Open Next Steps\nDone.",
        };
        yield { type: "finish", finishReason: "stop" };
        return;
      }

      if (idx === 0) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_skill",
          toolName: "load_skill",
          argsDelta: JSON.stringify({ name: "repo-audit" }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }

      yield { type: "text_delta", delta: `Reply #${idx}` };
      yield {
        type: "usage",
        usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
      };
      yield { type: "finish", finishReason: "stop" };
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();

    const skills = await runtime.listSkills(workspace);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.name).toBe("repo-audit");

    const session = await runtime.createSession({ workspacePath: workspace });

    // Run 3 turns so manual compaction (which keeps last 2 turns) compacts turn 1
    for (const msg of ["Turn 1: audit", "Turn 2: continue", "Turn 3: finish"]) {
      await runtime.postMessage(session.id, { text: msg, mode: "followup" });
      await runtime.waitForSessionIdle(session.id);
    }

    // Turn 1 loaded skill -> subsequent step system prompt includes loaded skill content!
    expect(seenSystemPrompts[0]).toContain("repo-audit");
    expect(seenSystemPrompts[0]).not.toContain("# Audit Steps");
    expect(seenSystemPrompts[1]).toContain("# Audit Steps");

    const compactRes = await runtime.compactSession(session.id);
    expect(compactRes.compacted).toBe(true);
    expect(compactRes.event?.type).toBe("context.compacted");
    expect(compactRes.event?.payload.summary).toContain("Audited repo.");

    await runtime.shutdown();
  });

  it("triggers automatic context compaction before step when context ratio >= 0.80", async () => {
    let compactionCalls = 0;
    const adapter = createScriptedAdapter(async function* (req) {
      if (req.systemPrompt?.includes("context compaction assistant")) {
        compactionCalls++;
        yield {
          type: "text_delta",
          delta: "## Goal\nAuto-compacted earlier turns.\n## Open Next Steps\nContinue.",
        };
        yield { type: "finish", finishReason: "stop" };
        return;
      }
      yield { type: "text_delta", delta: "Ack." };
      // Report 900/1000 tokens (ratio 0.90 >= 0.80) so next turn triggers auto-compact once > 2 turns exist
      yield {
        type: "usage",
        usage: { promptTokens: 850, completionTokens: 50, totalTokens: 900 },
      };
      yield { type: "finish", finishReason: "stop" };
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();
    await runtime.patchConfig({
      providers: [
        {
          id: "tiny",
          name: "Tiny Window",
          type: "openai-compat",
          baseUrl: "http://127.0.0.1:9999",
          apiKeySecret: "TINY_KEY",
          models: [{ id: "tiny-1k", contextWindow: 1000 }],
        },
      ],
      defaultProviderId: "tiny",
      defaultModelId: "tiny-1k",
    });

    const session = await runtime.createSession({ workspacePath: workspace });
    for (const prompt of ["Turn 1", "Turn 2", "Turn 3", "Turn 4"]) {
      await runtime.postMessage(session.id, { text: prompt, mode: "followup" });
      await runtime.waitForSessionIdle(session.id);
    }

    expect(compactionCalls).toBeGreaterThanOrEqual(1);
    const detail = await runtime.getSessionDetail(session.id);
    expect(detail.events.some((e) => e.type === "context.compacted")).toBe(true);

    await runtime.shutdown();
  });

  it("aborts parent controller before cancelling children so queued semaphore subagents never launch during cancel()", async () => {
    let spawnedChildren = 0;
    let releaseFirstThreeReady!: () => void;
    const firstThreeReady = new Promise<void>((r) => {
      releaseFirstThreeReady = r;
    });

    const adapter = createScriptedAdapter(async function* (req, _idx, signal) {
      const isChild = Boolean(req.systemPrompt?.includes("Smith"));
      if (!isChild) {
        // Emit 5 parallel delegate_task calls (maxConcurrency = 3 -> 3 run, 2 queue)
        for (let i = 0; i < 5; i++) {
          yield {
            type: "tool_call_delta",
            index: i,
            callId: `call_smith_${i}`,
            toolName: "delegate_task",
            argsDelta: JSON.stringify({
              crewMember: "smith",
              task: `Explore slice ${i}`,
            }),
          };
        }
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }

      spawnedChildren++;
      if (spawnedChildren === 3) {
        releaseFirstThreeReady();
      }
      // Hang child until aborted
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("child aborted"));
          },
          { once: true },
        );
      });
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();
    const session = await runtime.createSession({ workspacePath: workspace });

    await runtime.postMessage(session.id, {
      text: "Run 5 parallel smith explorations",
      mode: "followup",
    });

    await firstThreeReady;
    await runtime.cancelSession(session.id);

    const detail = await runtime.getSessionDetail(session.id);
    expect(detail.status).toBe("idle");
    expect(detail.events.some((e) => e.type === "turn.cancelled")).toBe(true);
    const spawnedEvents = detail.events.filter(
      (e) => e.type === "subagent.spawned",
    );
    // Queued #4 and #5 MUST NOT have been spawned during cancellation
    expect(spawnedEvents).toHaveLength(3);
    // Every spawned event carries its correlating callId
    for (const ev of spawnedEvents) {
      if (ev.type === "subagent.spawned") {
        expect(ev.payload.callId).toMatch(/^call_smith_/);
      }
    }

    await runtime.shutdown();
  });

  it("locks manual compact() against concurrent postMessage/compact with 409 SESSION_BUSY and cancels compaction via cancelSession()", async () => {
    let compactionStarted!: () => void;
    const compactionStartedPromise = new Promise<void>((r) => {
      compactionStarted = r;
    });

    const adapter = createScriptedAdapter(async function* (req, _idx, signal) {
      if (req.systemPrompt?.includes("context compaction assistant")) {
        compactionStarted();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("compaction aborted"));
            },
            { once: true },
          );
        });
        yield { type: "text_delta", delta: "## Goal\nDone" };
        yield { type: "finish", finishReason: "stop" };
        return;
      }

      yield { type: "text_delta", delta: "Ack turn." };
      yield {
        type: "usage",
        usage: { promptTokens: 300, completionTokens: 30, totalTokens: 330 },
      };
      yield { type: "finish", finishReason: "stop" };
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();
    const session = await runtime.createSession({ workspacePath: workspace });

    for (const text of ["Turn 1", "Turn 2", "Turn 3"]) {
      await runtime.postMessage(session.id, { text, mode: "followup" });
      await runtime.waitForSessionIdle(session.id);
    }

    const statusEvents: string[] = [];
    const unsubscribe = runtime.subscribeSession(session.id, (ev) => {
      if (ev.type === "session.status") {
        statusEvents.push(ev.status);
      }
    });

    const compactPromise = runtime.compactSession(session.id);
    await compactionStartedPromise;

    // Status MUST explicitly report "compacting" (not "running") while compacting
    const duringCompact = await runtime.getSessionDetail(session.id);
    expect(duringCompact.status).toBe("compacting");
    expect(statusEvents).toContain("compacting");

    // Concurrent followup, steer, and second compact MUST all reject with 409 SESSION_BUSY
    await expect(
      runtime.postMessage(session.id, { text: "race", mode: "followup" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
    await expect(
      runtime.postMessage(session.id, { text: "race steer", mode: "steer" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
    await expect(runtime.compactSession(session.id)).rejects.toMatchObject({
      statusCode: 409,
      code: "SESSION_BUSY",
    });
    // C-P1-5: patchSession modifying providerId/model/autoApprove while compacting rejects with 409 SESSION_BUSY
    await expect(
      runtime.patchSession(session.id, { autoApprove: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
    await expect(
      runtime.patchSession(session.id, { model: "other" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });

    // cancelSession aborts in-flight compaction cleanly and returns to "idle"
    await runtime.cancelSession(session.id);
    await expect(compactPromise).rejects.toThrow();
    unsubscribe();

    const detail = await runtime.getSessionDetail(session.id);
    expect(detail.status).toBe("idle");
    expect(statusEvents[statusEvents.length - 1]).toBe("idle");

    await runtime.shutdown();
  });

  it("degrades gracefully on auto-compaction errors when headroom remains, persists completed parallel tool results on cancel, flushes steers at maxStepsPerTurn, and rejects non-object tool args", async () => {
    // 1. Degradable auto-compaction failure at 0.85 ratio (< 1.0) does not wedge session
    let sawCompactFailure = false;
    const degradeAdapter = createScriptedAdapter(async function* (req) {
      if (req.systemPrompt?.includes("context compaction assistant")) {
        sawCompactFailure = true;
        throw new Error("Transient compaction 503");
      }
      yield { type: "text_delta", delta: "Continued cleanly." };
      yield {
        type: "usage",
        usage: { promptTokens: 800, completionTokens: 50, totalTokens: 850 },
      };
      yield { type: "finish", finishReason: "stop" };
    });

    const rt1 = new NavisRuntime({ navisHome, defaultAdapter: degradeAdapter });
    await rt1.init();
    await rt1.patchConfig({
      providers: [
        {
          id: "tiny",
          name: "Tiny",
          type: "openai-compat",
          baseUrl: "http://[::1]:11434/v1",
          apiKeySecret: "UNUSED_LOCAL_KEY",
          models: [{ id: "tiny-1k", contextWindow: 1000 }],
        },
      ],
      defaultProviderId: "tiny",
      defaultModelId: "tiny-1k",
    });

    // Validate explicit unknown providerId / model returns 400
    await expect(
      rt1.createSession({ workspacePath: workspace, providerId: "unknown" }),
    ).rejects.toMatchObject({ statusCode: 400, code: "PROVIDER_NOT_CONFIGURED" });
    await expect(
      rt1.createSession({ workspacePath: workspace, model: "unknown-model" }),
    ).rejects.toMatchObject({ statusCode: 400, code: "MODEL_NOT_CONFIGURED" });

    const s1 = await rt1.createSession({ workspacePath: workspace });
    await expect(
      rt1.patchSession(s1.id, { providerId: "nope" }),
    ).rejects.toMatchObject({ statusCode: 400, code: "PROVIDER_NOT_CONFIGURED" });

    for (const msg of ["T1", "T2", "T3", "T4"]) {
      await rt1.postMessage(s1.id, { text: msg, mode: "followup" });
      await rt1.waitForSessionIdle(s1.id);
    }
    expect(sawCompactFailure).toBe(true);
    const s1Detail = await rt1.getSessionDetail(s1.id);
    expect(s1Detail.events.filter((e) => e.type === "turn.end")).toHaveLength(4);
    expect(s1Detail.events.some((e) => e.type === "turn.error")).toBe(false);
    await rt1.shutdown();

    // 2. Parallel tool batch cancellation persists already-completed tool.result AND non-object tool args return parseError
    const outsideFile = path.join(path.dirname(workspace), "outside-cancel-test.txt");
    await fs.writeFile(outsideFile, "outside", "utf8");
    const parallelAdapter = createScriptedAdapter(async function* () {
      yield {
        type: "tool_call_delta",
        index: 0,
        callId: "c_fast_ok",
        toolName: "read_file",
        argsDelta: JSON.stringify({ path: "readme.txt" }),
      };
      yield {
        type: "tool_call_delta",
        index: 1,
        callId: "c_non_object",
        toolName: "read_file",
        argsDelta: "[1, 2, 3]",
      };
      yield {
        type: "tool_call_delta",
        index: 2,
        callId: "c_blocks_approval",
        toolName: "read_file",
        argsDelta: JSON.stringify({ path: outsideFile }),
      };
      yield { type: "finish", finishReason: "tool_calls" };
    });

    const rt2 = new NavisRuntime({ navisHome, defaultAdapter: parallelAdapter });
    await rt2.init();
    const s2 = await rt2.createSession({ workspacePath: workspace });
    await rt2.postMessage(s2.id, { text: "Parallel batch", mode: "followup" });

    let s2Detail = await rt2.getSessionDetail(s2.id);
    for (let i = 0; i < 40 && s2Detail.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      s2Detail = await rt2.getSessionDetail(s2.id);
    }
    expect(s2Detail.status).toBe("awaiting_approval");
    await rt2.cancelSession(s2.id);

    const s2After = await rt2.getSessionDetail(s2.id);
    const toolResults = s2After.events.filter((e) => e.type === "tool.result");
    expect(
      toolResults.some(
        (e) =>
          e.type === "tool.result" &&
          e.payload.callId === "c_fast_ok" &&
          e.payload.ok === true &&
          e.payload.output.includes("hello navis workspace"),
      ),
    ).toBe(true);
    expect(
      toolResults.some(
        (e) =>
          e.type === "tool.result" &&
          e.payload.callId === "c_non_object" &&
          e.payload.ok === false &&
          e.payload.output.includes("JSON object"),
      ),
    ).toBe(true);
    expect(s2After.events.some((e) => e.type === "turn.cancelled")).toBe(true);
    await rt2.shutdown();
    await fs.rm(outsideFile, { force: true });

    // 3. Queued steer at maxStepsPerTurn is flushed/persisted instead of silently dropped
    let releaseStep!: () => void;
    const stepGate = new Promise<void>((r) => {
      releaseStep = r;
    });
    const steerAdapter = createScriptedAdapter(async function* () {
      yield { type: "text_delta", delta: "Working..." };
      await stepGate;
      yield { type: "finish", finishReason: "stop" };
    });

    const rt3 = new NavisRuntime({
      navisHome,
      defaultAdapter: steerAdapter,
      maxStepsPerTurn: 1,
    });
    await rt3.init();
    const s3 = await rt3.createSession({ workspacePath: workspace });
    await rt3.postMessage(s3.id, { text: "Single step", mode: "followup" });
    await new Promise((r) => setTimeout(r, 20));
    await rt3.postMessage(s3.id, {
      text: "Important follow-up steer",
      mode: "steer",
    });
    releaseStep();
    await rt3.waitForSessionIdle(s3.id);

    const s3Detail = await rt3.getSessionDetail(s3.id);
    expect(
      s3Detail.events.some(
        (e) =>
          e.type === "user.message" &&
          e.payload.source === "steer" &&
          e.payload.text === "Important follow-up steer",
      ),
    ).toBe(true);
    const endEv = s3Detail.events.find((e) => e.type === "turn.end");
    expect(endEv?.type === "turn.end" ? endEv.payload.finishReason : "").toBe(
      "max_steps",
    );
    await rt3.shutdown();
  });

  it("enforces async MCP init, secret-rotation MCP reconciliation, mid-session skill disable, child session isolation, live root autoApprove, and listSessions fault isolation", async () => {
    const fixtureServerPath = path.resolve(
      process.cwd(),
      "packages/core/test/ext/fixtures/test-mcp-server.mjs",
    );
    const localFixture = (await fs
      .access(fixtureServerPath)
      .then(() => fixtureServerPath)
      .catch(() =>
        path.resolve(process.cwd(), "test/ext/fixtures/test-mcp-server.mjs"),
      ));

    // Seed config with a hanging MCP server to verify init() does NOT block 15s
    await fs.writeFile(
      path.join(navisHome, "config.json"),
      JSON.stringify({
        providers: [],
        mcpServers: [
          {
            id: "hang_boot",
            transport: "stdio",
            command: process.execPath,
            args: ["-e", "setTimeout(() => {}, 30000);"],
            enabled: true,
          },
          {
            id: "secret_srv",
            transport: "stdio",
            command: process.execPath,
            args: [localFixture],
            env: { TEST_MCP_SECRET: "${ROTATING_MCP_KEY}" },
            enabled: true,
          },
        ],
        skillPaths: [],
        disabledSkills: [],
        defaultAutoApprove: false,
      }),
      "utf8",
    );

    // Seed workspace skill for mid-session disable check
    const skillDir = path.join(workspace, ".navis", "skills", "toggle-me");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: toggle-me\ndescription: Toggleable skill\n---\nTOGGLE_SKILL_BODY_MARKER\n",
      "utf8",
    );

    const seenRootPrompts: string[] = [];
    let childWriteApprovalPending = false;
    let releaseChildStep1!: () => void;
    const childStep1Gate = new Promise<void>((r) => {
      releaseChildStep1 = r;
    });

    const adapter = createScriptedAdapter(async function* (req) {
      const isChildTrinity =
        Boolean(req.systemPrompt?.includes("Trinity")) &&
        !req.tools?.some((t) => t.name === "delegate_task");

      if (isChildTrinity) {
        if (!req.messages.some((m) => m.role === "tool")) {
          // Wait until root disables autoApprove mid-flight before child invokes write_file!
          await childStep1Gate;
          childWriteApprovalPending = true;
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "c_child_live_auto",
            toolName: "write_file",
            argsDelta: JSON.stringify({ path: "live.txt", content: "v1" }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", delta: "Child done" };
        yield { type: "finish", finishReason: "stop" };
        return;
      }

      if (req.systemPrompt) seenRootPrompts.push(req.systemPrompt);
      const userCount = req.messages.filter((m) => m.role === "user").length;
      if (userCount === 1 && !req.messages.some((m) => m.role === "tool")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_del_live",
          toolName: "delegate_task",
          argsDelta: JSON.stringify({
            crewMember: "trinity",
            task: "Write live.txt after root disables autoApprove",
          }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }

      yield { type: "text_delta", delta: "Root reply" };
      yield { type: "finish", finishReason: "stop" };
    });

    const runtime = new NavisRuntime({
      navisHome,
      defaultAdapter: adapter,
      mcpConnectTimeoutMs: 10_000,
    });

    // 1. init() returns quickly without blocking on 10s hanging MCP server
    const initStart = Date.now();
    await runtime.init();
    expect(Date.now() - initStart).toBeLessThan(1_500);

    // 2. putSecret() reconciles secret_srv from missing-secret error -> connected; deleteSecret() reconciles back to error
    await runtime.putSecret("ROTATING_MCP_KEY", "secret-val-1");
    const afterPut = runtime
      .listMCPServers()
      .find((s) => s.config.id === "secret_srv");
    expect(afterPut?.status).toBe("connected");

    await runtime.deleteSecret("ROTATING_MCP_KEY");
    const afterDel = runtime
      .listMCPServers()
      .find((s) => s.config.id === "secret_srv");
    expect(afterDel?.status).toBe("error");
    expect(afterDel?.error).toContain("ROTATING_MCP_KEY");

    // 3. Deterministic loadSkill + mid-session toggleSkill removes loaded skill from systemPrompt
    const rootSession = await runtime.createSession({
      workspacePath: workspace,
      autoApprove: true,
    });
    await runtime.loadSkill(rootSession.id, "toggle-me");

    // Start turn with delegation (root initially has autoApprove: true)
    await runtime.postMessage(rootSession.id, {
      text: "Delegate with live autoApprove check",
      mode: "followup",
    });

    // Wait briefly for child to start, then disable root autoApprove mid-flight
    let childId: string | undefined;
    for (let i = 0; i < 40 && !childId; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const d = await runtime.getSessionDetail(rootSession.id);
      const spawned = d.events.find((e) => e.type === "subagent.spawned");
      if (spawned?.type === "subagent.spawned") {
        childId = spawned.payload.childSessionId;
      }
    }
    expect(childId).toBeTruthy();

    // Direct postMessage to child session MUST be rejected
    await expect(
      runtime.postMessage(childId!, { text: "direct", mode: "followup" }),
    ).rejects.toMatchObject({ statusCode: 400, code: "CHILD_SESSION_READ_ONLY" });

    // C-P1-5: patchSession modifying autoApprove while running MUST be rejected with 409 SESSION_BUSY
    // (while title-only rename stays allowed)
    await expect(
      runtime.patchSession(rootSession.id, { autoApprove: false }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
    const renamed = await runtime.patchSession(rootSession.id, {
      title: "Live Running Title",
    });
    expect(renamed.title).toBe("Live Running Title");

    // Mutate root metadata directly via sessionStore to verify child runtime reads live root autoApprove
    await runtime.sessionStore.patchMeta(rootSession.id, { autoApprove: false });
    releaseChildStep1();

    // Child MUST now pause for approval (proving live root autoApprove is read!)
    let detail = await runtime.getSessionDetail(rootSession.id);
    for (let i = 0; i < 50 && detail.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      detail = await runtime.getSessionDetail(rootSession.id);
    }
    expect(childWriteApprovalPending).toBe(true);
    expect(detail.status).toBe("awaiting_approval");
    const approval = detail.pendingApprovals[0]!;
    expect(approval.childSessionId).toBe(childId);

    // A different session ID cannot resolve this child's approval
    const otherSession = await runtime.createSession({ workspacePath: workspace });
    await expect(
      runtime.resolveApproval(otherSession.id, approval.approvalId, {
        decision: "allow_once",
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "APPROVAL_NOT_FOUND" });

    // Root resolves approval cleanly
    await runtime.resolveApproval(rootSession.id, approval.approvalId, {
      decision: "allow_once",
    });
    await runtime.waitForSessionIdle(rootSession.id);

    // First root prompt had loaded skill wrapped in <skill ...>...</skill>
    expect(seenRootPrompts[0]).toContain('<skill name="toggle-me"');
    expect(seenRootPrompts[0]).toContain("TOGGLE_SKILL_BODY_MARKER");

    // Disable skill mid-session -> next turn's systemPrompt omits it!
    await runtime.toggleSkill("toggle-me", false, workspace);
    await runtime.postMessage(rootSession.id, {
      text: "Check skill disabled",
      mode: "followup",
    });
    await runtime.waitForSessionIdle(rootSession.id);
    const latestRootPrompt = seenRootPrompts[seenRootPrompts.length - 1]!;
    expect(latestRootPrompt).not.toContain("TOGGLE_SKILL_BODY_MARKER");

    // 4. listSessions isolates per-session corrupted JSONL errors
    await fs.writeFile(
      path.join(navisHome, "sessions", otherSession.id, "session.jsonl"),
      "{not-valid-json\n{\"still\":\"bad\"\n",
      "utf8",
    );
    const listed = await runtime.listSessions(workspace);
    expect(listed.some((s) => s.id === rootSession.id)).toBe(true);

    // 5. shutdown() cancels in-flight hanging MCP sync cleanly
    const shutdownStart = Date.now();
    await runtime.shutdown();
    expect(Date.now() - shutdownStart).toBeLessThan(6_000);
  });

  it("recognizes IPv6 [::1] local providers without requiring API keys while rejecting missing keys for remote providers", async () => {
    const localHome = await makeTempDir("navis-ipv6-home-");
    try {
      const rt = new NavisRuntime({ navisHome: localHome });
      await rt.init();
      await rt.patchConfig({
        providers: [
          {
            id: "local-v6",
            name: "Local IPv6 Ollama",
            type: "openai-compat",
            baseUrl: "http://[::1]:1/v1",
            apiKeySecret: "MISSING_V6_KEY",
            models: [{ id: "llama3", contextWindow: 8192 }],
          },
          {
            id: "remote-cloud",
            name: "Remote Cloud",
            type: "openai-compat",
            baseUrl: "https://api.example.com/v1",
            apiKeySecret: "MISSING_REMOTE_KEY",
            models: [{ id: "cloud-1", contextWindow: 8192 }],
          },
        ],
      });

      const v6Session = await rt.createSession({
        workspacePath: workspace,
        providerId: "local-v6",
        model: "llama3",
      });
      await rt.postMessage(v6Session.id, { text: "ping", mode: "followup" });
      await rt.waitForSessionIdle(v6Session.id);
      const v6Detail = await rt.getSessionDetail(v6Session.id);
      const v6Err = v6Detail.events.find((e) => e.type === "turn.error");
      // Should fail on connection (not API_KEY_MISSING), proving [::1] is recognized as local
      expect(v6Err?.type === "turn.error" ? v6Err.payload.code : "").not.toBe(
        "API_KEY_MISSING",
      );

      const remoteSession = await rt.createSession({
        workspacePath: workspace,
        providerId: "remote-cloud",
        model: "cloud-1",
      });
      await rt.postMessage(remoteSession.id, { text: "ping", mode: "followup" });
      await rt.waitForSessionIdle(remoteSession.id);
      const remoteDetail = await rt.getSessionDetail(remoteSession.id);
      const remoteErr = remoteDetail.events.find((e) => e.type === "turn.error");
      expect(
        remoteErr?.type === "turn.error" ? remoteErr.payload.code : "",
      ).toBe("API_KEY_MISSING");

      await rt.shutdown();
    } finally {
      await fs.rm(localHome, { recursive: true, force: true });
    }
  });

  it("rejects steer with 409 SESSION_BUSY once activeTurn is closing or aborted so accepted steers are never dropped", async () => {
    const store = new SessionStore(navisHome);
    const { meta } = await store.createSession({
      workspacePath: workspace,
      title: "Closing steer guard",
      providerId: "default",
      model: "default",
      autoApprove: false,
    });

    let blockTurnEnd!: () => void;
    const turnEndGate = new Promise<void>((r) => {
      blockTurnEnd = r;
    });
    let enteredTurnEnd!: () => void;
    const enteredTurnEndPromise = new Promise<void>((r) => {
      enteredTurnEnd = r;
    });

    const origAppend = store.appendEvent.bind(store);
    store.appendEvent = async (sessionId, type, payload) => {
      if (type === "turn.end") {
        enteredTurnEnd();
        await turnEndGate;
      }
      return origAppend(sessionId, type, payload);
    };

    const adapter = createScriptedAdapter(async function* () {
      yield { type: "text_delta", delta: "Done." };
      yield { type: "finish", finishReason: "stop" };
    });

    const rt = new AgentSessionRuntime({
      sessionId: meta.id,
      rootSessionId: meta.id,
      navisHome,
      sessionStore: store,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => ({
        adapter,
        providerType: "openai-compat",
        contextWindow: 128_000,
      }),
      getTools: () => [],
      buildSystemPrompt: async () => "base prompt",
      computeContextUsage,
      shouldAutoCompact,
      compactEvents,
    });

    await rt.submitMessage({ text: "hello", mode: "followup" });
    await enteredTurnEndPromise;

    // Turn is closing (persisting turn.end): steer MUST be rejected with 409 SESSION_BUSY
    await expect(
      rt.submitMessage({ text: "too-late steer", mode: "steer" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });

    blockTurnEnd();
    await rt.waitForIdle();

    const events = await store.readEvents(meta.id);
    expect(
      events.some(
        (e) => e.type === "user.message" && e.payload.text === "too-late steer",
      ),
    ).toBe(false);
  });

  it("isolates throwing tool.preview() and tool.isBoundaryEscape() into structured tool.result errors and passes fixedOverheadTokens into computeContextUsage", async () => {
    const store = new SessionStore(navisHome);
    const { meta } = await store.createSession({
      workspacePath: workspace,
      title: "Preview & overhead test",
      providerId: "default",
      model: "default",
      autoApprove: false,
    });

    const observedOverheads: Array<number | undefined> = [];
    const throwingPreviewTool: RegisteredTool = {
      name: "bad_preview",
      description: "Throws in preview",
      inputSchema: { type: "object", properties: {} },
      source: "builtin",
      riskTier: "write",
      preview: () => {
        throw new Error("preview boom");
      },
      execute: async () => ({ ok: true, output: "never" }),
    };
    const throwingEscapeTool: RegisteredTool = {
      name: "bad_escape",
      description: "Throws in isBoundaryEscape",
      inputSchema: { type: "object", properties: {} },
      source: "builtin",
      riskTier: "read",
      isBoundaryEscape: () => {
        throw new Error("escape check boom");
      },
      execute: async () => ({ ok: true, output: "never" }),
    };

    const adapter = createScriptedAdapter(async function* (_req, idx) {
      if (idx === 0) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_prev",
          toolName: "bad_preview",
          argsDelta: "{}",
        };
        yield {
          type: "tool_call_delta",
          index: 1,
          callId: "c_esc",
          toolName: "bad_escape",
          argsDelta: "{}",
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", delta: "Recovered from pre-exec failures." };
      yield { type: "finish", finishReason: "stop" };
    });

    const rt = new AgentSessionRuntime({
      sessionId: meta.id,
      rootSessionId: meta.id,
      navisHome,
      sessionStore: store,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => ({
        adapter,
        providerType: "openai-compat",
        contextWindow: 128_000,
      }),
      getTools: () => [throwingPreviewTool, throwingEscapeTool],
      buildSystemPrompt: async () => "A".repeat(400),
      computeContextUsage: (events, contextWindow, fixedOverheadTokens) => {
        observedOverheads.push(fixedOverheadTokens);
        return computeContextUsage(events, contextWindow, fixedOverheadTokens);
      },
      shouldAutoCompact: () => false,
      compactEvents,
    });

    const res = await rt.runTurnAndWait("test throwing pre-exec hooks");
    expect(res.ok).toBe(true);
    expect(res.text).toBe("Recovered from pre-exec failures.");
    expect(observedOverheads.some((n) => typeof n === "number" && n > 100)).toBe(
      true,
    );

    const events = await store.readEvents(meta.id);
    const results = events.filter((e) => e.type === "tool.result");
    expect(results).toHaveLength(2);
    expect(
      results.some(
        (e) =>
          e.type === "tool.result" &&
          e.payload.callId === "c_prev" &&
          e.payload.ok === false &&
          e.payload.output.includes("preview boom"),
      ),
    ).toBe(true);
    expect(
      results.some(
        (e) =>
          e.type === "tool.result" &&
          e.payload.callId === "c_esc" &&
          e.payload.ok === false &&
          e.payload.output.includes("escape check boom"),
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === "turn.error")).toBe(false);
  });

  it("closes full child-session write surface (400 CHILD_SESSION_READ_ONLY), resolves cancelled child approvals without sticking root in awaiting_approval, prevents orphan children on abort/delete, and returns deleted IDs from root deleteSession", async () => {
    let releaseChildApprovalWait!: () => void;
    const childApprovalReached = new Promise<void>((r) => {
      releaseChildApprovalWait = r;
    });

    const adapter = createScriptedAdapter(async function* (req) {
      const isChildTrinity =
        Boolean(req.systemPrompt?.includes("Trinity")) &&
        !req.tools?.some((t) => t.name === "delegate_task");

      if (!isChildTrinity) {
        if (!req.messages.some((m) => m.role === "tool")) {
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "c_del_surface",
            toolName: "delegate_task",
            argsDelta: JSON.stringify({
              crewMember: "trinity",
              task: "Attempt write for child surface check",
            }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", delta: "Root finished after child cancel." };
        yield { type: "finish", finishReason: "stop" };
        return;
      }

      yield {
        type: "tool_call_delta",
        index: 0,
        callId: "c_child_w",
        toolName: "write_file",
        argsDelta: JSON.stringify({ path: "c.txt", content: "hi" }),
      };
      yield { type: "finish", finishReason: "tool_calls" };
    });

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    await runtime.init();
    const root = await runtime.createSession({ workspacePath: workspace });

    const rootStatuses: string[] = [];
    runtime.subscribeSession(root.id, (ev) => {
      if (ev.type === "session.status") rootStatuses.push(ev.status);
      if (ev.type === "approval.required" && ev.approval.childSessionId) {
        releaseChildApprovalWait();
      }
    });

    await runtime.postMessage(root.id, {
      text: "Delegate to trinity",
      mode: "followup",
    });
    await childApprovalReached;

    const awaitingDetail = await runtime.getSessionDetail(root.id);
    expect(awaitingDetail.status).toBe("awaiting_approval");
    const childId = awaitingDetail.pendingApprovals[0]?.childSessionId!;
    expect(childId).toBeTruthy();

    // ALL 5 direct write operations on child session MUST reject with 400 CHILD_SESSION_READ_ONLY
    await expect(
      runtime.postMessage(childId, { text: "direct", mode: "followup" }),
    ).rejects.toMatchObject({ statusCode: 400, code: "CHILD_SESSION_READ_ONLY" });
    await expect(
      runtime.patchSession(childId, { title: "renamed" }),
    ).rejects.toMatchObject({ statusCode: 400, code: "CHILD_SESSION_READ_ONLY" });
    await expect(runtime.compactSession(childId)).rejects.toMatchObject({
      statusCode: 400,
      code: "CHILD_SESSION_READ_ONLY",
    });
    await expect(runtime.cancelSession(childId)).rejects.toMatchObject({
      statusCode: 400,
      code: "CHILD_SESSION_READ_ONLY",
    });
    await expect(runtime.deleteSession(childId)).rejects.toMatchObject({
      statusCode: 400,
      code: "CHILD_SESSION_READ_ONLY",
    });

    // Trigger internal cancelForChildSession on root ApprovalGate -> child cancels,
    // emits tool.approval_resolved on child & parent, and root leaves awaiting_approval!
    const internalGates = (
      runtime as unknown as { approvalGates: Map<string, ApprovalGate> }
    ).approvalGates;
    internalGates.get(root.id)!.cancelForChildSession(childId, "Internal abort");

    await runtime.waitForSessionIdle(root.id);

    const rootAfter = await runtime.getSessionDetail(root.id);
    expect(rootAfter.status).toBe("idle");
    expect(rootAfter.pendingApprovals).toEqual([]);
    expect(
      rootAfter.events.some(
        (e) =>
          e.type === "tool.approval_resolved" &&
          e.payload.decision === "deny" &&
          e.payload.note?.includes("Cancelled:"),
      ),
    ).toBe(true);
    expect(rootStatuses[rootStatuses.length - 1]).toBe("idle");

    const childAfter = await runtime.getSessionDetail(childId);
    expect(
      childAfter.events.some(
        (e) =>
          e.type === "tool.approval_resolved" &&
          e.payload.decision === "deny" &&
          e.payload.note?.includes("Cancelled:"),
      ),
    ).toBe(true);

    // Pre-aborted spawnChildSession MUST NOT create any orphan child directory on disk
    const abortedController = new AbortController();
    abortedController.abort(new Error("already aborted"));
    const sessionsBefore = await runtime.sessionStore.listSessions({
      includeChildren: true,
    });
    await expect(
      runtime.spawnChildSession({
        crewMember: "smith",
        preset: MATRIX_CREW_PRESETS.smith,
        task: "should not spawn",
        parentSessionId: root.id,
        rootSessionId: root.id,
        workspacePath: workspace,
        delegationDepth: 1,
        signal: abortedController.signal,
      }),
    ).rejects.toThrow("already aborted");
    const sessionsAfter = await runtime.sessionStore.listSessions({
      includeChildren: true,
    });
    expect(sessionsAfter).toHaveLength(sessionsBefore.length);

    // Pre-aborted runTurnAndWait returns cancelled immediately without invoking LLM
    const childMetaForRun = await runtime.sessionStore.requireMeta(root.id);
    const abortTurnRt = new AgentSessionRuntime({
      sessionId: childMetaForRun.id,
      rootSessionId: childMetaForRun.id,
      navisHome,
      sessionStore: runtime.sessionStore,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => {
        throw new Error("should not call resolveLLM when pre-aborted");
      },
      getTools: () => [],
      buildSystemPrompt: async () => "base",
      computeContextUsage,
      shouldAutoCompact,
      compactEvents,
    });
    const abortedRunRes = await abortTurnRt.runTurnAndWait(
      "never runs",
      abortedController.signal,
    );
    expect(abortedRunRes.ok).toBe(false);
    expect(abortedRunRes.cancelled).toBe(true);
    expect(abortedRunRes.steps).toBe(0);

    // Deleting root cascades child deletion and returns both IDs
    const deletedIds = await runtime.deleteSession(root.id);
    expect(deletedIds).toContain(root.id);
    expect(deletedIds).toContain(childId);

    await runtime.shutdown();
  });

  it("escapes <skill> XML attributes, scrubs configured secret env vars in run_shell, guards deletingSessions TOCTOU, invalidates MCP session grants, and unifies fallback contextWindow", async () => {
    const evilSkillDir = path.join(
      workspace,
      ".navis",
      "skills",
      'evil"attr><&skill',
    );
    await fs.mkdir(evilSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(evilSkillDir, "SKILL.md"),
      "---\nname: attr-escape\ndescription: Escape attr test\n---\nBody </skill> safe\n",
      "utf8",
    );

    const seenPrompts: string[] = [];
    const adapter = createScriptedAdapter(async function* (req, idx) {
      if (req.systemPrompt) seenPrompts.push(req.systemPrompt);
      if (idx === 0) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_env_check",
          toolName: "run_shell",
          argsDelta: JSON.stringify({
            command: 'printf "%s" "$MY_CUSTOM_RUNTIME_XYZ"',
          }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", delta: "Checked env." };
      yield { type: "finish", finishReason: "stop" };
    });

    const prevCustomEnv = process.env.MY_CUSTOM_RUNTIME_XYZ;
    process.env.MY_CUSTOM_RUNTIME_XYZ = "super-secret-leak-marker";

    const runtime = new NavisRuntime({ navisHome, defaultAdapter: adapter });
    try {
      await runtime.init();
      await runtime.patchConfig({
        providers: [
          {
            id: "prov1",
            name: "Provider 1",
            type: "openai-compat",
            baseUrl: "http://127.0.0.1:9999",
            apiKeySecret: "PROV1_KEY",
            models: [
              { id: "m-keep", contextWindow: 64_000 },
              { id: "m-remove", contextWindow: 32_000 },
            ],
          },
        ],
        defaultProviderId: "prov1",
        defaultModelId: "m-remove",
      });
      await runtime.putSecret("MY_CUSTOM_RUNTIME_XYZ", "super-secret-leak-marker");

      const session = await runtime.createSession({
        workspacePath: workspace,
        providerId: "prov1",
        model: "m-remove",
        autoApprove: true,
      });

      // Remove m-remove from config -> both getSessionDetail (computeUsageForMeta) and turn runtime (resolveLLM) MUST unify on m-keep's 64_000 contextWindow!
      await runtime.patchConfig({
        providers: [
          {
            id: "prov1",
            name: "Provider 1",
            type: "openai-compat",
            baseUrl: "http://127.0.0.1:9999",
            apiKeySecret: "PROV1_KEY",
            models: [{ id: "m-keep", contextWindow: 64_000 }],
          },
        ],
        defaultProviderId: "prov1",
        defaultModelId: "m-keep",
      });

      const detailBeforeTurn = await runtime.getSessionDetail(session.id);
      expect(detailBeforeTurn.contextUsage.contextWindow).toBe(64_000);

      await runtime.loadSkill(session.id, "attr-escape");

      const emittedUsageWindows: number[] = [];
      runtime.subscribeSession(session.id, (ev) => {
        if (ev.type === "context.usage") {
          emittedUsageWindows.push(ev.usage.contextWindow);
        }
      });

      await runtime.postMessage(session.id, {
        text: "Run shell env check",
        mode: "followup",
      });
      await runtime.waitForSessionIdle(session.id);

      // Unified fallback contextWindow matches 64_000 across meta & loop
      expect(emittedUsageWindows.length).toBeGreaterThan(0);
      expect(emittedUsageWindows.every((w) => w === 64_000)).toBe(true);

      // <skill> XML source attribute escaped cleanly
      const prompt = seenPrompts[0]!;
      expect(prompt).toContain('<skill name="attr-escape" source="');
      expect(prompt).toContain("evil&quot;attr&gt;&lt;&amp;skill");
      expect(prompt).not.toContain('evil"attr><&skill');

      // Configured secret name scrubbed from run_shell env via wired getSecretEnvKeys
      const detailAfterTurn = await runtime.getSessionDetail(session.id);
      const shellRes = detailAfterTurn.events.find(
        (e) => e.type === "tool.result" && e.payload.toolName === "run_shell",
      );
      expect(shellRes?.type === "tool.result" ? shellRes.payload.output : "").not.toContain(
        "super-secret-leak-marker",
      );

      // MCP grant invalidation on patchMCPServer / reconnectMCPServer / deleteMCPServer
      const internalGates = (
        runtime as unknown as { approvalGates: Map<string, ApprovalGate> }
      ).approvalGates;
      const gate = internalGates.get(session.id)!;
      const grantSet = (gate as unknown as { sessionGrants: Set<string> })
        .sessionGrants;

      await runtime.addMCPServer({
        id: "srv_a",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        enabled: false,
      });

      grantSet.add("mcp__srv_a__tool1");
      grantSet.add("mcp__srv_b__tool2");
      await runtime.patchMCPServer("srv_a", { enabled: false });
      expect(gate.hasSessionGrant("mcp__srv_a__tool1")).toBe(false);
      expect(gate.hasSessionGrant("mcp__srv_b__tool2")).toBe(true);

      grantSet.add("mcp__srv_a__tool1");
      await runtime.reconnectMCPServer("srv_a");
      expect(gate.hasSessionGrant("mcp__srv_a__tool1")).toBe(false);
      expect(gate.hasSessionGrant("mcp__srv_b__tool2")).toBe(true);

      grantSet.add("mcp__srv_a__tool1");
      await runtime.deleteMCPServer("srv_a");
      expect(gate.hasSessionGrant("mcp__srv_a__tool1")).toBe(false);
      expect(gate.hasSessionGrant("mcp__srv_b__tool2")).toBe(true);

      // deletingSessions TOCTOU guard blocks postMessage, patchSession, compactSession, and duplicate deleteSession with 409 SESSION_BUSY
      let releaseDel!: () => void;
      const delGate = new Promise<void>((r) => {
        releaseDel = r;
      });
      let enteredDel!: () => void;
      const enteredDelPromise = new Promise<void>((r) => {
        enteredDel = r;
      });
      const origDelete = runtime.sessionStore.deleteSession.bind(
        runtime.sessionStore,
      );
      runtime.sessionStore.deleteSession = async (id) => {
        enteredDel();
        await delGate;
        return origDelete(id);
      };

      const delPromise = runtime.deleteSession(session.id);
      await enteredDelPromise;

      await expect(
        runtime.postMessage(session.id, { text: "race", mode: "followup" }),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      await expect(
        runtime.patchSession(session.id, { title: "race" }),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      await expect(runtime.compactSession(session.id)).rejects.toMatchObject({
        statusCode: 409,
        code: "SESSION_BUSY",
      });
      await expect(runtime.deleteSession(session.id)).rejects.toMatchObject({
        statusCode: 409,
        code: "SESSION_BUSY",
      });

      releaseDel();
      const deleted = await delPromise;
      expect(deleted).toEqual([session.id]);

      await runtime.shutdown();
    } finally {
      if (prevCustomEnv === undefined) {
        delete process.env.MY_CUSTOM_RUNTIME_XYZ;
      } else {
        process.env.MY_CUSTOM_RUNTIME_XYZ = prevCustomEnv;
      }
    }
  });

  it("suppresses phantom parent approval.required events if a child approval is cancelled while onRequested disk persistence is in flight", async () => {
    const runtime = new NavisRuntime({
      navisHome,
      defaultAdapter: createScriptedAdapter(async function* (req) {
        const isChildTrinity =
          Boolean(req.systemPrompt?.includes("Trinity")) &&
          !req.tools?.some((t) => t.name === "delegate_task");

        if (!isChildTrinity) {
          if (!req.messages.some((m) => m.role === "tool")) {
            yield {
              type: "tool_call_delta",
              index: 0,
              callId: "c_del_phantom",
              toolName: "delegate_task",
              argsDelta: JSON.stringify({
                crewMember: "trinity",
                task: "Write phantom.txt",
              }),
            };
            yield { type: "finish", finishReason: "tool_calls" };
            return;
          }
          yield { type: "text_delta", delta: "Done." };
          yield { type: "finish", finishReason: "stop" };
          return;
        }

        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_phantom_write",
          toolName: "write_file",
          argsDelta: JSON.stringify({ path: "phantom.txt", content: "x" }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
      }),
    });

    await runtime.init();
    const root = await runtime.createSession({ workspacePath: workspace });

    const parentApprovalEvents: SSEEvent[] = [];
    runtime.subscribeSession(root.id, (ev) => {
      if (ev.type === "approval.required") {
        parentApprovalEvents.push(ev);
      }
    });

    const origAppend = runtime.sessionStore.appendEvent.bind(
      runtime.sessionStore,
    );
    const internalGates = (
      runtime as unknown as { approvalGates: Map<string, ApprovalGate> }
    ).approvalGates;

    // Cancel the child's pending approval inside the child's tool.approval_requested disk append
    runtime.sessionStore.appendEvent = async (sessionId, type, payload) => {
      const res = await origAppend(sessionId, type, payload);
      if (sessionId !== root.id && type === "tool.approval_requested") {
        internalGates.get(root.id)?.cancelForChildSession(
          sessionId,
          "Cancelled during disk write",
        );
      }
      return res;
    };

    await runtime.postMessage(root.id, {
      text: "Trigger phantom race",
      mode: "followup",
    });
    await runtime.waitForSessionIdle(root.id);

    // Parent MUST NOT have emitted a phantom approval.required SSE event
    expect(parentApprovalEvents).toHaveLength(0);
    const rootDetail = await runtime.getSessionDetail(root.id);
    expect(rootDetail.status).toBe("idle");
    expect(rootDetail.pendingApprovals).toEqual([]);

    await runtime.shutdown();
  });

  it("applies per-turn cooldown when auto-compaction returns uncompactable instead of thrashing every step (C-P0-2)", async () => {
    const store = new SessionStore(navisHome);
    const { meta } = await store.createSession({
      workspacePath: workspace,
      title: "Compaction Cooldown Test",
      providerId: "default",
      model: "default",
      autoApprove: false,
    });

    let compactCallCount = 0;
    const readTool: RegisteredTool = {
      name: "noop_read",
      description: "Fast read-only tool",
      inputSchema: { type: "object", properties: {} },
      source: "builtin",
      riskTier: "read",
      execute: async () => ({ ok: true, output: "ok" }),
    };

    const adapter = createScriptedAdapter(async function* (_req, idx) {
      if (idx < 3) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: `c_${idx}`,
          toolName: "noop_read",
          argsDelta: "{}",
        };
        yield {
          type: "usage",
          usage: { promptTokens: 820, completionTokens: 20, totalTokens: 840 },
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", delta: "Finished 4 steps." };
      yield {
        type: "usage",
        usage: { promptTokens: 825, completionTokens: 20, totalTokens: 845 },
      };
      yield { type: "finish", finishReason: "stop" };
    });

    const rt = new AgentSessionRuntime({
      sessionId: meta.id,
      rootSessionId: meta.id,
      navisHome,
      sessionStore: store,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => ({
        adapter,
        providerType: "openai-compat",
        contextWindow: 1000,
      }),
      getTools: () => [readTool],
      buildSystemPrompt: async () => "base",
      computeContextUsage: () => ({
        usedTokens: 840,
        contextWindow: 1000,
        ratio: 0.84,
      }),
      shouldAutoCompact,
      compactEvents: async () => {
        compactCallCount++;
        return {
          compacted: false,
          contextUsage: {
            usedTokens: 840,
            contextWindow: 1000,
            ratio: 0.84,
          },
        };
      },
    });

    const result = await rt.runTurnAndWait("Run 4 uncompactable steps");
    expect(result.ok).toBe(true);
    expect(result.steps).toBe(4);
    // Called only ONCE in the 4-step turn instead of thrashing on all 4 steps!
    expect(compactCallCount).toBe(1);
  });

  it("rechecks signal.aborted across assistant.message, readEvents, and tool.call I/O windows to prevent swallowed cancels or ghost tool calls (C-P0-3)", async () => {
    // Case A: abort arrives while persisting assistant.message (no tool calls) -> MUST emit turn.cancelled, NOT turn.end
    const storeA = new SessionStore(navisHome);
    const { meta: metaA } = await storeA.createSession({
      workspacePath: workspace,
      providerId: "default",
      model: "default",
      autoApprove: false,
    });
    const adapterA = createScriptedAdapter(async function* () {
      yield { type: "text_delta", delta: "Final reply" };
      yield { type: "finish", finishReason: "stop" };
    });
    const rtA = new AgentSessionRuntime({
      sessionId: metaA.id,
      rootSessionId: metaA.id,
      navisHome,
      sessionStore: storeA,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => ({
        adapter: adapterA,
        providerType: "openai-compat",
        contextWindow: 128_000,
      }),
      getTools: () => [],
      buildSystemPrompt: async () => "base",
      computeContextUsage,
      shouldAutoCompact: () => false,
      compactEvents,
    });
    const acA = new AbortController();
    const origAppendA = storeA.appendEvent.bind(storeA);
    storeA.appendEvent = async (sessionId, type, payload) => {
      const ev = await origAppendA(sessionId, type, payload);
      if (type === "assistant.message") {
        acA.abort(new Error("Cancelled during assistant.message write"));
      }
      return ev;
    };
    const resA = await rtA.runTurnAndWait("hello", acA.signal);
    expect(resA.ok).toBe(false);
    expect(resA.cancelled).toBe(true);
    const eventsA = await storeA.readEvents(metaA.id);
    expect(eventsA.some((e) => e.type === "turn.cancelled")).toBe(true);
    expect(eventsA.some((e) => e.type === "turn.end")).toBe(false);

    // Case B: abort arrives during readEvents after assistant.message with tool calls -> ZERO ghost tool.call events written
    const storeB = new SessionStore(navisHome);
    const { meta: metaB } = await storeB.createSession({
      workspacePath: workspace,
      providerId: "default",
      model: "default",
      autoApprove: false,
    });
    const adapterB = createScriptedAdapter(async function* () {
      yield {
        type: "tool_call_delta",
        index: 0,
        callId: "c_ghost_1",
        toolName: "read_file",
        argsDelta: JSON.stringify({ path: "readme.txt" }),
      };
      yield {
        type: "tool_call_delta",
        index: 1,
        callId: "c_ghost_2",
        toolName: "read_file",
        argsDelta: JSON.stringify({ path: "readme.txt" }),
      };
      yield { type: "finish", finishReason: "tool_calls" };
    });
    const rtB = new AgentSessionRuntime({
      sessionId: metaB.id,
      rootSessionId: metaB.id,
      navisHome,
      sessionStore: storeB,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => ({
        adapter: adapterB,
        providerType: "openai-compat",
        contextWindow: 128_000,
      }),
      getTools: () => [],
      buildSystemPrompt: async () => "base",
      computeContextUsage,
      shouldAutoCompact: () => false,
      compactEvents,
    });
    const acB = new AbortController();
    let sawAssistantB = false;
    const origAppendB = storeB.appendEvent.bind(storeB);
    storeB.appendEvent = async (sessionId, type, payload) => {
      const ev = await origAppendB(sessionId, type, payload);
      if (type === "assistant.message") {
        sawAssistantB = true;
      }
      return ev;
    };
    const origReadB = storeB.readEvents.bind(storeB);
    storeB.readEvents = async (sessionId, afterSeq) => {
      const evs = await origReadB(sessionId, afterSeq);
      if (sawAssistantB && !acB.signal.aborted) {
        acB.abort(new Error("Cancelled during post-assistant readEvents"));
      }
      return evs;
    };
    const resB = await rtB.runTurnAndWait("run tools", acB.signal);
    expect(resB.ok).toBe(false);
    expect(resB.cancelled).toBe(true);
    const eventsB = await origReadB(metaB.id);
    expect(eventsB.filter((e) => e.type === "tool.call")).toHaveLength(0);
    expect(eventsB.some((e) => e.type === "turn.cancelled")).toBe(true);

    // Case C: abort arrives during 1st tool.call write -> 2nd ghost tool.call is NEVER written
    const storeC = new SessionStore(navisHome);
    const { meta: metaC } = await storeC.createSession({
      workspacePath: workspace,
      providerId: "default",
      model: "default",
      autoApprove: false,
    });
    const adapterC = createScriptedAdapter(async function* () {
      yield {
        type: "tool_call_delta",
        index: 0,
        callId: "c_first",
        toolName: "read_file",
        argsDelta: JSON.stringify({ path: "readme.txt" }),
      };
      yield {
        type: "tool_call_delta",
        index: 1,
        callId: "c_second_never",
        toolName: "read_file",
        argsDelta: JSON.stringify({ path: "readme.txt" }),
      };
      yield { type: "finish", finishReason: "tool_calls" };
    });
    const rtC = new AgentSessionRuntime({
      sessionId: metaC.id,
      rootSessionId: metaC.id,
      navisHome,
      sessionStore: storeC,
      approvalGate: new ApprovalGate(),
      resolveLLM: () => ({
        adapter: adapterC,
        providerType: "openai-compat",
        contextWindow: 128_000,
      }),
      getTools: () => [],
      buildSystemPrompt: async () => "base",
      computeContextUsage,
      shouldAutoCompact: () => false,
      compactEvents,
    });
    const acC = new AbortController();
    const origAppendC = storeC.appendEvent.bind(storeC);
    storeC.appendEvent = async (sessionId, type, payload) => {
      const ev = await origAppendC(sessionId, type, payload);
      if (type === "tool.call") {
        acC.abort(new Error("Cancelled after 1st tool.call"));
      }
      return ev;
    };
    const resC = await rtC.runTurnAndWait("run two tools", acC.signal);
    expect(resC.ok).toBe(false);
    expect(resC.cancelled).toBe(true);
    const eventsC = await storeC.readEvents(metaC.id);
    const toolCallsC = eventsC.filter((e) => e.type === "tool.call");
    expect(toolCallsC).toHaveLength(1);
    expect(eventsC.some((e) => e.type === "turn.cancelled")).toBe(true);
  });

  it("enforces NavisRuntime guards: patchSession busy checks, deletingSessions on resolveApproval/loadSkill/subscribeSession, structured loadSkill errors, createSession workspace & fallback provider, maxStepsPerTurn safe exit, and onWarning wiring (C-P1-5, C-P1-6, P2)", async () => {
    // Seed a real skill and a disabled skill
    const enabledSkillDir = path.join(workspace, ".navis", "skills", "real-skill");
    const disabledSkillDir = path.join(workspace, ".navis", "skills", "paused-skill");
    await fs.mkdir(enabledSkillDir, { recursive: true });
    await fs.mkdir(disabledSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(enabledSkillDir, "SKILL.md"),
      "---\nname: real-skill\ndescription: Real skill\n---\nReal body </skill  > safe\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(disabledSkillDir, "SKILL.md"),
      "---\nname: paused-skill\ndescription: Paused skill\n---\nPaused body\n",
      "utf8",
    );

    // Seed corrupt config.json before init() to test C-P0-4 + P2 onWarning wiring
    const warnHome = await makeTempDir("navis-warn-home-");
    await fs.writeFile(
      path.join(warnHome, "config.json"),
      "{corrupt json",
      "utf8",
    );

    const observedWarnings: Array<{ code: string; message: string; sessionId?: string }> = [];
    let releaseApprovalStep!: () => void;
    const approvalStepGate = new Promise<void>((r) => {
      releaseApprovalStep = r;
    });
    let compactFailCount = 0;

    const adapter = createScriptedAdapter(async function* (req, _idx) {
      if (req.systemPrompt?.includes("context compaction assistant")) {
        compactFailCount++;
        throw new Error("Simulated transient compaction outage");
      }
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      if (lastUser?.content.includes("trigger-approval")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_apr_busy",
          toolName: "write_file",
          argsDelta: JSON.stringify({ path: "busy.txt", content: "x" }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      if (lastUser?.content.includes("trigger-max-steps")) {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_max_step",
          toolName: "read_file",
          argsDelta: JSON.stringify({ path: "readme.txt" }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
        return;
      }
      if (lastUser?.content.includes("wait-step")) {
        await approvalStepGate;
      }
      yield { type: "text_delta", delta: "ok" };
      yield {
        type: "usage",
        usage: { promptTokens: 8200, completionTokens: 300, totalTokens: 8500 },
      };
      yield { type: "finish", finishReason: "stop" };
    });

    const runtime = new NavisRuntime({
      navisHome: warnHome,
      defaultAdapter: adapter,
      maxStepsPerTurn: 1,
      onWarning: (w) => observedWarnings.push(w),
    });

    try {
      await runtime.init();
      // P2: ConfigStore quarantine warning surfaced to runtime onWarning & getWarnings()
      expect(
        observedWarnings.some((w) => w.code === "CONFIG_CORRUPT_QUARANTINED"),
      ).toBe(true);
      expect(
        runtime.getWarnings().some((w) => w.code === "CONFIG_CORRUPT_QUARANTINED"),
      ).toBe(true);

      // C-P1-6: createSession validates workspacePath exists and is a directory
      await expect(
        runtime.createSession({
          workspacePath: path.join(workspace, "does-not-exist-dir"),
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_WORKSPACE_PATH" });

      await expect(
        runtime.createSession({
          workspacePath: path.join(workspace, "readme.txt"),
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_WORKSPACE_PATH" });

      // C-P1-6: stale defaultProviderId pointing to a deleted provider falls back safely
      await runtime.patchConfig({
        providers: [
          {
            id: "alive-prov",
            name: "Alive",
            type: "openai-compat",
            baseUrl: "http://127.0.0.1:9999",
            apiKeySecret: "ALIVE_KEY",
            models: [{ id: "alive-model", contextWindow: 10_000 }],
          },
        ],
        defaultProviderId: "deleted-provider",
        defaultModelId: "deleted-model",
      });

      const fallbackSession = await runtime.createSession({
        workspacePath: workspace,
      });
      expect(fallbackSession.providerId).toBe("alive-prov");
      expect(fallbackSession.model).toBe("alive-model");

      // Explicit model with stale defaultProviderId also falls back to configured provider
      const explicitModelSession = await runtime.createSession({
        workspacePath: workspace,
        model: "alive-model",
      });
      expect(explicitModelSession.providerId).toBe("alive-prov");
      expect(explicitModelSession.model).toBe("alive-model");

      // C-P1-5: loadSkill uses structured check (not substring "disabled" matching!)
      await runtime.toggleSkill("paused-skill", false, workspace);
      await expect(
        runtime.loadSkill(fallbackSession.id, "disabled-phantom-name"),
      ).rejects.toMatchObject({ statusCode: 404, code: "SKILL_NOT_FOUND" });
      await expect(
        runtime.loadSkill(fallbackSession.id, "paused-skill"),
      ).rejects.toMatchObject({ statusCode: 400, code: "SKILL_DISABLED" });
      await expect(
        runtime.loadSkill(fallbackSession.id, "   "),
      ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_SKILL_NAME" });

      // Load real skill and verify </skill  > breakout with spaces is neutralized
      await runtime.loadSkill(fallbackSession.id, "real-skill");

      // C-P1-5: patchSession rejects providerId/model/autoApprove while awaiting_approval (409 SESSION_BUSY)
      await runtime.postMessage(fallbackSession.id, {
        text: "trigger-approval",
        mode: "followup",
      });
      let detail = await runtime.getSessionDetail(fallbackSession.id);
      for (let i = 0; i < 40 && detail.status !== "awaiting_approval"; i++) {
        await new Promise((r) => setTimeout(r, 20));
        detail = await runtime.getSessionDetail(fallbackSession.id);
      }
      expect(detail.status).toBe("awaiting_approval");

      await expect(
        runtime.patchSession(fallbackSession.id, { model: "alive-model" }),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      await expect(
        runtime.patchSession(fallbackSession.id, { providerId: "alive-prov" }),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      await expect(
        runtime.patchSession(fallbackSession.id, { autoApprove: true }),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      // Title-only patch remains allowed
      const titlePatched = await runtime.patchSession(fallbackSession.id, {
        title: "Allowed During Approval",
      });
      expect(titlePatched.title).toBe("Allowed During Approval");

      await runtime.cancelSession(fallbackSession.id);

      // P2: AUTO_COMPACTION_DEGRADED warning surfaced to runtime onWarning
      for (const t of ["T1", "T2", "T3", "T4"]) {
        await runtime.postMessage(fallbackSession.id, {
          text: t,
          mode: "followup",
        });
        await runtime.waitForSessionIdle(fallbackSession.id);
      }
      expect(compactFailCount).toBeGreaterThanOrEqual(1);
      expect(
        observedWarnings.some(
          (w) =>
            w.code === "AUTO_COMPACTION_DEGRADED" &&
            w.sessionId === fallbackSession.id,
        ),
      ).toBe(true);

      // C-P1-5: maxStepsPerTurn exit path guards resolveLLM failure and emits context.usage SSE event
      const maxStepsStore = new SessionStore(warnHome);
      const { meta: maxMeta } = await maxStepsStore.createSession({
        workspacePath: workspace,
        providerId: "ephemeral-prov",
        model: "ephemeral-model",
        autoApprove: true,
      });
      let resolveCalls = 0;
      const sseFrames: SSEEvent[] = [];
      const maxStepTool: RegisteredTool = {
        name: "fast_read",
        description: "read",
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
        riskTier: "read",
        execute: async () => ({ ok: true, output: "data" }),
      };
      const maxStepRt = new AgentSessionRuntime({
        sessionId: maxMeta.id,
        rootSessionId: maxMeta.id,
        navisHome: warnHome,
        sessionStore: maxStepsStore,
        approvalGate: new ApprovalGate(),
        resolveLLM: () => {
          resolveCalls++;
          if (resolveCalls > 1) {
            throw new Error("Provider deleted mid-turn");
          }
          return {
            adapter: createScriptedAdapter(async function* () {
              yield {
                type: "tool_call_delta",
                index: 0,
                callId: "c_ms",
                toolName: "fast_read",
                argsDelta: "{}",
              };
              yield { type: "finish", finishReason: "tool_calls" };
            }),
            providerType: "openai-compat",
            contextWindow: 4096,
          };
        },
        getTools: () => [maxStepTool],
        buildSystemPrompt: async () => "base",
        computeContextUsage,
        shouldAutoCompact: () => false,
        compactEvents,
        emitEvent: (ev) => sseFrames.push(ev),
        maxStepsPerTurn: 1,
      });
      const maxRes = await maxStepRt.runTurnAndWait("hit max steps");
      expect(maxRes.ok).toBe(true);
      expect(maxRes.steps).toBe(1);
      const turnEndIdx = sseFrames.findIndex(
        (e) => e.type === "session.event" && e.event.type === "turn.end",
      );
      expect(turnEndIdx).toBeGreaterThan(0);
      // context.usage MUST be emitted right before turn.end on maxStepsPerTurn exit
      expect(sseFrames[turnEndIdx - 1]?.type).toBe("context.usage");
      const endFrame = sseFrames[turnEndIdx];
      expect(
        endFrame?.type === "session.event" &&
          endFrame.event.type === "turn.end" &&
          endFrame.event.payload.finishReason,
      ).toBe("max_steps");

      // C-P1-5: deletingSessions guard on resolveApproval, loadSkill, and subscribeSession
      let releaseDel!: () => void;
      const delGate = new Promise<void>((r) => {
        releaseDel = r;
      });
      let enteredDel!: () => void;
      const enteredDelPromise = new Promise<void>((r) => {
        enteredDel = r;
      });
      const origDelete = runtime.sessionStore.deleteSession.bind(
        runtime.sessionStore,
      );
      runtime.sessionStore.deleteSession = async (id) => {
        enteredDel();
        await delGate;
        return origDelete(id);
      };

      const delPromise = runtime.deleteSession(explicitModelSession.id);
      await enteredDelPromise;

      await expect(
        runtime.resolveApproval(explicitModelSession.id, "apr_any", {
          decision: "allow_once",
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      await expect(
        runtime.loadSkill(explicitModelSession.id, "real-skill"),
      ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_BUSY" });
      expect(() =>
        runtime.subscribeSession(explicitModelSession.id, () => undefined),
      ).toThrow(/being deleted/);

      releaseDel();
      await delPromise;
      releaseApprovalStep();
      await runtime.shutdown();
    } finally {
      await fs.rm(warnHome, { recursive: true, force: true });
    }
  });

  it("never executes tool or duplicates tool.approval_resolved when cancelled during onResolved or parentBubble.onProgress (C-P1-1 follow-up)", async () => {
    // 1. Cancel root turn while tool.approval_resolved is being persisted -> write_file must NEVER execute on disk
    const runtime = new NavisRuntime({
      navisHome,
      defaultAdapter: createScriptedAdapter(async function* () {
        yield {
          type: "tool_call_delta",
          index: 0,
          callId: "c_cancel_on_resolved",
          toolName: "write_file",
          argsDelta: JSON.stringify({
            path: "must-not-exist.txt",
            content: "mutated after cancel",
          }),
        };
        yield { type: "finish", finishReason: "tool_calls" };
      }),
    });
    await runtime.init();
    const session = await runtime.createSession({ workspacePath: workspace });

    await runtime.postMessage(session.id, {
      text: "Write file",
      mode: "followup",
    });

    let detail = await runtime.getSessionDetail(session.id);
    for (let i = 0; i < 40 && detail.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      detail = await runtime.getSessionDetail(session.id);
    }
    expect(detail.status).toBe("awaiting_approval");
    const approvalId = detail.pendingApprovals[0]!.approvalId;

    let enteredResolveWrite!: () => void;
    const enteredResolveWritePromise = new Promise<void>((r) => {
      enteredResolveWrite = r;
    });
    let releaseResolveWrite!: () => void;
    const resolveWriteGate = new Promise<void>((r) => {
      releaseResolveWrite = r;
    });

    const origAppend = runtime.sessionStore.appendEvent.bind(
      runtime.sessionStore,
    );
    runtime.sessionStore.appendEvent = async (sid, type, payload) => {
      if (sid === session.id && type === "tool.approval_resolved") {
        enteredResolveWrite();
        await resolveWriteGate;
      }
      return origAppend(sid, type, payload);
    };

    const resolvePromise = runtime.resolveApproval(session.id, approvalId, {
      decision: "allow_once",
    });
    await enteredResolveWritePromise;

    // Trigger cancel while tool.approval_resolved persistence is in flight
    const cancelPromise = runtime.cancelSession(session.id);
    releaseResolveWrite();

    await resolvePromise;
    await cancelPromise;

    // File must NEVER have been written to disk
    await expect(
      fs.access(path.join(workspace, "must-not-exist.txt")),
    ).rejects.toThrow();

    const after = await runtime.getSessionDetail(session.id);
    expect(after.status).toBe("idle");
    expect(
      after.events.filter((e) => e.type === "tool.approval_resolved"),
    ).toHaveLength(1);
    expect(after.events.some((e) => e.type === "turn.cancelled")).toBe(true);
    await runtime.shutdown();

    // 2. Abort during parentBubble.onProgress right before tool.execute -> tool.execute NEVER runs & no duplicate tool.approval_resolved
    const store2 = new SessionStore(navisHome);
    const { meta: childMeta } = await store2.createSession({
      workspacePath: workspace,
      providerId: "default",
      model: "default",
      autoApprove: false,
      parentSessionId: "root-parent-id",
      crewMember: "trinity",
    });
    const gate2 = new ApprovalGate();
    let executed = false;
    const guardedTool: RegisteredTool = {
      name: "write_guarded",
      description: "Guarded write tool",
      inputSchema: { type: "object", properties: {} },
      source: "builtin",
      riskTier: "write",
      execute: async () => {
        executed = true;
        return { ok: true, output: "should not execute" };
      },
    };
    const ac2 = new AbortController();
    let parentResolvedCount = 0;

    const childRt = new AgentSessionRuntime({
      sessionId: childMeta.id,
      rootSessionId: "root-parent-id",
      navisHome,
      sessionStore: store2,
      approvalGate: gate2,
      resolveLLM: () => ({
        adapter: createScriptedAdapter(async function* () {
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "c_prog_abort",
            toolName: "write_guarded",
            argsDelta: "{}",
          };
          yield { type: "finish", finishReason: "tool_calls" };
        }),
        providerType: "openai-compat",
        contextWindow: 128_000,
      }),
      getTools: () => [guardedTool],
      buildSystemPrompt: async () => "base",
      computeContextUsage,
      shouldAutoCompact: () => false,
      compactEvents,
      delegationDepth: 1,
      crewMember: "trinity",
      parentBubble: {
        onApprovalRequested: async () => undefined,
        onApprovalPending: async (approval) => {
          // Approve immediately once pending
          void gate2.resolve(approval.approvalId, "allow_once");
        },
        onApprovalResolved: async () => {
          parentResolvedCount++;
        },
        onProgress: async (statusText) => {
          if (statusText.includes("running write_guarded")) {
            ac2.abort(new Error("Aborted during onProgress"));
            await new Promise((r) => setTimeout(r, 10));
          }
        },
      },
    });

    const childRes = await childRt.runTurnAndWait("run guarded write", ac2.signal);
    expect(childRes.ok).toBe(false);
    expect(childRes.cancelled).toBe(true);
    expect(executed).toBe(false);
    expect(parentResolvedCount).toBe(1);

    const childEvents = await store2.readEvents(childMeta.id);
    expect(
      childEvents.filter((e) => e.type === "tool.approval_resolved"),
    ).toHaveLength(1);
    expect(childEvents.some((e) => e.type === "turn.cancelled")).toBe(true);
  });
});
