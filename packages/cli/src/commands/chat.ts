import readline from "node:readline/promises";
import type {
  ApprovalDecision,
  PendingApproval,
  ProviderProfile,
  SessionStatus,
  SSEEvent,
} from "@navis/shared";
import { DaemonApiError, DaemonClient } from "../daemon-client.js";
import {
  formatContextUsage,
  formatMCPServersList,
  formatSessionStatus,
  formatSkillDetail,
  formatSkillsList,
  isSessionBusy,
  sanitizeTerminalText,
  StreamRenderer,
  type CliOutputStreams,
} from "../render.js";

const DEFAULT_RECONNECT_DELAYS_MS = [100, 200, 400];
const DEFAULT_CANCEL_ABORT_TIMEOUT_MS = 3_000;

export interface ChatCommandOptions {
  dir: string;
  sessionId?: string;
  navisHome?: string;
  client?: DaemonClient;
  input?: NodeJS.ReadableStream;
  streams: CliOutputStreams;
  reconnectDelaysMs?: number[];
  cancelAbortTimeoutMs?: number;
}

const SLASH_HELP = `Slash commands:
  /new                           Create a new session in the current workspace
  /compact                       Trigger manual context compaction
  /skills                        List discovered skills (tank)
  /skill <name> [prompt]         Inspect a skill (or load it and run a prompt)
  /skill enable|disable <name>   Enable or disable a skill (tank)
  /mcp                           List MCP servers and tools (keymaker)
  /model [provider/model]        List configured models or switch model mid-session
  /status                        Show session & daemon status
  /cancel                        Cancel the active turn
  /help                          Show this help message
  /quit, /exit                   Exit navis chat
`;

export function canAllowSessionApproval(approval: PendingApproval): boolean {
  return (
    !approval.nonBypassable &&
    typeof approval.sessionGrantLabel === "string" &&
    approval.sessionGrantLabel.trim().length > 0
  );
}

export interface ModelSwitchTarget {
  providerId?: string;
  model: string;
}

/**
 * Resolves `/model <arg>` against configured providers without mis-splitting
 * model IDs that contain `/` (e.g. OpenRouter `openai/gpt-4o` or
 * `openrouter/openai/gpt-4o`).
 */
export function resolveModelSwitchTarget(
  rawArg: string,
  providers: readonly ProviderProfile[],
  activeProviderId?: string,
): ModelSwitchTarget | null {
  const trimmed = rawArg.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/")) {
    return null;
  }

  const activeProvider = activeProviderId
    ? providers.find((p) => p.id === activeProviderId)
    : undefined;

  const findProviderForModel = (modelId: string): ProviderProfile | undefined => {
    if (activeProvider?.models.some((m) => m.id === modelId)) {
      return activeProvider;
    }
    return providers.find((p) => p.models.some((m) => m.id === modelId));
  };

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    const head = trimmed.slice(0, slashIdx).trim();
    const tail = trimmed.slice(slashIdx + 1).trim();
    if (!head || !tail) {
      return null;
    }

    const explicitProvider = providers.find((p) => p.id === head);
    if (explicitProvider && explicitProvider.models.some((m) => m.id === tail)) {
      return { providerId: explicitProvider.id, model: tail };
    }

    // Prefer exact configured `<vendor>/<model>` match (e.g. OpenRouter `anthropic/claude-sonnet-4`)
    // before falling back to splitting on an empty-model provider ID.
    const literalMatch = findProviderForModel(trimmed);
    if (literalMatch) {
      return { providerId: literalMatch.id, model: trimmed };
    }

    if (explicitProvider) {
      return { providerId: explicitProvider.id, model: tail };
    }

    // `<vendor>/<model>` where `<vendor>` is not a configured provider ID:
    // keep the full slash-delimited string intact as the model ID.
    return { model: trimmed };
  }

  const matched = findProviderForModel(trimmed);
  return matched
    ? { providerId: matched.id, model: trimmed }
    : { model: trimmed };
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type LineReadResult =
  | { kind: "answer"; value: string }
  | { kind: "cancelled" }
  | { kind: "closed" };

interface ChatLineReader {
  readonly isTTY: boolean;
  isClosed(): boolean;
  ask(prompt: string, signal?: AbortSignal): Promise<LineReadResult>;
  onSigInt(listener: () => void): void;
  offSigInt(listener: () => void): void;
  close(): void;
}

