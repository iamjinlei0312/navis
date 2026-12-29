import crypto from "node:crypto";
import {
  DEFAULT_MAX_STEPS_PER_TURN,
  type ApprovalDecision,
  type CompactSessionResponse,
  type ContextUsage,
  type DurableSessionEvent,
  type MatrixCrewRole,
  type PendingApproval,
  type PostMessageRequest,
  type PostMessageResponse,
  type ProviderType,
  type SessionEventPayloadMap,
  type SessionEventType,
  type SessionMeta,
  type SessionStatus,
  type SSEEvent,
  type TokenUsage,
  type ToolCallRecord,
} from "@navis/shared";
import {
  ApprovalCancelledError,
  ApprovalGate,
  type ApprovalOutcome,
} from "../approval/index.js";
import { estimateTokens } from "../context/index.js";
import { NavisError } from "../errors.js";
import type { LLMAdapter } from "../llm/types.js";
import { deriveModelMessages } from "../session/derive-messages.js";
import type { SessionStore } from "../session/store.js";
import { truncateToolOutput } from "../tools/truncate.js";
import type { RegisteredTool, ToolExecutionContext } from "../tools/types.js";

export interface ResolvedLLM {
  adapter: LLMAdapter;
  providerType: ProviderType;
  contextWindow: number;
}

export interface CompactEventsFnParams {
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

export interface ParentBubbleHooks {
  onApprovalRequested: (approval: PendingApproval) => Promise<void>;
  onApprovalPending?: (approval: PendingApproval) => Promise<void> | void;
  onApprovalResolved: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    note?: string,
  ) => Promise<void>;
  onProgress: (statusText: string, step?: number) => Promise<void>;
  onStatusChange?: () => void;
}

export interface AgentSessionRuntimeOptions {
  sessionId: string;
  rootSessionId: string;
  navisHome: string;
  sessionStore: SessionStore;
  approvalGate: ApprovalGate;
  resolveLLM: (providerId: string, model: string) => ResolvedLLM;
  getTools: (ctx: {
    crewMember?: MatrixCrewRole;
    delegationDepth: number;
  }) => RegisteredTool[];
  buildSystemPrompt: (ctx: {
    meta: SessionMeta;
    events: DurableSessionEvent[];
    crewMember?: MatrixCrewRole;
  }) => Promise<string>;
  computeContextUsage: (
    events: DurableSessionEvent[],
    contextWindow: number,
    fixedOverheadTokens?: number,
  ) => ContextUsage;
  shouldAutoCompact: (usage: ContextUsage) => boolean;
  compactEvents: (params: CompactEventsFnParams) => Promise<CompactEventsResult>;
  getAutoApprove?: () => Promise<boolean> | boolean;
  emitEvent?: (event: SSEEvent) => void;
  onWarning?: (warning: {
    code: string;
    message: string;
    cause?: unknown;
  }) => void;
  maxStepsPerTurn?: number;
  delegationDepth?: number;
  crewMember?: MatrixCrewRole;
  parentBubble?: ParentBubbleHooks;
}

export interface TurnRunResult {
  turnId: string;
  ok: boolean;
  text: string;
  steps: number;
  usage?: TokenUsage;
  cancelled?: boolean;
  error?: string;
}

interface ActiveTurnState {
  turnId: string;
  controller: AbortController;
  promise: Promise<TurnRunResult>;
  closing: boolean;
}

interface ActiveCompactionState {
  controller: AbortController;
  promise: Promise<CompactSessionResponse>;
}

const AUTO_COMPACT_COOLDOWN_STEPS = 4;
const AUTO_COMPACT_RETRY_GROWTH_RATIO = 0.1;

function addTokenUsage(
  acc: TokenUsage | undefined,
  next: TokenUsage | undefined,
): TokenUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  return {
    promptTokens: acc.promptTokens + next.promptTokens,
    completionTokens: acc.completionTokens + next.completionTokens,
    totalTokens: acc.totalTokens + next.totalTokens,
    ...(acc.reasoningTokens !== undefined || next.reasoningTokens !== undefined
      ? {
          reasoningTokens:
            (acc.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0),
        }
      : {}),
    ...(acc.cacheReadTokens !== undefined || next.cacheReadTokens !== undefined
      ? {
          cacheReadTokens:
            (acc.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0),
        }
      : {}),
    ...(acc.cacheWriteTokens !== undefined ||
    next.cacheWriteTokens !== undefined
      ? {
          cacheWriteTokens:
            (acc.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0),
        }
      : {}),
  };
}

function parseToolArgs(raw: string): {
  args: Record<string, unknown>;
  parseError?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { args: {} };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    const receivedType = Array.isArray(parsed)
      ? "array"
      : parsed === null
        ? "null"
        : typeof parsed;
    return {
      args: { _raw: raw },
      parseError: `Tool arguments must be a JSON object, received ${receivedType}`,
    };
  } catch (err) {
    return {
      args: { _raw: raw },
      parseError: `Failed to parse tool JSON arguments: ${(err as Error).message}`,
    };
  }
}

