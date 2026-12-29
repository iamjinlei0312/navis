import {
  AUTO_COMPACT_RATIO,
  CHARS_PER_TOKEN_ESTIMATE,
  type ContextCompactedEvent,
  type ContextUsage,
  type DurableSessionEvent,
  type SessionEventPayloadMap,
} from "@navis/shared";
import type { LLMAdapter, LLMRequest } from "../llm/types.js";
import { normalizeToolCallId } from "../session/derive-messages.js";

const DEFAULT_KEEP_RECENT_TURNS = 2;
const MAX_USER_MESSAGE_IN_SUMMARY_CHARS = 4000;
const MAX_ASSISTANT_MESSAGE_IN_SUMMARY_CHARS = 4000;
const MAX_TOOL_ARGS_IN_SUMMARY_CHARS = 1000;
const MAX_TOOL_OUTPUT_IN_SUMMARY_CHARS = 2000;
const MAX_SUBAGENT_SUMMARY_IN_SUMMARY_CHARS = 2000;
const MAX_COMPACTION_TRANSCRIPT_CHARS = 120_000;
const MIN_COMPACTION_TRANSCRIPT_CHARS = 1024;

const COMPACTION_SYSTEM_PROMPT = `You are a context compaction assistant for an autonomous coding agent.
Summarize the earlier portion of the session into a concise, factual Markdown handoff that allows the agent to seamlessly continue the work without losing critical context.

Use this exact section structure:
## Goal
- State the user's core objective and constraints.

## Discovered Facts & Files
- List important file paths, symbols, configurations, test commands, and observations discovered so far.

## Decisions Made
- Record key technical decisions, user preferences, approvals/denials, and chosen approaches.

## Completed Work
- Summarize edits made, commands executed, and verified results (including errors or failures encountered).

## Open Next Steps
- List remaining tasks, unresolved issues, and immediate next actions.

Be accurate, compact, and concrete. Do not invent file paths, symbols, or outputs that are not present in the transcript.`;

export interface CompactEventsParams {
  events: DurableSessionEvent[];
  contextWindow: number;
  adapter: LLMAdapter;
  model: string;
  signal: AbortSignal;
  keepRecentTurns?: number;
  fixedOverheadTokens?: number;
}

export interface CompactEventsResult {
  compacted: boolean;
  payload?: SessionEventPayloadMap["context.compacted"];
  contextUsage: ContextUsage;
}

const ASCII_TOKENS_PER_CHAR = 1 / CHARS_PER_TOKEN_ESTIMATE;
const CJK_TOKENS_PER_CHAR = 1.5;
const NON_ASCII_BMP_TOKENS_PER_CHAR = 0.75;
const ASTRAL_OTHER_TOKENS_PER_CHAR = 2.0;
const MAX_COMPACTION_TRANSCRIPT_TOKENS = Math.floor(
  MAX_COMPACTION_TRANSCRIPT_CHARS / CHARS_PER_TOKEN_ESTIMATE,
);
const MIN_COMPACTION_TRANSCRIPT_TOKENS = 128;

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x2eff) || // CJK Radicals Supplement
    (cp >= 0x2f00 && cp <= 0x2fdf) || // Kangxi Radicals
    (cp >= 0x3000 && cp <= 0x303f) || // CJK Symbols and Punctuation
    (cp >= 0x3040 && cp <= 0x309f) || // Hiragana
    (cp >= 0x30a0 && cp <= 0x30ff) || // Katakana
    (cp >= 0x3130 && cp <= 0x318f) || // Hangul Compatibility Jamo
    (cp >= 0x31f0 && cp <= 0x31ff) || // Katakana Phonetic Extensions
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xff00 && cp <= 0xffef) || // Halfwidth and Fullwidth Forms
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK Extensions B-F & Compat Supplement
  );
}

function estimateTokensFloat(text: string): number {
  let asciiCount = 0;
  let cjkCount = 0;
  let otherBmpCount = 0;
  let astralOtherCount = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    if (cp <= 0x7f) {
      asciiCount++;
    } else if (isCjkCodePoint(cp)) {
      cjkCount++;
    } else if (cp > 0xffff) {
      astralOtherCount++;
    } else {
      otherBmpCount++;
    }
    i += cp > 0xffff ? 2 : 1;
  }

  return (
    asciiCount * ASCII_TOKENS_PER_CHAR +
    cjkCount * CJK_TOKENS_PER_CHAR +
    otherBmpCount * NON_ASCII_BMP_TOKENS_PER_CHAR +
    astralOtherCount * ASTRAL_OTHER_TOKENS_PER_CHAR
  );
}

