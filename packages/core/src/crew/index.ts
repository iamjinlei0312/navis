import {
  DEFAULT_SUBAGENT_CONCURRENCY,
  MATRIX_CREW_ROLES,
  MAX_DELEGATION_DEPTH,
  MAX_TOOL_OUTPUT_BYTES,
  MatrixCrewRoleSchema,
  type MatrixCrewRole,
  type TokenUsage,
} from "@navis/shared";
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../tools/types.js";
import { truncateToolOutput } from "../tools/truncate.js";
import {
  MATRIX_CREW_PRESETS,
  buildCrewGuidePrompt,
  type MatrixCrewPreset,
} from "./presets.js";
import { ConcurrencySemaphore, runBoundedParallel } from "./semaphore.js";

export {
  MATRIX_CREW_PRESETS,
  buildCrewGuidePrompt,
  type MatrixCrewPreset,
} from "./presets.js";
export { ConcurrencySemaphore, runBoundedParallel } from "./semaphore.js";

export interface ChildTurnRequest {
  callId?: string;
  crewMember: MatrixCrewRole;
  preset: MatrixCrewPreset;
  task: string;
  contextNotes?: string;
  parentSessionId: string;
  rootSessionId: string;
  workspacePath: string;
  delegationDepth: number;
  signal: AbortSignal;
  onProgress?: (statusText: string, step?: number) => void;
}

export interface ChildTurnResult {
  childSessionId: string;
  crewMember: MatrixCrewRole;
  ok: boolean;
  summary: string;
  usage?: TokenUsage;
  durationMs?: number;
}

export type ChildTurnRunner = (
  request: ChildTurnRequest,
) => Promise<ChildTurnResult>;

export interface DelegateTaskToolOptions {
  maxConcurrency?: number;
  semaphore?: ConcurrencySemaphore;
  onProgress?: (info: {
    parentSessionId: string;
    crewMember: MatrixCrewRole;
    statusText: string;
    step?: number;
  }) => void;
}

/**
 * Creates the `delegate_task` tool for `morpheus` to delegate focused subtasks
 * to Matrix Crew child subagents with enforced depth limit and bounded concurrency.
 */
export function createDelegateTaskTool(
  runner: ChildTurnRunner,
  options?: DelegateTaskToolOptions,
): RegisteredTool {
  const maxConcurrency =
    options?.maxConcurrency ?? DEFAULT_SUBAGENT_CONCURRENCY;
  const semaphore =
    options?.semaphore ?? new ConcurrencySemaphore(maxConcurrency);

  return {
    name: "delegate_task",
    description:
      "Delegate a focused subtask to a Matrix Crew specialist subagent running in an isolated child session.",
    inputSchema: {
      type: "object",
      properties: {
        crewMember: {
          type: "string",
          enum: [...MATRIX_CREW_ROLES],
          description:
            "Matrix Crew role to execute the task (trinity, seraph, mouse, keymaker, or smith).",
        },
        task: {
          type: "string",
          description:
            "Clear, self-contained description of the subtask for the specialist subagent.",
        },
        contextNotes: {
          type: "string",
          description:
            "Optional concise context, file paths, or constraints to pass to the subagent.",
        },
      },
      required: ["crewMember", "task"],
      additionalProperties: false,
    },
    source: "crew",
    riskTier: "read",
    execute: async (
      args: Record<string, unknown>,
      ctx: ToolExecutionContext,
    ): Promise<ToolExecutionResult> => {
      if (ctx.delegationDepth >= MAX_DELEGATION_DEPTH) {
        return {
          ok: false,
          output: `Delegation denied: maximum delegation depth (${MAX_DELEGATION_DEPTH}) reached. Child subagents cannot delegate further.`,
        };
      }

      const roleParse = MatrixCrewRoleSchema.safeParse(args.crewMember);
      if (!roleParse.success) {
        return {
          ok: false,
          output: `Invalid crewMember "${String(args.crewMember)}". Must be one of: ${MATRIX_CREW_ROLES.join(", ")}.`,
        };
      }

      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) {
        return {
          ok: false,
          output: "Invalid arguments: `task` must be a non-empty string.",
        };
      }

      if (
        args.contextNotes !== undefined &&
        typeof args.contextNotes !== "string"
      ) {
        return {
          ok: false,
          output: "Invalid arguments: `contextNotes` must be a string when provided.",
        };
      }

      const crewMember = roleParse.data;
      const preset = MATRIX_CREW_PRESETS[crewMember];
      const contextNotes =
        typeof args.contextNotes === "string" && args.contextNotes.trim()
          ? args.contextNotes.trim()
          : undefined;

      const callId = ctx.callId;

      try {
        const result = await semaphore.run(
          () =>
            runner({
              ...(callId ? { callId } : {}),
              crewMember,
              preset,
              task,
              contextNotes,
              parentSessionId: ctx.sessionId,
              rootSessionId: ctx.rootSessionId,
              workspacePath: ctx.workspacePath,
              delegationDepth: ctx.delegationDepth + 1,
              signal: ctx.signal,
              ...(options?.onProgress
                ? {
                    onProgress: (statusText: string, step?: number) =>
                      options.onProgress!({
                        parentSessionId: ctx.sessionId,
                        crewMember,
                        statusText,
                        step,
                      }),
                  }
                : {}),
            }),
          ctx.signal,
        );

        if (ctx.signal.aborted && !result.ok) {
          throw ctx.signal.reason instanceof Error
            ? ctx.signal.reason
            : new Error(result.summary || "Subagent execution cancelled");
        }

        const header = `[Subagent ${result.crewMember} | session=${result.childSessionId} | status=${result.ok ? "ok" : "error"}]`;
        const combined = result.summary
          ? `${header}\n${result.summary}`
          : header;
        const { output, truncated } = truncateToolOutput(
          combined,
          MAX_TOOL_OUTPUT_BYTES,
        );

        return {
          ok: result.ok,
          output,
          ...(truncated ? { truncated: true } : {}),
        };
      } catch (err) {
        if (ctx.signal.aborted) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          output: `Subagent (${crewMember}) execution failed: ${message}`,
        };
      }
    },
  };
}
