import { z } from "zod";
import { MatrixCrewRoleSchema } from "./constants.js";
import { ProviderTypeSchema } from "./config.js";

export const TokenUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ContextUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive(),
  ratio: z.number().nonnegative(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const ToolCallRecordSchema = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecordSchema>;

export const ToolSourceSchema = z.enum(["builtin", "skill", "mcp", "crew"]);
export type ToolSource = z.infer<typeof ToolSourceSchema>;

export const RiskTierSchema = z.enum(["read", "write", "exec", "external"]);
export type RiskTier = z.infer<typeof RiskTierSchema>;

export const ApprovalDecisionSchema = z.enum([
  "allow_once",
  "allow_session",
  "deny",
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const PendingApprovalSchema = z.object({
  approvalId: z.string().min(1),
  callId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  source: ToolSourceSchema.optional(),
  riskTier: RiskTierSchema,
  nonBypassable: z.boolean().default(false),
  reason: z.string().optional(),
  preview: z.string().optional(),
  sessionGrantLabel: z.string().optional(),
  childSessionId: z.string().min(1).optional(),
  crewMember: MatrixCrewRoleSchema.optional(),
  requestedAt: z.string().optional(),
});
export type PendingApproval = z.infer<typeof PendingApprovalSchema>;

export const SESSION_STATUSES = [
  "idle",
  "running",
  "awaiting_approval",
  "compacting",
] as const;

export const SessionStatusSchema = z.enum(SESSION_STATUSES);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionMetaSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  workspacePath: z.string().min(1),
  providerId: z.string(),
  model: z.string(),
  autoApprove: z.boolean().default(false),
  parentSessionId: z.string().min(1).optional(),
  crewMember: MatrixCrewRoleSchema.optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type SessionMeta = z.infer<typeof SessionMetaSchema>;

export const UserMessageSourceSchema = z.enum(["user", "steer"]);
export type UserMessageSource = z.infer<typeof UserMessageSourceSchema>;

export interface SessionEvent<T extends string = string, P = unknown> {
  seq: number;
  ts: string;
  type: T;
  payload: P;
}

// --- Durable Event Payloads (Spec Section 6.1) ---

export const SessionCreatedPayloadSchema = z.object({
  title: z.string().optional(),
  workspacePath: z.string().min(1),
  providerId: z.string(),
  model: z.string(),
  autoApprove: z.boolean().default(false),
  parentSessionId: z.string().min(1).optional(),
  crewMember: MatrixCrewRoleSchema.optional(),
});
export type SessionCreatedPayload = z.infer<typeof SessionCreatedPayloadSchema>;

export const SessionModelChangedPayloadSchema = z.object({
  providerId: z.string(),
  model: z.string(),
  previousProviderId: z.string().optional(),
  previousModel: z.string().optional(),
});
export type SessionModelChangedPayload = z.infer<
  typeof SessionModelChangedPayloadSchema
>;

export const TurnStartPayloadSchema = z.object({
  turnId: z.string().min(1),
});
export type TurnStartPayload = z.infer<typeof TurnStartPayloadSchema>;

export const TurnEndPayloadSchema = z.object({
  turnId: z.string().min(1),
  steps: z.number().int().nonnegative(),
  usage: TokenUsageSchema.optional(),
  contextUsage: ContextUsageSchema.optional(),
  finishReason: z.string().optional(),
});
export type TurnEndPayload = z.infer<typeof TurnEndPayloadSchema>;

export const TurnErrorPayloadSchema = z.object({
  turnId: z.string().min(1),
  message: z.string(),
  code: z.string().optional(),
});
export type TurnErrorPayload = z.infer<typeof TurnErrorPayloadSchema>;

export const TurnCancelledPayloadSchema = z.object({
  turnId: z.string().min(1),
  reason: z.string().optional(),
});
export type TurnCancelledPayload = z.infer<typeof TurnCancelledPayloadSchema>;

export const UserMessagePayloadSchema = z.object({
  text: z.string(),
  source: UserMessageSourceSchema.default("user"),
});
export type UserMessagePayload = z.infer<typeof UserMessagePayloadSchema>;

export const AssistantMessagePayloadSchema = z.object({
  text: z.string(),
  thinking: z.string().optional(),
  thinkingProvider: ProviderTypeSchema.optional(),
  toolCalls: z.array(ToolCallRecordSchema).optional(),
  usage: TokenUsageSchema.optional(),
  providerId: z.string(),
  model: z.string(),
});
export type AssistantMessagePayload = z.infer<
  typeof AssistantMessagePayloadSchema
>;

export const ToolCallPayloadSchema = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  source: ToolSourceSchema,
  riskTier: RiskTierSchema,
});
export type ToolCallPayload = z.infer<typeof ToolCallPayloadSchema>;

export const ToolApprovalRequestedPayloadSchema = z.object({
  approvalId: z.string().min(1),
  callId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  source: ToolSourceSchema.optional(),
  riskTier: RiskTierSchema,
  nonBypassable: z.boolean().optional(),
  reason: z.string().optional(),
  preview: z.string().optional(),
  sessionGrantLabel: z.string().optional(),
  childSessionId: z.string().min(1).optional(),
  crewMember: MatrixCrewRoleSchema.optional(),
});
export type ToolApprovalRequestedPayload = z.infer<
  typeof ToolApprovalRequestedPayloadSchema
>;

export const ToolApprovalResolvedPayloadSchema = z.object({
  approvalId: z.string().min(1),
  decision: ApprovalDecisionSchema,
  note: z.string().optional(),
});
export type ToolApprovalResolvedPayload = z.infer<
  typeof ToolApprovalResolvedPayloadSchema
>;

export const ToolResultPayloadSchema = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  ok: z.boolean(),
  output: z.string(),
  truncated: z.boolean().optional(),
  durationMs: z.number().nonnegative(),
});
export type ToolResultPayload = z.infer<typeof ToolResultPayloadSchema>;