function estimateFixedOverheadTokens(
  systemPrompt: string,
  toolDefs: ReadonlyArray<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>,
): number {
  let tokens = estimateTokens(systemPrompt);
  if (toolDefs.length > 0) {
    tokens += estimateTokens(JSON.stringify(toolDefs));
  }
  return tokens;
}

/**
 * `morpheus` — Agent Session Loop Runtime.
 *
 * Explicit 4-state machine: `idle | running | awaiting_approval | compacting`.
 * Handles streaming LLM responses, auto-compaction, steering, approval gating,
 * parallel read-only / serialized mutating tool execution, cancellation, and child subagents.
 */
export class AgentSessionRuntime {
  readonly sessionId: string;
  readonly rootSessionId: string;
  readonly delegationDepth: number;
  readonly crewMember?: MatrixCrewRole;

  private readonly navisHome: string;
  private readonly sessionStore: SessionStore;
  private readonly approvalGate: ApprovalGate;
  private readonly resolveLLM: AgentSessionRuntimeOptions["resolveLLM"];
  private readonly getTools: AgentSessionRuntimeOptions["getTools"];
  private readonly buildSystemPrompt: AgentSessionRuntimeOptions["buildSystemPrompt"];
  private readonly computeContextUsageFn: AgentSessionRuntimeOptions["computeContextUsage"];
  private readonly shouldAutoCompactFn: AgentSessionRuntimeOptions["shouldAutoCompact"];
  private readonly compactEventsFn: AgentSessionRuntimeOptions["compactEvents"];
  private readonly getAutoApproveFn?: AgentSessionRuntimeOptions["getAutoApprove"];
  private readonly externalEmit?: (event: SSEEvent) => void;
  private readonly onWarning?: AgentSessionRuntimeOptions["onWarning"];
  private readonly maxStepsPerTurn: number;
  private readonly parentBubble?: ParentBubbleHooks;

  private readonly listeners = new Set<(event: SSEEvent) => void>();
  private readonly activeChildren = new Set<AgentSessionRuntime>();
  private activeTurn: ActiveTurnState | null = null;
  private activeCompaction: ActiveCompactionState | null = null;
  private steerQueue: string[] = [];
  private cancelReason: string | undefined;
  private lastEmittedStatus: SessionStatus = "idle";

  constructor(options: AgentSessionRuntimeOptions) {
    this.sessionId = options.sessionId;
    this.rootSessionId = options.rootSessionId;
    this.navisHome = options.navisHome;
    this.sessionStore = options.sessionStore;
    this.approvalGate = options.approvalGate;
    this.resolveLLM = options.resolveLLM;
    this.getTools = options.getTools;
    this.buildSystemPrompt = options.buildSystemPrompt;
    this.computeContextUsageFn = options.computeContextUsage;
    this.shouldAutoCompactFn = options.shouldAutoCompact;
    this.compactEventsFn = options.compactEvents;
    this.getAutoApproveFn = options.getAutoApprove;
    this.externalEmit = options.emitEvent;
    this.onWarning = options.onWarning;
    this.maxStepsPerTurn =
      options.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
    this.delegationDepth = options.delegationDepth ?? 0;
    this.crewMember = options.crewMember;
    this.parentBubble = options.parentBubble;
  }

  get isRoot(): boolean {
    return this.sessionId === this.rootSessionId;
  }

  getStatus(): SessionStatus {
    if (this.isRoot) {
      if (this.approvalGate.hasPending()) {
        return "awaiting_approval";
      }
    } else if (this.approvalGate.hasPendingForSession(this.sessionId)) {
      return "awaiting_approval";
    }
    if (this.activeCompaction !== null) {
      return "compacting";
    }
    if (this.activeTurn !== null) {
      return "running";
    }
    return "idle";
  }

