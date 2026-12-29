import { z } from "zod";
import {
  HttpUrlSchema,
  MCPServerConfigSchema,
  NavisConfigSchema,
  NonEmptyTrimmedStringSchema,
  ProvidersArraySchema,
  SafeHeaderOrEnvValueSchema,
  SafeRecordKeySchema,
  SafeSecretValueSchema,
  SecretStatusSchema,
} from "./config.js";
import {
  ApprovalDecisionSchema,
  ContextCompactedEventSchema,
  ContextUsageSchema,
  DurableSessionEventSchema,
  PendingApprovalSchema,
  SessionMetaSchema,
  SessionStatusSchema,
} from "./events.js";

// --- SSE Wire Frames (GET /sessions/:id/stream) ---

export const SSEThinkingDeltaSchema = z.object({
  type: z.literal("thinking.delta"),
  turnId: z.string().min(1),
  delta: z.string(),
});
export type SSEThinkingDelta = z.infer<typeof SSEThinkingDeltaSchema>;

export const SSETextDeltaSchema = z.object({
  type: z.literal("text.delta"),
  turnId: z.string().min(1),
  delta: z.string(),
});
export type SSETextDelta = z.infer<typeof SSETextDeltaSchema>;

export const SSEToolCallDeltaSchema = z.object({
  type: z.literal("tool.call.delta"),
  turnId: z.string().min(1),
  callId: z.string().min(1),
  toolName: z.string().min(1),
  argsDelta: z.string(),
});
export type SSEToolCallDelta = z.infer<typeof SSEToolCallDeltaSchema>;

export const SSEApprovalRequiredSchema = z.object({
  type: z.literal("approval.required"),
  approval: PendingApprovalSchema,
});
export type SSEApprovalRequired = z.infer<typeof SSEApprovalRequiredSchema>;

export const SSESessionStatusSchema = z.object({
  type: z.literal("session.status"),
  status: SessionStatusSchema,
});
export type SSESessionStatus = z.infer<typeof SSESessionStatusSchema>;

export const SSEContextUsageSchema = z.object({
  type: z.literal("context.usage"),
  usage: ContextUsageSchema,
});
export type SSEContextUsage = z.infer<typeof SSEContextUsageSchema>;

export const SSESessionEventSchema = z.object({
  type: z.literal("session.event"),
  event: DurableSessionEventSchema,
});
export type SSESessionEvent = z.infer<typeof SSESessionEventSchema>;

export const SSEEventSchema = z.discriminatedUnion("type", [
  SSEThinkingDeltaSchema,
  SSETextDeltaSchema,
  SSEToolCallDeltaSchema,
  SSEApprovalRequiredSchema,
  SSESessionStatusSchema,
  SSEContextUsageSchema,
  SSESessionEventSchema,
]);
export type SSEEvent = z.infer<typeof SSEEventSchema>;
export type SSEEventType = SSEEvent["type"];

// --- REST Request & Response DTOs (Spec Section 7) ---

export const MCPHealthSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  connected: z.number().int().nonnegative(),
  errored: z.number().int().nonnegative(),
});
export type MCPHealthSummary = z.infer<typeof MCPHealthSummarySchema>;

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  version: z.string().min(1),
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  activeSessions: z.number().int().nonnegative(),
  mcpSummary: MCPHealthSummarySchema,
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const CreateSessionRequestSchema = z
  .object({
    workspacePath: z.string().min(1),
    title: z.string().optional(),
    providerId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    autoApprove: z.boolean().optional(),
  })
  .strict();
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const PatchSessionRequestSchema = z
  .object({
    title: z.string().optional(),
    providerId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    autoApprove: z.boolean().optional(),
  })
  .strict();
export type PatchSessionRequest = z.infer<typeof PatchSessionRequestSchema>;

