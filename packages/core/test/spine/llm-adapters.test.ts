import { describe, expect, it } from "vitest";
import { NavisError } from "../../src/errors.js";
import {
  AnthropicAdapter,
  OpenAICompatAdapter,
  createLLMAdapter,
  parseSSEStream,
  type LLMStreamChunk,
} from "../../src/llm/index.js";

function makeChunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]!));
      } else {
        controller.close();
      }
    },
  });
}

describe("parseSSEStream", () => {
  it("skips trailing partial-frame flush on abort and cancels unexhausted reader on early exit (#10-19)", async () => {
    const encoder = new TextEncoder();

    // 1. Abort mid-stream with trailing partial frame in buffer -> must NOT flush partial frame
    const controller = new AbortController();
    let emitStep = 0;
    const partialStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (emitStep === 0) {
          emitStep++;
          ctrl.enqueue(encoder.encode("data: first\n\ndata: truncated-half"));
        } else {
          controller.abort();
          ctrl.close();
        }
      },
    });

    const received: string[] = [];
    for await (const msg of parseSSEStream(partialStream, controller.signal)) {
      received.push(msg.data);
    }
    expect(received).toEqual(["first"]);

    // 2. Early consumer exit (break) MUST cancel underlying stream reader
    let cancelled = false;
    const infiniteStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(encoder.encode("data: frame\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });

    for await (const _msg of parseSSEStream(infiniteStream)) {
      break;
    }
    expect(cancelled).toBe(true);
  });

  it("enforces maxBufferBytes per line/frame with 502 LLM_STREAM_TOO_LARGE without false positives on multi-frame chunks (C-P1-9)", async () => {
    const encoder = new TextEncoder();

    // 1. Multiple small frames in one chunk whose combined size exceeds maxBufferBytes must still succeed
    const twoSmallFrames = `data: ${"a".repeat(80)}\n\ndata: ${"b".repeat(80)}\n\n`;
    const okFrames: string[] = [];
    for await (const msg of parseSSEStream(
      makeChunkedStream([twoSmallFrames]),
      undefined,
      { maxBufferBytes: 120 },
    )) {
      okFrames.push(msg.data);
    }
    expect(okFrames).toEqual(["a".repeat(80), "b".repeat(80)]);

    // 2. Single oversized line without newline exceeds maxBufferBytes -> 502 LLM_STREAM_TOO_LARGE and cancels reader
    let cancelledLine = false;
    const hugeLineStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(encoder.encode("data: " + "x".repeat(300)));
      },
      cancel() {
        cancelledLine = true;
      },
    });
    await expect(async () => {
      for await (const _msg of parseSSEStream(hugeLineStream, undefined, {
        maxBufferBytes: 128,
      })) {
        // consume
      }
    }).rejects.toMatchObject({
      statusCode: 502,
      code: "LLM_STREAM_TOO_LARGE",
    });
    expect(cancelledLine).toBe(true);

    // 3. Multi-line data: frame accumulating over maxBufferBytes without blank-line terminator -> 502 LLM_STREAM_TOO_LARGE
    const multiLineBigFrame = makeChunkedStream([
      `data: ${"y".repeat(60)}\n`,
      `data: ${"z".repeat(60)}\n`,
      `data: ${"w".repeat(60)}\n\n`,
    ]);
    await expect(async () => {
      for await (const _msg of parseSSEStream(multiLineBigFrame, undefined, {
        maxBufferBytes: 128,
      })) {
        // consume
      }
    }).rejects.toMatchObject({
      statusCode: 502,
      code: "LLM_STREAM_TOO_LARGE",
    });
  });
});