  subscribe(listener: (event: SSEEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: SSEEvent): void {
    if (this.externalEmit) {
      try {
        this.externalEmit(event);
      } catch {
        // isolate subscriber errors
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  notifyStatusChange(): void {
    const status = this.getStatus();
    if (status !== this.lastEmittedStatus) {
      this.lastEmittedStatus = status;
      this.emit({ type: "session.status", status });
    }
  }

  registerChildRuntime(child: AgentSessionRuntime): void {
    this.activeChildren.add(child);
  }

  unregisterChildRuntime(child: AgentSessionRuntime): void {
    this.activeChildren.delete(child);
  }

  listPendingApprovals(): PendingApproval[] {
    if (this.isRoot) {
      return this.approvalGate.listPending();
    }
    return this.approvalGate
      .listPending()
      .filter((a) => a.childSessionId === this.sessionId);
  }

  async appendAndEmit<T extends SessionEventType>(
    type: T,
    payload: SessionEventPayloadMap[T],
  ): Promise<DurableSessionEvent> {
    const event = await this.sessionStore.appendEvent(
      this.sessionId,
      type,
      payload,
    );
    this.emit({ type: "session.event", event });
    return event;
  }

  async getContextUsage(): Promise<ContextUsage> {
    const meta = await this.sessionStore.requireMeta(this.sessionId);
    const events = await this.sessionStore.readEvents(this.sessionId);
    let contextWindow = 128_000;
    try {
      contextWindow = this.resolveLLM(meta.providerId, meta.model).contextWindow;
    } catch {
      // Fallback to default window if provider/model not configured yet
    }
    return this.computeContextUsageFn(events, contextWindow);
  }

  async submitMessage(
    req: Pick<PostMessageRequest, "text"> & { mode?: PostMessageRequest["mode"] },
  ): Promise<PostMessageResponse> {
    const mode = req.mode ?? "followup";
    const text = req.text;
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new NavisError(
        400,
        "EMPTY_MESSAGE",
        "Message text must be a non-empty string",
      );
    }

    const status = this.getStatus();
    if (status === "compacting" || this.activeCompaction !== null) {
      throw new NavisError(
        409,
        "SESSION_BUSY",
        "Session is currently compacting context; wait for compaction to complete",
      );
    }

    if (status === "awaiting_approval") {
      throw new NavisError(
        409,
        "SESSION_BUSY",
        "Session is awaiting approval; resolve pending approval before sending new messages",
      );
    }

    if (status === "running") {
      if (mode === "steer") {
        if (
          !this.activeTurn ||
          this.activeTurn.closing ||
          this.activeTurn.controller.signal.aborted
        ) {
          throw new NavisError(
            409,
            "SESSION_BUSY",
            "Session turn is finalizing; wait for idle and send a followup message",
          );
        }
        this.steerQueue.push(text);
        return {
          accepted: true,
          mode: "steer",
          turnId: this.activeTurn.turnId,
        };
      }
      throw new NavisError(
        409,
        "SESSION_BUSY",
        "Session is currently running a turn; use mode 'steer' or wait for idle",
      );
    }

    // status === "idle"
    if (mode === "steer") {
      throw new NavisError(
        409,
        "SESSION_BUSY",
        "Cannot steer an idle session; use mode 'followup' to start a turn",
      );
    }

    const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
    const controller = new AbortController();
    this.cancelReason = undefined;

    let startRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      startRun = resolve;
    });
    const promise = gate.then(() =>
      this.runTurn(turnId, text, controller.signal),
    );
    this.activeTurn = { turnId, controller, promise, closing: false };
    this.notifyStatusChange();
    startRun();

    // Prevent unhandled rejection when caller doesn't await waitForIdle()
    void promise.catch(() => undefined);

    return {
      accepted: true,
      mode: "followup",
      turnId,
    };
  }

  /**
   * Runs a full turn to completion and returns its final TurnRunResult.
   * Used directly for child subagent sessions and in tests.
   */
  async runTurnAndWait(
    text: string,
    externalSignal?: AbortSignal,
  ): Promise<TurnRunResult> {
    if (externalSignal?.aborted) {
      const reason =
        externalSignal.reason instanceof Error
          ? externalSignal.reason.message
          : String(externalSignal.reason ?? "Parent execution aborted");
      return {
        turnId: "cancelled",
        ok: false,
        text: "",
        steps: 0,
        cancelled: true,
        error: reason,
      };
    }

    const submitted = await this.submitMessage({ text, mode: "followup" });
    const active = this.activeTurn;
    if (!active || active.turnId !== submitted.turnId) {
      return {
        turnId: submitted.turnId ?? "unknown",
        ok: true,
        text: "",
        steps: 0,
      };
    }

    const onExternalAbort = () => {
      void this.cancel("Parent execution aborted");
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        await this.cancel("Parent execution aborted");
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    try {
      return await active.promise;
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async waitForIdle(): Promise<TurnRunResult | null> {
    if (this.activeCompaction) {
      await this.activeCompaction.promise.catch(() => undefined);
    }
    if (!this.activeTurn) return null;
    return this.activeTurn.promise;
  }

  async cancel(reason = "Cancelled by user"): Promise<void> {
    this.cancelReason = reason;

    // 1. Abort parent turn & compaction controllers FIRST so queued semaphore
    //    subagents cannot launch and the parent loop cannot advance.
    this.activeCompaction?.controller.abort(reason);
    this.activeTurn?.controller.abort(reason);

    // 2. Cancel pending approvals immediately so blocked tools wake up.
    if (this.isRoot) {
      this.approvalGate.cancelAll(reason);
    } else {
      this.approvalGate.cancelForChildSession(this.sessionId, reason);
    }

    // 3. Cancel all active child runtimes concurrently.
    const children = [...this.activeChildren];
    if (children.length > 0) {
      await Promise.allSettled(children.map((child) => child.cancel(reason)));
    }

    // 4. Await active compaction and active turn settlement.
    if (this.activeCompaction) {
      await this.activeCompaction.promise.catch(() => undefined);
    }
    if (this.activeTurn) {
      await this.activeTurn.promise.catch(() => undefined);
    }
    this.notifyStatusChange();
    if (!this.isRoot) {
      this.parentBubble?.onStatusChange?.();
    }
  }

  async compact(): Promise<CompactSessionResponse> {
    if (this.activeCompaction !== null || this.getStatus() !== "idle") {
      throw new NavisError(
        409,
        "SESSION_BUSY",
        "Cannot compact session while a turn, compaction, or approval is active",
      );
    }

    const controller = new AbortController();
    let startRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      startRun = resolve;
    });

    const promise = gate.then(async (): Promise<CompactSessionResponse> => {
      try {
        const meta = await this.sessionStore.requireMeta(this.sessionId);
        if (controller.signal.aborted) {
          throw controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new Error(
                String(controller.signal.reason ?? "Compaction cancelled"),
              );
        }
        const events = await this.sessionStore.readEvents(this.sessionId);
        const { adapter, contextWindow } = this.resolveLLM(
          meta.providerId,
          meta.model,
        );
        const systemPrompt = await this.buildSystemPrompt({
          meta,
          events,
          crewMember: this.crewMember,
        });
        const tools = this.getTools({
          crewMember: this.crewMember,
          delegationDepth: this.delegationDepth,
        });
        const toolDefs = tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));

        const result = await this.compactEventsFn({
          events,
          contextWindow,
          adapter,
          model: meta.model,
          signal: controller.signal,
          fixedOverheadTokens: estimateFixedOverheadTokens(
            systemPrompt,
            toolDefs,
          ),
        });

        if (controller.signal.aborted) {
          throw controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new Error(
                String(controller.signal.reason ?? "Compaction cancelled"),
              );
        }

        if (result.compacted && result.payload) {
          const event = await this.appendAndEmit(
            "context.compacted",
            result.payload,
          );
          this.emit({ type: "context.usage", usage: result.contextUsage });
          return {
            compacted: true,
            event: event as Extract<
              DurableSessionEvent,
              { type: "context.compacted" }
            >,
            contextUsage: result.contextUsage,
          };
        }

        this.emit({ type: "context.usage", usage: result.contextUsage });
        return {
          compacted: false,
          contextUsage: result.contextUsage,
        };
      } finally {
        this.activeCompaction = null;
        this.notifyStatusChange();
      }
    });

    // Prevent unhandled rejection if caller drops the promise (e.g. cancelled externally)
    void promise.catch(() => undefined);

    this.activeCompaction = { controller, promise };
    this.notifyStatusChange();
    startRun();

    return promise;
  }

