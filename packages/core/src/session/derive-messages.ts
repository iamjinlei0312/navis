import crypto from "node:crypto";
import type { DurableSessionEvent, ProviderType } from "@navis/shared";
import type { LLMMessage } from "../llm/types.js";

const MAX_TOOL_CALL_ID_LENGTH = 40;
const VALID_TOOL_CALL_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const HASHED_TOOL_CALL_ID_RE = /^tc_[A-Za-z0-9_-]+_[0-9a-f]{12}$/;

/**
 * Deterministically normalizes a provider tool-call ID into [A-Za-z0-9_-] (<= 40 chars,
 * compatible with OpenAI's 40-char limit as well as Anthropic and DeepSeek)
 * so cross-provider switching preserves tool call/result pairing.
 *
 * Isolates the passthrough domain from the `tc_<prefix>_<12hex>` hash domain by
 * hashing any raw ID that already matches `HASHED_TOOL_CALL_ID_RE`.
 */
export function normalizeToolCallId(rawId: string): string {
  if (
    VALID_TOOL_CALL_ID_RE.test(rawId) &&
    !HASHED_TOOL_CALL_ID_RE.test(rawId)
  ) {
    return rawId;
  }
  const hash = crypto
    .createHash("sha256")
    .update(rawId)
    .digest("hex")
    .slice(0, 12);
  // "tc_" (3) + prefix (<= 24) + "_" (1) + hash (12) <= 40 chars
  const cleaned = rawId
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/^_+/, "")
    .slice(0, 24);
  const prefix = cleaned.length > 0 ? cleaned : "call";
  return `tc_${prefix}_${hash}`.slice(0, MAX_TOOL_CALL_ID_LENGTH);
}

function disambiguateStepToolCallId(
  baseId: string,
  usedIds: Set<string>,
): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let suffixNum = 2;
  while (true) {
    const suffix = `_${suffixNum}`;
    const suffixed = `${baseId}${suffix}`;
    let candidate: string;
    if (
      suffixed.length <= MAX_TOOL_CALL_ID_LENGTH &&
      !HASHED_TOOL_CALL_ID_RE.test(suffixed)
    ) {
      candidate = suffixed;
    } else {
      const hash = crypto
        .createHash("sha256")
        .update(`${baseId}\0${suffixNum}`)
        .digest("hex")
        .slice(0, 12);
      const cleaned = baseId
        .replace(/^tc_/, "")
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .replace(/^_+/, "")
        .slice(0, 24);
      const prefix = cleaned.length > 0 ? cleaned : "call";
      candidate = `tc_${prefix}_${hash}`.slice(0, MAX_TOOL_CALL_ID_LENGTH);
    }
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
    suffixNum++;
  }
}

/**
 * Extracts all loaded skills from durable session events (latest occurrence per skill name).
 */
export function extractLoadedSkills(
  events: DurableSessionEvent[],
): Array<{ name: string; path: string; content: string }> {
  const byName = new Map<
    string,
    { name: string; path: string; content: string }
  >();
  for (const ev of events) {
    if (ev.type === "skill.loaded") {
      byName.set(ev.payload.name, {
        name: ev.payload.name,
        path: ev.payload.path,
        content: ev.payload.content,
      });
    }
  }
  return [...byName.values()];
}

export interface DeriveModelMessagesOptions {
  providerId?: string;
  model?: string;
}

function resolveActiveProviderContext(
  events: DurableSessionEvent[],
  options?: DeriveModelMessagesOptions,
): { providerId?: string; model?: string } {
  let providerId: string | undefined;
  let model: string | undefined;
  for (const ev of events) {
    if (ev.type === "session.created" || ev.type === "session.model_changed") {
      providerId = ev.payload.providerId;
      model = ev.payload.model;
    }
  }
  return {
    providerId: options?.providerId ?? providerId,
    model: options?.model ?? model,
  };
}