/**
 * Lightweight mixed-script token estimator accounting for ASCII/Latin (~0.29 tok/char)
 * and CJK ideographs/kana/hangul (1.5 tok/char) so CJK conversations do not
 * under-estimate context usage or overflow compaction prompts.
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(estimateTokensFloat(text));
}

/**
 * Estimates model-visible token contribution of a single durable session event.
 *
 * - Historical `thinking` is omitted by default because `deriveModelMessages` strips
 *   prior-turn thinking blocks from model input (preventing thinking inflation from
 *   crushing `effectiveFixedOverhead` to 0 during compaction).
 * - Successful `load_skill` `tool.result` returns 0 to avoid double-counting skill bodies
 *   that are already accounted for via `skill.loaded` / `fixedOverheadTokens`.
 */
export function estimateEventTokens(
  event: DurableSessionEvent,
  options?: { includeThinking?: boolean },
): number {
  switch (event.type) {
    case "user.message":
      return estimateTokens(event.payload.text);
    case "assistant.message": {
      let total = estimateTokens(event.payload.text);
      if (options?.includeThinking && event.payload.thinking) {
        total += estimateTokens(event.payload.thinking);
      }
      if (event.payload.toolCalls && event.payload.toolCalls.length > 0) {
        total += estimateTokens(JSON.stringify(event.payload.toolCalls));
      }
      return total;
    }
    case "tool.result":
      if (event.payload.toolName === "load_skill" && event.payload.ok) {
        return 0;
      }
      return estimateTokens(event.payload.output);
    case "skill.loaded":
      return (
        estimateTokens(event.payload.name) +
        estimateTokens(event.payload.content)
      );
    case "context.compacted":
      return estimateTokens(event.payload.summary);
    case "session.created":
    case "session.model_changed":
    case "turn.start":
    case "turn.end":
    case "turn.error":
    case "turn.cancelled":
    case "tool.call":
    case "tool.approval_requested":
    case "tool.approval_resolved":
    case "subagent.spawned":
    case "subagent.progress":
    case "subagent.completed":
      return 0;
  }
}

function makeContextUsage(
  usedTokens: number,
  contextWindow: number,
): ContextUsage {
  const safeWindow = Math.max(1, Math.floor(contextWindow));
  const safeUsed = Math.max(0, Math.round(usedTokens));
  return {
    usedTokens: safeUsed,
    contextWindow: safeWindow,
    ratio: safeUsed / safeWindow,
  };
}

function findLatestCompactedIndex(events: readonly DurableSessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "context.compacted") {
      return i;
    }
  }
  return -1;
}

function findLastUsageAssistantIndex(
  events: readonly DurableSessionEvent[],
  latestCompactIdx: number,
): number {
  for (let i = events.length - 1; i > latestCompactIdx; i--) {
    const evt = events[i];
    if (evt?.type === "assistant.message" && evt.payload.usage) {
      return i;
    }
  }
  return -1;
}

/**
 * Computes current context window usage from durable session events.
 *
 * Uses the last `assistant.message` carrying provider `usage` after the latest
 * `context.compacted` anchor (`promptTokens + completionTokens`), plus estimated
 * tokens for any events appended after that assistant message.
 *
 * When no `assistant.message` with usage exists after the latest compaction anchor:
 * - If a compaction anchor exists, starts from its `tokensAfter` (which already includes
 *   fixed prompt overhead) and adds estimated tokens for subsequent events.
 * - Otherwise sums `fixedOverheadTokens` (default 0) plus estimated tokens across events
 *   (skipping `skill.loaded` when `fixedOverheadTokens > 0` because loaded skills are
 *   already counted in caller-supplied fixed prompt overhead).
 */
export function computeContextUsage(
  events: DurableSessionEvent[],
  contextWindow: number,
  fixedOverheadTokens = 0,
): ContextUsage {
  const safeFixedOverhead = Math.max(0, Math.round(fixedOverheadTokens));
  const latestCompactIdx = findLatestCompactedIndex(events);
  const lastUsageAssistantIdx = findLastUsageAssistantIndex(
    events,
    latestCompactIdx,
  );

  if (lastUsageAssistantIdx !== -1) {
    const assistantEvt = events[lastUsageAssistantIdx];
    if (assistantEvt?.type === "assistant.message" && assistantEvt.payload.usage) {
      let usedTokens =
        assistantEvt.payload.usage.promptTokens +
        assistantEvt.payload.usage.completionTokens;
      for (let i = lastUsageAssistantIdx + 1; i < events.length; i++) {
        const evt = events[i];
        if (evt) {
          usedTokens += estimateEventTokens(evt);
        }
      }
      return makeContextUsage(usedTokens, contextWindow);
    }
  }

  if (latestCompactIdx !== -1) {
    const compactEvt = events[latestCompactIdx] as ContextCompactedEvent;
    let usedTokens = compactEvt.payload.tokensAfter;
    for (let i = latestCompactIdx + 1; i < events.length; i++) {
      const evt = events[i];
      if (evt) {
        usedTokens += estimateEventTokens(evt);
      }
    }
    return makeContextUsage(usedTokens, contextWindow);
  }

  let usedTokens = safeFixedOverhead;
  for (const evt of events) {
    if (safeFixedOverhead > 0 && evt.type === "skill.loaded") {
      continue;
    }
    usedTokens += estimateEventTokens(evt);
  }
  return makeContextUsage(usedTokens, contextWindow);
}