describe("OpenAICompatAdapter", () => {
  it("parses split SSE chunks for reasoning_content, text, incremental tool_calls, usage, and finish", async () => {
    const rawSse = [
      'data: {"choices":[{"delta":{"reasoning_content":"Step 1: "}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"check file"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Let me "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"read it."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"README"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":".md\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"completion_tokens_details":{"reasoning_tokens":18}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    // Split into awkward 17-byte slices to test chunk boundary reconstruction
    const slices: string[] = [];
    for (let i = 0; i < rawSse.length; i += 17) {
      slices.push(rawSse.slice(i, i + 17));
    }

    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth =
        (init?.headers as Record<string, string>)?.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return new Response(makeChunkedStream(slices), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const adapter = new OpenAICompatAdapter({
      baseUrl: "https://api.deepseek.com/v1/",
      apiKey: "sk-test-key",
      fetchImpl: fakeFetch,
    });

    const received: LLMStreamChunk[] = [];
    for await (const chunk of adapter.streamChat(
      {
        model: "deepseek-reasoner",
        systemPrompt: "You are helpful.",
        messages: [{ role: "user", content: "Read README.md" }],
        tools: [
          {
            name: "read_file",
            description: "Read file",
            inputSchema: {
              type: "object",
              properties: { path: { type: "string" } },
            },
          },
        ],
      },
      new AbortController().signal,
    )) {
      received.push(chunk);
    }

    expect(capturedUrl).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(capturedAuth).toBe("Bearer sk-test-key");
    expect(capturedBody.model).toBe("deepseek-reasoner");
    expect(capturedBody.stream).toBe(true);

    expect(received.filter((c) => c.type === "thinking_delta")).toEqual([
      { type: "thinking_delta", delta: "Step 1: " },
      { type: "thinking_delta", delta: "check file" },
    ]);
    expect(received.filter((c) => c.type === "text_delta")).toEqual([
      { type: "text_delta", delta: "Let me " },
      { type: "text_delta", delta: "read it." },
    ]);

    const toolDeltas = received.filter((c) => c.type === "tool_call_delta");
    expect(toolDeltas).toHaveLength(3);
    expect(
      toolDeltas.every(
        (d) => d.callId === "call_1" && d.toolName === "read_file",
      ),
    ).toBe(true);
    const argsCombined = toolDeltas.map((d) => d.argsDelta).join("");
    expect(JSON.parse(argsCombined)).toEqual({ path: "README.md" });

    // Usage arrives before finish
    const usageIdx = received.findIndex((c) => c.type === "usage");
    const finishIdx = received.findIndex((c) => c.type === "finish");
    expect(usageIdx).toBeGreaterThan(-1);
    expect(finishIdx).toBeGreaterThan(usageIdx);
    expect(received[usageIdx]).toEqual({
      type: "usage",
      usage: {
        promptTokens: 120,
        completionTokens: 45,
        totalTokens: 165,
        reasoningTokens: 18,
      },
    });
    expect(received[finishIdx]).toEqual({
      type: "finish",
      finishReason: "tool_calls",
    });
  });

  it("allocates distinct stable indices for parallel tool calls when tc.index is omitted (H12)", async () => {
    const rawSse = [
      // Parallel tool calls in one frame without tc.index (Gemini / Ollama style)
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}},{"id":"call_b","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"b.ts\\"}"}}]}}]}\n\n',
      // Separate frame with a third distinct call lacking tc.index
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_c","type":"function","function":{"name":"list_dir","arguments":"{\\"path\\":"}}]}}]}\n\n',
      // Continuation frame repeating id without tc.index
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_c","function":{"arguments":"\\".\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const adapter = new OpenAICompatAdapter({
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      fetchImpl: async () =>
        new Response(makeChunkedStream([rawSse]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    const toolDeltas: Array<Extract<LLMStreamChunk, { type: "tool_call_delta" }>> =
      [];
    for await (const chunk of adapter.streamChat(
      { model: "qwen2.5", messages: [{ role: "user", content: "read files" }] },
      new AbortController().signal,
    )) {
      if (chunk.type === "tool_call_delta") {
        toolDeltas.push(chunk);
      }
    }

    const byIndex = new Map<
      number,
      { callId?: string; toolName?: string; args: string }
    >();
    for (const d of toolDeltas) {
      const entry = byIndex.get(d.index) ?? { args: "" };
      if (d.callId) entry.callId = d.callId;
      if (d.toolName) entry.toolName = d.toolName;
      entry.args += d.argsDelta;
      byIndex.set(d.index, entry);
    }

    expect(byIndex.size).toBe(3);
    expect(byIndex.get(0)).toEqual({
      callId: "call_a",
      toolName: "read_file",
      args: '{"path":"a.ts"}',
    });
    expect(byIndex.get(1)).toEqual({
      callId: "call_b",
      toolName: "read_file",
      args: '{"path":"b.ts"}',
    });
    expect(byIndex.get(2)).toEqual({
      callId: "call_c",
      toolName: "list_dir",
      args: '{"path":"."}',
    });
  });

  it("merges consecutive user messages and gates reasoning_content per endpoint & active turn (H12 & H14)", async () => {
    let deepseekBody: { messages?: Array<Record<string, unknown>> } = {};
    const deepseekAdapter = new OpenAICompatAdapter({
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds",
      fetchImpl: async (_url, init) => {
        deepseekBody = JSON.parse(String(init?.body ?? "{}")) as typeof deepseekBody;
        return new Response(makeChunkedStream(["data: [DONE]\n\n"]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    const sampleMessages = [
      { role: "user" as const, content: "Handoff summary" },
      { role: "user" as const, content: "Turn 1 prompt" },
      {
        role: "assistant" as const,
        content: "Prior tool call",
        thinking: "Prior reasoning must NOT be sent",
        toolCalls: [{ callId: "c1", toolName: "read_file", args: { path: "a" } }],
      },
      { role: "tool" as const, toolCallId: "c1", content: "ok" },
      { role: "user" as const, content: "Turn 2 prompt" },
      {
        role: "assistant" as const,
        content: "Active tool call",
        thinking: "Active reasoning for DeepSeek",
        toolCalls: [{ callId: "c2", toolName: "read_file", args: { path: "b" } }],
      },
      { role: "tool" as const, toolCallId: "c2", content: "ok2" },
    ];

    for await (const _ of deepseekAdapter.streamChat(
      { model: "deepseek-reasoner", messages: sampleMessages },
      new AbortController().signal,
    )) {
      // consume
    }

    const dsMsgs = deepseekBody.messages ?? [];
    // Adjacent user messages merged into 1
    expect(dsMsgs[0]).toEqual({
      role: "user",
      content: "Handoff summary\n\nTurn 1 prompt",
    });
    // Prior turn assistant has NO reasoning_content
    expect(dsMsgs[1]?.reasoning_content).toBeUndefined();
    // Active turn tool-call assistant HAS reasoning_content for DeepSeek
    expect(dsMsgs[4]?.reasoning_content).toBe("Active reasoning for DeepSeek");

    // Same messages sent to OpenAI endpoint MUST NOT include reasoning_content at all
    let openaiBody: { messages?: Array<Record<string, unknown>> } = {};
    const openaiAdapter = new OpenAICompatAdapter({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-oai",
      fetchImpl: async (_url, init) => {
        openaiBody = JSON.parse(String(init?.body ?? "{}")) as typeof openaiBody;
        return new Response(makeChunkedStream(["data: [DONE]\n\n"]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    for await (const _ of openaiAdapter.streamChat(
      { model: "gpt-4o", messages: sampleMessages },
      new AbortController().signal,
    )) {
      // consume
    }
    for (const m of openaiBody.messages ?? []) {
      expect(m.reasoning_content).toBeUndefined();
    }
  });

  it("throws NavisError on non-2xx HTTP status and on HTTP 200 application/json error payloads (#10-19)", async () => {
    const adapter401 = new OpenAICompatAdapter({
      baseUrl: "https://api.example.com/v1",
      apiKey: "bad",
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });

    await expect(async () => {
      for await (const _ of adapter401.streamChat(
        { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    }).rejects.toMatchObject({ statusCode: 401, code: "LLM_HTTP_ERROR" });

    // Non-SSE HTTP 200 JSON error body must throw instead of silently returning empty output
    const adapter200JsonErr = new OpenAICompatAdapter({
      baseUrl: "https://api.example.com/v1",
      apiKey: "key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: { message: "Quota exceeded", type: "rate_limit_error" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          },
        ),
    });

    await expect(async () => {
      for await (const _ of adapter200JsonErr.streamChat(
        { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    }).rejects.toMatchObject({
      code: "LLM_STREAM_ERROR",
      message: "Quota exceeded",
    });
  });

  it("scrubs apiKey from upstream error bodies, strips vendor/ prefixes for reasoning gating, avoids content:null without tool calls, and merges repeated function.name chunks", async () => {
    // 1. Scrub apiKey echoed in 401 error response
    const leakedKey = "sk-live-secret-999999";
    const adapter401 = new OpenAICompatAdapter({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: leakedKey,
      fetchImpl: async () =>
        new Response(`Invalid Authorization: Bearer ${leakedKey}`, {
          status: 401,
        }),
    });
    let caughtErr: unknown;
    try {
      for await (const _ of adapter401.streamChat(
        { model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(NavisError);
    expect(JSON.stringify(caughtErr)).not.toContain(leakedKey);
    expect((caughtErr as NavisError).message).toContain("[REDACTED]");

    // 2. Vendor-prefixed OpenRouter models (openai/gpt-4o, openai/o3-mini, google/gemini-2.5-pro)
    //    must NOT receive reasoning_content, and empty non-tool assistant content serializes as "" (not null)
    const capturedBodies: Array<{ messages?: Array<Record<string, unknown>> }> = [];
    const proxyAdapter = new OpenAICompatAdapter({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test",
      fetchImpl: async (_url, init) => {
        capturedBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<Record<string, unknown>>;
          },
        );
        return new Response(makeChunkedStream(["data: [DONE]\n\n"]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    for (const model of [
      "openai/gpt-4o",
      "openai/o3-mini",
      "google/gemini-2.5-pro",
    ]) {
      for await (const _ of proxyAdapter.streamChat(
        {
          model,
          messages: [
            { role: "user", content: "Hello" },
            { role: "assistant", content: "" },
            { role: "user", content: "Now call tool" },
            {
              role: "assistant",
              content: "",
              thinking: "Must be stripped for vendor-prefixed non-reasoning models",
              toolCalls: [{ callId: "c1", toolName: "list_dir", args: {} }],
            },
            { role: "tool", toolCallId: "c1", content: "." },
          ],
        },
        new AbortController().signal,
      )) {
        // consume
      }
    }

    for (const body of capturedBodies) {
      const msgs = body.messages ?? [];
      // Empty assistant without tool calls must serialize content: "" (never null)
      expect(msgs[1]).toEqual({ role: "assistant", content: "" });
      // Tool-call assistant keeps content: null and has NO reasoning_content
      expect(msgs[3]?.content).toBeNull();
      expect(msgs[3]?.reasoning_content).toBeUndefined();
    }

    // 3. Repeated function.name chunks without tc.index / tc.id merge into one call while
    //    consecutive complete JSON calls still separate cleanly
    const repeatedNameSse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_rep","type":"function","function":{"name":"read_file","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read_file","arguments":"\\"a.ts\\"}"}}]}}]}\n\n',
      // Next distinct call without index/id after previous JSON object is complete
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read_file","arguments":"{\\"path\\":\\"b.ts\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const repeatAdapter = new OpenAICompatAdapter({
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      fetchImpl: async () =>
        new Response(makeChunkedStream([repeatedNameSse]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    const grouped = new Map<
      number,
      { callId?: string; toolName?: string; args: string }
    >();
    for await (const chunk of repeatAdapter.streamChat(
      { model: "qwen2.5", messages: [{ role: "user", content: "read" }] },
      new AbortController().signal,
    )) {
      if (chunk.type === "tool_call_delta") {
        const entry = grouped.get(chunk.index) ?? { args: "" };
        if (chunk.callId) entry.callId = chunk.callId;
        if (chunk.toolName) entry.toolName = chunk.toolName;
        entry.args += chunk.argsDelta;
        grouped.set(chunk.index, entry);
      }
    }

    expect(grouped.size).toBe(2);
    expect(grouped.get(0)).toEqual({
      callId: "call_rep",
      toolName: "read_file",
      args: '{"path":"a.ts"}',
    });
    expect(grouped.get(1)).toEqual({
      toolName: "read_file",
      args: '{"path":"b.ts"}',
    });
  });

  it("guards mapUsage against non-number/NaN/Infinity usage fields and enforces first-byte & stream-idle timeouts (C-P1-9 & P2)", async () => {
    // 1. Non-finite / non-number usage fields must never produce NaN
    const badUsageSse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":"bad","completion_tokens":null,"total_tokens":null,"prompt_tokens_details":{"cached_tokens":null},"completion_tokens_details":{"reasoning_tokens":"oops"}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const badUsageAdapter = new OpenAICompatAdapter({
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      fetchImpl: async () =>
        new Response(makeChunkedStream([badUsageSse]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });
    const receivedChunks: LLMStreamChunk[] = [];
    for await (const chunk of badUsageAdapter.streamChat(
      { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
    )) {
      receivedChunks.push(chunk);
    }
    const usageChunk = receivedChunks.find((c) => c.type === "usage");
    expect(usageChunk).toEqual({
      type: "usage",
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
    });

    // Also test negative/float values via non-SSE JSON response
    const nanAdapter = new OpenAICompatAdapter({
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: -5,
              completion_tokens: 12.9,
              prompt_tokens_details: { cached_tokens: 4.8 },
              completion_tokens_details: { reasoning_tokens: -3 },
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    });
    const nanChunks: LLMStreamChunk[] = [];
    for await (const c of nanAdapter.streamChat(
      { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
    )) {
      nanChunks.push(c);
    }
    expect(nanChunks.find((c) => c.type === "usage")).toEqual({
      type: "usage",
      usage: {
        promptTokens: 0,
        completionTokens: 12,
        totalTokens: 12,
        reasoningTokens: 0,
        cacheReadTokens: 4,
      },
    });

    // 2. First-byte timeout when fetch hangs
    const hangFetchAdapter = new OpenAICompatAdapter({
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      firstByteTimeoutMs: 40,
      fetchImpl: async () => new Promise<Response>(() => {}),
    });
    await expect(async () => {
      for await (const _ of hangFetchAdapter.streamChat(
        { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    }).rejects.toMatchObject({
      statusCode: 504,
      code: "LLM_FIRST_BYTE_TIMEOUT",
    });

    // 3. Stream-idle timeout when server stalls after delivering first chunk
    const encoder = new TextEncoder();
    const stalledAdapter = new OpenAICompatAdapter({
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      firstByteTimeoutMs: 200,
      streamIdleTimeoutMs: 40,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"first"}}]}\n\n',
                ),
              );
              // never closes or enqueues again -> triggers streamIdleTimeoutMs
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        ),
    });
    const partialDeltas: string[] = [];
    await expect(async () => {
      for await (const chunk of stalledAdapter.streamChat(
        { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        if (chunk.type === "text_delta") {
          partialDeltas.push(chunk.delta);
        }
      }
    }).rejects.toMatchObject({
      statusCode: 504,
      code: "LLM_STREAM_IDLE_TIMEOUT",
    });
    expect(partialDeltas).toEqual(["first"]);
  });
});

describe("AnthropicAdapter", () => {
  it("sends anthropic-version header, merges consecutive user/tool blocks, captures signature_delta, and counts cached promptTokens (H10 & H11)", async () => {
    const rawSse = [
      "event: message_start\n",
      'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":200,"output_tokens":0,"cache_read_input_tokens":50,"cache_creation_input_tokens":30}}}\n\n',
      "event: content_block_start\n",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      "event: content_block_delta\n",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Analyzing request..."}}\n\n',
      "event: content_block_delta\n",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc123"}}\n\n',
      "event: content_block_stop\n",
      'data: {"type":"content_block_stop","index":0}\n\n',
      "event: content_block_start\n",
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      "event: content_block_delta\n",
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Checking workspace."}}\n\n',
      "event: content_block_stop\n",
      'data: {"type":"content_block_stop","index":1}\n\n',
      "event: content_block_start\n",
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_01","name":"list_dir","input":{}}}\n\n',
      "event: content_block_delta\n",
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"."}}\n\n',
      "event: content_block_delta\n",
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"}"}}\n\n',
      "event: content_block_stop\n",
      'data: {"type":"content_block_stop","index":2}\n\n',
      "event: message_delta\n",
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":60}}\n\n',
      "event: message_stop\n",
      'data: {"type":"message_stop"}\n\n',
    ].join("");

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = init?.headers as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return new Response(
        makeChunkedStream([rawSse.slice(0, 300), rawSse.slice(300)]),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        },
      );
    };

    const adapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      fetchImpl: fakeFetch,
    });

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of adapter.streamChat(
      {
        model: "claude-sonnet-4-5",
        systemPrompt: "System prompt",
        messages: [
          { role: "user", content: "Handoff summary" },
          { role: "user", content: "List files" },
        ],
        tools: [
          {
            name: "list_dir",
            description: "List dir",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }

    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(capturedHeaders["x-api-key"]).toBe("sk-ant-test");
    expect(capturedBody.system).toBe("System prompt");
    // Adjacent user messages merged into a single Anthropic user turn
    expect(Array.isArray(capturedBody.messages)).toBe(true);
    expect((capturedBody.messages as unknown[]).length).toBe(1);

    expect(chunks).toContainEqual({
      type: "thinking_delta",
      delta: "Analyzing request...",
    });
    expect(chunks).toContainEqual({
      type: "thinking_signature_delta",
      delta: "sig_abc123",
    });
    expect(chunks).toContainEqual({
      type: "text_delta",
      delta: "Checking workspace.",
    });

    const toolDeltas = chunks.filter((c) => c.type === "tool_call_delta");
    expect(toolDeltas[0]?.callId).toBe("toolu_01");
    expect(toolDeltas[0]?.toolName).toBe("list_dir");
    expect(JSON.parse(toolDeltas.map((d) => d.argsDelta).join(""))).toEqual({
      path: ".",
    });

    // H10: promptTokens = 200 + 50 (cacheRead) + 30 (cacheWrite) = 280; totalTokens = 340
    expect(chunks).toContainEqual({
      type: "usage",
      usage: {
        promptTokens: 280,
        completionTokens: 60,
        totalTokens: 340,
        cacheReadTokens: 50,
        cacheWriteTokens: 30,
      },
    });
    expect(chunks[chunks.length - 1]).toEqual({
      type: "finish",
      finishReason: "tool_use",
    });
  });

  it("omits empty assistant text blocks and replays signed thinking blocks while stripping unsigned ones (H11)", async () => {
    let capturedBody: {
      messages?: Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
    } = {};

    const adapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as typeof capturedBody;
        return new Response(
          makeChunkedStream(['event: message_stop\ndata: {"type":"message_stop"}\n\n']),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      },
    });

    for await (const _ of adapter.streamChat(
      {
        model: "claude-sonnet-4-5",
        messages: [
          { role: "user", content: "First" },
          // Empty assistant turn with unsigned thinking -> MUST NOT emit { type: "text", text: "" } or unsigned thinking
          { role: "assistant", content: "", thinking: "unsigned thought" },
          { role: "user", content: "Second" },
          // Signed thinking + answer -> MUST replay thinking+signature block before text block
          {
            role: "assistant",
            content: "Final answer",
            thinking: "signed thought",
            thinkingSignature: "sig_valid_999",
          },
          { role: "user", content: "Third" },
        ],
      },
      new AbortController().signal,
    )) {
      // consume
    }

    const serialized = capturedBody.messages ?? [];
    // No text block anywhere may have empty text
    for (const m of serialized) {
      for (const b of m.content) {
        if (b.type === "text") {
          expect(String(b.text).length).toBeGreaterThan(0);
        }
      }
    }

    // Empty unsigned assistant turn emits a non-empty placeholder instead of being dropped,
    // preserving alternating user/assistant turn boundaries (C-P1-3)
    expect(serialized).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "First" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "(empty response)" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Second" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "signed thought",
            signature: "sig_valid_999",
          },
          { type: "text", text: "Final answer" },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Third" }],
      },
    ]);
  });

  it("preserves alternating user/assistant boundaries for empty assistant messages and enforces first-byte & stream-idle timeouts (C-P1-3 & C-P1-9)", async () => {
    let capturedBody: {
      messages?: Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
    } = {};

    const adapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as typeof capturedBody;
        return new Response(
          makeChunkedStream(['event: message_stop\ndata: {"type":"message_stop"}\n\n']),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      },
    });

    for await (const _ of adapter.streamChat(
      {
        model: "claude-sonnet-4-5",
        messages: [
          { role: "user", content: "Turn A" },
          { role: "assistant", content: "" },
          { role: "user", content: "Turn B" },
        ],
      },
      new AbortController().signal,
    )) {
      // consume
    }

    expect(capturedBody.messages?.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(capturedBody.messages?.[1]?.content).toEqual([
      { type: "text", text: "(empty response)" },
    ]);

    // First-byte timeout when HTTP 200 headers arrive immediately but body never sends a byte
    const noFirstByteAdapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      firstByteTimeoutMs: 40,
      streamIdleTimeoutMs: 500,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // never enqueues any byte
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        ),
    });
    await expect(async () => {
      for await (const _ of noFirstByteAdapter.streamChat(
        { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    }).rejects.toMatchObject({
      statusCode: 504,
      code: "LLM_FIRST_BYTE_TIMEOUT",
    });

    // Stream-idle timeout after first chunk
    const encoder = new TextEncoder();
    const idleTimeoutAdapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      firstByteTimeoutMs: 200,
      streamIdleTimeoutMs: 40,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(
                encoder.encode(
                  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"hello"}}\n\n',
                ),
              );
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        ),
    });
    const deltas: string[] = [];
    await expect(async () => {
      for await (const chunk of idleTimeoutAdapter.streamChat(
        { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        if (chunk.type === "text_delta") {
          deltas.push(chunk.delta);
        }
      }
    }).rejects.toMatchObject({
      statusCode: 504,
      code: "LLM_STREAM_IDLE_TIMEOUT",
    });
    expect(deltas).toEqual(["hello"]);
  });

  it("createLLMAdapter instantiates the matching adapter type", () => {
    const oai = createLLMAdapter(
      {
        id: "openai",
        name: "OpenAI",
        type: "openai-compat",
        baseUrl: "https://api.openai.com/v1",
        apiKeySecret: "OPENAI_API_KEY",
        models: [],
      },
      "key",
    );
    expect(oai).toBeInstanceOf(OpenAICompatAdapter);

    const ant = createLLMAdapter(
      {
        id: "anthropic",
        name: "Anthropic",
        type: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKeySecret: "ANTHROPIC_API_KEY",
        models: [],
      },
      "key",
    );
    expect(ant).toBeInstanceOf(AnthropicAdapter);
  });

  it("throws NavisError on Anthropic SSE error frame and on HTTP 200 application/json error payloads (#10-19)", async () => {
    const errSse =
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const adapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "key",
      fetchImpl: async () =>
        new Response(makeChunkedStream([errSse]), { status: 200 }),
    });

    await expect(async () => {
      for await (const _ of adapter.streamChat(
        { model: "claude-sonnet", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    }).rejects.toBeInstanceOf(NavisError);

    // Non-SSE HTTP 200 application/json error response
    const adapterJsonErr = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "Bad payload" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    });

    await expect(async () => {
      for await (const _ of adapterJsonErr.streamChat(
        { model: "claude-sonnet", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    }).rejects.toMatchObject({
      code: "LLM_STREAM_ERROR",
      message: "Bad payload",
    });
  });

  it("scrubs apiKey from upstream errors and preserves message_start input_tokens when message_delta reports 0", async () => {
    const leakedKey = "sk-ant-secret-888888";
    const errAdapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: leakedKey,
      fetchImpl: async () =>
        new Response(`Authentication failed for x-api-key=${leakedKey}`, {
          status: 401,
        }),
    });

    let caughtErr: unknown;
    try {
      for await (const _ of errAdapter.streamChat(
        { model: "claude-sonnet", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      )) {
        // consume
      }
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(NavisError);
    expect(JSON.stringify(caughtErr)).not.toContain(leakedKey);
    expect((caughtErr as NavisError).message).toContain("[REDACTED]");

    // message_delta sending input_tokens: 0 must NOT overwrite message_start input_tokens: 250
    const deltaZeroSse = [
      "event: message_start\n",
      'data: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":250,"output_tokens":0,"cache_read_input_tokens":40}}}\n\n',
      "event: content_block_start\n",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}\n\n',
      "event: message_delta\n",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"cache_read_input_tokens":0,"output_tokens":35}}\n\n',
      "event: message_stop\n",
      'data: {"type":"message_stop"}\n\n',
    ].join("");

    const usageAdapter = new AnthropicAdapter({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-ok",
      fetchImpl: async () =>
        new Response(makeChunkedStream([deltaZeroSse]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of usageAdapter.streamChat(
      { model: "claude-sonnet", messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }

    expect(chunks).toContainEqual({
      type: "usage",
      usage: {
        promptTokens: 290,
        completionTokens: 35,
        totalTokens: 325,
        cacheReadTokens: 40,
      },
    });
  });
});
