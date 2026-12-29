import crypto from "node:crypto";
import {
  ApprovalDecisionSchema,
  type ApprovalDecision,
  type PendingApproval,
} from "@navis/shared";
import { NavisError } from "../errors.js";
import {
  recordApprovedBoundaryEscape,
  recordApprovedShellEscape,
} from "../tools/path-guard.js";
import type { RegisteredTool, ToolExecutionContext } from "../tools/types.js";

export interface ApprovalOutcome {
  approved: boolean;
  decision: ApprovalDecision | "auto_approved";
  note?: string;
  approval?: PendingApproval;
}

export interface RequestApprovalParams {
  callId: string;
  tool: RegisteredTool;
  args: Record<string, unknown>;
  ctx: ToolExecutionContext;
  autoApprove: boolean;
  onRequested?: (approval: PendingApproval) => Promise<void> | void;
  onPending?: (approval: PendingApproval) => Promise<void> | void;
  onResolved?: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    note?: string,
  ) => Promise<void> | void;
}

interface PendingEntry {
  approval: PendingApproval;
  grantKey?: string;
  onResolved?: (
    decision: ApprovalDecision,
    note?: string,
  ) => Promise<void>;
  resolve: (result: { decision: ApprovalDecision; note?: string }) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface InFlightRequest {
  childSessionId?: string;
  cancelled: boolean;
  reason?: string;
}

export class ApprovalCancelledError extends Error {
  constructor(message = "Approval cancelled") {
    super(message);
    this.name = "ApprovalCancelledError";
  }
}

/**
 * `seraph` — Per-root-session Pre-Execution Approval Gate.
 *
 * Policy:
 * - Non-bypassable (`boundary_escape`): ALWAYS requires explicit per-call `allow_once` or `deny`.
 *   Never bypassed by `autoApprove`, and rejects `allow_session` with 400.
 * - `read` tools inside workspace: auto-approved.
 * - `write` / `exec` / `external` tools inside workspace: require approval unless
 *   `autoApprove === true` OR a root-session `allow_session` grant matches.
 */
export class ApprovalGate {
  private readonly sessionGrants = new Set<string>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly inFlight = new Map<string, InFlightRequest>();

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  hasPendingId(approvalId: string): boolean {
    return this.pending.has(approvalId);
  }

  /**
   * Returns true if `approvalId` is either currently exposed in `pending` OR
   * actively executing its `onRequested` persistence step without having been cancelled.
   */
  isApprovalActive(approvalId: string): boolean {
    const inflight = this.inFlight.get(approvalId);
    if (inflight) {
      return !inflight.cancelled;
    }
    return this.pending.has(approvalId);
  }