function stripVendorPrefix(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function isNonReasoningOpenAIProvider(
  providerId: string | undefined,
  model: string | undefined,
): boolean {
  const pid = (providerId ?? "").toLowerCase();
  const baseModel = stripVendorPrefix(model ?? "");
  if (pid === "openai" || pid === "gemini" || pid === "google") {
    return true;
  }
  if (
    baseModel.startsWith("gpt-") ||
    baseModel.startsWith("o1") ||
    baseModel.startsWith("o3") ||
    baseModel.startsWith("o4") ||
    baseModel.startsWith("gemini-")
  ) {
    return true;
  }
  return false;
}

/**
 * Derives the exact LLM message array from append-only durable session events.
 * Invariant: Model-visible <=> logged.
 *
 * - Starts from the latest `context.compacted` event (if any), emitting its handoff summary
 *   followed by all uncompacted events (`seq > compactedThroughSeq`).
 * - Merges consecutive `role: "user"` messages (e.g. post-compaction handoff + first kept user turn,
 *   or consecutive steer messages) so strict role-alternation providers never receive adjacent user turns.
 * - Deterministically normalizes tool-call IDs (<= 40 chars) across provider switches.
 * - Gates `thinking` / `reasoning_content` replay strictly to compatible active-turn tool loops
 *   on the same provider, preventing cross-provider leaks (e.g. DeepSeek -> OpenAI/Gemini) and
 *   prior-turn reasoning_content rejections.
 * - Synthesizes cancellation tool results for dangling tool calls (e.g. after mid-turn abort)
 *   and drops orphaned tool results without a preceding assistant tool call.
 */
export function deriveModelMessages(
  events: DurableSessionEvent[],
  targetProviderType: ProviderType,
  options?: DeriveModelMessagesOptions,
): LLMMessage[] {
  const messages: LLMMessage[] = [];

  const pushUserMessage = (content: string) => {
    const last = messages[messages.length - 1];
    if (last && last.role === "user") {
      last.content = last.content
        ? `${last.content}\n\n${content}`
        : content;
    } else {
      messages.push({ role: "user", content });
    }
  };

  const activeProvider = resolveActiveProviderContext(events, options);

  // Locate latest compaction anchor
  let latestCompactionIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "context.compacted") {
      latestCompactionIndex = i;
      break;
    }
  }

  let activeEvents: DurableSessionEvent[];
  if (latestCompactionIndex >= 0) {
    const compactionEvent = events[latestCompactionIndex]!;
    if (compactionEvent.type === "context.compacted") {
      pushUserMessage(
        `[Previous conversation compacted — Handoff Summary]\n\n${compactionEvent.payload.summary}`,
      );
      const cutoffSeq = compactionEvent.payload.compactedThroughSeq;
      activeEvents = events.filter(
        (ev) => ev.seq > cutoffSeq && ev.type !== "context.compacted",
      );
    } else {
      activeEvents = events;
    }
  } else {
    activeEvents = events;
  }

  // Locate the latest user.message in activeEvents so openai-compat reasoning_content
  // is replayed ONLY during the active-turn tool loop (after the last user message).
  let lastUserEventIndex = -1;
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    if (activeEvents[i]?.type === "user.message") {
      lastUserEventIndex = i;
      break;
    }
  }

  // Track pending tool calls (FIFO per base normalized ID) so duplicate call IDs within
  // the same assistant step stay disambiguated and never drop sibling tool results.
  const pendingCalls = new Map<
    string,
    Array<{ uniqueId: string; toolName: string }>
  >();

  const flushDanglingToolCalls = () => {
    if (pendingCalls.size === 0) return;
    for (const queue of pendingCalls.values()) {
      for (const { uniqueId, toolName } of queue) {
        messages.push({
          role: "tool",
          toolCallId: uniqueId,
          toolName,
          content: "[Tool execution did not complete before interruption]",
          isError: true,
        });
      }
    }
    pendingCalls.clear();
  };

  for (let evIdx = 0; evIdx < activeEvents.length; evIdx++) {
    const ev = activeEvents[evIdx]!;
    switch (ev.type) {
      case "user.message": {
        flushDanglingToolCalls();
        pushUserMessage(ev.payload.text);
        break;
      }

      case "assistant.message": {
        flushDanglingToolCalls();
        const hasToolCalls =
          Array.isArray(ev.payload.toolCalls) &&
          ev.payload.toolCalls.length > 0;
        const hasThinking =
          typeof ev.payload.thinking === "string" &&
          ev.payload.thinking.length > 0;
        const sameProvider =
          (!activeProvider.providerId ||
            ev.payload.providerId === activeProvider.providerId) &&
          (!activeProvider.model || ev.payload.model === activeProvider.model);

        let includeThinking = false;
        if (hasThinking && ev.payload.thinkingProvider === targetProviderType) {
          if (targetProviderType === "openai-compat") {
            // Replay reasoning_content strictly inside an active-turn tool loop
            // on the same compatible reasoning provider & model (never across turns or to OpenAI/Gemini).
            includeThinking =
              sameProvider &&
              evIdx > lastUserEventIndex &&
              hasToolCalls &&
              !isNonReasoningOpenAIProvider(
                activeProvider.providerId ?? ev.payload.providerId,
                activeProvider.model ?? ev.payload.model,
              );
          } else {
            // Anthropic: retain only for same provider & model (AnthropicAdapter strips if unsigned)
            includeThinking = sameProvider;
          }
        }

        const usedStepIds = new Set<string>();
        const normalizedToolCalls = hasToolCalls
          ? ev.payload.toolCalls!.map((tc) => {
              const baseId = normalizeToolCallId(tc.callId);
              const uniqueId = disambiguateStepToolCallId(baseId, usedStepIds);
              let queue = pendingCalls.get(baseId);
              if (!queue) {
                queue = [];
                pendingCalls.set(baseId, queue);
              }
              queue.push({
                uniqueId,
                toolName: tc.toolName,
              });
              return {
                callId: uniqueId,
                toolName: tc.toolName,
                args: tc.args,
              };
            })
          : undefined;

        messages.push({
          role: "assistant",
          content: ev.payload.text,
          ...(includeThinking ? { thinking: ev.payload.thinking } : {}),
          ...(normalizedToolCalls ? { toolCalls: normalizedToolCalls } : {}),
        });
        break;
      }

      case "tool.result": {
        const baseId = normalizeToolCallId(ev.payload.callId);
        const queue = pendingCalls.get(baseId);
        // Only emit tool results paired with an emitted assistant tool call
        if (!queue || queue.length === 0) {
          break;
        }
        const matchIdx = queue.findIndex(
          (entry) => entry.toolName === ev.payload.toolName,
        );
        const matched = queue.splice(matchIdx >= 0 ? matchIdx : 0, 1)[0]!;
        if (queue.length === 0) {
          pendingCalls.delete(baseId);
        }
        messages.push({
          role: "tool",
          toolCallId: matched.uniqueId,
          toolName: ev.payload.toolName,
          content: ev.payload.output,
          ...(ev.payload.ok ? {} : { isError: true }),
        });
        break;
      }

      default:
        break;
    }
  }

  flushDanglingToolCalls();
  return messages;
}
