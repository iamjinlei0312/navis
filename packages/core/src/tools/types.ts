import type { MatrixCrewRole, RiskTier, ToolSource } from "@navis/shared";

export interface ToolExecutionContext {
  sessionId: string;
  rootSessionId: string;
  workspacePath: string;
  navisHome: string;
  signal: AbortSignal;
  callId?: string;
  crewMember?: MatrixCrewRole;
  delegationDepth: number;
  secretEnvKeys?: readonly string[] | ReadonlySet<string>;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  truncated?: boolean;
}

export interface BoundaryEscapeResult {
  escape: boolean;
  reason?: string;
  canonicalPath?: string;
  shellCommand?: string;
}

export interface RegisteredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: ToolSource;
  riskTier: RiskTier;
  preview?: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<string | undefined> | string | undefined;
  isBoundaryEscape?: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<BoundaryEscapeResult> | BoundaryEscapeResult;
  sessionGrantLabel?: (
    args: Record<string, unknown>,
  ) => { key: string; label: string } | undefined;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolExecutionResult>;
}