export const SkillLoadedPayloadSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  content: z.string(),
});
export type SkillLoadedPayload = z.infer<typeof SkillLoadedPayloadSchema>;

export const SubagentSpawnedPayloadSchema = z.object({
  callId: z.string().min(1).optional(),
  childSessionId: z.string().min(1),
  crewMember: MatrixCrewRoleSchema,
  prompt: z.string(),
});
export type SubagentSpawnedPayload = z.infer<
  typeof SubagentSpawnedPayloadSchema
>;

export const SubagentProgressPayloadSchema = z.object({
  callId: z.string().min(1).optional(),
  childSessionId: z.string().min(1),
  crewMember: MatrixCrewRoleSchema,
  statusText: z.string(),
  step: z.number().int().nonnegative().optional(),
});
export type SubagentProgressPayload = z.infer<
  typeof SubagentProgressPayloadSchema
>;

export const SubagentCompletedPayloadSchema = z.object({
  callId: z.string().min(1).optional(),
  childSessionId: z.string().min(1),
  crewMember: MatrixCrewRoleSchema,
  ok: z.boolean(),
  summary: z.string(),
  usage: TokenUsageSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type SubagentCompletedPayload = z.infer<
  typeof SubagentCompletedPayloadSchema
>;

export const ContextCompactedPayloadSchema = z.object({
  summary: z.string(),
  compactedThroughSeq: z.number().int().nonnegative(),
  tokensBefore: z.number().int().nonnegative(),
  tokensAfter: z.number().int().nonnegative(),
});
export type ContextCompactedPayload = z.infer<
  typeof ContextCompactedPayloadSchema
>;

// --- Individual Durable Event Schemas ---

function makeSessionEventSchema<T extends string, P extends z.ZodTypeAny>(
  type: T,
  payloadSchema: P,
) {
  return z.object({
    seq: z.number().int().positive(),
    ts: z.string().min(1),
    type: z.literal(type),
    payload: payloadSchema,
  });
}

export const SessionCreatedEventSchema = makeSessionEventSchema(
  "session.created",
  SessionCreatedPayloadSchema,
);
export type SessionCreatedEvent = z.infer<typeof SessionCreatedEventSchema>;

export const SessionModelChangedEventSchema = makeSessionEventSchema(
  "session.model_changed",
  SessionModelChangedPayloadSchema,
);
export type SessionModelChangedEvent = z.infer<
  typeof SessionModelChangedEventSchema
>;

export const TurnStartEventSchema = makeSessionEventSchema(
  "turn.start",
  TurnStartPayloadSchema,
);
export type TurnStartEvent = z.infer<typeof TurnStartEventSchema>;

export const TurnEndEventSchema = makeSessionEventSchema(
  "turn.end",
  TurnEndPayloadSchema,
);
export type TurnEndEvent = z.infer<typeof TurnEndEventSchema>;

export const TurnErrorEventSchema = makeSessionEventSchema(
  "turn.error",
  TurnErrorPayloadSchema,
);
export type TurnErrorEvent = z.infer<typeof TurnErrorEventSchema>;

export const TurnCancelledEventSchema = makeSessionEventSchema(
  "turn.cancelled",
  TurnCancelledPayloadSchema,
);
export type TurnCancelledEvent = z.infer<typeof TurnCancelledEventSchema>;

export const UserMessageEventSchema = makeSessionEventSchema(
  "user.message",
  UserMessagePayloadSchema,
);
export type UserMessageEvent = z.infer<typeof UserMessageEventSchema>;

export const AssistantMessageEventSchema = makeSessionEventSchema(
  "assistant.message",
  AssistantMessagePayloadSchema,
);
export type AssistantMessageEvent = z.infer<typeof AssistantMessageEventSchema>;

export const ToolCallEventSchema = makeSessionEventSchema(
  "tool.call",
  ToolCallPayloadSchema,
);
export type ToolCallEvent = z.infer<typeof ToolCallEventSchema>;

export const ToolApprovalRequestedEventSchema = makeSessionEventSchema(
  "tool.approval_requested",
  ToolApprovalRequestedPayloadSchema,
);
export type ToolApprovalRequestedEvent = z.infer<
  typeof ToolApprovalRequestedEventSchema
>;

export const ToolApprovalResolvedEventSchema = makeSessionEventSchema(
  "tool.approval_resolved",
  ToolApprovalResolvedPayloadSchema,
);
export type ToolApprovalResolvedEvent = z.infer<
  typeof ToolApprovalResolvedEventSchema
>;

export const ToolResultEventSchema = makeSessionEventSchema(
  "tool.result",
  ToolResultPayloadSchema,
);
export type ToolResultEvent = z.infer<typeof ToolResultEventSchema>;

export const SkillLoadedEventSchema = makeSessionEventSchema(
  "skill.loaded",
  SkillLoadedPayloadSchema,
);
export type SkillLoadedEvent = z.infer<typeof SkillLoadedEventSchema>;

export const SubagentSpawnedEventSchema = makeSessionEventSchema(
  "subagent.spawned",
  SubagentSpawnedPayloadSchema,
);
export type SubagentSpawnedEvent = z.infer<typeof SubagentSpawnedEventSchema>;

export const SubagentProgressEventSchema = makeSessionEventSchema(
  "subagent.progress",
  SubagentProgressPayloadSchema,
);
export type SubagentProgressEvent = z.infer<typeof SubagentProgressEventSchema>;

export const SubagentCompletedEventSchema = makeSessionEventSchema(
  "subagent.completed",
  SubagentCompletedPayloadSchema,
);
export type SubagentCompletedEvent = z.infer<
  typeof SubagentCompletedEventSchema
>;

export const ContextCompactedEventSchema = makeSessionEventSchema(
  "context.compacted",
  ContextCompactedPayloadSchema,
);
export type ContextCompactedEvent = z.infer<typeof ContextCompactedEventSchema>;

export const SESSION_EVENT_TYPES = [
  "session.created",
  "session.model_changed",
  "turn.start",
  "turn.end",
  "turn.error",
  "turn.cancelled",
  "user.message",
  "assistant.message",
  "tool.call",
  "tool.approval_requested",
  "tool.approval_resolved",
  "tool.result",
  "skill.loaded",
  "subagent.spawned",
  "subagent.progress",
  "subagent.completed",
  "context.compacted",
] as const;

export const SessionEventTypeSchema = z.enum(SESSION_EVENT_TYPES);
export type SessionEventType = z.infer<typeof SessionEventTypeSchema>;

export const DurableSessionEventSchema = z.discriminatedUnion("type", [
  SessionCreatedEventSchema,
  SessionModelChangedEventSchema,
  TurnStartEventSchema,
  TurnEndEventSchema,
  TurnErrorEventSchema,
  TurnCancelledEventSchema,
  UserMessageEventSchema,
  AssistantMessageEventSchema,
  ToolCallEventSchema,
  ToolApprovalRequestedEventSchema,
  ToolApprovalResolvedEventSchema,
  ToolResultEventSchema,
  SkillLoadedEventSchema,
  SubagentSpawnedEventSchema,
  SubagentProgressEventSchema,
  SubagentCompletedEventSchema,
  ContextCompactedEventSchema,
]);
export type DurableSessionEvent = z.infer<typeof DurableSessionEventSchema>;

export interface SessionEventPayloadMap {
  "session.created": SessionCreatedPayload;
  "session.model_changed": SessionModelChangedPayload;
  "turn.start": TurnStartPayload;
  "turn.end": TurnEndPayload;
  "turn.error": TurnErrorPayload;
  "turn.cancelled": TurnCancelledPayload;
  "user.message": UserMessagePayload;
  "assistant.message": AssistantMessagePayload;
  "tool.call": ToolCallPayload;
  "tool.approval_requested": ToolApprovalRequestedPayload;
  "tool.approval_resolved": ToolApprovalResolvedPayload;
  "tool.result": ToolResultPayload;
  "skill.loaded": SkillLoadedPayload;
  "subagent.spawned": SubagentSpawnedPayload;
  "subagent.progress": SubagentProgressPayload;
  "subagent.completed": SubagentCompletedPayload;
  "context.compacted": ContextCompactedPayload;
}

export type TypedSessionEvent<T extends SessionEventType> = SessionEvent<
  T,
  SessionEventPayloadMap[T]
>;
