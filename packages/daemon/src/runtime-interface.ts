import type {
  CompactSessionResponse,
  ConfigResponse,
  CreateSessionRequest,
  MCPHealthSummary,
  MCPServerConfig,
  MCPServerStatus,
  PatchConfigRequest,
  PatchMCPServerRequest,
  PatchSessionRequest,
  PendingApproval,
  PostMessageRequest,
  PostMessageResponse,
  ResolveApprovalRequest,
  SecretStatus,
  SessionDetailResponse,
  SessionSummary,
  SkillDetail,
  SkillLoadedPayload,
  SkillSummary,
  SSEEvent,
} from "@navis/shared";

/**
 * Structural runtime facade consumed by `createDaemonServer`.
 * Implemented directly by `NavisRuntime` from `@navis/core`.
 */
export interface DaemonRuntime {
  init(): Promise<void>;
  shutdown(): Promise<void>;
  getHealthStats():
    | { activeSessions: number; mcpSummary: MCPHealthSummary }
    | Promise<{ activeSessions: number; mcpSummary: MCPHealthSummary }>;

  listSessions(workspacePath?: string): Promise<SessionSummary[]>;
  createSession(
    req: CreateSessionRequest,
  ): Promise<SessionDetailResponse | SessionSummary>;
  getSessionDetail(id: string): Promise<SessionDetailResponse>;
  patchSession(
    id: string,
    req: PatchSessionRequest,
  ): Promise<SessionDetailResponse | SessionSummary>;
  deleteSession(id: string): Promise<string[]>;

  postMessage(
    id: string,
    req: PostMessageRequest,
  ): Promise<PostMessageResponse>;
  cancelSession(id: string): Promise<void>;
  compactSession(id: string): Promise<CompactSessionResponse>;
  resolveApproval(
    sessionId: string,
    approvalId: string,
    req: ResolveApprovalRequest,
  ): Promise<PendingApproval | void>;
  subscribeSession(
    sessionId: string,
    listener: (event: SSEEvent) => void,
  ): (() => void) | Promise<() => void>;

  listSkills(workspacePath?: string): Promise<SkillSummary[]>;
  getSkill(name: string, workspacePath?: string): Promise<SkillDetail | null>;
  toggleSkill(
    name: string,
    enabled: boolean,
    workspacePath?: string,
  ): Promise<SkillSummary | null>;
  loadSkill(sessionId: string, name: string): Promise<SkillLoadedPayload>;

  listMCPServers(): MCPServerStatus[] | Promise<MCPServerStatus[]>;
  addMCPServer(config: MCPServerConfig): Promise<MCPServerStatus>;
  patchMCPServer(
    id: string,
    patch: PatchMCPServerRequest,
  ): Promise<MCPServerStatus>;
  deleteMCPServer(id: string): Promise<void>;
  reconnectMCPServer(id: string): Promise<MCPServerStatus | null>;

  getConfigResponse(): ConfigResponse | Promise<ConfigResponse>;
  patchConfig(req: PatchConfigRequest): Promise<ConfigResponse>;
  putSecret(key: string, value: string): Promise<SecretStatus>;
  deleteSecret(key: string): Promise<void>;
}
