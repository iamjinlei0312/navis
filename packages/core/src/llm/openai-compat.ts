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
  LLMMessage,
  LLMRequest,
  LLMStreamChunk,
} from "./types.js";

export interface OpenAICompatAdapterOptions {
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /**
   * Optional explicit override for whether to replay `reasoning_content` on active-turn
   * assistant tool-call messages. By default, disabled for OpenAI and Gemini endpoints/models
   * (which reject `reasoning_content`) and enabled for active-turn tool loops on compatible
   * reasoning providers (such as DeepSeek).
   */
  sendReasoningContent?: boolean;
  /** Maximum time (ms) waiting for initial response headers/first byte (default: 60s; <= 0 disables). */
  firstByteTimeoutMs?: number;
  /** Maximum idle time (ms) between consecutive SSE chunks (default: 60s; <= 0 disables). */
  streamIdleTimeoutMs?: number;
  /** Maximum byte size for a single SSE line/frame buffer (default: 16 MiB). */
  maxSSEBufferBytes?: number;
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
}

interface OpenAIUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

interface OpenAIStreamPayload {
  choices?: Array<{
    index?: number;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    message?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: OpenAIUsagePayload | null;
  error?:
    | {
        message?: string;
        type?: string;
        code?: string;
      }
    | string;
}

function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function stripVendorPrefix(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function scrubApiKey(text: string, apiKey: string): string {
  if (!text || !apiKey) {
    return text;
  }
  return text.split(apiKey).join("[REDACTED]");
}

function isCompleteJsonObject(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Boolean(
      parsed && typeof parsed === "object" && !Array.isArray(parsed),
    );
  } catch {
    return false;
  }
}

function supportsReasoningContentReplay(
  endpointUrl: string,
  model: string,
  explicitOverride?: boolean,
): boolean {
  if (explicitOverride !== undefined) {
    return explicitOverride;
  }
  const baseModel = stripVendorPrefix(model);
  if (
    baseModel.startsWith("gpt-") ||
    baseModel.startsWith("o1") ||
    baseModel.startsWith("o3") ||
    baseModel.startsWith("o4") ||
    baseModel.startsWith("gemini-")
  ) {
    return false;
  }
  try {
    const hostname = new URL(endpointUrl).hostname.toLowerCase();
    if (
      hostname === "api.openai.com" ||
      hostname.endsWith(".openai.azure.com") ||
      hostname === "generativelanguage.googleapis.com"
    ) {
      return false;
    }
  } catch {
    // non-URL endpoint string: defer to model check
  }
  return true;
}

function serializeMessages(
  systemPrompt: string | undefined,
  messages: LLMMessage[],
  allowReasoningReplay: boolean,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (systemPrompt && systemPrompt.length > 0) {
    out.push({ role: "system", content: systemPrompt });
  }

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    switch (msg.role) {
      case "system":
        out.push({ role: "system", content: msg.content });
        break;
      case "user": {
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          prev.content = prev.content
            ? `${prev.content}\n\n${msg.content}`
            : msg.content;
        } else {
          out.push({ role: "user", content: msg.content });
        }
        break;
      }
      case "assistant": {
        const hasToolCalls = Boolean(msg.toolCalls && msg.toolCalls.length > 0);
        const entry: OpenAIMessage = {
          role: "assistant",
          content:
            msg.content.length > 0 ? msg.content : hasToolCalls ? null : "",
        };
        if (
          allowReasoningReplay &&
          msg.thinking &&
          msg.thinking.length > 0 &&
          hasToolCalls &&
          i > lastUserIdx
        ) {
          entry.reasoning_content = msg.thinking;
        }
        if (hasToolCalls) {
          entry.tool_calls = msg.toolCalls!.map((tc) => ({
            id: tc.callId,
            type: "function",
            function: {
              name: tc.toolName,
              arguments: JSON.stringify(tc.args),
            },
          }));
        }
        out.push(entry);
        break;
      }
      case "tool":
        out.push({
          role: "tool",
          tool_call_id: msg.toolCallId,
          content: msg.content,
        });
        break;
    }
  }
  return out;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.trunc(value));
}