/**
 * Returns true when context usage has reached or exceeded the auto-compaction threshold.
 */
export function shouldAutoCompact(usage: ContextUsage): boolean {
  return usage.ratio >= AUTO_COMPACT_RATIO;
}

interface TurnSegment {
  events: DurableSessionEvent[];
  complete: boolean;
}

function isTurnClosingEvent(event: DurableSessionEvent): boolean {
  return (
    event.type === "turn.end" ||
    event.type === "turn.error" ||
    event.type === "turn.cancelled"
  );
}

function hasSubstantiveContent(events: readonly DurableSessionEvent[]): boolean {
  return events.some(
    (e) =>
      e.type === "user.message" ||
      e.type === "assistant.message" ||
      e.type === "tool.result" ||
      e.type === "skill.loaded",
  );
}

/**
 * Segments active (uncompacted) events into turns so compaction can preserve
 * the most recent complete turns (plus any currently in-progress trailing turn).
 */
function segmentActiveEvents(activeEvents: readonly DurableSessionEvent[]): {
  leadingEvents: DurableSessionEvent[];
  turns: TurnSegment[];
} {
  const hasExplicitTurnMarkers = activeEvents.some(
    (e) => e.type === "turn.start",
  );

  const leadingEvents: DurableSessionEvent[] = [];
  const turns: TurnSegment[] = [];

  if (hasExplicitTurnMarkers) {
    let currentTurn: TurnSegment | null = null;
    let pendingPreTurn: DurableSessionEvent[] = [];

    for (const evt of activeEvents) {
      if (evt.type === "turn.start") {
        if (currentTurn) {
          // Previous turn was never explicitly closed before a new one started.
          currentTurn.complete = true;
          turns.push(currentTurn);
        }
        currentTurn = {
          events: [...pendingPreTurn, evt],
          complete: false,
        };
        pendingPreTurn = [];
        continue;
      }

      if (currentTurn) {
        currentTurn.events.push(evt);
        if (isTurnClosingEvent(evt)) {
          currentTurn.complete = true;
          turns.push(currentTurn);
          currentTurn = null;
        }
      } else if (evt.type === "user.message") {
        // Handle user.message appended immediately before turn.start
        pendingPreTurn.push(evt);
      } else if (turns.length === 0 && pendingPreTurn.length === 0) {
        leadingEvents.push(evt);
      } else {
        pendingPreTurn.push(evt);
      }
    }

    if (currentTurn) {
      turns.push(currentTurn);
    } else if (pendingPreTurn.length > 0) {
      turns.push({ events: pendingPreTurn, complete: false });
    }

    return { leadingEvents, turns };
  }

  // Fallback for synthetic/minimal event streams without turn.start/turn.end markers:
  // each non-steer user.message begins a new turn.
  let currentTurn: TurnSegment | null = null;
  for (const evt of activeEvents) {
    if (evt.type === "user.message" && evt.payload.source !== "steer") {
      if (currentTurn) {
        currentTurn.complete = true;
        turns.push(currentTurn);
      }
      currentTurn = { events: [evt], complete: false };
      continue;
    }

    if (currentTurn) {
      currentTurn.events.push(evt);
    } else {
      leadingEvents.push(evt);
    }
  }

  if (currentTurn) {
    const hasAssistantReply = currentTurn.events.some(
      (e) => e.type === "assistant.message",
    );
    currentTurn.complete = hasAssistantReply;
    turns.push(currentTurn);
  }

  return { leadingEvents, turns };
}

/**
 * Finds an intra-turn step-level cut point strictly after a complete
 * `assistant.message` + all matching `tool.result`s (or turn closing event)
 * so long Turn 1/2 loops and single-turn subagents can compact safely without
 * breaking assistant/tool-result pairing.
 */