function createChatLineReader(
  inputStream: NodeJS.ReadableStream,
  streams: CliOutputStreams,
): ChatLineReader {
  const isTTY = Boolean((inputStream as { isTTY?: boolean }).isTTY);

  if (isTTY) {
    const rl = readline.createInterface({
      input: inputStream,
      output: streams.stdout as NodeJS.WritableStream,
      terminal: true,
    });
    let closed = false;
    const onRlClose = () => {
      closed = true;
    };
    rl.once("close", onRlClose);

    return {
      isTTY: true,
      isClosed: () => closed,
      async ask(prompt: string, signal?: AbortSignal): Promise<LineReadResult> {
        if (signal?.aborted) return { kind: "cancelled" };
        if (closed) return { kind: "closed" };

        const qAbort = new AbortController();
        const onSignalAbort = () => qAbort.abort("cancelled");
        const onClose = () => qAbort.abort("closed");
        signal?.addEventListener("abort", onSignalAbort, { once: true });
        rl.once("close", onClose);
        try {
          const value = await rl.question(prompt, { signal: qAbort.signal });
          return { kind: "answer", value };
        } catch {
          if (signal?.aborted) return { kind: "cancelled" };
          return { kind: "closed" };
        } finally {
          signal?.removeEventListener("abort", onSignalAbort);
          rl.off("close", onClose);
        }
      },
      onSigInt(listener: () => void) {
        rl.on("SIGINT", listener);
      },
      offSigInt(listener: () => void) {
        rl.off("SIGINT", listener);
      },
      close() {
        if (closed) return;
        closed = true;
        rl.off("close", onRlClose);
        rl.close();
      },
    };
  }

  // Non-TTY piped stdin: buffer all `line` events in a FIFO queue shared by both
  // REPL commands and approval prompts so single-chunk pipes never drop lines or
  // falsely trigger EOF before queued answers are consumed.
  const rl = readline.createInterface({
    input: inputStream,
    terminal: false,
  });
  const lineQueue: string[] = [];
  let eof = false;
  let closedByCaller = false;
  let pendingWaiter: {
    resolve: (res: LineReadResult) => void;
    cleanup: () => void;
  } | null = null;

  const onLine = (line: string) => {
    if (closedByCaller) return;
    if (pendingWaiter) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.cleanup();
      waiter.resolve({ kind: "answer", value: line });
    } else {
      lineQueue.push(line);
    }
  };

  const onClose = () => {
    eof = true;
    if (pendingWaiter) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.cleanup();
      waiter.resolve({ kind: "closed" });
    }
  };

  rl.on("line", onLine);
  rl.once("close", onClose);

  return {
    isTTY: false,
    isClosed: () => closedByCaller || (eof && lineQueue.length === 0),
    async ask(prompt: string, signal?: AbortSignal): Promise<LineReadResult> {
      if (signal?.aborted) return { kind: "cancelled" };
      if (closedByCaller) return { kind: "closed" };
      if (lineQueue.length > 0) {
        streams.stdout.write(prompt);
        return { kind: "answer", value: lineQueue.shift()! };
      }
      if (eof) {
        return { kind: "closed" };
      }

      streams.stdout.write(prompt);
      return new Promise<LineReadResult>((resolve) => {
        const onSignalAbort = () => {
          if (pendingWaiter && pendingWaiter.resolve === resolve) {
            pendingWaiter = null;
          }
          cleanup();
          resolve({ kind: "cancelled" });
        };
        const cleanup = () => {
          signal?.removeEventListener("abort", onSignalAbort);
        };
        pendingWaiter = { resolve, cleanup };
        signal?.addEventListener("abort", onSignalAbort, { once: true });
      });
    },
    onSigInt(listener: () => void) {
      rl.on("SIGINT", listener);
    },
    offSigInt(listener: () => void) {
      rl.off("SIGINT", listener);
    },
    close() {
      if (closedByCaller) return;
      closedByCaller = true;
      lineQueue.length = 0;
      if (pendingWaiter) {
        const waiter = pendingWaiter;
        pendingWaiter = null;
        waiter.cleanup();
        waiter.resolve({ kind: "closed" });
      }
      rl.off("line", onLine);
      rl.off("close", onClose);
      rl.close();
    },
  };
}

