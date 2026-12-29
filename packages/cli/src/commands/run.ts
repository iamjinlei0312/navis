import type { ContextUsage, SSEEvent, TokenUsage } from "@navis/shared";
import { DaemonApiError, DaemonClient } from "../daemon-client.js";
import {
  formatSessionStatus,
  isSessionBusy,
  sanitizeTerminalText,
  StreamRenderer,
  type CliOutputStreams,
} from "../render.js";

const DEFAULT_RECONNECT_DELAYS_MS = [100, 200, 400];
const DEFAULT_CANCEL_ABORT_TIMEOUT_MS = 3_000;

export interface RunCommandOptions {
  prompt: string;
  dir: string;
  autoApprove: boolean;
  json?: boolean;
  providerId?: string;
  model?: string;
  navisHome?: string;
  client?: DaemonClient;
  streams: CliOutputStreams;
  reconnectDelaysMs?: number[];
  cancelAbortTimeoutMs?: number;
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

export async function runSingleShotCommand(
  options: RunCommandOptions,
): Promise<number> {
  const jsonMode = Boolean(options.json);
  const renderer = new StreamRenderer(options.streams);
  const reconnectDelays =
    options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
  const cancelAbortTimeoutMs =
    options.cancelAbortTimeoutMs ?? DEFAULT_CANCEL_ABORT_TIMEOUT_MS;

  const abortController = new AbortController();
  let sessionId: string | undefined;
  let expectedTurnId: string | undefined;
  let finalText = "";
  let client: DaemonClient | undefined;

  let sigintCount = 0;
  let terminatedBySignal: "SIGINT" | "SIGTERM" | null = null;
  let userAborted = false;
  let cancelFallbackTimer: NodeJS.Timeout | undefined;
  let jsonOutputWritten = false;

  const scheduleCancelFallback = () => {
    if (cancelFallbackTimer) return;
    cancelFallbackTimer = setTimeout(() => {
      userAborted = true;
      abortController.abort();
    }, cancelAbortTimeoutMs);
    cancelFallbackTimer.unref?.();
  };

  const requestServerCancel = () => {
    if (!client || !sessionId) {
      userAborted = true;
      abortController.abort();
      return;
    }
    scheduleCancelFallback();
    void client.cancelSession(sessionId).catch(() => {
      userAborted = true;
      abortController.abort();
    });
  };

  const onSigInt = () => {
    terminatedBySignal = "SIGINT";
    sigintCount += 1;
    if (sigintCount >= 2) {
      userAborted = true;
      abortController.abort();
      return;
    }
    requestServerCancel();
  };

  const onSigTerm = () => {
    terminatedBySignal = "SIGTERM";
    requestServerCancel();
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const writeJsonResult = (payload: Record<string, unknown>): void => {
    jsonOutputWritten = true;
    options.streams.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  };

  try {
    client =
      options.client ??
      (await DaemonClient.connect({ navisHome: options.navisHome })).client;

    if (terminatedBySignal !== null || abortController.signal.aborted) {
      userAborted = true;
      const errMsg = `Interrupted by ${terminatedBySignal ?? "SIGINT"}.`;
      if (jsonMode) {
        writeJsonResult({
          ok: false,
          status: "cancelled",
          text: "",
          error: errMsg,
        });
      } else {
        options.streams.stderr.write(`Error: Turn interrupted by ${terminatedBySignal ?? "SIGINT"}.\n`);
      }
      return 1;
    }

    const session = await client.createSession({
      workspacePath: options.dir,
      autoApprove: options.autoApprove,
      providerId: options.providerId,
      model: options.model,
    });
    sessionId = session.meta.id;

    if (isSessionBusy(session.status)) {
      const busyMsg = `Session ${session.meta.id} is busy (${formatSessionStatus(session.status)}) and cannot accept a new turn.`;
      if (jsonMode) {
        writeJsonResult({
          ok: false,
          sessionId: session.meta.id,
          status: "error",
          text: "",
          error: busyMsg,
          errorCode: "SESSION_BUSY",
        });
      } else {
        options.streams.stderr.write(`Error: ${sanitizeTerminalText(busyMsg)}\n`);
      }
      return 1;
    }

    let lastSeq =
      session.events.length > 0
        ? session.events[session.events.length - 1]!.seq
        : 0;

    // Open SSE stream before posting so live deltas and durable events are never missed
    let currentStream: AsyncGenerator<SSEEvent> =
      await client.openSessionStream(sessionId, {
        afterSeq: lastSeq,
        signal: abortController.signal,
      });

    // Recheck signal before posting message so SIGINT/SIGTERM during setup never starts an orphan turn
    if (
      terminatedBySignal !== null ||
      userAborted ||
      abortController.signal.aborted
    ) {
      userAborted = true;
      const sigName = terminatedBySignal ?? "SIGINT";
      if (jsonMode) {
        writeJsonResult({
          ok: false,
          sessionId,
          status: "cancelled",
          text: "",
          error: `Interrupted by ${sigName}.`,
        });
      } else {
        options.streams.stderr.write(`Error: Turn interrupted by ${sigName}.\n`);
      }
      return 1;
    }

    const postRes = await client.postMessage(sessionId, {
      text: options.prompt,
      mode: "followup",
    });
    expectedTurnId = postRes.turnId;

    // If SIGINT/SIGTERM arrived while postMessage was in flight, ensure server cancels the new turn
    if (terminatedBySignal !== null) {
      requestServerCancel();
    }

    let exitCode = 1;
    let sawTerminalEvent = false;
    let turnStatus: "completed" | "error" | "cancelled" | "incomplete" =
      "incomplete";
    let steps: number | undefined;
    let finishReason: string | undefined;
    let usage: TokenUsage | undefined;
    let contextUsage: ContextUsage | undefined;
    let errorMessage: string | undefined;
    let errorCode: string | undefined;

    const handledApprovalIds = new Set<string>();
    let reconnectAttempts = 0;

    while (!sawTerminalEvent && !abortController.signal.aborted) {
      try {
        for await (const event of currentStream) {
          if (event.type === "approval.required") {
            if (handledApprovalIds.has(event.approval.approvalId)) {
              continue;
            }
            handledApprovalIds.add(event.approval.approvalId);
            if (!jsonMode) {
              renderer.renderSSEEvent(event);
            }
            // Non-interactive `navis run` cannot prompt interactively: deny cleanly so daemon does not hang
            const reason = event.approval.nonBypassable
              ? "Non-interactive navis run cannot approve non-bypassable boundary escape."
              : "Non-interactive navis run cannot grant interactive approval; re-run with --auto-approve.";
            options.streams.stderr.write(
              `[seraph] Denied ${sanitizeTerminalText(event.approval.toolName)}: ${reason}\n`,
            );
            try {
              await client.resolveApproval(sessionId, event.approval.approvalId, {
                decision: "deny",
                note: reason,
              });
            } catch (err) {
              if (err instanceof DaemonApiError && err.statusCode === 404) {
                continue;
              }
              throw err;
            }
            continue;
          }

          if (!jsonMode) {
            renderer.renderSSEEvent(event);
          }

          if (event.type === "session.event") {
            const durable = event.event;
            lastSeq = Math.max(lastSeq, durable.seq);

            if (durable.type === "assistant.message") {
              if (durable.payload.text.length > 0) {
                finalText = durable.payload.text;
              }
              if (durable.payload.usage) {
                usage = durable.payload.usage;
              }
            } else if (durable.type === "turn.end") {
              if (
                !expectedTurnId ||
                durable.payload.turnId === expectedTurnId
              ) {
                sawTerminalEvent = true;
                turnStatus = "completed";
                steps = durable.payload.steps;
                finishReason = durable.payload.finishReason;
                usage = durable.payload.usage ?? usage;
                contextUsage = durable.payload.contextUsage;
                exitCode = 0;
                break;
              }
            } else if (durable.type === "turn.error") {
              if (
                !expectedTurnId ||
                durable.payload.turnId === expectedTurnId
              ) {
                sawTerminalEvent = true;
                turnStatus = "error";
                errorMessage = durable.payload.message;
                errorCode = durable.payload.code;
                exitCode = 1;
                break;
              }
            } else if (durable.type === "turn.cancelled") {
              if (
                !expectedTurnId ||
                durable.payload.turnId === expectedTurnId
              ) {
                sawTerminalEvent = true;
                turnStatus = "cancelled";
                errorMessage = durable.payload.reason ?? "Turn cancelled";
                exitCode = 1;
                break;
              }
            }
          }
        }
      } catch (err) {
        if (abortController.signal.aborted) {
          break;
        }
        if (
          err instanceof DaemonApiError &&
          err.statusCode >= 400 &&
          err.statusCode < 500
        ) {
          throw err;
        }
        // Transient stream read error: fall through to bounded SSE reconnect
      }

      if (sawTerminalEvent || abortController.signal.aborted) {
        break;
      }

      // Bounded SSE reconnect resuming from `lastSeq`
      let reconnected = false;
      while (
        reconnectAttempts < reconnectDelays.length &&
        !abortController.signal.aborted
      ) {
        const waitMs = reconnectDelays[reconnectAttempts]!;
        reconnectAttempts += 1;
        const waited = await abortableDelay(waitMs, abortController.signal);
        if (!waited) break;

        try {
          currentStream = await client.openSessionStream(sessionId, {
            afterSeq: lastSeq,
            signal: abortController.signal,
          });
          if (!jsonMode) {
            renderer.onStreamReconnect();
          }
          reconnected = true;
          break;
        } catch (err) {
          if (abortController.signal.aborted) {
            break;
          }
          if (
            err instanceof DaemonApiError &&
            err.statusCode >= 400 &&
            err.statusCode < 500
          ) {
            throw err;
          }
          // Continue retry loop until bounded attempts are exhausted
        }
      }

      if (!reconnected) {
        break;
      }
    }

    const sigName = terminatedBySignal ?? "SIGINT";
    const interrupted = userAborted || terminatedBySignal !== null;

    if (jsonMode) {
      const status = sawTerminalEvent
        ? turnStatus
        : interrupted
          ? "cancelled"
          : "incomplete";
      writeJsonResult({
        ok: sawTerminalEvent && exitCode === 0,
        sessionId,
        ...(expectedTurnId ? { turnId: expectedTurnId } : {}),
        status,
        text: finalText,
        ...(steps !== undefined ? { steps } : {}),
        ...(finishReason !== undefined ? { finishReason } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(contextUsage !== undefined ? { contextUsage } : {}),
        ...(errorMessage !== undefined
          ? { error: errorMessage }
          : !sawTerminalEvent
            ? {
                error: interrupted
                  ? `Interrupted by ${sigName}.`
                  : "SSE stream closed before turn completed.",
              }
            : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
      return sawTerminalEvent ? exitCode : 1;
    }

    renderer.flushLine();
    if (!sawTerminalEvent) {
      if (interrupted) {
        options.streams.stderr.write(`Error: Turn interrupted by ${sigName}.\n`);
      } else {
        options.streams.stderr.write(
          "Error: SSE stream closed before turn completed.\n",
        );
      }
      return 1;
    }
    return exitCode;
  } catch (err) {
    if (jsonMode && !jsonOutputWritten) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof DaemonApiError ? err.code : "CLI_ERROR";
      writeJsonResult({
        ok: false,
        ...(sessionId ? { sessionId } : {}),
        ...(expectedTurnId ? { turnId: expectedTurnId } : {}),
        status: "error",
        text: finalText,
        error: msg,
        errorCode: code,
      });
      return 1;
    }
    throw err;
  } finally {
    if (cancelFallbackTimer) {
      clearTimeout(cancelFallbackTimer);
      cancelFallbackTimer = undefined;
    }
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    abortController.abort();
  }
}