function selectStepLevelCompactionSplit(
  activeEvents: readonly DurableSessionEvent[],
  contextWindow: number,
): {
  eventsToCompact: DurableSessionEvent[];
  keptTailEvents: DurableSessionEvent[];
} | null {
  const safeCutIndices: number[] = [];
  // Mirror deriveModelMessages' per-step FIFO queues so duplicate call IDs within
  // one assistant step never declare a safe cut before every sibling result arrives.
  const pendingCalls = new Map<string, string[]>();
  let totalPending = 0;

  const clearPending = () => {
    pendingCalls.clear();
    totalPending = 0;
  };

  for (let i = 0; i < activeEvents.length; i++) {
    const evt = activeEvents[i]!;
    switch (evt.type) {
      case "user.message":
        clearPending();
        break;
      case "assistant.message": {
        clearPending();
        if (evt.payload.toolCalls && evt.payload.toolCalls.length > 0) {
          for (const tc of evt.payload.toolCalls) {
            const baseId = normalizeToolCallId(tc.callId);
            let queue = pendingCalls.get(baseId);
            if (!queue) {
              queue = [];
              pendingCalls.set(baseId, queue);
            }
            queue.push(tc.toolName);
            totalPending++;
          }
        } else {
          safeCutIndices.push(i);
        }
        break;
      }
      case "tool.result": {
        const baseId = normalizeToolCallId(evt.payload.callId);
        const queue = pendingCalls.get(baseId);
        if (queue && queue.length > 0) {
          const matchIdx = queue.indexOf(evt.payload.toolName);
          queue.splice(matchIdx >= 0 ? matchIdx : 0, 1);
          if (queue.length === 0) {
            pendingCalls.delete(baseId);
          }
          totalPending--;
          if (totalPending === 0) {
            safeCutIndices.push(i);
          }
        }
        break;
      }
      case "turn.end":
      case "turn.error":
      case "turn.cancelled":
        clearPending();
        safeCutIndices.push(i);
        break;
      default:
        break;
    }
  }

  // Collapse adjacent safe cuts within the same turn closing boundary
  // (e.g. text assistant.message immediately followed by turn.end) so keeping
  // the last step doesn't keep only a bare turn.end event.
  const distinctCutIndices: number[] = [];
  for (const idx of safeCutIndices) {
    const prev = distinctCutIndices[distinctCutIndices.length - 1];
    if (prev !== undefined) {
      const between = activeEvents.slice(prev + 1, idx + 1);
      if (!hasSubstantiveContent(between)) {
        distinctCutIndices[distinctCutIndices.length - 1] = idx;
        continue;
      }
    }
    if (hasSubstantiveContent(activeEvents.slice(0, idx + 1))) {
      distinctCutIndices.push(idx);
    }
  }

  if (distinctCutIndices.length === 0) {
    return null;
  }

  let cutIdx: number;
  if (distinctCutIndices.length >= 2) {
    // Prefer preserving the most recent completed step, unless that step alone
    // still occupies >= 70% of the context window.
    const keepLastStepCut = distinctCutIndices[distinctCutIndices.length - 2]!;
    const tailTokens = activeEvents
      .slice(keepLastStepCut + 1)
      .reduce((sum, evt) => sum + estimateEventTokens(evt), 0);
    cutIdx =
      tailTokens >= contextWindow * 0.7
        ? distinctCutIndices[distinctCutIndices.length - 1]!
        : keepLastStepCut;
  } else {
    cutIdx = distinctCutIndices[0]!;
  }

  const eventsToCompact = activeEvents.slice(0, cutIdx + 1);
  const keptTailEvents = activeEvents.slice(cutIdx + 1);
  if (eventsToCompact.length === 0 || !hasSubstantiveContent(eventsToCompact)) {
    return null;
  }

  return { eventsToCompact, keptTailEvents };
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}... [truncated ${omitted} chars]`;
}

function slicePrefixToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) {
    return "";
  }
  if (estimateTokens(text) <= maxTokens) {
    return text;
  }
  let asciiCount = 0;
  let cjkCount = 0;
  let otherBmpCount = 0;
  let astralOtherCount = 0;
  let endIdx = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    let nextAscii = asciiCount;
    let nextCjk = cjkCount;
    let nextOtherBmp = otherBmpCount;
    let nextAstral = astralOtherCount;
    if (cp <= 0x7f) {
      nextAscii++;
    } else if (isCjkCodePoint(cp)) {
      nextCjk++;
    } else if (cp > 0xffff) {
      nextAstral++;
    } else {
      nextOtherBmp++;
    }

    const nextTokens = Math.ceil(
      nextAscii / CHARS_PER_TOKEN_ESTIMATE +
        nextCjk * CJK_TOKENS_PER_CHAR +
        nextOtherBmp * NON_ASCII_BMP_TOKENS_PER_CHAR +
        nextAstral * ASTRAL_OTHER_TOKENS_PER_CHAR,
    );
    if (nextTokens > maxTokens) {
      break;
    }

    asciiCount = nextAscii;
    cjkCount = nextCjk;
    otherBmpCount = nextOtherBmp;
    astralOtherCount = nextAstral;
    endIdx = i + step;
    i += step;
  }

  return text.slice(0, endIdx);
}

function clipTextToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) {
    return text;
  }
  const suffixReserveTokens = 16;
  const prefixBudget = Math.max(8, maxTokens - suffixReserveTokens);
  const prefix = slicePrefixToTokenBudget(text, prefixBudget);
  const omitted = Math.max(1, text.length - prefix.length);
  return `${prefix}... [truncated ${omitted} chars]`;
}

function computeTranscriptTokenBudget(contextWindow: number): number {
  const systemTokens = estimateTokens(COMPACTION_SYSTEM_PROMPT) + 64;
  // Reserve room for system prompt and compaction summary output while bounding
  // transcript input to fit comfortably within the active model's context window.
  const rawTarget = Math.floor(contextWindow * 0.6) - systemTokens;
  const boundedMin = Math.min(
    MIN_COMPACTION_TRANSCRIPT_TOKENS,
    Math.max(64, Math.floor(contextWindow * 0.4)),
  );
  return Math.min(
    MAX_COMPACTION_TRANSCRIPT_TOKENS,
    Math.max(boundedMin, rawTarget),
  );
}

function computeTranscriptCharBudget(
  contextWindow: number,
  sampleText?: string,
): number {
  const targetTokens = computeTranscriptTokenBudget(contextWindow);
  let effectiveCharsPerToken: number = CHARS_PER_TOKEN_ESTIMATE;
  if (sampleText && sampleText.length > 0) {
    const sampleTokens = estimateTokensFloat(sampleText);
    if (sampleTokens > 0) {
      const measuredCharsPerToken = sampleText.length / sampleTokens;
      effectiveCharsPerToken = Math.max(
        0.5,
        Math.min(CHARS_PER_TOKEN_ESTIMATE, measuredCharsPerToken),
      );
    }
  }
  const charBudget = Math.floor(targetTokens * effectiveCharsPerToken);
  const effectiveMinChars = Math.min(
    MIN_COMPACTION_TRANSCRIPT_CHARS,
    Math.max(128, charBudget),
  );
  return Math.min(
    MAX_COMPACTION_TRANSCRIPT_CHARS,
    Math.max(effectiveMinChars, charBudget),
  );
}

function formatSingleEventForCompaction(
  evt: DurableSessionEvent,
  maxItemChars?: number,
): string[] {
  const cap = (limit: number) =>
    maxItemChars !== undefined ? Math.min(limit, maxItemChars) : limit;
  const out: string[] = [];
  switch (evt.type) {
    case "user.message": {
      const label = evt.payload.source === "steer" ? "User (steer)" : "User";
      out.push(
        `[seq ${evt.seq}] ${label}: ${clipText(evt.payload.text, cap(MAX_USER_MESSAGE_IN_SUMMARY_CHARS))}`,
      );
      break;
    }
    case "assistant.message": {
      if (evt.payload.text.trim()) {
        out.push(
          `[seq ${evt.seq}] Assistant: ${clipText(evt.payload.text, cap(MAX_ASSISTANT_MESSAGE_IN_SUMMARY_CHARS))}`,
        );
      }
      if (evt.payload.toolCalls && evt.payload.toolCalls.length > 0) {
        const calls = evt.payload.toolCalls
          .map((tc) => {
            const rawArgs = JSON.stringify(tc.args) ?? "{}";
            return `${tc.toolName}(${clipText(rawArgs, cap(MAX_TOOL_ARGS_IN_SUMMARY_CHARS))})`;
          })
          .join(", ");
        out.push(`[seq ${evt.seq}] Assistant tool calls: ${calls}`);
      }
      break;
    }
    case "tool.result": {
      const snippet = clipText(
        evt.payload.output,
        cap(MAX_TOOL_OUTPUT_IN_SUMMARY_CHARS),
      );
      out.push(
        `[seq ${evt.seq}] Tool result (${evt.payload.toolName}, ok=${evt.payload.ok}): ${snippet}`,
      );
      break;
    }
    case "tool.approval_resolved": {
      const note = evt.payload.note
        ? ` (note: ${clipText(evt.payload.note, cap(500))})`
        : "";
      out.push(
        `[seq ${evt.seq}] Approval ${evt.payload.approvalId}: ${evt.payload.decision}${note}`,
      );
      break;
    }
    case "skill.loaded": {
      out.push(
        `[seq ${evt.seq}] Skill loaded: ${evt.payload.name} (${evt.payload.path})`,
      );
      break;
    }
    case "subagent.completed": {
      out.push(
        `[seq ${evt.seq}] Subagent (${evt.payload.crewMember}, ok=${evt.payload.ok}): ${clipText(evt.payload.summary, cap(MAX_SUBAGENT_SUMMARY_IN_SUMMARY_CHARS))}`,
      );
      break;
    }
    case "turn.error": {
      out.push(
        `[seq ${evt.seq}] Turn error: ${clipText(evt.payload.message, cap(1000))}`,
      );
      break;
    }
    case "turn.cancelled": {
      const reason = evt.payload.reason
        ? `: ${clipText(evt.payload.reason, cap(500))}`
        : "";
      out.push(`[seq ${evt.seq}] Turn cancelled${reason}`);
      break;
    }
    default:
      break;
  }
  return out;
}

function formatTranscriptForCompaction(
  previousSummary: string | undefined,
  eventsToCompact: readonly DurableSessionEvent[],
  contextWindow: number,
): string {
  const collectLines = (maxItemChars?: number): string[] => {
    const lines: string[] = [];
    for (const evt of eventsToCompact) {
      lines.push(...formatSingleEventForCompaction(evt, maxItemChars));
    }
    return lines;
  };

  let eventLines = collectLines();
  const sampleParts: string[] = [];
  if (previousSummary) {
    sampleParts.push(previousSummary);
  }
  if (eventLines.length > 0) {
    sampleParts.push(eventLines.join("\n"));
  }
  const sampleText = sampleParts.join("\n");

  const tokenBudget = computeTranscriptTokenBudget(contextWindow);
  const maxChars = computeTranscriptCharBudget(contextWindow, sampleText);
  const headerLines: string[] = [];

  if (previousSummary) {
    const summaryCharCap = Math.max(128, Math.floor(maxChars * 0.35));
    const summaryTokenCap = Math.max(48, Math.floor(tokenBudget * 0.35));
    headerLines.push("### Previous Compaction Summary");
    headerLines.push(
      clipTextToTokenBudget(
        clipText(previousSummary.trim(), summaryCharCap),
        summaryTokenCap,
      ),
    );
    headerLines.push("");
  }

  headerLines.push("### Earlier Session Events");
  const headerText = headerLines.join("\n");

  const fullEventsText = eventLines.join("\n");
  const combined =
    eventLines.length > 0 ? `${headerText}\n${fullEventsText}` : headerText;
  if (combined.length <= maxChars && estimateTokens(combined) <= tokenBudget) {
    return combined;
  }

  // First tighten per-item caps proportionally so one oversized tool result
  // does not starve sibling results or the initial user goal.
  const omittedNoticeReserveChars = 80;
  const omittedNoticeReserveTokens = 32;
  const availableForEventsChars = Math.max(
    64,
    maxChars - headerText.length - omittedNoticeReserveChars,
  );
  const availableForEventsTokens = Math.max(
    32,
    tokenBudget - estimateTokens(headerText) - omittedNoticeReserveTokens,
  );
  const effectiveCharsPerToken = Math.max(
    0.5,
    Math.min(CHARS_PER_TOKEN_ESTIMATE, maxChars / Math.max(1, tokenBudget)),
  );
  const proportionalByChars =
    Math.floor(
      availableForEventsChars / Math.max(2, Math.min(eventLines.length, 8)),
    ) - 48;
  const proportionalByTokens =
    Math.floor(
      (availableForEventsTokens * effectiveCharsPerToken) /
        Math.max(2, Math.min(eventLines.length, 8)),
    ) - 32;
  const proportionalItemCap = Math.max(
    40,
    Math.min(proportionalByChars, proportionalByTokens),
  );

  eventLines = collectLines(proportionalItemCap);
  const tightened = `${headerText}\n${eventLines.join("\n")}`;
  if (tightened.length <= maxChars && estimateTokens(tightened) <= tokenBudget) {
    return tightened;
  }

  // Still over budget (many events or dense CJK): preserve the most recent events within both char and token budgets
  const keptFromEnd: string[] = [];
  let usedChars = 0;
  let usedTokens = 0;
  let omittedCount = 0;

  for (let i = eventLines.length - 1; i >= 0; i--) {
    const line = eventLines[i]!;
    const charCost = line.length + (keptFromEnd.length > 0 ? 1 : 0);
    const tokenCost = estimateTokens(line) + (keptFromEnd.length > 0 ? 1 : 0);
    if (
      usedChars + charCost <= availableForEventsChars &&
      usedTokens + tokenCost <= availableForEventsTokens
    ) {
      keptFromEnd.push(line);
      usedChars += charCost;
      usedTokens += tokenCost;
    } else if (keptFromEnd.length === 0) {
      const clipped = clipTextToTokenBudget(
        clipText(line, Math.max(48, availableForEventsChars - 16)),
        availableForEventsTokens,
      );
      keptFromEnd.push(clipped);
      usedChars = availableForEventsChars;
      usedTokens = availableForEventsTokens;
      omittedCount = i;
      break;
    } else {
      omittedCount = i + 1;
      break;
    }
  }

  keptFromEnd.reverse();
  const bodyLines =
    omittedCount > 0
      ? [
          `... [${omittedCount} earlier event lines omitted to fit compaction budget] ...`,
          ...keptFromEnd,
        ]
      : keptFromEnd;

  let bounded = `${headerText}\n${bodyLines.join("\n")}`;
  if (bounded.length > maxChars) {
    bounded = bounded.slice(0, maxChars);
  }
  if (estimateTokens(bounded) > tokenBudget) {
    bounded = slicePrefixToTokenBudget(bounded, tokenBudget);
  }
  return bounded;
}

/**
 * Estimates tokens for active pre-compaction loaded skills that remain injected
 * in the system prompt even after `compactedThroughSeq`.
 */
function estimatePreCompactionLoadedSkillTokens(
  events: readonly DurableSessionEvent[],
  compactedThroughSeq: number,
): number {
  const latestByName = new Map<string, DurableSessionEvent>();
  for (const ev of events) {
    if (ev.type === "skill.loaded") {
      latestByName.set(ev.payload.name, ev);
    }
  }
  let total = 0;
  for (const ev of latestByName.values()) {
    if (ev.seq <= compactedThroughSeq) {
      total += estimateEventTokens(ev);
    }
  }
  return total;
}

/**
 * Compacts older session events into a structured Markdown handoff summary
 * while preserving the most recent complete turns (default 2) and any in-progress turn.
 * When `ratio >= AUTO_COMPACT_RATIO` and <= `keepRecentTurns` complete turns exist
 * (such as long Turn 1/2 loops or single-turn subagents), falls back to intra-turn
 * step-level compaction strictly after complete `assistant` + `tool.result` sets.
 *
 * Does not mutate `params.events`. Returns the `context.compacted` payload ready
 * to be appended to the durable session log.
 */
export async function compactEvents(
  params: CompactEventsParams,
): Promise<CompactEventsResult> {
  const { events, contextWindow, adapter, model, signal } = params;
  const keepRecentTurns = Math.max(
    0,
    params.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS,
  );

  const currentUsage = computeContextUsage(
    events,
    contextWindow,
    params.fixedOverheadTokens ?? 0,
  );

  const latestCompactIdx = findLatestCompactedIndex(events);
  const lastUsageAssistantIdx = findLastUsageAssistantIndex(
    events,
    latestCompactIdx,
  );
  const previousCompaction =
    latestCompactIdx !== -1
      ? (events[latestCompactIdx] as ContextCompactedEvent)
      : undefined;

  const previousThroughSeq =
    previousCompaction?.payload.compactedThroughSeq ?? 0;

  // All durable events after the previous compaction cutoff (excluding compaction records themselves)
  const activeEvents = events.filter(
    (e) => e.seq > previousThroughSeq && e.type !== "context.compacted",
  );

  const { leadingEvents, turns } = segmentActiveEvents(activeEvents);

  const completeTurnIndices: number[] = [];
  for (let i = 0; i < turns.length; i++) {
    if (turns[i]?.complete) {
      completeTurnIndices.push(i);
    }
  }

  let eventsToCompact: DurableSessionEvent[] = [];
  let keptTailEvents: DurableSessionEvent[] = [];

  if (completeTurnIndices.length > keepRecentTurns) {
    const keptCompleteStartIdx =
      keepRecentTurns > 0
        ? completeTurnIndices[completeTurnIndices.length - keepRecentTurns]!
        : turns.length;

    eventsToCompact = [...leadingEvents];
    keptTailEvents = [];

    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i]!;
      if (i < keptCompleteStartIdx && turn.complete) {
        eventsToCompact.push(...turn.events);
      } else {
        keptTailEvents.push(...turn.events);
      }
    }
  } else {
    // Intra-turn step-level fallback when at/above auto-compaction threshold
    // (fixes long Turn 1/2 multi-step loops and single-turn Matrix Crew subagents).
    if (!shouldAutoCompact(currentUsage)) {
      return {
        compacted: false,
        contextUsage: currentUsage,
      };
    }

    const stepSplit = selectStepLevelCompactionSplit(
      activeEvents,
      contextWindow,
    );
    if (!stepSplit) {
      return {
        compacted: false,
        contextUsage: currentUsage,
      };
    }
    eventsToCompact = stepSplit.eventsToCompact;
    keptTailEvents = stepSplit.keptTailEvents;
  }

  if (eventsToCompact.length === 0 || !hasSubstantiveContent(eventsToCompact)) {
    return {
      compacted: false,
      contextUsage: currentUsage,
    };
  }

  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Compaction aborted");
  }

  const transcript = formatTranscriptForCompaction(
    previousCompaction?.payload.summary,
    eventsToCompact,
    contextWindow,
  );

  const request: LLMRequest = {
    model,
    systemPrompt: COMPACTION_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: `Please produce the structured Markdown compaction handoff for the following session transcript:\n\n${transcript}`,
      },
    ],
  };

  let summaryBuffer = "";
  for await (const chunk of adapter.streamChat(request, signal)) {
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Compaction aborted");
    }
    if (chunk.type === "text_delta") {
      summaryBuffer += chunk.delta;
    }
  }

  const summary = summaryBuffer.trim();
  if (!summary) {
    throw new Error("Compaction model returned an empty summary");
  }

  const compactedThroughSeq = eventsToCompact.reduce(
    (maxSeq, evt) => (evt.seq > maxSeq ? evt.seq : maxSeq),
    previousThroughSeq,
  );

  // Account for fixed prompt overhead (system prompt / tool schemas / loaded skills)
  const hasExplicitOverhead = params.fixedOverheadTokens !== undefined;
  const rawFixedOverhead = hasExplicitOverhead
    ? Math.max(0, Math.round(params.fixedOverheadTokens!))
    : estimatePreCompactionLoadedSkillTokens(events, compactedThroughSeq);

  let tokensBefore: number;
  let effectiveFixedOverhead: number;

  if (lastUsageAssistantIdx !== -1) {
    tokensBefore = currentUsage.usedTokens;
    const assistantEvt = events[lastUsageAssistantIdx]!;
    const lastPromptTokens =
      assistantEvt.type === "assistant.message" && assistantEvt.payload.usage
        ? assistantEvt.payload.usage.promptTokens
        : 0;

    let estimatedPromptHistory = previousCompaction
      ? estimateTokens(previousCompaction.payload.summary)
      : 0;
    for (let i = 0; i < lastUsageAssistantIdx; i++) {
      const ev = events[i]!;
      if (ev.seq <= previousThroughSeq || ev.type === "context.compacted") {
        continue;
      }
      if (hasExplicitOverhead && ev.type === "skill.loaded") {
        continue;
      }
      estimatedPromptHistory += estimateEventTokens(ev);
    }

    effectiveFixedOverhead = Math.min(
      rawFixedOverhead,
      Math.max(0, lastPromptTokens - estimatedPromptHistory),
    );
  } else if (latestCompactIdx !== -1) {
    tokensBefore = currentUsage.usedTokens;
    effectiveFixedOverhead = Math.min(rawFixedOverhead, currentUsage.usedTokens);
  } else {
    tokensBefore = currentUsage.usedTokens;
    effectiveFixedOverhead = rawFixedOverhead;
  }

  const keptTailTokens = keptTailEvents.reduce((sum, evt) => {
    if (hasExplicitOverhead && evt.type === "skill.loaded") {
      // Loaded skills are already included in caller-supplied fixedOverheadTokens
      return sum;
    }
    return sum + estimateEventTokens(evt);
  }, 0);

  const tokensAfter =
    effectiveFixedOverhead + estimateTokens(summary) + keptTailTokens;

  // Require meaningful token reduction to avoid compaction thrashing
  const minReduction = Math.max(1, Math.floor(tokensBefore * 0.02));
  if (tokensBefore - tokensAfter < minReduction) {
    return {
      compacted: false,
      contextUsage: makeContextUsage(tokensBefore, contextWindow),
    };
  }

  const payload: SessionEventPayloadMap["context.compacted"] = {
    summary,
    compactedThroughSeq,
    tokensBefore,
    tokensAfter,
  };

  return {
    compacted: true,
    payload,
    contextUsage: makeContextUsage(tokensAfter, contextWindow),
  };
}
