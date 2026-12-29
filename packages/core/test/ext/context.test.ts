import { describe, expect, it, vi } from "vitest";
import {
  AUTO_COMPACT_RATIO,
  CHARS_PER_TOKEN_ESTIMATE,
  ContextCompactedPayloadSchema,
  type DurableSessionEvent,
} from "@navis/shared";
import type { LLMAdapter, LLMRequest, LLMStreamChunk } from "../../src/llm/types.js";
import {
  compactEvents,
  computeContextUsage,
  estimateEventTokens,
  estimateTokens,
  shouldAutoCompact,
} from "../../src/context/index.js";
import { deriveModelMessages } from "../../src/session/derive-messages.js";

function makeTurnEvents(
  startSeq: number,
  turnId: string,
  userText: string,
  assistantText: string,
  options?: {
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
    toolOutput?: string;
    incomplete?: boolean;
  },
): DurableSessionEvent[] {
  const ts = "2026-12-29T00:00:00.000Z";
  let seq = startSeq;
  const events: DurableSessionEvent[] = [
    { seq: seq++, ts, type: "turn.start", payload: { turnId } },
    { seq: seq++, ts, type: "user.message", payload: { text: userText, source: "user" } },
  ];

  if (!options?.incomplete) {
    if (options?.toolOutput !== undefined) {
      events.push({
        seq: seq++,
        ts,
        type: "assistant.message",
        payload: {
          text: "",
          toolCalls: [{ callId: `call-${turnId}`, toolName: "read_file", args: { path: "README.md" } }],
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      });
      events.push({
        seq: seq++,
        ts,
        type: "tool.result",
        payload: {
          callId: `call-${turnId}`,
          toolName: "read_file",
          ok: true,
          output: options.toolOutput,
          durationMs: 12,
        },
      });
    }

    events.push({
      seq: seq++,
      ts,
      type: "assistant.message",
      payload: {
        text: assistantText,
        usage: options?.usage,
        providerId: "deepseek",
        model: "deepseek-chat",
      },
    });
    events.push({
      seq: seq++,
      ts,
      type: "turn.end",
      payload: { turnId, steps: 1 },
    });
  }

  return events;
}

function createFakeAdapter(
  chunks: LLMStreamChunk[],
  onRequest?: (req: LLMRequest) => void,
): LLMAdapter {
  return {
    providerType: "openai-compat",
    async *streamChat(req, signal) {
      onRequest?.(req);
      for (const chunk of chunks) {
        if (signal.aborted) {
          throw new Error("Aborted");
        }
        yield chunk;
      }
    },
  };
}

describe("context management", () => {
  it("estimates tokens with mixed ASCII/CJK weights instead of underestimating CJK (C-P0-2)", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("1234567")).toBe(Math.ceil(7 / CHARS_PER_TOKEN_ESTIMATE));
    // 4 CJK chars (>= 1.5 tok/char -> 6) + 5 ASCII chars (5/3.5 ~= 1.43) -> ceil(7.43) = 8
    expect(estimateTokens("你好世界hello")).toBe(8);
    // Pure Chinese must estimate >= 1.5 tokens per char (preventing 5-6x underestimation)
    const pureChinese = "中文上下文压缩测试文本".repeat(10); // 100 CJK chars
    expect(estimateTokens(pureChinese)).toBeGreaterThanOrEqual(
      Math.ceil(pureChinese.length * 1.5),
    );
    // Japanese kana + Korean hangul are also weighted as CJK (>= 1.5 tok/char)
    const kanaHangul = "こんにちは안녕하세요"; // 10 chars
    expect(estimateTokens(kanaHangul)).toBeGreaterThanOrEqual(15);
  });

  it("evaluates shouldAutoCompact against AUTO_COMPACT_RATIO (0.80)", () => {
    expect(
      shouldAutoCompact({ usedTokens: 799, contextWindow: 1000, ratio: 0.799 }),
    ).toBe(false);
    expect(
      shouldAutoCompact({
        usedTokens: 800,
        contextWindow: 1000,
        ratio: AUTO_COMPACT_RATIO,
      }),
    ).toBe(true);
    expect(
      shouldAutoCompact({ usedTokens: 950, contextWindow: 1000, ratio: 0.95 }),
    ).toBe(true);
  });

  it("computes context usage from last assistant usage plus trailing event estimates", () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const events: DurableSessionEvent[] = [
      ...makeTurnEvents(1, "t1", "hello", "world", {
        usage: { promptTokens: 400, completionTokens: 100, totalTokens: 500 },
      }),
      {
        seq: 5,
        ts,
        type: "user.message",
        payload: { text: "a".repeat(35), source: "user" },
      },
      {
        seq: 6,
        ts,
        type: "tool.result",
        payload: {
          callId: "c1",
          toolName: "read_file",
          ok: true,
          output: "b".repeat(70),
          durationMs: 5,
        },
      },
    ];

    const usage = computeContextUsage(events, 1000);
    // 400 + 100 + ceil(35/3.5)=10 + ceil(70/3.5)=20 = 530
    expect(usage.usedTokens).toBe(530);
    expect(usage.contextWindow).toBe(1000);
    expect(usage.ratio).toBeCloseTo(0.53);
  });

  it("uses post-compaction anchor tokensAfter until a new assistant usage arrives", () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const events: DurableSessionEvent[] = [
      ...makeTurnEvents(1, "t1", "old prompt", "old answer", {
        usage: { promptTokens: 900, completionTokens: 50, totalTokens: 950 },
      }),
      {
        seq: 5,
        ts,
        type: "context.compacted",
        payload: {
          summary: "## Goal\nShort summary",
          compactedThroughSeq: 4,
          tokensBefore: 950,
          tokensAfter: 120,
        },
      },
      {
        seq: 6,
        ts,
        type: "user.message",
        payload: { text: "x".repeat(35), source: "user" },
      },
    ];

    const afterCompact = computeContextUsage(events, 1000);
    // Ignores pre-compaction 950; starts from tokensAfter (120) + 10 = 130
    expect(afterCompact.usedTokens).toBe(130);
    expect(afterCompact.ratio).toBeCloseTo(0.13);

    // Once a new assistant.message with usage arrives after compaction, use it!
    events.push({
      seq: 7,
      ts,
      type: "assistant.message",
      payload: {
        text: "fresh reply",
        usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240 },
        providerId: "deepseek",
        model: "deepseek-chat",
      },
    });
    const afterNewAssistant = computeContextUsage(events, 1000);
    expect(afterNewAssistant.usedTokens).toBe(240);
  });

  it("does not compact when there are 2 or fewer complete turns", async () => {
    const events: DurableSessionEvent[] = [
      ...makeTurnEvents(1, "t1", "first question", "first answer"),
      ...makeTurnEvents(5, "t2", "second question", "second answer"),
    ];
    const spy = vi.fn();
    const adapter = createFakeAdapter(
      [{ type: "text_delta", delta: "should not run" }],
      spy,
    );

    const result = await compactEvents({
      events,
      contextWindow: 4000,
      adapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
    });

    expect(result.compacted).toBe(false);
    expect(result.payload).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it("compacts earlier turns while keeping the last 2 complete turns (plus open turn) intact without mutating input", async () => {
    const turn1 = makeTurnEvents(
      2,
      "t1",
      "Inspect package.json for dependencies",
      "Found zod and vitest in package.json.",
      { toolOutput: '{"dependencies":{"zod":"^3.25"}}' },
    );
    const turn2Start = turn1[turn1.length - 1]!.seq + 1;
    const turn2 = makeTurnEvents(
      turn2Start,
      "t2",
      "Check tsconfig.base.json",
      "Uses NodeNext ESM with strict mode.",
    );
    const turn3Start = turn2[turn2.length - 1]!.seq + 1;
    const turn3 = makeTurnEvents(
      turn3Start,
      "t3",
      "KEPT_TURN_3_PROMPT",
      "KEPT_TURN_3_ANSWER",
    );
    const turn4Start = turn3[turn3.length - 1]!.seq + 1;
    const turn4 = makeTurnEvents(
      turn4Start,
      "t4",
      "KEPT_TURN_4_PROMPT",
      "KEPT_TURN_4_ANSWER",
      { usage: { promptTokens: 3200, completionTokens: 200, totalTokens: 3400 } },
    );
    const turn5Start = turn4[turn4.length - 1]!.seq + 1;
    const openTurn5 = makeTurnEvents(
      turn5Start,
      "t5",
      "OPEN_TURN_5_IN_PROGRESS",
      "",
      { incomplete: true },
    );

    const events: DurableSessionEvent[] = [
      {
        seq: 1,
        ts: "2026-12-29T00:00:00.000Z",
        type: "session.created",
        payload: {
          workspacePath: "/tmp/ws",
          providerId: "deepseek",
          model: "deepseek-chat",
          autoApprove: false,
        },
      },
      ...turn1,
      ...turn2,
      ...turn3,
      ...turn4,
      ...openTurn5,
    ];
    const snapshotBefore = structuredClone(events);

    let capturedReq: LLMRequest | undefined;
    const handoffMarkdown = `## Goal
Inspect repo configuration.

## Discovered Facts & Files
- package.json uses zod and vitest.
- tsconfig.base.json uses NodeNext ESM strict mode.

## Decisions Made
- Keep strict ESM.

## Completed Work
- Audited package.json and tsconfig.base.json.

## Open Next Steps
- Continue implementing core modules.`;

    const adapter = createFakeAdapter(
      [
        { type: "text_delta", delta: handoffMarkdown.slice(0, 60) },
        { type: "text_delta", delta: handoffMarkdown.slice(60) },
        { type: "finish", finishReason: "stop" },
      ],
      (req) => {
        capturedReq = req;
      },
    );

    const result = await compactEvents({
      events,
      contextWindow: 4000,
      adapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
    });

    // Input events array must never be mutated
    expect(events).toEqual(snapshotBefore);

    expect(result.compacted).toBe(true);
    expect(result.payload).toBeDefined();
    const parsed = ContextCompactedPayloadSchema.parse(result.payload);

    // Must compact through end of turn 2 (just before turn 3 starts)
    expect(parsed.compactedThroughSeq).toBe(turn2[turn2.length - 1]!.seq);
    expect(parsed.summary).toBe(handoffMarkdown);
    expect(parsed.tokensBefore).toBeGreaterThan(3400);
    expect(parsed.tokensAfter).toBeLessThan(parsed.tokensBefore);
    expect(result.contextUsage.usedTokens).toBe(parsed.tokensAfter);
    expect(result.contextUsage.ratio).toBeLessThan(AUTO_COMPACT_RATIO);

    // Summarization request must include turn 1 & 2, and NOT include kept turns 3, 4, or open turn 5
    const promptBody = capturedReq?.messages[0]?.role === "user"
      ? capturedReq.messages[0].content
      : "";
    expect(promptBody).toContain("Inspect package.json");
    expect(promptBody).toContain("Check tsconfig.base.json");
    expect(promptBody).not.toContain("KEPT_TURN_3_PROMPT");
    expect(promptBody).not.toContain("KEPT_TURN_4_PROMPT");
    expect(promptBody).not.toContain("OPEN_TURN_5_IN_PROGRESS");

    // Subsequent compaction folds previous summary + turns 3 & 4 when turns 5 & 6 finish
    const nextSeq = openTurn5[openTurn5.length - 1]!.seq + 1;
    const eventsAfterFirstCompact: DurableSessionEvent[] = [
      ...events,
      {
        seq: nextSeq,
        ts: "2026-12-29T00:01:00.000Z",
        type: "context.compacted",
        payload: parsed,
      },
      {
        seq: nextSeq + 1,
        ts: "2026-12-29T00:01:01.000Z",
        type: "assistant.message",
        payload: {
          text: "TURN_5_ANSWER",
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: nextSeq + 2,
        ts: "2026-12-29T00:01:02.000Z",
        type: "turn.end",
        payload: { turnId: "t5", steps: 1 },
      },
      ...makeTurnEvents(nextSeq + 3, "t6", "TURN_6_PROMPT", "TURN_6_ANSWER"),
    ];

    let secondPrompt = "";
    const secondAdapter = createFakeAdapter(
      [{ type: "text_delta", delta: "## Goal\nUpdated cumulative handoff" }],
      (req) => {
        secondPrompt = req.messages[0]?.role === "user" ? req.messages[0].content : "";
      },
    );

    const secondResult = await compactEvents({
      events: eventsAfterFirstCompact,
      contextWindow: 4000,
      adapter: secondAdapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
    });

    expect(secondResult.compacted).toBe(true);
    expect(secondResult.payload?.compactedThroughSeq).toBe(
      turn4[turn4.length - 1]!.seq,
    );
    expect(secondPrompt).toContain("Previous Compaction Summary");
    expect(secondPrompt).toContain("KEPT_TURN_3_PROMPT");
    expect(secondPrompt).toContain("KEPT_TURN_4_PROMPT");
    expect(secondPrompt).not.toContain("TURN_6_PROMPT");
  });

  it("performs intra-turn step-level fallback compaction for single-turn multi-step loops (e.g. subagents) at >= 80% usage without splitting tool pairs", async () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const events: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "turn.start",
        payload: { turnId: "sub-turn-1" },
      },
      {
        seq: 2,
        ts,
        type: "user.message",
        payload: { text: "Audit the repository thoroughly", source: "user" },
      },
      // Step 1: parallel tool calls c1 + c2
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "Reading files in parallel.",
          toolCalls: [
            { callId: "c1", toolName: "read_file", args: { path: "a.ts" } },
            { callId: "c2", toolName: "read_file", args: { path: "b.ts" } },
          ],
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: 4,
        ts,
        type: "tool.result",
        payload: {
          callId: "c1",
          toolName: "read_file",
          ok: true,
          output: `STEP1_A:${"x".repeat(1200)}`,
          durationMs: 5,
        },
      },
      {
        seq: 5,
        ts,
        type: "tool.result",
        payload: {
          callId: "c2",
          toolName: "read_file",
          ok: true,
          output: `STEP1_B:${"y".repeat(1200)}`,
          durationMs: 6,
        },
      },
      // Step 2: tool call c3 (latest step, should be kept)
      {
        seq: 6,
        ts,
        type: "assistant.message",
        payload: {
          text: "Checking final file.",
          toolCalls: [
            { callId: "c3", toolName: "read_file", args: { path: "c.ts" } },
          ],
          usage: { promptTokens: 900, completionTokens: 50, totalTokens: 950 },
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: 7,
        ts,
        type: "tool.result",
        payload: {
          callId: "c3",
          toolName: "read_file",
          ok: true,
          output: "STEP2_KEPT_RESULT",
          durationMs: 4,
        },
      },
    ];

    let capturedPrompt = "";
    const adapter = createFakeAdapter(
      [{ type: "text_delta", delta: "## Goal\nAudited a.ts and b.ts." }],
      (req) => {
        capturedPrompt =
          req.messages[0]?.role === "user" ? req.messages[0].content : "";
      },
    );

    const result = await compactEvents({
      events,
      contextWindow: 1000,
      adapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
    });

    expect(result.compacted).toBe(true);
    // Cut strictly after seq 5 (both c1 and c2 completed), keeping step 2 (seq 6-7) intact
    expect(result.payload?.compactedThroughSeq).toBe(5);
    expect(capturedPrompt).toContain("STEP1_A");
    expect(capturedPrompt).toContain("STEP1_B");
    expect(capturedPrompt).not.toContain("STEP2_KEPT_RESULT");

    // Verify replay via deriveModelMessages keeps assistant(c3) + tool(c3) cleanly paired
    const postEvents: DurableSessionEvent[] = [
      ...events,
      {
        seq: 8,
        ts,
        type: "context.compacted",
        payload: result.payload!,
      },
    ];
    const replayed = deriveModelMessages(postEvents, "openai-compat");
    expect(replayed.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(replayed[2]?.role === "tool" ? replayed[2].toolCallId : "").toBe("c3");
  });

  it("caps compaction transcript input (including oversized write_file tool args) to fit contextWindow", async () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const hugeArg = "Z".repeat(60_000);
    const events: DurableSessionEvent[] = [
      { seq: 1, ts, type: "turn.start", payload: { turnId: "t1" } },
      { seq: 2, ts, type: "user.message", payload: { text: "U".repeat(20_000), source: "user" } },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "A".repeat(20_000),
          toolCalls: [
            {
              callId: "c_write",
              toolName: "write_file",
              args: { path: "big.txt", content: hugeArg },
            },
          ],
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: 4,
        ts,
        type: "tool.result",
        payload: {
          callId: "c_write",
          toolName: "write_file",
          ok: true,
          output: "Wrote 60KB",
          durationMs: 10,
        },
      },
      { seq: 5, ts, type: "turn.end", payload: { turnId: "t1", steps: 1 } },
      ...makeTurnEvents(6, "t2", "Turn 2", "Reply 2"),
      ...makeTurnEvents(10, "t3", "Turn 3", "Reply 3", {
        usage: { promptTokens: 25000, completionTokens: 200, totalTokens: 25200 },
      }),
    ];

    let capturedContent = "";
    const adapter = createFakeAdapter(
      [{ type: "text_delta", delta: "## Goal\nWrote big.txt." }],
      (req) => {
        capturedContent =
          req.messages[0]?.role === "user" ? req.messages[0].content : "";
      },
    );

    const smallWindow = 2000;
    const result = await compactEvents({
      events,
      contextWindow: smallWindow,
      adapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
    });

    expect(result.compacted).toBe(true);
    // Total prompt must stay strictly bounded below contextWindow * CHARS_PER_TOKEN_ESTIMATE
    expect(capturedContent.length).toBeLessThan(
      smallWindow * CHARS_PER_TOKEN_ESTIMATE,
    );
    expect(capturedContent).toContain("[truncated");
  });

  it("accounts for fixedOverheadTokens and skips committing compaction when token reduction is not meaningful", async () => {
    const events: DurableSessionEvent[] = [
      ...makeTurnEvents(1, "t1", "Short q1", "Short a1"),
      ...makeTurnEvents(5, "t2", "Short q2", "Short a2"),
      ...makeTurnEvents(9, "t3", "Short q3", "Short a3"),
    ];

    // Summary is MUCH larger than Turn 1 -> would increase tokens rather than reduce them
    const bloatedSummary = "## Goal\n" + "Very verbose summary text. ".repeat(40);
    const adapter = createFakeAdapter([
      { type: "text_delta", delta: bloatedSummary },
    ]);

    const result = await compactEvents({
      events,
      contextWindow: 1000,
      adapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
      fixedOverheadTokens: 700,
    });

    expect(result.compacted).toBe(false);
    expect(result.payload).toBeUndefined();
  });

  it("includes fixedOverheadTokens in computeContextUsage, omits stripped thinking in estimateEventTokens, and avoids double-counting load_skill", async () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const skillBody = "S".repeat(700); // 200 tokens

    // 1. computeContextUsage includes fixedOverheadTokens when no usage/compaction exists
    //    and skips skill.loaded when fixedOverheadTokens > 0 (already inside systemPrompt)
    const noUsageEvents: DurableSessionEvent[] = [
      { seq: 1, ts, type: "user.message", payload: { text: "u".repeat(350), source: "user" } }, // 100 tok
      {
        seq: 2,
        ts,
        type: "skill.loaded",
        payload: { name: "audit", path: "/ws/.navis/skills/audit/SKILL.md", content: skillBody },
      },
      {
        seq: 3,
        ts,
        type: "tool.result",
        payload: { callId: "c_skill", toolName: "load_skill", ok: true, output: skillBody, durationMs: 2 },
      },
    ];

    // Without explicit fixedOverheadTokens: skill counted ONCE (via skill.loaded, NOT tool.result)
    const usageImplicit = computeContextUsage(noUsageEvents, 1000);
    expect(usageImplicit.usedTokens).toBe(
      100 + estimateTokens("audit") + estimateTokens(skillBody),
    );
    expect(estimateEventTokens(noUsageEvents[2]!)).toBe(0);

    // Failed load_skill tool.result still counts its error message
    expect(
      estimateEventTokens({
        seq: 4,
        ts,
        type: "tool.result",
        payload: { callId: "c_err", toolName: "load_skill", ok: false, output: "Skill not found", durationMs: 1 },
      }),
    ).toBeGreaterThan(0);

    // With explicit fixedOverheadTokens (already includes system prompt + loaded skills):
    const usageWithOverhead = computeContextUsage(noUsageEvents, 1000, 750);
    expect(usageWithOverhead.usedTokens).toBe(850); // 750 + 100 user
    expect(shouldAutoCompact(usageWithOverhead)).toBe(true);

    // 2. Historical stripped thinking must NOT crush effectiveFixedOverhead to 0
    //    and bypass the 2% anti-thrashing threshold
    const eventsWithHeavyThinking: DurableSessionEvent[] = [
      { seq: 1, ts, type: "turn.start", payload: { turnId: "t1" } },
      { seq: 2, ts, type: "user.message", payload: { text: "Short question 1", source: "user" } },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "Short answer 1",
          thinking: "T".repeat(14_000), // 4000 thinking tokens that were stripped from subsequent prompts
          thinkingProvider: "openai-compat",
          providerId: "deepseek",
          model: "deepseek-reasoner",
        },
      },
      { seq: 4, ts, type: "turn.end", payload: { turnId: "t1", steps: 1 } },
      ...makeTurnEvents(5, "t2", "Short q2", "Short a2"),
      ...makeTurnEvents(9, "t3", "Short q3", "Short a3", {
        // Real provider promptTokens reflects 700 fixed overhead + ~30 real text tokens (NO stripped thinking!)
        usage: { promptTokens: 730, completionTokens: 20, totalTokens: 750 },
      }),
    ];

    expect(estimateEventTokens(eventsWithHeavyThinking[2]!)).toBe(
      estimateTokens("Short answer 1"),
    );

    // Bloated summary is larger than Turn 1's real text -> MUST NOT compact
    const bloatedAdapter = createFakeAdapter([
      { type: "text_delta", delta: "## Goal\n" + "Verbose handoff. ".repeat(20) },
    ]);
    const antiThrash = await compactEvents({
      events: eventsWithHeavyThinking,
      contextWindow: 1000,
      adapter: bloatedAdapter,
      model: "deepseek-reasoner",
      signal: new AbortController().signal,
      fixedOverheadTokens: 700,
    });
    expect(antiThrash.compacted).toBe(false);
  });

  it("does not split duplicate tool-call IDs within a single step during intra-turn compaction", async () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const events: DurableSessionEvent[] = [
      { seq: 1, ts, type: "turn.start", payload: { turnId: "t-dup" } },
      { seq: 2, ts, type: "user.message", payload: { text: "Inspect two files", source: "user" } },
      // Step 1: TWO tool calls sharing the exact same raw callId "dup_call"
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "Reading both",
          toolCalls: [
            { callId: "dup_call", toolName: "read_file", args: { path: "a.ts" } },
            { callId: "dup_call", toolName: "read_file", args: { path: "b.ts" } },
          ],
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: 4,
        ts,
        type: "tool.result",
        payload: {
          callId: "dup_call",
          toolName: "read_file",
          ok: true,
          output: `DUP_1:${"x".repeat(1200)}`,
          durationMs: 5,
        },
      },
      {
        seq: 5,
        ts,
        type: "tool.result",
        payload: {
          callId: "dup_call",
          toolName: "read_file",
          ok: true,
          output: `DUP_2:${"y".repeat(1200)}`,
          durationMs: 6,
        },
      },
      // Step 2: latest step kept intact
      {
        seq: 6,
        ts,
        type: "assistant.message",
        payload: {
          text: "Final check",
          toolCalls: [{ callId: "c_final", toolName: "read_file", args: { path: "c.ts" } }],
          usage: { promptTokens: 900, completionTokens: 40, totalTokens: 940 },
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: 7,
        ts,
        type: "tool.result",
        payload: {
          callId: "c_final",
          toolName: "read_file",
          ok: true,
          output: "KEPT_FINAL",
          durationMs: 3,
        },
      },
    ];

    const adapter = createFakeAdapter([
      { type: "text_delta", delta: "## Goal\nRead a.ts and b.ts." },
    ]);
    const result = await compactEvents({
      events,
      contextWindow: 1000,
      adapter,
      model: "deepseek-chat",
      signal: new AbortController().signal,
    });

    expect(result.compacted).toBe(true);
    // Must cut AFTER seq 5 (both duplicate tool results), NEVER after seq 4!
    expect(result.payload?.compactedThroughSeq).toBe(5);
  });

  it("omits temperature from compaction requests and bounds pure-CJK transcripts within contextWindow (C-P0-2)", async () => {
    const ts = "2026-12-29T00:00:00.000Z";
    const chineseChunk = "请帮我分析这个项目的核心架构和上下文压缩实现细节。".repeat(200); // 4800 CJK chars (~7200 tokens)
    const events: DurableSessionEvent[] = [
      { seq: 1, ts, type: "turn.start", payload: { turnId: "t1" } },
      { seq: 2, ts, type: "user.message", payload: { text: chineseChunk, source: "user" } },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "这是第一轮的详细中文回复。".repeat(250),
          providerId: "openai",
          model: "o3-mini",
        },
      },
      { seq: 4, ts, type: "turn.end", payload: { turnId: "t1", steps: 1 } },
      ...makeTurnEvents(5, "t2", "第二轮中文提问", "第二轮中文回复"),
      ...makeTurnEvents(9, "t3", "第三轮中文提问", "第三轮中文回复", {
        usage: { promptTokens: 1800, completionTokens: 100, totalTokens: 1900 },
      }),
    ];

    let capturedReq: LLMRequest | undefined;
    const adapter = createFakeAdapter(
      [{ type: "text_delta", delta: "## Goal\n分析核心架构。" }],
      (req) => {
        capturedReq = req;
      },
    );

    const smallWindow = 2000;
    const result = await compactEvents({
      events,
      contextWindow: smallWindow,
      adapter,
      model: "o3-mini",
      signal: new AbortController().signal,
    });

    expect(result.compacted).toBe(true);
    expect(capturedReq).toBeDefined();
    // Reasoning models like o1/o3/o4 reject temperature != 1 with HTTP 400 -> must omit temperature
    expect(capturedReq!.temperature).toBeUndefined();

    const userContent =
      capturedReq!.messages[0]?.role === "user"
        ? capturedReq!.messages[0].content
        : "";
    const totalInputTokens =
      estimateTokens(capturedReq!.systemPrompt ?? "") +
      estimateTokens(userContent);
    // Total compaction prompt (system + CJK transcript) must stay strictly below model contextWindow
    expect(totalInputTokens).toBeLessThan(smallWindow);
    // Under old 3.5 chars/token budget, 2000-token window allowed ~3500+ CJK chars (>5250 tokens!)
    expect(userContent.length).toBeLessThan(1200);
  });
});