  hasPendingForSession(sessionId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.approval.childSessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  listPending(): PendingApproval[] {
    return [...this.pending.values()].map((e) => structuredClone(e.approval));
  }

  hasSessionGrant(grantKey: string): boolean {
    return this.sessionGrants.has(grantKey);
  }

  listSessionGrants(): string[] {
    return [...this.sessionGrants];
  }

  invalidateMCPServerGrants(serverId: string): number {
    const prefix = `mcp__${serverId}__`;
    let removed = 0;
    for (const grantKey of Array.from(this.sessionGrants)) {
      if (grantKey.startsWith(prefix)) {
        this.sessionGrants.delete(grantKey);
        removed++;
      }
    }
    return removed;
  }

  async requestApproval(
    params: RequestApprovalParams,
  ): Promise<ApprovalOutcome> {
    const {
      callId,
      tool,
      args,
      ctx,
      autoApprove,
      onRequested,
      onPending,
      onResolved,
    } = params;

    const escapeCheck = tool.isBoundaryEscape
      ? await tool.isBoundaryEscape(args, ctx)
      : { escape: false };
    const nonBypassable = escapeCheck.escape;

    const grantInfo = tool.sessionGrantLabel
      ? tool.sessionGrantLabel(args)
      : {
          key: tool.name,
          label: tool.name,
        };

    if (!nonBypassable) {
      if (tool.riskTier === "read") {
        return { approved: true, decision: "auto_approved" };
      }
      if (autoApprove) {
        return { approved: true, decision: "auto_approved" };
      }
      if (grantInfo && this.sessionGrants.has(grantInfo.key)) {
        return { approved: true, decision: "auto_approved" };
      }
    }

    if (ctx.signal.aborted) {
      throw new ApprovalCancelledError("Execution aborted before approval");
    }

    const preview = tool.preview ? await tool.preview(args, ctx) : undefined;
    if (ctx.signal.aborted) {
      throw new ApprovalCancelledError("Execution aborted during preview");
    }
    // Re-check session grants after async preview so parallel siblings do not emit
    // duplicate approval prompts once a sibling grants allow_session.
    if (!nonBypassable && grantInfo && this.sessionGrants.has(grantInfo.key)) {
      return { approved: true, decision: "auto_approved" };
    }
    const approvalId = `apr_${crypto.randomBytes(8).toString("hex")}`;

    const approval: PendingApproval = {
      approvalId,
      callId,
      toolName: tool.name,
      args,
      source: tool.source,
      riskTier: tool.riskTier,
      nonBypassable,
      ...(escapeCheck.reason ? { reason: escapeCheck.reason } : {}),
      ...(preview !== undefined ? { preview } : {}),
      ...(!nonBypassable && grantInfo
        ? { sessionGrantLabel: grantInfo.label }
        : {}),
      ...(ctx.sessionId !== ctx.rootSessionId
        ? { childSessionId: ctx.sessionId }
        : {}),
      ...(ctx.crewMember ? { crewMember: ctx.crewMember } : {}),
      requestedAt: new Date().toISOString(),
    };

    // Race 1 fix: persist via onRequested BEFORE exposing approvalId in `this.pending`.
    // Track in `inFlight` so cancelAll / cancelForChildSession during persistence still cancels cleanly.
    const inflightEntry: InFlightRequest = {
      childSessionId: approval.childSessionId,
      cancelled: false,
    };
    this.inFlight.set(approvalId, inflightEntry);

    try {
      await onRequested?.(approval);
    } finally {
      this.inFlight.delete(approvalId);
    }

    if (inflightEntry.cancelled) {
      throw new ApprovalCancelledError(
        inflightEntry.reason ?? "Approval cancelled",
      );
    }
    if (ctx.signal.aborted) {
      throw new ApprovalCancelledError("Approval cancelled by abort");
    }

    // If a sibling granted allow_session while onRequested persisted tool.approval_requested,
    // immediately persist matching tool.approval_resolved so the log never has an orphan request.
    if (!nonBypassable && grantInfo && this.sessionGrants.has(grantInfo.key)) {
      await onResolved?.(approval, "allow_session");
      if (ctx.signal.aborted) {
        throw new ApprovalCancelledError("Approval cancelled by abort");
      }
      return {
        approved: true,
        decision: "allow_session",
        approval,
      };
    }

    let resolvedCallbackPromise: Promise<void> | undefined;
    const runOnResolvedOnce = (
      decision: ApprovalDecision,
      note?: string,
    ): Promise<void> => {
      if (!resolvedCallbackPromise) {
        resolvedCallbackPromise = Promise.resolve().then(() =>
          onResolved?.(approval, decision, note),
        );
      }
      return resolvedCallbackPromise;
    };

    const decisionPromise = new Promise<{
      decision: ApprovalDecision;
      note?: string;
    }>((resolve, reject) => {
      const onAbort = () => {
        const existing = this.pending.get(approvalId);
        if (existing) {
          this.pending.delete(approvalId);
          existing.cleanup();
          reject(new ApprovalCancelledError("Approval cancelled by abort"));
        }
      };

      const cleanup = () => {
        ctx.signal.removeEventListener("abort", onAbort);
      };

      ctx.signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(approvalId, {
        approval,
        grantKey: !nonBypassable && grantInfo ? grantInfo.key : undefined,
        onResolved: runOnResolvedOnce,
        resolve,
        reject,
        cleanup,
      });
    });

    // Prevent unhandledRejection if aborted/cancelled while onPending is awaiting
    void decisionPromise.catch(() => undefined);

    if (onPending) {
      try {
        await onPending(approval);
      } catch (err) {
        const existing = this.pending.get(approvalId);
        if (existing) {
          this.pending.delete(approvalId);
          existing.cleanup();
        }
        throw err;
      }
    }

    const resolution = await decisionPromise;

    if (ctx.signal.aborted) {
      throw new ApprovalCancelledError("Approval cancelled by abort");
    }

    if (nonBypassable && resolution.decision !== "deny") {
      if (escapeCheck.canonicalPath) {
        recordApprovedBoundaryEscape(ctx, escapeCheck.canonicalPath);
      }
      if (escapeCheck.shellCommand) {
        recordApprovedShellEscape(ctx, escapeCheck.shellCommand);
      }
    }

    return {
      approved: resolution.decision !== "deny",
      decision: resolution.decision,
      ...(resolution.note !== undefined ? { note: resolution.note } : {}),
      approval,
    };
  }

  async resolve(
    approvalId: string,
    decision: ApprovalDecision,
    note?: string,
  ): Promise<PendingApproval> {
    const parsedDecision = ApprovalDecisionSchema.safeParse(decision);
    if (!parsedDecision.success) {
      throw new NavisError(
        400,
        "INVALID_APPROVAL_DECISION",
        `Invalid approval decision "${String(decision)}"`,
      );
    }

    const entry = this.pending.get(approvalId);
    if (!entry) {
      throw new NavisError(
        404,
        "APPROVAL_NOT_FOUND",
        `Pending approval "${approvalId}" not found`,
      );
    }

    if (
      parsedDecision.data === "allow_session" &&
      entry.approval.nonBypassable
    ) {
      throw new NavisError(
        400,
        "NON_BYPASSABLE_APPROVAL",
        "allow_session is forbidden for non-bypassable boundary escape approvals; choose allow_once or deny",
      );
    }

    if (parsedDecision.data === "allow_session" && !entry.grantKey) {
      throw new NavisError(
        400,
        "SESSION_GRANT_NOT_ALLOWED",
        "allow_session is not available for this command; choose allow_once or deny",
      );
    }

    const grantedKey =
      parsedDecision.data === "allow_session" ? entry.grantKey : undefined;

    // Remove primary entry from pending before persisting so status transitions reflect non-pending immediately
    this.pending.delete(approvalId);
    entry.cleanup();

    // Race 2 fix: await onResolved persistence BEFORE returning (and before dirtying sessionGrants)
    try {
      await entry.onResolved?.(parsedDecision.data, note);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      entry.reject(error);
      throw error;
    }

    if (grantedKey) {
      this.sessionGrants.add(grantedKey);
    }

    entry.resolve({
      decision: parsedDecision.data,
      ...(note !== undefined ? { note } : {}),
    });

    // Auto-resolve any other pending non-nonBypassable approvals matching the newly granted key
    if (grantedKey) {
      const matchingSiblings: PendingEntry[] = [];
      for (const [otherId, otherEntry] of this.pending.entries()) {
        if (
          !otherEntry.approval.nonBypassable &&
          otherEntry.grantKey === grantedKey
        ) {
          this.pending.delete(otherId);
          otherEntry.cleanup();
          matchingSiblings.push(otherEntry);
        }
      }
      await Promise.all(
        matchingSiblings.map(async (otherEntry) => {
          try {
            await otherEntry.onResolved?.("allow_session", note);
            otherEntry.resolve({
              decision: "allow_session",
              ...(note !== undefined ? { note } : {}),
            });
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            otherEntry.reject(error);
            throw error;
          }
        }),
      );
    }

    return structuredClone(entry.approval);
  }

  cancelAll(reason = "Cancelled by user"): void {
    for (const inflight of this.inFlight.values()) {
      inflight.cancelled = true;
      inflight.reason = reason;
    }
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(new ApprovalCancelledError(reason));
    }
  }

  cancelForChildSession(
    childSessionId: string,
    reason = "Child session cancelled",
  ): void {
    for (const inflight of this.inFlight.values()) {
      if (inflight.childSessionId === childSessionId) {
        inflight.cancelled = true;
        inflight.reason = reason;
      }
    }
    for (const [id, entry] of this.pending.entries()) {
      if (entry.approval.childSessionId === childSessionId) {
        this.pending.delete(id);
        entry.cleanup();
        entry.reject(new ApprovalCancelledError(reason));
      }
    }
  }
}
