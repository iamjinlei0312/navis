import type { ProviderType, TokenUsage } from "@navis/shared";
import { NavisError } from "../errors.js";
import {
  DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  fetchWithFirstByteTimeout,
  normalizeTimeoutMs,
  readTextWithTimeout,
} from "./http-timeout.js";
import {
  DEFAULT_MAX_SSE_BUFFER_BYTES,
  parseSSEStream,
} from "./sse-parser.js";
import type {
  LLMAdapter,
  LLMRequest,
  LLMStreamChunk,
} from "./types.js";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
const EMPTY_ASSISTANT_PLACEHOLDER = "(empty response)";

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.trunc(value));
}

function scrubApiKey(text: string, apiKey: string): string {
  if (!text || !apiKey) {
    return text;
  }
  return text.split(apiKey).join("[REDACTED]");
}

export interface AnthropicAdapterOptions {
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** Maximum time (ms) waiting for initial response headers/first byte (default: 60s; <= 0 disables). */
  firstByteTimeoutMs?: number;
  /** Maximum idle time (ms) between consecutive SSE chunks (default: 60s; <= 0 disables). */
  streamIdleTimeoutMs?: number;
  /** Maximum byte size for a single SSE line/frame buffer (default: 16 MiB). */
  maxSSEBufferBytes?: number;
}

type AnthropicContentBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

interface AnthropicUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AnthropicEventPayload {
  type?: string;
  index?: number;
  message?: {
    usage?: AnthropicUsagePayload;
  };
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    input?: Record<string, unknown>;
  };
  content?: Array<{
    type?: string;
    id?: string;
    name?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    input?: Record<string, unknown>;
  }>;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  stop_reason?: string | null;
  usage?: AnthropicUsagePayload;
  error?: {
    type?: string;
    message?: string;
  };
}

function resolveMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1/messages")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/messages`;
  }
  return `${trimmed}/v1/messages`;
}

function buildAnthropicTokenUsage(
  uncachedInputTokens: number,
  completionTokens: number,
  cacheReadTokens: number | undefined,
  cacheWriteTokens: number | undefined,
): TokenUsage {
  const totalPromptTokens =
    uncachedInputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  return {
    promptTokens: totalPromptTokens,
    completionTokens,
    totalTokens: totalPromptTokens + completionTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

function serializeAnthropicRequest(req: LLMRequest): {
  system?: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  if (req.systemPrompt && req.systemPrompt.length > 0) {
    systemParts.push(req.systemPrompt);
  }

  const messages: AnthropicMessage[] = [];
  const pushBlock = (
    role: "user" | "assistant",
    block: AnthropicContentBlock,
  ) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(block);
    } else {
      messages.push({ role, content: [block] });
    }
  };

  for (const msg of req.messages) {
    switch (msg.role) {
      case "system":
        if (msg.content.length > 0) {
          systemParts.push(msg.content);
        }
        break;
      case "user":
        if (msg.content.length > 0) {
          pushBlock("user", { type: "text", text: msg.content });
        }
        break;
      case "tool":
        pushBlock("user", {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: msg.content,
          ...(msg.isError ? { is_error: true } : {}),
        });
        break;
      case "assistant": {
        const blocks: AnthropicContentBlock[] = [];
        // Only replay Anthropic thinking blocks when a valid signature is present;
        // otherwise strip cleanly so Anthropic does not reject unsigned thinking blocks.
        if (
          msg.thinking &&
          msg.thinking.length > 0 &&
          msg.thinkingSignature &&
          msg.thinkingSignature.length > 0
        ) {
          blocks.push({
            type: "thinking",
            thinking: msg.thinking,
            signature: msg.thinkingSignature,
          });
        }
        if (msg.content.length > 0) {
          blocks.push({ type: "text", text: msg.content });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: tc.callId,
              name: tc.toolName,
              input: tc.args,
            });
          }
        }
        // Never emit { type: "text", text: "" } — Anthropic rejects empty text blocks with HTTP 400.
        // If stripping unsigned thinking or empty content left no blocks, emit a safe placeholder
        // instead of dropping the turn (which would merge surrounding user messages).
        if (blocks.length === 0) {
          blocks.push({ type: "text", text: EMPTY_ASSISTANT_PLACEHOLDER });
        }
        for (const b of blocks) {
          pushBlock("assistant", b);
        }
        break;
      }
    }
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages,
  };
}

export class AnthropicAdapter implements LLMAdapter {
  readonly providerType: ProviderType = "anthropic";

  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly firstByteTimeoutMs: number | undefined;
  private readonly streamIdleTimeoutMs: number | undefined;
  private readonly maxSSEBufferBytes: number;

  constructor(options: AnthropicAdapterOptions) {
    this.endpointUrl = resolveMessagesUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.extraHeaders = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.firstByteTimeoutMs = normalizeTimeoutMs(
      options.firstByteTimeoutMs,
      DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS,
    );
    this.streamIdleTimeoutMs = normalizeTimeoutMs(
      options.streamIdleTimeoutMs,
      DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
    );
    this.maxSSEBufferBytes =
      options.maxSSEBufferBytes ?? DEFAULT_MAX_SSE_BUFFER_BYTES;
  }

