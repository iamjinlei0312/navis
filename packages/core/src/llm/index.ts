import type { ProviderProfile } from "@navis/shared";
import { AnthropicAdapter } from "./anthropic.js";
import { OpenAICompatAdapter } from "./openai-compat.js";
import type { LLMAdapter } from "./types.js";

export type {
  LLMAdapter,
  LLMMessage,
  LLMRequest,
  LLMStreamChunk,
  LLMToolDefinition,
} from "./types.js";
export {
  OpenAICompatAdapter,
  type OpenAICompatAdapterOptions,
} from "./openai-compat.js";
export {
  AnthropicAdapter,
  type AnthropicAdapterOptions,
} from "./anthropic.js";
export {
  DEFAULT_MAX_SSE_BUFFER_BYTES,
  parseSSEStream,
  type ParseSSEStreamOptions,
  type RawSSEMessage,
} from "./sse-parser.js";
export {
  DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
} from "./http-timeout.js";

export function createLLMAdapter(
  provider: ProviderProfile,
  apiKey: string,
): LLMAdapter {
  switch (provider.type) {
    case "openai-compat":
      return new OpenAICompatAdapter({
        baseUrl: provider.baseUrl,
        apiKey,
      });
    case "anthropic":
      return new AnthropicAdapter({
        baseUrl: provider.baseUrl,
        apiKey,
      });
  }
}