  private async flushPendingSteers(): Promise<number> {
    let flushed = 0;
    while (this.steerQueue.length > 0) {
      const steerText = this.steerQueue.shift()!;
      await this.appendAndEmit("user.message", {
        text: steerText,
        source: "steer",
      });
      flushed++;
    }
    return flushed;
  }

  private async runTurn(
    turnId: string,
    userText: string,
    signal: AbortSignal,
  ): Promise<TurnRunResult> {
    let steps = 0;
    let lastAssistantText = "";
    let totalUsage: TokenUsage | undefined;
    let lastContextWindow = 128_000;
    let lastFixedOverheadTokens = 0;
    let uncompactableAttempt:
      | { lastSeq: number; step: number; usedTokens: number }
      | null = null;

    try {
      await this.appendAndEmit("turn.start", { turnId });
      await this.appendAndEmit("user.message", {
        text: userText,
        source: "user",
      });

      while (steps < this.maxStepsPerTurn) {
        if (signal.aborted) {
          return await this.finishCancelled(
            turnId,
            steps,
            lastAssistantText,
            totalUsage,
          );
        }

        // Inject any queued steer messages at the step boundary
        await this.flushPendingSteers();

        const meta = await this.sessionStore.requireMeta(this.sessionId);
        let events = await this.sessionStore.readEvents(this.sessionId);
        const { adapter, providerType, contextWindow } = this.resolveLLM(
          meta.providerId,
          meta.model,
        );
        lastContextWindow = contextWindow;

        let systemPrompt = await this.buildSystemPrompt({
          meta,
          events,
          crewMember: this.crewMember,
        });
        const tools = this.getTools({
          crewMember: this.crewMember,
          delegationDepth: this.delegationDepth,
        });
        const toolDefs = tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        const fixedOverheadTokens = estimateFixedOverheadTokens(
          systemPrompt,
          toolDefs,
        );
        lastFixedOverheadTokens = fixedOverheadTokens;

        let contextUsage = this.computeContextUsageFn(
          events,
          contextWindow,
          fixedOverheadTokens,
        );
        this.emit({ type: "context.usage", usage: contextUsage });

        // Automatic context compaction before step when >= threshold
        const currentLastSeq = events[events.length - 1]?.seq ?? 0;
        const shouldSkipAutoCompact =
          uncompactableAttempt !== null &&
          (currentLastSeq <= uncompactableAttempt.lastSeq ||
            (steps - uncompactableAttempt.step < AUTO_COMPACT_COOLDOWN_STEPS &&
              contextUsage.usedTokens - uncompactableAttempt.usedTokens <
                Math.max(
                  256,
                  Math.floor(contextWindow * AUTO_COMPACT_RETRY_GROWTH_RATIO),
                )));

        if (this.shouldAutoCompactFn(contextUsage) && !shouldSkipAutoCompact) {
          try {
            const compacted = await this.compactEventsFn({
              events,
              contextWindow,
              adapter,
              model: meta.model,
              signal,
              fixedOverheadTokens,
            });
            if (signal.aborted) {
              return await this.finishCancelled(
                turnId,
                steps,
                lastAssistantText,
                totalUsage,
              );
            }
            if (compacted.compacted && compacted.payload) {
              uncompactableAttempt = null;
              await this.appendAndEmit("context.compacted", compacted.payload);
              events = await this.sessionStore.readEvents(this.sessionId);
              systemPrompt = await this.buildSystemPrompt({
                meta,
                events,
                crewMember: this.crewMember,
              });
              contextUsage = compacted.contextUsage;
              this.emit({ type: "context.usage", usage: contextUsage });
            } else {
              uncompactableAttempt = {
                lastSeq: currentLastSeq,
                step: steps,
                usedTokens: contextUsage.usedTokens,
              };
            }
          } catch (err) {
            if (signal.aborted) {
              return await this.finishCancelled(
                turnId,
                steps,
                lastAssistantText,
                totalUsage,
              );
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            if (contextUsage.ratio < 1.0) {
              uncompactableAttempt = {
                lastSeq: currentLastSeq,
                step: steps,
                usedTokens: contextUsage.usedTokens,
              };
              // Headroom remains: degrade gracefully instead of wedging the session
              this.onWarning?.({
                code: "AUTO_COMPACTION_DEGRADED",
                message: `Auto-compaction failed (${errMsg}); continuing turn with remaining headroom`,
                cause: err,
              });
            } else {
              throw new NavisError(
                500,
                "AUTO_COMPACTION_FAILED",
                `Auto-compaction failed with no remaining context headroom: ${errMsg}`,
              );
            }
          }
        }

        if (signal.aborted) {
          return await this.finishCancelled(
            turnId,
            steps,
            lastAssistantText,
            totalUsage,
          );
        }

        const messages = deriveModelMessages(events, providerType, {
          providerId: meta.providerId,
          model: meta.model,
        });

        steps++;
        if (this.parentBubble) {
          await this.parentBubble.onProgress(
            `Step ${steps}: reasoning (${meta.model})`,
            steps,
          );
          if (signal.aborted) {
            return await this.finishCancelled(
              turnId,
              steps,
              lastAssistantText,
              totalUsage,
            );
          }
        }

        let assistantText = "";
        let assistantThinking = "";
        let stepUsage: TokenUsage | undefined;
        let finishReason: string | undefined;

        const toolAccum = new Map<
          number,
          { callId: string; toolName: string; argsRaw: string }
        >();

        for await (const chunk of adapter.streamChat(
          {
            model: meta.model,
            systemPrompt,
            messages,
            tools: toolDefs.length > 0 ? toolDefs : undefined,
          },
          signal,
        )) {
          if (signal.aborted) break;

          switch (chunk.type) {
            case "thinking_delta":
              assistantThinking += chunk.delta;
              this.emit({
                type: "thinking.delta",
                turnId,
                delta: chunk.delta,
              });
              break;

            case "thinking_signature_delta":
              break;

            case "text_delta":
              assistantText += chunk.delta;
              this.emit({
                type: "text.delta",
                turnId,
                delta: chunk.delta,
              });
              break;

            case "tool_call_delta": {
              const entry = toolAccum.get(chunk.index) ?? {
                callId:
                  chunk.callId ??
                  `call_${turnId}_${steps}_${chunk.index}`,
                toolName: chunk.toolName ?? "",
                argsRaw: "",
              };
              if (chunk.callId) entry.callId = chunk.callId;
              if (chunk.toolName) entry.toolName = chunk.toolName;
              entry.argsRaw += chunk.argsDelta;
              toolAccum.set(chunk.index, entry);

              if (entry.toolName) {
                this.emit({
                  type: "tool.call.delta",
                  turnId,
                  callId: entry.callId,
                  toolName: entry.toolName,
                  argsDelta: chunk.argsDelta,
                });
              }
              break;
            }

            case "usage":
              stepUsage = chunk.usage;
              break;

            case "finish":
              finishReason = chunk.finishReason;
              break;
          }
        }

        if (signal.aborted) {
          return await this.finishCancelled(
            turnId,
            steps,
            lastAssistantText,
            totalUsage,
          );
        }

        totalUsage = addTokenUsage(totalUsage, stepUsage);

        const orderedCalls = [...toolAccum.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, entry]) => {
            const parsed = parseToolArgs(entry.argsRaw);
            return {
              record: {
                callId: entry.callId,
                toolName: entry.toolName || "unknown",
                args: parsed.args,
              } satisfies ToolCallRecord,
              parseError: parsed.parseError,
            };
          });

        const toolCalls = orderedCalls.map((c) => c.record);

        await this.appendAndEmit("assistant.message", {
          text: assistantText,
          ...(assistantThinking
            ? { thinking: assistantThinking, thinkingProvider: providerType }
            : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(stepUsage ? { usage: stepUsage } : {}),
          providerId: meta.providerId,
          model: meta.model,
        });

        lastAssistantText = assistantText;

        if (signal.aborted) {
          return await this.finishCancelled(
            turnId,
            steps,
            lastAssistantText,
            totalUsage,
          );
        }

        events = await this.sessionStore.readEvents(this.sessionId);

        if (signal.aborted) {
          return await this.finishCancelled(
            turnId,
            steps,
            lastAssistantText,
            totalUsage,
          );
        }

        contextUsage = this.computeContextUsageFn(
          events,
          contextWindow,
          fixedOverheadTokens,
        );
        this.emit({ type: "context.usage", usage: contextUsage });

        // If model produced no tool calls:
        if (orderedCalls.length === 0) {
          // If a steer arrived during streaming and step budget remains, continue another step
          if (this.steerQueue.length > 0 && steps < this.maxStepsPerTurn) {
            continue;
          }
          // Close the turn against new steer submissions BEFORE flushing/persisting turn.end
          if (this.activeTurn && this.activeTurn.turnId === turnId) {
            this.activeTurn.closing = true;
          }
          // If we hit maxStepsPerTurn with queued steers, flush/persist them before ending
          const hadUndeliveredSteers = (await this.flushPendingSteers()) > 0;
          if (signal.aborted) {
            return await this.finishCancelled(
              turnId,
              steps,
              lastAssistantText,
              totalUsage,
            );
          }
          if (hadUndeliveredSteers) {
            events = await this.sessionStore.readEvents(this.sessionId);
            if (signal.aborted) {
              return await this.finishCancelled(
                turnId,
                steps,
                lastAssistantText,
                totalUsage,
              );
            }
            contextUsage = this.computeContextUsageFn(
              events,
              contextWindow,
              fixedOverheadTokens,
            );
            this.emit({ type: "context.usage", usage: contextUsage });
          }
          const finalFinishReason = hadUndeliveredSteers
            ? "max_steps"
            : finishReason;
          await this.appendAndEmit("turn.end", {
            turnId,
            steps,
            ...(totalUsage ? { usage: totalUsage } : {}),
            contextUsage,
            ...(finalFinishReason ? { finishReason: finalFinishReason } : {}),
          });
          return {
            turnId,
            ok: true,
            text: lastAssistantText,
            steps,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }

        // Execute tool calls: parallelize consecutive read-only calls, serialize write/exec/external
        const toolMap = new Map(tools.map((t) => [t.name, t]));
        for (const item of orderedCalls) {
          if (signal.aborted) {
            return await this.finishCancelled(
              turnId,
              steps,
              lastAssistantText,
              totalUsage,
            );
          }
          const tool = toolMap.get(item.record.toolName);
          await this.appendAndEmit("tool.call", {
            callId: item.record.callId,
            toolName: item.record.toolName,
            args: item.record.args,
            source: tool?.source ?? "builtin",
            riskTier: tool?.riskTier ?? "read",
          });
        }

        if (signal.aborted) {
          return await this.finishCancelled(
            turnId,
            steps,
            lastAssistantText,
            totalUsage,
          );
        }

        // Partition into batches: consecutive read tools run in parallel; mutating/exec/external tools run one-by-one
        const batches: Array<{ parallel: boolean; items: typeof orderedCalls }> =
          [];
        for (const item of orderedCalls) {
          const tool = toolMap.get(item.record.toolName);
          const isReadOnly = !tool || tool.riskTier === "read";
          const lastBatch = batches[batches.length - 1];
          if (isReadOnly && lastBatch && lastBatch.parallel) {
            lastBatch.items.push(item);
          } else {
            batches.push({ parallel: isReadOnly, items: [item] });
          }
        }

        for (const batch of batches) {
          if (signal.aborted) {
            return await this.finishCancelled(
              turnId,
              steps,
              lastAssistantText,
              totalUsage,
            );
          }

          if (batch.parallel && batch.items.length > 1) {
            // Use Promise.allSettled so already-completed tool results are persisted
            // even if a sibling tool in the batch is cancelled.
            const settled = await Promise.allSettled(
              batch.items.map((item) =>
                this.executeSingleToolCall(
                  item.record,
                  item.parseError,
                  toolMap.get(item.record.toolName),
                  steps,
                  signal,
                ),
              ),
            );

            let firstError: unknown;
            let sawApprovalCancel = false;

            for (const outcome of settled) {
              if (outcome.status === "fulfilled") {
                await this.appendAndEmit("tool.result", outcome.value);
              } else {
                if (outcome.reason instanceof ApprovalCancelledError) {
                  sawApprovalCancel = true;
                } else if (firstError === undefined) {
                  firstError = outcome.reason;
                }
              }
            }

            if (signal.aborted || sawApprovalCancel) {
              return await this.finishCancelled(
                turnId,
                steps,
                lastAssistantText,
                totalUsage,
              );
            }
            if (firstError !== undefined) {
              throw firstError;
            }
          } else {
            for (const item of batch.items) {
              if (signal.aborted) {
                return await this.finishCancelled(
                  turnId,
                  steps,
                  lastAssistantText,
                  totalUsage,
                );
              }
              const res = await this.executeSingleToolCall(
                item.record,
                item.parseError,
                toolMap.get(item.record.toolName),
                steps,
                signal,
              );
              await this.appendAndEmit("tool.result", res);
              if (signal.aborted) {
                return await this.finishCancelled(
                  turnId,
                  steps,
                  lastAssistantText,
                  totalUsage,
                );
              }
            }
          }
        }

        // Update context usage after tool results
        events = await this.sessionStore.readEvents(this.sessionId);
        contextUsage = this.computeContextUsageFn(
          events,
          contextWindow,
          fixedOverheadTokens,
        );
        this.emit({ type: "context.usage", usage: contextUsage });
      }

      // Hit maxStepsPerTurn — close turn against new steers before flushing & persisting turn.end
      if (signal.aborted) {
        return await this.finishCancelled(
          turnId,
          steps,
          lastAssistantText,
          totalUsage,
        );
      }
      if (this.activeTurn && this.activeTurn.turnId === turnId) {
        this.activeTurn.closing = true;
      }
      await this.flushPendingSteers();
      if (signal.aborted) {
        return await this.finishCancelled(
          turnId,
          steps,
          lastAssistantText,
          totalUsage,
        );
      }
      const meta = await this.sessionStore.requireMeta(this.sessionId);
      const events = await this.sessionStore.readEvents(this.sessionId);
      let contextWindow = lastContextWindow;
      try {
        contextWindow = this.resolveLLM(meta.providerId, meta.model).contextWindow;
      } catch {
        // Fallback to last known context window if provider/model became unavailable mid-turn
      }
      const contextUsage = this.computeContextUsageFn(
        events,
        contextWindow,
        lastFixedOverheadTokens,
      );
      this.emit({ type: "context.usage", usage: contextUsage });
      await this.appendAndEmit("turn.end", {
        turnId,
        steps,
        ...(totalUsage ? { usage: totalUsage } : {}),
        contextUsage,
        finishReason: "max_steps",
      });
      return {
        turnId,
        ok: true,
        text: lastAssistantText,
        steps,
        ...(totalUsage ? { usage: totalUsage } : {}),
      };
    } catch (err) {
      if (signal.aborted || err instanceof ApprovalCancelledError) {
        return await this.finishCancelled(
          turnId,
          steps,
          lastAssistantText,
          totalUsage,
        );
      }

      if (this.activeTurn && this.activeTurn.turnId === turnId) {
        this.activeTurn.closing = true;
      }
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof NavisError ? err.code : "TURN_ERROR";
      try {
        await this.flushPendingSteers();
        await this.appendAndEmit("turn.error", {
          turnId,
          message,
          code,
        });
      } catch {
        // Ignore secondary persistence error during error reporting
      }
      return {
        turnId,
        ok: false,
        text: lastAssistantText,
        steps,
        ...(totalUsage ? { usage: totalUsage } : {}),
        error: message,
      };
    } finally {
      this.activeTurn = null;
      this.steerQueue = [];
      this.cancelReason = undefined;
      this.notifyStatusChange();
    }
  }

  private async finishCancelled(
    turnId: string,
    steps: number,
    lastAssistantText: string,
    totalUsage?: TokenUsage,
  ): Promise<TurnRunResult> {
    if (this.activeTurn && this.activeTurn.turnId === turnId) {
      this.activeTurn.closing = true;
    }
    const reason = this.cancelReason ?? "Cancelled by user";
    await this.flushPendingSteers().catch(() => 0);
    await this.appendAndEmit("turn.cancelled", { turnId, reason });
    return {
      turnId,
      ok: false,
      text: lastAssistantText,
      steps,
      ...(totalUsage ? { usage: totalUsage } : {}),
      cancelled: true,
      error: reason,
    };
  }

  private async executeSingleToolCall(
    record: ToolCallRecord,
    parseError: string | undefined,
    tool: RegisteredTool | undefined,
    step: number,
    signal: AbortSignal,
  ): Promise<SessionEventPayloadMap["tool.result"]> {
    const startMs = Date.now();

    if (parseError) {
      return {
        callId: record.callId,
        toolName: record.toolName,
        ok: false,
        output: parseError,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }

    if (!tool) {
      return {
        callId: record.callId,
        toolName: record.toolName,
        ok: false,
        output: `Tool "${record.toolName}" is not available in this session.`,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }

    const meta = await this.sessionStore.requireMeta(this.sessionId);
    const autoApprove = this.getAutoApproveFn
      ? await this.getAutoApproveFn()
      : meta.autoApprove;
    const ctx: ToolExecutionContext = {
      sessionId: this.sessionId,
      rootSessionId: this.rootSessionId,
      callId: record.callId,
      workspacePath: meta.workspacePath,
      navisHome: this.navisHome,
      signal,
      ...(this.crewMember ? { crewMember: this.crewMember } : {}),
      delegationDepth: this.delegationDepth,
    };

    let requestedApproval: PendingApproval | undefined;
    let resolvedEmitted = false;
    let outcome: ApprovalOutcome;

    try {
      outcome = await this.approvalGate.requestApproval({
        callId: record.callId,
        tool,
        args: record.args,
        ctx,
        autoApprove,
        onRequested: async (approval) => {
          requestedApproval = approval;
          await this.appendAndEmit("tool.approval_requested", {
            approvalId: approval.approvalId,
            callId: approval.callId,
            toolName: approval.toolName,
            args: approval.args,
            source: approval.source,
            riskTier: approval.riskTier,
            nonBypassable: approval.nonBypassable,
            reason: approval.reason,
            preview: approval.preview,
            sessionGrantLabel: approval.sessionGrantLabel,
            childSessionId: approval.childSessionId,
            crewMember: approval.crewMember,
          });
          if (
            signal.aborted ||
            !this.approvalGate.isApprovalActive(approval.approvalId)
          ) {
            return;
          }
          if (this.parentBubble) {
            await this.parentBubble.onApprovalRequested(approval);
          }
        },
        onPending: async (approval) => {
          if (
            signal.aborted ||
            !this.approvalGate.hasPendingId(approval.approvalId)
          ) {
            return;
          }
          this.emit({ type: "approval.required", approval });
          this.notifyStatusChange();
          if (this.parentBubble?.onApprovalPending) {
            await this.parentBubble.onApprovalPending(approval);
          }
        },
        onResolved: async (approval, decision, note) => {
          resolvedEmitted = true;
          await this.appendAndEmit("tool.approval_resolved", {
            approvalId: approval.approvalId,
            decision,
            ...(note !== undefined ? { note } : {}),
          });
          this.notifyStatusChange();
          if (this.parentBubble) {
            await this.parentBubble.onApprovalResolved(
              approval,
              decision,
              note,
            );
          }
        },
      });
    } catch (err) {
      if (
        err instanceof ApprovalCancelledError &&
        requestedApproval &&
        !resolvedEmitted &&
        !this.isRoot
      ) {
        resolvedEmitted = true;
        const note = `Cancelled: ${err.message}`;
        await this.appendAndEmit("tool.approval_resolved", {
          approvalId: requestedApproval.approvalId,
          decision: "deny",
          note,
        }).catch(() => undefined);
        if (this.parentBubble) {
          await this.parentBubble
            .onApprovalResolved(requestedApproval, "deny", note)
            .catch(() => undefined);
          this.parentBubble.onStatusChange?.();
        }
      }
      if (signal.aborted || err instanceof ApprovalCancelledError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        callId: record.callId,
        toolName: record.toolName,
        ok: false,
        output: `Tool "${record.toolName}" pre-execution check failed: ${message}`,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }

    if (!outcome.approved) {
      const output = outcome.note
        ? `Tool "${record.toolName}" was denied by the user. User feedback: ${outcome.note}`
        : `Tool "${record.toolName}" was denied by the user.`;
      return {
        callId: record.callId,
        toolName: record.toolName,
        ok: false,
        output,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }

    if (signal.aborted) {
      throw new ApprovalCancelledError(
        "Execution aborted before tool execution",
      );
    }

    if (this.parentBubble) {
      await this.parentBubble.onProgress(
        `Step ${step}: running ${record.toolName}`,
        step,
      );
      if (signal.aborted) {
        throw new ApprovalCancelledError(
          "Execution aborted before tool execution",
        );
      }
    }

    try {
      const execResult = await tool.execute(record.args, ctx);
      const { output, truncated } = truncateToolOutput(execResult.output);
      return {
        callId: record.callId,
        toolName: record.toolName,
        ok: execResult.ok,
        output,
        ...(execResult.truncated || truncated ? { truncated: true } : {}),
        durationMs: Math.max(0, Date.now() - startMs),
      };
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        callId: record.callId,
        toolName: record.toolName,
        ok: false,
        output: `Tool "${record.toolName}" threw an error: ${message}`,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    }
  }
}
