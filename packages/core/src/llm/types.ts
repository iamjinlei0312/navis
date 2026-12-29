import type { ProviderType, TokenUsage, ToolCallRecord } from "@navis/shared";

export type LLMMessage =
  | {
      role: "system";
      content: string;
    }
  | {
      role: "user";
      content: string;
    }
  | {
      role: "assistant";
      content: string;
      thinking?: string;
      thinkingSignature?: string;
      toolCalls?: ToolCallRecord[];
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName?: string;
      content: string;
      isError?: boolean;
    };

export interface LLMToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LLMRequest {
  model: string;
  systemPrompt?: string;
  messages: LLMMessage[];
  tools?: LLMToolDefinition[];
  maxTokens?: number;
  temperature?: number;
}

export type LLMStreamChunk =
  | {
      type: "thinking_delta";
      delta: string;
    }
  | {
      type: "thinking_signature_delta";
      delta: string;
    }
  | {
      type: "text_delta";
      delta: string;
    }
  | {
      type: "tool_call_delta";
      index: number;
      callId?: string;
      toolName?: string;
      argsDelta: string;
    }
  | {
      type: "usage";
      usage: TokenUsage;
    }
  | {
      type: "finish";
      finishReason?: string;
    };

export interface LLMAdapter {
  readonly providerType?: ProviderType;
  streamChat(
    req: LLMRequest,
    signal: AbortSignal,
  ): AsyncIterable<LLMStreamChunk>;
}