  async *streamChat(
    req: LLMRequest,
    signal: AbortSignal,
  ): AsyncIterable<LLMStreamChunk> {
    const { system, messages } = serializeAnthropicRequest(req);
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
      stream: true,
      messages,
    };

    if (system) {
      body.system = system;
    }
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "anthropic-version": ANTHROPIC_VERSION,
      ...this.extraHeaders,
    };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }

    const { response, remainingFirstByteMs, cleanup } =
      await fetchWithFirstByteTimeout(
        this.fetchImpl,
        this.endpointUrl,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        },
        signal,
        this.firstByteTimeoutMs,
      );

    try {
      if (!response.ok) {
        const errorText = scrubApiKey(
          await readTextWithTimeout(
            response,
            signal,
            this.streamIdleTimeoutMs,
            "LLM_STREAM_IDLE_TIMEOUT",
          ).catch(() => ""),
          this.apiKey,
        );
        throw new NavisError(
          response.status >= 400 && response.status < 600
            ? response.status
            : 502,
          "LLM_HTTP_ERROR",
          `Anthropic request failed (${response.status}): ${errorText.slice(0, 500)}`,
          { status: response.status, body: errorText },
        );
      }

      const contentType =
        response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("application/json")) {
        const rawText = await readTextWithTimeout(
          response,
          signal,
          remainingFirstByteMs ?? this.streamIdleTimeoutMs,
          remainingFirstByteMs !== undefined
            ? "LLM_FIRST_BYTE_TIMEOUT"
            : "LLM_STREAM_IDLE_TIMEOUT",
        );
        let payload: AnthropicEventPayload;
        try {
          payload = JSON.parse(rawText) as AnthropicEventPayload;
        } catch {
          const safeRaw = scrubApiKey(rawText, this.apiKey);
          throw new NavisError(
            502,
            "LLM_INVALID_JSON_RESPONSE",
            `Invalid JSON response from Anthropic endpoint: ${safeRaw.slice(0, 500)}`,
          );
        }

        if (payload.type === "error" || payload.error) {
          throw new NavisError(
            502,
            "LLM_STREAM_ERROR",
            scrubApiKey(
              payload.error?.message ?? "Anthropic JSON error response",
              this.apiKey,
            ),
          );
        }

        if (payload.type !== "message" || !Array.isArray(payload.content)) {
          const safeRaw = scrubApiKey(rawText, this.apiKey);
          throw new NavisError(
            502,
            "LLM_UNEXPECTED_JSON_RESPONSE",
            `Unexpected non-SSE JSON response from Anthropic endpoint: ${safeRaw.slice(0, 500)}`,
          );
        }

        let toolIndex = 0;
        for (const block of payload.content) {
          if (block.type === "thinking") {
            if (block.thinking) {
              yield { type: "thinking_delta", delta: block.thinking };
            }
            if (block.signature) {
              yield {
                type: "thinking_signature_delta",
                delta: block.signature,
              };
            }
          } else if (block.type === "text" && block.text) {
            yield { type: "text_delta", delta: block.text };
          } else if (block.type === "tool_use" && block.id && block.name) {
            yield {
              type: "tool_call_delta",
              index: toolIndex++,
              callId: block.id,
              toolName: block.name,
              argsDelta: JSON.stringify(block.input ?? {}),
            };
          }
        }

        if (payload.usage) {
          const u = payload.usage;
          yield {
            type: "usage",
            usage: buildAnthropicTokenUsage(
              toNonNegativeInt(u.input_tokens) ?? 0,
              toNonNegativeInt(u.output_tokens) ?? 0,
              toNonNegativeInt(u.cache_read_input_tokens),
              toNonNegativeInt(u.cache_creation_input_tokens),
            ),
          };
        }

        if (!signal.aborted) {
          yield {
            type: "finish",
            ...(payload.stop_reason
              ? { finishReason: payload.stop_reason }
              : {}),
          };
        }
        return;
      }

      if (!response.body) {
        throw new NavisError(
          502,
          "LLM_EMPTY_BODY",
          "Anthropic response body is empty",
        );
      }

      const toolBlocks = new Map<
        number,
        { toolIndex: number; callId: string; toolName: string }
      >();
      let nextToolIndex = 0;

      let sawUsage = false;
      let uncachedInputTokens = 0;
      let completionTokens = 0;
      let cacheReadTokens: number | undefined;
      let cacheWriteTokens: number | undefined;
      let stopReason: string | undefined;
      let emittedFinish = false;

      const buildUsage = (): TokenUsage =>
        buildAnthropicTokenUsage(
          uncachedInputTokens,
          completionTokens,
          cacheReadTokens,
          cacheWriteTokens,
        );

      for await (const sse of parseSSEStream(response.body, signal, {
        maxBufferBytes: this.maxSSEBufferBytes,
        firstByteTimeoutMs: remainingFirstByteMs,
        idleTimeoutMs: this.streamIdleTimeoutMs,
      })) {
        const trimmed = sse.data.trim();
        if (!trimmed) continue;

        let payload: AnthropicEventPayload;
        try {
          payload = JSON.parse(trimmed) as AnthropicEventPayload;
        } catch {
          continue;
        }

        const eventType = payload.type ?? sse.event;
        switch (eventType) {
          case "message_start": {
            const u = payload.message?.usage;
            if (u) {
              sawUsage = true;
              const inputTok = toNonNegativeInt(u.input_tokens);
              if (inputTok !== undefined) {
                uncachedInputTokens = inputTok;
              }
              const outputTok = toNonNegativeInt(u.output_tokens);
              if (outputTok !== undefined) {
                completionTokens = outputTok;
              }
              const cacheRead = toNonNegativeInt(u.cache_read_input_tokens);
              if (cacheRead !== undefined) {
                cacheReadTokens = cacheRead;
              }
              const cacheWrite = toNonNegativeInt(
                u.cache_creation_input_tokens,
              );
              if (cacheWrite !== undefined) {
                cacheWriteTokens = cacheWrite;
              }
            }
            break;
          }

          case "content_block_start": {
            const block = payload.content_block;
            const blockIndex = payload.index ?? 0;
            if (!block) break;

            if (block.type === "tool_use" && block.id && block.name) {
              const toolIndex = nextToolIndex++;
              toolBlocks.set(blockIndex, {
                toolIndex,
                callId: block.id,
                toolName: block.name,
              });
              const hasInitialInput =
                block.input &&
                typeof block.input === "object" &&
                Object.keys(block.input).length > 0;
              yield {
                type: "tool_call_delta",
                index: toolIndex,
                callId: block.id,
                toolName: block.name,
                argsDelta: hasInitialInput ? JSON.stringify(block.input) : "",
              };
            } else if (block.type === "text" && block.text) {
              yield { type: "text_delta", delta: block.text };
            } else if (block.type === "thinking") {
              if (block.thinking) {
                yield { type: "thinking_delta", delta: block.thinking };
              }
              if (block.signature) {
                yield {
                  type: "thinking_signature_delta",
                  delta: block.signature,
                };
              }
            }
            break;
          }

          case "content_block_delta": {
            const delta = payload.delta;
            if (!delta) break;

            if (delta.type === "thinking_delta" && delta.thinking) {
              yield { type: "thinking_delta", delta: delta.thinking };
            } else if (delta.type === "signature_delta" && delta.signature) {
              yield {
                type: "thinking_signature_delta",
                delta: delta.signature,
              };
            } else if (delta.type === "text_delta" && delta.text) {
              yield { type: "text_delta", delta: delta.text };
            } else if (delta.type === "input_json_delta") {
              const blockIndex = payload.index ?? 0;
              const tracked = toolBlocks.get(blockIndex);
              if (tracked) {
                yield {
                  type: "tool_call_delta",
                  index: tracked.toolIndex,
                  callId: tracked.callId,
                  toolName: tracked.toolName,
                  argsDelta: delta.partial_json ?? "",
                };
              }
            }
            break;
          }

          case "message_delta": {
            if (payload.delta?.stop_reason) {
              stopReason = payload.delta.stop_reason;
            }
            const u = payload.usage;
            if (u) {
              sawUsage = true;
              const outputTok = toNonNegativeInt(u.output_tokens);
              if (outputTok !== undefined) {
                completionTokens = outputTok;
              }
              const inputTok = toNonNegativeInt(u.input_tokens);
              if (
                inputTok !== undefined &&
                (inputTok > 0 || uncachedInputTokens === 0)
              ) {
                uncachedInputTokens = inputTok;
              }
              const cacheRead = toNonNegativeInt(u.cache_read_input_tokens);
              if (
                cacheRead !== undefined &&
                (cacheRead > 0 || cacheReadTokens === undefined)
              ) {
                cacheReadTokens = cacheRead;
              }
              const cacheWrite = toNonNegativeInt(
                u.cache_creation_input_tokens,
              );
              if (
                cacheWrite !== undefined &&
                (cacheWrite > 0 || cacheWriteTokens === undefined)
              ) {
                cacheWriteTokens = cacheWrite;
              }
            }
            break;
          }

          case "message_stop": {
            if (sawUsage) {
              yield { type: "usage", usage: buildUsage() };
            }
            emittedFinish = true;
            yield {
              type: "finish",
              ...(stopReason !== undefined ? { finishReason: stopReason } : {}),
            };
            return;
          }

          case "error": {
            throw new NavisError(
              502,
              "LLM_STREAM_ERROR",
              scrubApiKey(
                payload.error?.message ?? "Anthropic stream error",
                this.apiKey,
              ),
            );
          }

          default:
            break;
        }
      }

      if (!signal.aborted && !emittedFinish) {
        if (sawUsage) {
          yield { type: "usage", usage: buildUsage() };
        }
        yield {
          type: "finish",
          ...(stopReason !== undefined ? { finishReason: stopReason } : {}),
        };
      }
    } finally {
      cleanup();
    }
  }
}