export const SessionSummarySchema = SessionMetaSchema.extend({
  status: SessionStatusSchema,
  contextUsage: ContextUsageSchema,
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionDetailResponseSchema = z.object({
  meta: SessionMetaSchema,
  status: SessionStatusSchema,
  pendingApprovals: z.array(PendingApprovalSchema),
  contextUsage: ContextUsageSchema,
  events: z.array(DurableSessionEventSchema),
});
export type SessionDetailResponse = z.infer<typeof SessionDetailResponseSchema>;

export const MessageModeSchema = z.enum(["followup", "steer"]);
export type MessageMode = z.infer<typeof MessageModeSchema>;

export const PostMessageRequestSchema = z.object({
  text: z.string().min(1),
  mode: MessageModeSchema.default("followup"),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequestSchema>;

export const PostMessageResponseSchema = z.object({
  accepted: z.boolean(),
  mode: MessageModeSchema,
  turnId: z.string().min(1).optional(),
});
export type PostMessageResponse = z.infer<typeof PostMessageResponseSchema>;

export const CompactSessionResponseSchema = z.object({
  compacted: z.boolean(),
  event: ContextCompactedEventSchema.optional(),
  contextUsage: ContextUsageSchema,
});
export type CompactSessionResponse = z.infer<
  typeof CompactSessionResponseSchema
>;

export const ResolveApprovalRequestSchema = z.object({
  decision: ApprovalDecisionSchema,
  note: z.string().optional(),
});
export type ResolveApprovalRequest = z.infer<
  typeof ResolveApprovalRequestSchema
>;

export const SkillScopeSchema = z.enum(["workspace", "global", "custom"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const SkillSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  path: z.string().min(1),
  enabled: z.boolean(),
  scope: SkillScopeSchema.optional(),
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const SkillDetailSchema = SkillSummarySchema.extend({
  content: z.string(),
});
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

export const PatchSkillRequestSchema = z.object({
  enabled: z.boolean(),
});
export type PatchSkillRequest = z.infer<typeof PatchSkillRequestSchema>;

export const MCPConnectionStateSchema = z.enum([
  "disconnected",
  "connecting",
  "connected",
  "error",
]);
export type MCPConnectionState = z.infer<typeof MCPConnectionStateSchema>;

export const MCPToolSummarySchema = z.object({
  name: z.string().min(1),
  registeredName: z.string().min(1),
  description: z.string().optional(),
});
export type MCPToolSummary = z.infer<typeof MCPToolSummarySchema>;

export const MCPServerStatusSchema = z.object({
  config: MCPServerConfigSchema,
  status: MCPConnectionStateSchema,
  error: z.string().optional(),
  tools: z.array(MCPToolSummarySchema),
});
export type MCPServerStatus = z.infer<typeof MCPServerStatusSchema>;

export const PatchMCPServerRequestSchema = z
  .object({
    transport: z.enum(["stdio", "http"]).optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(SafeRecordKeySchema, SafeHeaderOrEnvValueSchema).optional(),
    url: HttpUrlSchema.optional(),
    headers: z
      .record(SafeRecordKeySchema, SafeHeaderOrEnvValueSchema)
      .optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type PatchMCPServerRequest = z.infer<typeof PatchMCPServerRequestSchema>;

export const ConfigResponseSchema = z.object({
  config: NavisConfigSchema,
  secrets: z.array(SecretStatusSchema),
});
export type ConfigResponse = z.infer<typeof ConfigResponseSchema>;

export const PatchConfigRequestSchema = z
  .object({
    providers: ProvidersArraySchema.optional(),
    defaultProviderId: NonEmptyTrimmedStringSchema.nullable().optional(),
    defaultModelId: NonEmptyTrimmedStringSchema.nullable().optional(),
    skillPaths: z.array(NonEmptyTrimmedStringSchema).optional(),
    disabledSkills: z.array(z.string()).optional(),
    defaultAutoApprove: z.boolean().optional(),
  })
  .strict();
export type PatchConfigRequest = z.infer<typeof PatchConfigRequestSchema>;

export const PutSecretRequestSchema = z.object({
  value: SafeSecretValueSchema,
});
export type PutSecretRequest = z.infer<typeof PutSecretRequestSchema>;

export const OkResponseSchema = z.object({
  ok: z.literal(true),
});
export type OkResponse = z.infer<typeof OkResponseSchema>;

export const ApiErrorDetailSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.unknown().optional(),
});
export type ApiErrorDetail = z.infer<typeof ApiErrorDetailSchema>;

export const ApiErrorResponseSchema = z.object({
  error: ApiErrorDetailSchema,
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
