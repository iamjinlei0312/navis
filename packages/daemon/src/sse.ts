import type http from "node:http";
import type { DurableSessionEvent, SSEEvent } from "@navis/shared";
import { DaemonHttpError } from "./http-utils.js";
import type { DaemonRuntime } from "./runtime-interface.js";

const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;

export type ActiveStreamsRegistry =
  | Map<string, Set<http.ServerResponse>>
  | Set<http.ServerResponse>;

export interface SSEHandlerOptions {
  keepAliveIntervalMs: number;
  activeStreams: ActiveStreamsRegistry;
  maxBufferedBytes?: number;
  drainTimeoutMs?: number;
  isSessionDeleting?: (sessionId: string) => boolean;
}

export function formatSSEEventFrame(frame: SSEEvent): string {
  const data = JSON.stringify(frame);
  if (frame.type === "session.event") {
    return `id: ${frame.event.seq}\nevent: session.event\ndata: ${data}\n\n`;
  }
  return `event: ${frame.type}\ndata: ${data}\n\n`;
}

export function formatDurableReplayFrame(event: DurableSessionEvent): string {
  const frame: SSEEvent = { type: "session.event", event };
  return formatSSEEventFrame(frame);
}

export function parseAfterSeq(
  url: URL,
  req: http.IncomingMessage,
): number {
  const queryVal = url.searchParams.get("afterSeq");
  const headerRaw = req.headers["last-event-id"];
  const headerVal = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;

  const trimmedQuery = queryVal?.trim() ?? "";
  const trimmedHeader = headerVal?.trim() ?? "";
  const raw = trimmedQuery.length > 0 ? trimmedQuery : trimmedHeader;

  if (!raw) {
    return 0;
  }

  if (!/^\d+$/.test(raw)) {
    throw new DaemonHttpError(
      400,
      "INVALID_AFTER_SEQ",
      `Invalid afterSeq / Last-Event-ID value: "${raw}"`,
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new DaemonHttpError(
      400,
      "INVALID_AFTER_SEQ",
      `Invalid afterSeq / Last-Event-ID value (out of safe integer range): "${raw}"`,
    );
  }
  return parsed;
}

function registerActiveStream(
  registry: ActiveStreamsRegistry,
  sessionId: string,
  res: http.ServerResponse,
): void {
  if (registry instanceof Map) {
    let set = registry.get(sessionId);
    if (!set) {
      set = new Set();
      registry.set(sessionId, set);
    }
    set.add(res);
  } else {
    registry.add(res);
  }
}

function unregisterActiveStream(
  registry: ActiveStreamsRegistry,
  sessionId: string,
  res: http.ServerResponse,
): void {
  if (registry instanceof Map) {
    const set = registry.get(sessionId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) {
      registry.delete(sessionId);
    }
  } else {
    registry.delete(res);
  }
}

function isEphemeralDelta(
  frame: SSEEvent,
): frame is Extract<
  SSEEvent,
  { type: "thinking.delta" | "text.delta" | "tool.call.delta" }
> {
  return (
    frame.type === "thinking.delta" ||
    frame.type === "text.delta" ||
    frame.type === "tool.call.delta"
  );
}

export async function handleSessionStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  sessionId: string,
  runtime: DaemonRuntime,
  options: SSEHandlerOptions,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  const afterSeq = parseAfterSeq(url, req);
  const maxBufferedBytes =
    options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;

  let closed = false;
  let streamLive = false;
  let buffering = true;
  let maxSentSeq = 0;
  const pendingLive: Array<{ event: SSEEvent; frame: string; bytes: number }> =
    [];
  let pendingLiveBytes = 0;
  let keepAliveTimer: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;

  const isDisconnected = (): boolean =>
    closed || req.destroyed || res.destroyed || res.writableEnded;

  // Durable turn/step/approval boundary tracking across snapshot & live stream
  const completedTurnIds = new Set<string>();
  const committedStepTurnIds = new Set<string>();
  const pendingToolCallsByTurn = new Map<string, Set<string>>();
  const resolvedApprovalIds = new Set<string>();
  const approvalTurnIds = new Map<string, string>();
  let activeTurnId: string | null = null;
  let snapshotEndedWithCommittedAssistant = false;

  const observeDurableEvent = (ev: DurableSessionEvent): void => {
    switch (ev.type) {
      case "turn.start":
        activeTurnId = ev.payload.turnId;
        completedTurnIds.delete(activeTurnId);
        committedStepTurnIds.delete(activeTurnId);
        pendingToolCallsByTurn.delete(activeTurnId);
        snapshotEndedWithCommittedAssistant = false;
        break;
      case "user.message":
        if (activeTurnId) {
          committedStepTurnIds.delete(activeTurnId);
        }
        snapshotEndedWithCommittedAssistant = false;
        break;
      case "assistant.message":
        if (activeTurnId) {
          committedStepTurnIds.add(activeTurnId);
          if (ev.payload.toolCalls && ev.payload.toolCalls.length > 0) {
            pendingToolCallsByTurn.set(
              activeTurnId,
              new Set(ev.payload.toolCalls.map((c) => c.callId)),
            );
          } else {
            pendingToolCallsByTurn.delete(activeTurnId);
          }
        } else {
          snapshotEndedWithCommittedAssistant = true;
        }
        break;
      case "tool.approval_requested":
        if (activeTurnId) {
          approvalTurnIds.set(ev.payload.approvalId, activeTurnId);
        }
        break;
      case "tool.approval_resolved":
        resolvedApprovalIds.add(ev.payload.approvalId);
        break;
      case "tool.result":
        if (activeTurnId) {
          const pending = pendingToolCallsByTurn.get(activeTurnId);
          if (pending) {
            pending.delete(ev.payload.callId);
            if (pending.size === 0) {
              pendingToolCallsByTurn.delete(activeTurnId);
              committedStepTurnIds.delete(activeTurnId);
            }
          } else {
            committedStepTurnIds.delete(activeTurnId);
          }
        }
        snapshotEndedWithCommittedAssistant = false;
        break;
      case "turn.end":
      case "turn.error":
      case "turn.cancelled":
        completedTurnIds.add(ev.payload.turnId);
        committedStepTurnIds.delete(ev.payload.turnId);
        pendingToolCallsByTurn.delete(ev.payload.turnId);
        if (activeTurnId === ev.payload.turnId) {
          activeTurnId = null;
        }
        snapshotEndedWithCommittedAssistant = false;
        break;
    }
  };

  const isStaleDelta = (turnId: string): boolean => {
    return (
      completedTurnIds.has(turnId) ||
      committedStepTurnIds.has(turnId) ||
      snapshotEndedWithCommittedAssistant
    );
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    pendingLive.length = 0;
    pendingLiveBytes = 0;
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = undefined;
    }
    unregisterActiveStream(options.activeStreams, sessionId, res);
    req.off("close", cleanup);
    res.off("close", cleanup);
    res.off("finish", cleanup);
    res.off("error", cleanup);
    if (unsubscribe) {
      const fn = unsubscribe;
      unsubscribe = undefined;
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
  };

  const dropSlowClient = () => {
    cleanup();
    if (!res.destroyed) {
      res.destroy();
    }
  };

  const safeWrite = (chunk: string): boolean => {
    if (closed || res.writableEnded || res.destroyed) return false;
    if (res.writableLength > maxBufferedBytes) {
      dropSlowClient();
      return false;
    }
    try {
      const ok = res.write(chunk);
      if (!ok && res.writableLength > maxBufferedBytes) {
        dropSlowClient();
        return false;
      }
      return ok;
    } catch {
      cleanup();
      return false;
    }
  };

  const waitForDrain = async (): Promise<boolean> => {
    if (closed || res.writableEnded || res.destroyed) return false;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        res.off("drain", onDrain);
        res.off("close", onClose);
        res.off("error", onClose);
        resolve(ok);
      };
      const onDrain = () => finish(true);
      const onClose = () => finish(false);
      const timer = setTimeout(() => {
        dropSlowClient();
        finish(false);
      }, drainTimeoutMs);
      timer.unref?.();
      res.once("drain", onDrain);
      res.once("close", onClose);
      res.once("error", onClose);
    });
  };

  const writeAsync = async (chunk: string): Promise<boolean> => {
    if (closed || res.writableEnded || res.destroyed) return false;
    const ok = safeWrite(chunk);
    if (closed) return false;
    if (!ok) {
      return waitForDrain();
    }
    return true;
  };

  const emitEventLive = (frame: SSEEvent): void => {
    if (closed) return;
    if (frame.type === "session.event") {
      if (frame.event.seq <= maxSentSeq) {
        return;
      }
      maxSentSeq = frame.event.seq;
      observeDurableEvent(frame.event);
    } else if (isEphemeralDelta(frame)) {
      if (isStaleDelta(frame.turnId)) {
        return;
      }
    }
    safeWrite(formatSSEEventFrame(frame));
  };

  // Guard pre-disconnected clients and in-progress session deletion BEFORE subscribing
  if (isDisconnected()) {
    return;
  }
  if (options.isSessionDeleting?.(sessionId)) {
    throw new DaemonHttpError(
      409,
      "SESSION_BUSY",
      `Session "${sessionId}" is being deleted`,
    );
  }

  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("finish", cleanup);
  res.on("error", cleanup);

  // Register active stream BEFORE awaiting subscribe/snapshot so concurrent DELETE
  // cannot race past an in-flight /stream handshake and leave a zombie stream.
  registerActiveStream(options.activeStreams, sessionId, res);

  try {
    // Subscribe BEFORE fetching the single snapshot so no live events are missed
    // between snapshot read and live streaming (and avoid double session.jsonl read).
    unsubscribe = await runtime.subscribeSession(sessionId, (event) => {
      if (isDisconnected()) return;
      if (buffering) {
        const frame = formatSSEEventFrame(event);
        const bytes = Buffer.byteLength(frame, "utf8");
        pendingLiveBytes += bytes;
        if (pendingLiveBytes > maxBufferedBytes) {
          dropSlowClient();
          return;
        }
        pendingLive.push({ event, frame, bytes });
        return;
      }
      emitEventLive(event);
    });

    if (isDisconnected()) return;
    if (options.isSessionDeleting?.(sessionId)) {
      throw new DaemonHttpError(
        409,
        "SESSION_BUSY",
        `Session "${sessionId}" is being deleted`,
      );
    }

    const snapshot = await runtime.getSessionDetail(sessionId);

    if (isDisconnected()) return;
    if (options.isSessionDeleting?.(sessionId)) {
      throw new DaemonHttpError(
        409,
        "SESSION_BUSY",
        `Session "${sessionId}" is being deleted`,
      );
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...extraHeaders,
    });
    res.flushHeaders?.();

    if (isDisconnected()) return;

    const snapshotEvents = snapshot.events;
    const snapshotMaxSeq =
      snapshotEvents.length > 0
        ? snapshotEvents[snapshotEvents.length - 1]!.seq
        : 0;

    // Seed durable turn, step-commit, and approval tracking from the snapshot
    for (const ev of snapshotEvents) {
      observeDurableEvent(ev);
    }

    // Clamp maxSentSeq to snapshotMaxSeq when afterSeq > snapshotMaxSeq so
    // subsequent live events are never swallowed.
    maxSentSeq = Math.min(afterSeq, snapshotMaxSeq);

    // 1. Replay durable events strictly newer than `afterSeq`
    for (const event of snapshotEvents) {
      if (isDisconnected()) return;
      if (event.seq > afterSeq) {
        maxSentSeq = Math.max(maxSentSeq, event.seq);
        const ok = await writeAsync(formatDurableReplayFrame(event));
        if (!ok || isDisconnected()) return;
      }
    }
    maxSentSeq = Math.max(maxSentSeq, snapshotMaxSeq);

    // Per-frame filtering across the snapshot boundary instead of coarse splice:
    // drop durable `session.event` frames with `seq <= snapshotMaxSeq` and
    // pre-snapshot ephemeral deltas before the last pre-snapshot durable event,
    // without discarding interleaved `approval.required`, `session.status`, or
    // `context.usage` frames.
    let lastPreSnapshotIndex = -1;
    let lastStatusIndex = -1;
    for (let i = 0; i < pendingLive.length; i++) {
      const queued = pendingLive[i]!.event;
      if (
        queued.type === "session.event" &&
        queued.event.seq <= snapshotMaxSeq
      ) {
        lastPreSnapshotIndex = i;
      }
      if (queued.type === "session.status") {
        lastStatusIndex = i;
      }
    }

    if (pendingLive.length > 0) {
      const retained: typeof pendingLive = [];
      let retainedBytes = 0;
      for (let i = 0; i < pendingLive.length; i++) {
        const item = pendingLive[i]!;
        const queued = item.event;
        if (queued.type === "session.event") {
          if (queued.event.seq <= snapshotMaxSeq) {
            continue;
          }
          retained.push(item);
          retainedBytes += item.bytes;
          continue;
        }
        if (isEphemeralDelta(queued)) {
          if (i < lastPreSnapshotIndex) {
            continue;
          }
          retained.push(item);
          retainedBytes += item.bytes;
          continue;
        }
        if (queued.type === "session.status") {
          // Drop superseded pre-snapshot status frames while preserving any
          // final/interleaved status frame (including post-snapshot transitions).
          if (i < lastPreSnapshotIndex && i < lastStatusIndex) {
            continue;
          }
          retained.push(item);
          retainedBytes += item.bytes;
          continue;
        }
        // Always retain `approval.required` and `context.usage` (Step 3 deduplicates approvals)
        retained.push(item);
        retainedBytes += item.bytes;
      }
      pendingLive.length = 0;
      pendingLive.push(...retained);
      pendingLiveBytes = retainedBytes;
    }

    // Check approvals already resolved OR whose turn terminated (`turn.cancelled`,
    // `turn.error`, `turn.end`) in the post-snapshot live queue so we never emit
    // zombie `approval.required` frames.
    const liveResolvedApprovals = new Set<string>(resolvedApprovalIds);
    const liveTerminatedTurnIds = new Set<string>(completedTurnIds);
    let hasLiveTurnTermination = false;
    let scanTurnId: string | null = activeTurnId;
    for (const { event: queued } of pendingLive) {
      if (queued.type !== "session.event") continue;
      const ev = queued.event;
      if (ev.type === "turn.start") {
        scanTurnId = ev.payload.turnId;
      } else if (ev.type === "tool.approval_requested") {
        if (scanTurnId) {
          approvalTurnIds.set(ev.payload.approvalId, scanTurnId);
        }
      } else if (ev.type === "tool.approval_resolved") {
        liveResolvedApprovals.add(ev.payload.approvalId);
      } else if (
        ev.type === "turn.cancelled" ||
        ev.type === "turn.error" ||
        ev.type === "turn.end"
      ) {
        liveTerminatedTurnIds.add(ev.payload.turnId);
        hasLiveTurnTermination = true;
        if (scanTurnId === ev.payload.turnId) {
          scanTurnId = null;
        }
      }
    }

    const isSnapshotApprovalStale = (approvalId: string): boolean => {
      if (liveResolvedApprovals.has(approvalId)) {
        return true;
      }
      const turnId = approvalTurnIds.get(approvalId);
      if (turnId !== undefined) {
        return liveTerminatedTurnIds.has(turnId);
      }
      return hasLiveTurnTermination;
    };

    // 2. Emit current session.status + active pendingApprovals after replay
    let lastEmittedStatus = snapshot.status;
    if (
      !(await writeAsync(
        formatSSEEventFrame({
          type: "session.status",
          status: snapshot.status,
        }),
      )) ||
      isDisconnected()
    ) {
      return;
    }

    const emittedApprovalIds = new Set<string>();
    for (const approval of snapshot.pendingApprovals) {
      if (isDisconnected()) return;
      if (isSnapshotApprovalStale(approval.approvalId)) {
        continue;
      }
      emittedApprovalIds.add(approval.approvalId);
      if (
        !(await writeAsync(
          formatSSEEventFrame({
            type: "approval.required",
            approval,
          }),
        )) ||
        isDisconnected()
      ) {
        return;
      }
    }

    // 3. Drain post-snapshot live events with strict seq & delta deduplication.
    // Keep `buffering = true` while awaiting backpressure so newly arriving live
    // events preserve strict FIFO order until the queue is synchronously empty.
    while (pendingLive.length > 0) {
      if (isDisconnected()) return;
      const batch = pendingLive.splice(0, pendingLive.length);
      pendingLiveBytes = 0;

      let batchTurnId: string | null = activeTurnId;
      for (const { event: queued } of batch) {
        if (queued.type !== "session.event") continue;
        const ev = queued.event;
        if (ev.type === "turn.start") {
          batchTurnId = ev.payload.turnId;
        } else if (ev.type === "tool.approval_requested") {
          if (batchTurnId) {
            approvalTurnIds.set(ev.payload.approvalId, batchTurnId);
          }
        } else if (ev.type === "tool.approval_resolved") {
          liveResolvedApprovals.add(ev.payload.approvalId);
        } else if (
          ev.type === "turn.cancelled" ||
          ev.type === "turn.error" ||
          ev.type === "turn.end"
        ) {
          liveTerminatedTurnIds.add(ev.payload.turnId);
          if (batchTurnId === ev.payload.turnId) {
            batchTurnId = null;
          }
        }
      }

      // Compute for each index whether a turn termination (`turn.cancelled`,
      // `turn.error`, `turn.end`) follows before any newer `turn.start` in the batch,
      // catching stale approvals even when `approvalTurnIds` has no mapping.
      const terminatedLaterInBatch = new Array<boolean>(batch.length).fill(false);
      let seenLaterTermination = false;
      for (let i = batch.length - 1; i >= 0; i--) {
        const queued = batch[i]!.event;
        terminatedLaterInBatch[i] = seenLaterTermination;
        if (queued.type === "session.event") {
          const evType = queued.event.type;
          if (
            evType === "turn.cancelled" ||
            evType === "turn.error" ||
            evType === "turn.end"
          ) {
            seenLaterTermination = true;
          } else if (evType === "turn.start") {
            seenLaterTermination = false;
          }
        }
      }

      for (let i = 0; i < batch.length; i++) {
        const { event: queued, frame } = batch[i]!;
        if (isDisconnected()) return;

        if (queued.type === "session.event") {
          if (queued.event.seq <= maxSentSeq) {
            continue;
          }
          observeDurableEvent(queued.event);
          maxSentSeq = queued.event.seq;
          if (!(await writeAsync(frame)) || isDisconnected()) return;
          continue;
        }

        if (isEphemeralDelta(queued)) {
          if (isStaleDelta(queued.turnId)) {
            continue;
          }
          if (!(await writeAsync(frame)) || isDisconnected()) return;
          continue;
        }

        if (queued.type === "approval.required") {
          const aid = queued.approval.approvalId;
          const aTurnId = approvalTurnIds.get(aid);
          const turnTerminated =
            aTurnId !== undefined
              ? liveTerminatedTurnIds.has(aTurnId)
              : terminatedLaterInBatch[i]!;
          if (
            emittedApprovalIds.has(aid) ||
            liveResolvedApprovals.has(aid) ||
            turnTerminated
          ) {
            continue;
          }
          emittedApprovalIds.add(aid);
          if (!(await writeAsync(frame)) || isDisconnected()) return;
          continue;
        }

        if (queued.type === "session.status") {
          if (queued.status === lastEmittedStatus) {
            continue;
          }
          lastEmittedStatus = queued.status;
          if (!(await writeAsync(frame)) || isDisconnected()) return;
          continue;
        }

        if (!(await writeAsync(frame)) || isDisconnected()) return;
      }
    }
    buffering = false;

    if (isDisconnected()) return;

    if (options.keepAliveIntervalMs > 0) {
      keepAliveTimer = setInterval(() => {
        safeWrite(": keepalive\n\n");
      }, options.keepAliveIntervalMs);
      keepAliveTimer.unref?.();
    }
    streamLive = true;
  } catch (err) {
    cleanup();
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      return;
    }
    if (req.destroyed || res.destroyed || res.writableEnded) {
      return;
    }
    throw err;
  } finally {
    if (!streamLive || isDisconnected()) {
      cleanup();
    }
  }
}