async function promptForApproval(
  lineReader: ChatLineReader,
  approval: PendingApproval,
  streams: CliOutputStreams,
  signal: AbortSignal,
): Promise<{ decision: ApprovalDecision; note?: string } | null> {
  const allowSession = canAllowSessionApproval(approval);
  const safeGrantLabel = allowSession
    ? sanitizeTerminalText(approval.sessionGrantLabel!.trim())
    : undefined;
  const sessionOption = allowSession
    ? ` / [s] session (${safeGrantLabel})`
    : "";

  while (true) {
    const res = await lineReader.ask(
      `  Approve? [y] once${sessionOption} / [n] deny > `,
      signal,
    );
    if (res.kind === "cancelled") return null;
    if (res.kind === "closed") {
      // Input stream closed (EOF) mid-approval: deny cleanly so daemon does not hang
      return {
        decision: "deny",
        note: "Interactive input closed before approval.",
      };
    }

    const answer = res.value.trim().toLowerCase();

    if (answer === "y" || answer === "yes" || answer === "once") {
      return { decision: "allow_once" };
    }
    if (answer === "s" || answer === "session") {
      if (!allowSession) {
        const msg = approval.nonBypassable
          ? "  [seraph] allow_session is disabled for non-bypassable boundary escapes. Choose [y] or [n].\n"
          : "  [seraph] allow_session is not available for this command. Choose [y] or [n].\n";
        streams.stdout.write(msg);
        continue;
      }
      return { decision: "allow_session" };
    }
    if (answer === "n" || answer === "no" || answer === "deny") {
      const noteRes = await lineReader.ask(
        "  Deny note (optional, Enter to skip) > ",
        signal,
      );
      if (noteRes.kind === "cancelled") return null;
      if (noteRes.kind === "closed") return { decision: "deny" };
      const note = noteRes.value.trim();
      return { decision: "deny", note: note || undefined };
    }
    streams.stdout.write(
      allowSession
        ? "  Please enter y, s, or n.\n"
        : "  Please enter y or n.\n",
    );
  }
}