function mapUsage(raw: OpenAIUsagePayload): TokenUsage {
  const promptTokens = toNonNegativeInt(raw.prompt_tokens) ?? 0;
  const completionTokens = toNonNegativeInt(raw.completion_tokens) ?? 0;
  const totalTokens =
    toNonNegativeInt(raw.total_tokens) ?? promptTokens + completionTokens;
  const reasoningTokens = toNonNegativeInt(
    raw.completion_tokens_details?.reasoning_tokens,
  );
  const cacheReadTokens =
    toNonNegativeInt(raw.prompt_tokens_details?.cached_tokens) ??
    toNonNegativeInt(raw.prompt_cache_hit_tokens);

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  };
}

function extractErrorMessage(
  err: NonNullable<OpenAIStreamPayload["error"]>,
): string {
  if (typeof err === "string") {
    return err || "OpenAI-compatible stream error";
  }
  return err.message ?? "OpenAI-compatible stream error";
}

export class OpenAICompatAdapter implements LLMAdapter {
  readonly providerType: ProviderType = "openai-compat";

  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly sendReasoningContent?: boolean;
  private readonly firstByteTimeoutMs: number | undefined;
  private readonly streamIdleTimeoutMs: number | undefined;
  private readonly maxSSEBufferBytes: number;

  constructor(options: OpenAICompatAdapterOptions) {
    this.endpointUrl = resolveChatCompletionsUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.extraHeaders = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sendReasoningContent = options.sendReasoningContent;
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
    const allowReasoningReplay = supportsReasoningContentReplay(
      this.endpointUrl,
      req.model,
      this.sendReasoningContent,
    );

    const body: Record<string, unknown> = {
      model: req.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: serializeMessages(
        req.systemPrompt,
        req.messages,
        allowReasoningReplay,
      ),
    };

    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    }
    if (req.maxTokens !== undefined) {
      body.max_tokens = req.maxTokens;
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...this.extraHeaders,
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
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
          `OpenAI-compatible request failed (${response.status}): ${errorText.slice(0, 500)}`,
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
        let payload: OpenAIStreamPayload;
        try {
          payload = JSON.parse(rawText) as OpenAIStreamPayload;
        } catch {
          const safeRaw = scrubApiKey(rawText, this.apiKey);
          throw new NavisError(
            502,
            "LLM_INVALID_JSON_RESPONSE",
            `Invalid JSON response from OpenAI-compatible endpoint: ${safeRaw.slice(0, 500)}`,
          );
        }

        if (payload.error) {
          throw new NavisError(
            502,
            "LLM_STREAM_ERROR",
            scrubApiKey(extractErrorMessage(payload.error), this.apiKey),
          );
        }

        const choice = payload.choices?.[0];
        if (!choice || !choice.message) {
          const safeRaw = scrubApiKey(rawText, this.apiKey);
          throw new NavisError(
            502,
            "LLM_UNEXPECTED_JSON_RESPONSE",
            `Unexpected non-SSE JSON response from OpenAI-compatible endpoint: ${safeRaw.slice(0, 500)}`,
          );
        }

        const message = choice.message;
        const reasoning = message.reasoning_content ?? message.reasoning;
        if (typeof reasoning === "string" && reasoning.length > 0) {
          yield { type: "thinking_delta", delta: reasoning };
        }
        if (typeof message.content === "string" && message.content.length > 0) {
          yield { type: "text_delta", delta: message.content };
        }
        if (Array.isArray(message.tool_calls)) {
          for (let i = 0; i < message.tool_calls.length; i++) {
            const tc = message.tool_calls[i]!;
            yield {
              type: "tool_call_delta",
              index: i,
              ...(tc.id ? { callId: tc.id } : {}),
              ...(tc.function?.name ? { toolName: tc.function.name } : {}),
              argsDelta: tc.function?.arguments ?? "",
            };
          }
        }
        if (payload.usage) {
          yield { type: "usage", usage: mapUsage(payload.usage) };
        }
        if (!signal.aborted) {
          yield {
            type: "finish",
            ...(choice.finish_reason
              ? { finishReason: choice.finish_reason }
              : {}),
          };
        }
        return;
      }

      if (!response.body) {
        throw new NavisError(
          502,
          "LLM_EMPTY_BODY",
          "OpenAI-compatible response body is empty",
        );
      }

      const trackedToolCalls = new Map<
        number,
        { callId?: string; toolName?: string; argsRaw: string }
      >();
      const callIdToIndex = new Map<string, number>();
      let nextSyntheticIndex = 0;
      let lastAssignedIndex: number | undefined;
      let finishReason: string | undefined;
      let emittedFinish = false;

      for await (const sse of parseSSEStream(response.body, signal, {
        maxBufferBytes: this.maxSSEBufferBytes,
        firstByteTimeoutMs: remainingFirstByteMs,
        idleTimeoutMs: this.streamIdleTimeoutMs,
      })) {
        const trimmed = sse.data.trim();
        if (!trimmed) continue;
        if (trimmed === "[DONE]") {
          if (!emittedFinish) {
            emittedFinish = true;
            yield {
              type: "finish",
              ...(finishReason !== undefined ? { finishReason } : {}),
            };
          }
          return;
        }

        let payload: OpenAIStreamPayload;
        try {
          payload = JSON.parse(trimmed) as OpenAIStreamPayload;
        } catch {
          continue;
        }

        if (payload.error) {
          throw new NavisError(
            502,
            "LLM_STREAM_ERROR",
            scrubApiKey(extractErrorMessage(payload.error), this.apiKey),
          );
        }

        const choice = payload.choices?.[0];
        const delta = choice?.delta;

        if (delta) {
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === "string" && reasoning.length > 0) {
            yield { type: "thinking_delta", delta: reasoning };
          }

          if (typeof delta.content === "string" && delta.content.length > 0) {
            yield { type: "text_delta", delta: delta.content };
          }

          if (Array.isArray(delta.tool_calls)) {
            for (let pos = 0; pos < delta.tool_calls.length; pos++) {
              const tc = delta.tool_calls[pos]!;
              let index: number;
              if (
                typeof tc.index === "number" &&
                Number.isInteger(tc.index) &&
                tc.index >= 0
              ) {
                index = tc.index;
                if (index >= nextSyntheticIndex) {
                  nextSyntheticIndex = index + 1;
                }
                if (tc.id) {
                  callIdToIndex.set(tc.id, index);
                }
              } else if (tc.id) {
                const existing = callIdToIndex.get(tc.id);
                if (existing !== undefined) {
                  index = existing;
                } else {
                  index = nextSyntheticIndex++;
                  callIdToIndex.set(tc.id, index);
                }
              } else if (tc.function?.name) {
                const lastTracked =
                  delta.tool_calls.length === 1 &&
                  lastAssignedIndex !== undefined
                    ? trackedToolCalls.get(lastAssignedIndex)
                    : undefined;
                if (
                  lastTracked &&
                  lastTracked.toolName === tc.function.name &&
                  !isCompleteJsonObject(lastTracked.argsRaw)
                ) {
                  index = lastAssignedIndex!;
                } else {
                  index = nextSyntheticIndex++;
                }
              } else if (delta.tool_calls.length > 1) {
                index = pos;
                if (index >= nextSyntheticIndex) {
                  nextSyntheticIndex = index + 1;
                }
              } else if (lastAssignedIndex !== undefined) {
                index = lastAssignedIndex;
              } else {
                index = nextSyntheticIndex++;
              }
              lastAssignedIndex = index;

              const prev = trackedToolCalls.get(index) ?? { argsRaw: "" };
              if (tc.id) {
                prev.callId = tc.id;
              }
              if (tc.function?.name) {
                prev.toolName = tc.function.name;
              }
              const argsDelta = tc.function?.arguments ?? "";
              prev.argsRaw += argsDelta;
              trackedToolCalls.set(index, prev);

              yield {
                type: "tool_call_delta",
                index,
                ...(prev.callId ? { callId: prev.callId } : {}),
                ...(prev.toolName ? { toolName: prev.toolName } : {}),
                argsDelta,
              };
            }
          }
        }

        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
        }

        if (payload.usage) {
          yield {
            type: "usage",
            usage: mapUsage(payload.usage),
          };
        }
      }

      if (!signal.aborted && !emittedFinish) {
        yield {
          type: "finish",
          ...(finishReason !== undefined ? { finishReason } : {}),
        };
      }
    } finally {
      cleanup();
    }
  }
}