export async function runChatCommand(
  options: ChatCommandOptions,
): Promise<number> {
  const client =
    options.client ??
    (await DaemonClient.connect({ navisHome: options.navisHome })).client;

  let detail = options.sessionId
    ? await client.getSession(options.sessionId)
    : await client.createSession({ workspacePath: options.dir });

  let sessionId = detail.meta.id;
  let workspacePath = detail.meta.workspacePath;
  let activeProviderId = detail.meta.providerId;
  let sessionStatus: SessionStatus = detail.status;
  let lastSeq =
    detail.events.length > 0
      ? detail.events[detail.events.length - 1]!.seq
      : 0;

  const renderer = new StreamRenderer(options.streams);
  const reconnectDelays =
    options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
  const cancelAbortTimeoutMs =
    options.cancelAbortTimeoutMs ?? DEFAULT_CANCEL_ABORT_TIMEOUT_MS;

  options.streams.stdout.write(
    `navis chat — session ${sanitizeTerminalText(sessionId)} (${sanitizeTerminalText(workspacePath)})\n` +
      `Model: ${sanitizeTerminalText(detail.meta.providerId || "(default)")}/${sanitizeTerminalText(detail.meta.model || "(default)")} | ${formatContextUsage(detail.contextUsage)}\n` +
      `Type /help for slash commands, /quit to exit.\n\n`,
  );

  // If resuming an existing session, render recent transcript
  if (options.sessionId && detail.events.length > 0) {
    for (const ev of detail.events) {
      renderer.renderDurableEvent(ev, false);
    }
    options.streams.stdout.write("\n");
  }

  const inputStream = options.input ?? process.stdin;
  const lineReader = createChatLineReader(inputStream, options.streams);

  let activeTurnAbort: AbortController | null = null;
  let activeApprovalAbort: AbortController | null = null;
  let cancelFallbackTimer: NodeJS.Timeout | undefined;
  let activeOperation: "none" | "turn" | "compact" = "none";
  let cancelRequestedForTurn = false;
  let terminating = false;

  const clearCancelFallbackTimer = () => {
    if (cancelFallbackTimer) {
      clearTimeout(cancelFallbackTimer);
      cancelFallbackTimer = undefined;
    }
  };

  const scheduleCancelFallback = () => {
    if (cancelFallbackTimer) return;
    cancelFallbackTimer = setTimeout(() => {
      abortActiveApproval();
      activeTurnAbort?.abort();
    }, cancelAbortTimeoutMs);
    cancelFallbackTimer.unref?.();
  };

  const abortActiveApproval = () => {
    activeApprovalAbort?.abort();
    activeApprovalAbort = null;
  };

  const onSigInt = () => {
    if (activeOperation !== "none") {
      if (!cancelRequestedForTurn) {
        cancelRequestedForTurn = true;
        options.streams.stdout.write(
          activeOperation === "compact"
            ? "\n[cancelling compaction...]\n"
            : "\n[cancelling turn...]\n",
        );
        abortActiveApproval();
        scheduleCancelFallback();
        void client.cancelSession(sessionId).catch(() => {
          activeTurnAbort?.abort();
        });
      } else {
        options.streams.stdout.write("\n[aborting stream...]\n");
        clearCancelFallbackTimer();
        abortActiveApproval();
        activeTurnAbort?.abort();
      }
    } else {
      options.streams.stdout.write("\n");
      lineReader.close();
    }
  };

  const onSigTerm = () => {
    terminating = true;
    if (activeOperation !== "none") {
      cancelRequestedForTurn = true;
      abortActiveApproval();
      scheduleCancelFallback();
      void client.cancelSession(sessionId).catch(() => {
        activeTurnAbort?.abort();
      });
    }
    lineReader.close();
  };

  // Register on BOTH `lineReader` (handles Ctrl+C 0x03 in TTY raw mode without closing REPL)
  // and `process` (handles external SIGINT/SIGTERM signals).
  lineReader.onSigInt(onSigInt);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const handleApprovalPrompt = async (
    approval: PendingApproval,
    turnSignal: AbortSignal,
    approvalController: AbortController,
    isAlreadyResolved: () => boolean,
    markLocallyResolving: (approvalId: string) => void,
    unmarkLocallyResolving: (approvalId: string) => void,
  ): Promise<{ resolved: boolean; decision?: ApprovalDecision }> => {
    const onTurnAbort = () => approvalController.abort();
    if (turnSignal.aborted) {
      approvalController.abort();
    } else {
      turnSignal.addEventListener("abort", onTurnAbort, { once: true });
    }

    try {
      while (!approvalController.signal.aborted && !isAlreadyResolved()) {
        const resolution = await promptForApproval(
          lineReader,
          approval,
          options.streams,
          approvalController.signal,
        );
        if (!resolution || isAlreadyResolved()) {
          return { resolved: false };
        }
        markLocallyResolving(approval.approvalId);
        try {
          await client.resolveApproval(sessionId, approval.approvalId, resolution);
          return { resolved: true, decision: resolution.decision };
        } catch (err) {
          unmarkLocallyResolving(approval.approvalId);
          if (err instanceof DaemonApiError && err.statusCode === 404) {
            return { resolved: true, decision: resolution.decision };
          }
          if (err instanceof DaemonApiError && err.statusCode === 400) {
            options.streams.stderr.write(
              `  [seraph] Approval rejected (${sanitizeTerminalText(err.code)}): ${sanitizeTerminalText(err.message)}\n`,
            );
            if (
              lineReader.isClosed() ||
              approvalController.signal.aborted ||
              isAlreadyResolved()
            ) {
              return { resolved: false };
            }
            continue;
          }
          throw err;
        }
      }
      return { resolved: false };
    } finally {
      turnSignal.removeEventListener("abort", onTurnAbort);
    }
  };

  const consumeTurnStream = async (params: {
    initialStream: AsyncGenerator<SSEEvent>;
    expectedTurnId?: string;
    stopOnIdle?: boolean;
    initialApprovals?: PendingApproval[];
    turnController: AbortController;
  }): Promise<boolean> => {
    const { expectedTurnId, stopOnIdle, turnController } = params;
    const enqueuedApprovalIds = new Set<string>();
    const resolvedApprovalIds = new Set<string>();
    const locallyResolvingIds = new Set<string>();
    const approvalQueue: PendingApproval[] = [];
    const deferredRenderEvents: SSEEvent[] = [];

    let activePrompt: { approvalId: string; controller: AbortController } | null =
      null;
    let promptWorkerPromise: Promise<void> | null = null;
    let fatalApprovalError: unknown = null;
    let terminalAbortReason: "cancelled" | "error" | "idle" | null = null;
    let currentStream = params.initialStream;
    let sawTerminalEvent = false;
    let reconnectAttempts = 0;

    const flushDeferredEvents = () => {
      while (deferredRenderEvents.length > 0) {
        const ev = deferredRenderEvents.shift()!;
        renderer.renderSSEEvent(ev);
      }
    };

    const ensurePromptWorker = () => {
      if (promptWorkerPromise) return;
      promptWorkerPromise = (async () => {
        try {
          while (
            approvalQueue.length > 0 &&
            !turnController.signal.aborted &&
            !terminalAbortReason
          ) {
            const approval = approvalQueue.shift()!;
            if (resolvedApprovalIds.has(approval.approvalId)) {
              continue;
            }
            const approvalController = new AbortController();
            activePrompt = {
              approvalId: approval.approvalId,
              controller: approvalController,
            };
            activeApprovalAbort = approvalController;
            sessionStatus = "awaiting_approval";
            renderer.renderApprovalCard(approval);

            let outcome: { resolved: boolean; decision?: ApprovalDecision } = {
              resolved: false,
            };
            try {
              outcome = await handleApprovalPrompt(
                approval,
                turnController.signal,
                approvalController,
                () => resolvedApprovalIds.has(approval.approvalId),
                (aid) => locallyResolvingIds.add(aid),
                (aid) => locallyResolvingIds.delete(aid),
              );
            } catch (err) {
              fatalApprovalError = err;
              turnController.abort();
              return;
            } finally {
              if (activeApprovalAbort === approvalController) {
                activeApprovalAbort = null;
              }
              if (activePrompt?.controller === approvalController) {
                activePrompt = null;
              }
            }

            if (outcome.resolved) {
              resolvedApprovalIds.add(approval.approvalId);
              // Give concurrent SSE one macrotask turn after `allow_session` so
              // auto-resolved sibling `tool.approval_resolved` frames arrive before
              // prompting for the next queued approval.
              if (
                outcome.decision === "allow_session" &&
                approvalQueue.length > 0 &&
                !turnController.signal.aborted
              ) {
                await new Promise<void>((r) => setImmediate(r));
              }
            }

            if (approvalQueue.length === 0) {
              flushDeferredEvents();
            }
          }
        } finally {
          activePrompt = null;
          promptWorkerPromise = null;
          flushDeferredEvents();
          if (
            approvalQueue.length > 0 &&
            !turnController.signal.aborted &&
            !terminalAbortReason
          ) {
            ensurePromptWorker();
          }
        }
      })();
    };

    const enqueueApproval = (approval: PendingApproval) => {
      const aid = approval.approvalId;
      if (enqueuedApprovalIds.has(aid) || resolvedApprovalIds.has(aid)) {
        return;
      }
      enqueuedApprovalIds.add(aid);
      approvalQueue.push(approval);
      ensurePromptWorker();
    };

    const renderOrDefer = (event: SSEEvent) => {
      if (activePrompt) {
        deferredRenderEvents.push(event);
      } else {
        renderer.renderSSEEvent(event);
      }
    };

    // Enqueue any pre-existing pending approvals (resume mode) BEFORE reading SSE
    // so SSE stays live concurrently while prompting.
    for (const approval of params.initialApprovals ?? []) {
      enqueueApproval(approval);
    }

    while (!sawTerminalEvent && !turnController.signal.aborted) {
      try {
        for await (const event of currentStream) {
          if (fatalApprovalError) {
            throw fatalApprovalError;
          }

          if (event.type === "session.status") {
            sessionStatus = event.status;
            renderOrDefer(event);
            if (stopOnIdle && event.status === "idle") {
              sawTerminalEvent = true;
              terminalAbortReason = "idle";
              approvalQueue.length = 0;
              activePrompt?.controller.abort("session_idle");
              break;
            }
            continue;
          }

          if (event.type === "approval.required") {
            enqueueApproval(event.approval);
            continue;
          }

          if (event.type === "session.event") {
            const durable = event.event;
            lastSeq = Math.max(lastSeq, durable.seq);

            if (durable.type === "tool.approval_resolved") {
              const aid = durable.payload.approvalId;
              resolvedApprovalIds.add(aid);
              if (activePrompt && activePrompt.approvalId === aid) {
                if (!locallyResolvingIds.has(aid)) {
                  options.streams.stdout.write(
                    `\n  [seraph] Approval ${sanitizeTerminalText(aid)} resolved externally (${durable.payload.decision}).\n`,
                  );
                }
                activePrompt.controller.abort("resolved_remotely");
              }
            }

            if (durable.type === "turn.end") {
              renderOrDefer(event);
              if (
                !expectedTurnId ||
                durable.payload.turnId === expectedTurnId
              ) {
                sessionStatus = "idle";
                sawTerminalEvent = true;
                break;
              }
              continue;
            }

            if (
              durable.type === "turn.error" ||
              durable.type === "turn.cancelled"
            ) {
              if (
                !expectedTurnId ||
                durable.payload.turnId === expectedTurnId
              ) {
                sessionStatus = "idle";
                sawTerminalEvent = true;
                terminalAbortReason =
                  durable.type === "turn.cancelled" ? "cancelled" : "error";
                approvalQueue.length = 0;
                activePrompt?.controller.abort(terminalAbortReason);
                deferredRenderEvents.push(event);
                break;
              }
            }

            renderOrDefer(event);
            continue;
          }

          renderOrDefer(event);
        }
      } catch (err) {
        if (fatalApprovalError) {
          throw fatalApprovalError;
        }
        if (turnController.signal.aborted) {
          break;
        }
        if (
          err instanceof DaemonApiError &&
          err.statusCode >= 400 &&
          err.statusCode < 500
        ) {
          throw err;
        }
        // Transient stream error: fall through to bounded SSE reconnect
      }

      if (sawTerminalEvent || turnController.signal.aborted) {
        break;
      }

      let reconnected = false;
      while (
        reconnectAttempts < reconnectDelays.length &&
        !turnController.signal.aborted
      ) {
        const waitMs = reconnectDelays[reconnectAttempts]!;
        reconnectAttempts += 1;
        const waited = await abortableDelay(waitMs, turnController.signal);
        if (!waited) break;

        try {
          currentStream = await client.openSessionStream(sessionId, {
            afterSeq: lastSeq,
            signal: turnController.signal,
          });
          renderer.onStreamReconnect();
          reconnected = true;
          break;
        } catch (err) {
          if (turnController.signal.aborted) {
            break;
          }
          if (
            err instanceof DaemonApiError &&
            err.statusCode >= 400 &&
            err.statusCode < 500
          ) {
            throw err;
          }
        }
      }

      if (!reconnected) {
        break;
      }
    }

    if (!sawTerminalEvent) {
      approvalQueue.length = 0;
      activePrompt?.controller.abort("stream_ended");
    }

    while (promptWorkerPromise) {
      await promptWorkerPromise;
    }
    flushDeferredEvents();

    if (fatalApprovalError) {
      throw fatalApprovalError;
    }

    renderer.flushLine();
    return sawTerminalEvent;
  };

  const executeTurn = async (promptText: string): Promise<void> => {
    if (isSessionBusy(sessionStatus)) {
      options.streams.stderr.write(
        `Session is currently ${formatSessionStatus(sessionStatus)}; wait until it returns to idle before sending a new message.\n`,
      );
      return;
    }
    activeOperation = "turn";
    cancelRequestedForTurn = false;
    activeTurnAbort = new AbortController();
    renderer.resetTurnState();
    try {
      const stream = await client.openSessionStream(sessionId, {
        afterSeq: lastSeq,
        signal: activeTurnAbort.signal,
      });

      // Recheck cancellation before posting message so SIGINT during openSessionStream
      // never launches an orphaned turn on the daemon.
      if (cancelRequestedForTurn || activeTurnAbort.signal.aborted) {
        return;
      }

      const postRes = await client.postMessage(sessionId, {
        text: promptText,
        mode: "followup",
      });
      sessionStatus = "running";

      // If SIGINT arrived while postMessage was in flight, ensure the new turn is cancelled
      if (cancelRequestedForTurn) {
        scheduleCancelFallback();
        void client.cancelSession(sessionId).catch(() => {
          activeTurnAbort?.abort();
        });
      }

      const sawTerminalEvent = await consumeTurnStream({
        initialStream: stream,
        expectedTurnId: postRes.turnId,
        turnController: activeTurnAbort,
      });

      if (!sawTerminalEvent && !cancelRequestedForTurn) {
        options.streams.stderr.write(
          "[warning] SSE stream closed before turn completed.\n",
        );
      }
    } finally {
      activeOperation = "none";
      cancelRequestedForTurn = false;
      clearCancelFallbackTimer();
      abortActiveApproval();
      activeTurnAbort?.abort();
      activeTurnAbort = null;
    }
  };

  try {
    // When resuming a session that is actively running, compacting, or awaiting approval,
    // open SSE immediately and handle pending approvals concurrently.
    if (
      options.sessionId &&
      (detail.pendingApprovals.length > 0 || isSessionBusy(detail.status))
    ) {
      activeOperation = detail.status === "compacting" ? "compact" : "turn";
      cancelRequestedForTurn = false;
      activeTurnAbort = new AbortController();
      const resumingCompaction = detail.status === "compacting";
      if (resumingCompaction) {
        options.streams.stdout.write(
          "  [context] Session is compacting context; waiting for completion...\n",
        );
      }
      try {
        const stream = await client.openSessionStream(sessionId, {
          afterSeq: lastSeq,
          signal: activeTurnAbort.signal,
        });

        const sawTerminalEvent = await consumeTurnStream({
          initialStream: stream,
          stopOnIdle: true,
          initialApprovals: detail.pendingApprovals,
          turnController: activeTurnAbort,
        });
        if (!sawTerminalEvent && !cancelRequestedForTurn) {
          options.streams.stderr.write(
            resumingCompaction
              ? "[warning] SSE stream closed before compaction completed.\n"
              : "[warning] SSE stream closed before resumed turn completed.\n",
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        options.streams.stderr.write(`Error: ${sanitizeTerminalText(msg)}\n`);
      } finally {
        activeOperation = "none";
        cancelRequestedForTurn = false;
        clearCancelFallbackTimer();
        abortActiveApproval();
        activeTurnAbort?.abort();
        activeTurnAbort = null;
      }
    }

    while (!lineReader.isClosed() && !terminating) {
      const readRes = await lineReader.ask("navis> ");
      if (readRes.kind !== "answer") {
        break;
      }
      const line = readRes.value;

      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("/")) {
        const spaceIdx = trimmed.indexOf(" ");
        const cmd = (
          spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
        ).toLowerCase();
        const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

        if (cmd === "/quit" || cmd === "/exit") {
          break;
        }

        if (cmd === "/help") {
          options.streams.stdout.write(SLASH_HELP);
          continue;
        }

        try {
          if (cmd === "/new") {
            detail = await client.createSession({ workspacePath });
            sessionId = detail.meta.id;
            activeProviderId = detail.meta.providerId;
            sessionStatus = detail.status;
            lastSeq =
              detail.events.length > 0
                ? detail.events[detail.events.length - 1]!.seq
                : 0;
            options.streams.stdout.write(
              `Started new session ${sanitizeTerminalText(sessionId)} (${sanitizeTerminalText(workspacePath)}).\n`,
            );
            continue;
          }

          if (cmd === "/compact") {
            if (isSessionBusy(sessionStatus)) {
              options.streams.stderr.write(
                `Cannot compact while session status is ${formatSessionStatus(sessionStatus)}.\n`,
              );
              continue;
            }
            activeOperation = "compact";
            cancelRequestedForTurn = false;
            activeTurnAbort = new AbortController();
            sessionStatus = "compacting";
            try {
              const result = await client.compactSession(sessionId, {
                signal: activeTurnAbort.signal,
              });
              sessionStatus = "idle";
              if (result.compacted && result.event) {
                lastSeq = Math.max(lastSeq, result.event.seq);
                options.streams.stdout.write(
                  `Compacted through #${result.event.payload.compactedThroughSeq}: ${result.event.payload.tokensBefore} -> ${result.event.payload.tokensAfter} tokens (${formatContextUsage(result.contextUsage)})\n`,
                );
              } else {
                options.streams.stdout.write(
                  `Nothing to compact (${formatContextUsage(result.contextUsage)}).\n`,
                );
              }
            } catch (err) {
              sessionStatus = "idle";
              if (cancelRequestedForTurn) {
                options.streams.stdout.write("[cancelled] Compaction cancelled.\n");
              } else {
                throw err;
              }
            } finally {
              activeOperation = "none";
              cancelRequestedForTurn = false;
              clearCancelFallbackTimer();
              activeTurnAbort?.abort();
              activeTurnAbort = null;
            }
            continue;
          }

          if (cmd === "/skills") {
            const skills = await client.listSkills(workspacePath);
            options.streams.stdout.write(formatSkillsList(skills));
            continue;
          }

          if (cmd === "/skill") {
            if (!rest) {
              options.streams.stdout.write(
                "Usage: /skill <name> [optional task] | /skill enable|disable <name>\n",
              );
              continue;
            }
            const parts = rest.split(/\s+/);
            const firstArg = parts[0]!;
            if (firstArg === "enable" || firstArg === "disable") {
              if (parts.length !== 2) {
                options.streams.stdout.write(
                  `Usage: /skill ${firstArg} <name>\n`,
                );
                continue;
              }
              const targetSkill = parts[1]!;
              const updated = await client.patchSkill(
                targetSkill,
                firstArg === "enable",
                workspacePath,
              );
              options.streams.stdout.write(
                `Skill "${sanitizeTerminalText(updated.name)}" is now ${updated.enabled ? "enabled" : "disabled"}.\n`,
              );
              continue;
            }

            const skillName = firstArg;
            const extraPrompt = rest.slice(skillName.length).trim();
            const skill = await client.getSkill(skillName, workspacePath);
            options.streams.stdout.write(formatSkillDetail(skill));
            if (extraPrompt) {
              if (!skill.enabled) {
                options.streams.stderr.write(
                  `Skill "${sanitizeTerminalText(skillName)}" is disabled. Enable it with "/skill enable ${sanitizeTerminalText(skillName)}" before invoking.\n`,
                );
                continue;
              }
              if (isSessionBusy(sessionStatus)) {
                options.streams.stderr.write(
                  `Session is currently ${formatSessionStatus(sessionStatus)}; wait until it returns to idle before invoking a skill.\n`,
                );
                continue;
              }
              // Deterministically load the skill into the session via POST /sessions/:id/skills
              // BEFORE sending the user prompt so morpheus always receives the loaded skill body.
              await client.loadSessionSkill(sessionId, skill.name);
              await executeTurn(
                `Using the loaded "${skill.name}" skill, handle this request: ${extraPrompt}`,
              );
            }
            continue;
          }

          if (cmd === "/mcp") {
            const servers = await client.listMCPServers();
            options.streams.stdout.write(formatMCPServersList(servers));
            continue;
          }

          if (cmd === "/model") {
            if (!rest) {
              const [cfg, current] = await Promise.all([
                client.getConfig(),
                client.getSession(sessionId),
              ]);
              options.streams.stdout.write(
                `Current: ${sanitizeTerminalText(current.meta.providerId)}/${sanitizeTerminalText(current.meta.model)}\n`,
              );
              if (cfg.config.providers.length === 0) {
                options.streams.stdout.write("No providers configured.\n");
              } else {
                for (const provider of cfg.config.providers) {
                  const models = provider.models
                    .map((m) => sanitizeTerminalText(m.id))
                    .join(", ");
                  options.streams.stdout.write(
                    `  ${sanitizeTerminalText(provider.id)} (${provider.type}): ${models || "(no models)"}\n`,
                  );
                }
              }
              continue;
            }

            const cfg = await client.getConfig();
            const target = resolveModelSwitchTarget(
              rest,
              cfg.config.providers,
              activeProviderId,
            );
            if (!target) {
              options.streams.stderr.write(
                "Usage: /model <provider>/<model> or /model <model>\n",
              );
              continue;
            }

            detail = await client.patchSession(sessionId, {
              ...(target.providerId ? { providerId: target.providerId } : {}),
              model: target.model,
            });
            activeProviderId = detail.meta.providerId;
            sessionStatus = detail.status;
            if (detail.events.length > 0) {
              lastSeq = Math.max(
                lastSeq,
                detail.events[detail.events.length - 1]!.seq,
              );
            }
            options.streams.stdout.write(
              `Switched model to ${sanitizeTerminalText(detail.meta.providerId)}/${sanitizeTerminalText(detail.meta.model)} (${formatContextUsage(detail.contextUsage)}).\n`,
            );
            continue;
          }

          if (cmd === "/status") {
            const [health, current] = await Promise.all([
              client.health(),
              client.getSession(sessionId),
            ]);
            sessionStatus = current.status;
            activeProviderId = current.meta.providerId;
            options.streams.stdout.write(
              `Session: ${sanitizeTerminalText(current.meta.id)} [${formatSessionStatus(current.status)}] (${sanitizeTerminalText(current.meta.workspacePath)})\n` +
                `Model:   ${sanitizeTerminalText(current.meta.providerId)}/${sanitizeTerminalText(current.meta.model)} | Auto-approve: ${current.meta.autoApprove}\n` +
                `Context: ${formatContextUsage(current.contextUsage)}\n` +
                `Daemon:  v${health.version} pid=${health.pid} port=${health.port} activeSessions=${health.activeSessions} mcp=${health.mcpSummary.connected}/${health.mcpSummary.total}\n`,
            );
            continue;
          }

          if (cmd === "/cancel") {
            await client.cancelSession(sessionId);
            options.streams.stdout.write("Cancel requested.\n");
            continue;
          }

          options.streams.stderr.write(
            `Unknown slash command "${sanitizeTerminalText(cmd)}". Type /help for available commands.\n`,
          );
          continue;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          options.streams.stderr.write(`Error: ${sanitizeTerminalText(msg)}\n`);
          continue;
        }
      }

      try {
        await executeTurn(trimmed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        options.streams.stderr.write(`Error: ${sanitizeTerminalText(msg)}\n`);
      }
    }
    return 0;
  } finally {
    clearCancelFallbackTimer();
    lineReader.offSigInt(onSigInt);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    lineReader.close();
  }
}
