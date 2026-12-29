import { describe, expect, it } from "vitest";
import {
  AUTO_COMPACT_RATIO,
  ApiErrorResponseSchema,
  ApprovalDecisionSchema,
  CHARS_PER_TOKEN_ESTIMATE,
  CompactSessionResponseSchema,
  ConfigResponseSchema,
  ContextUsageSchema,
  CreateSessionRequestSchema,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_MAX_STEPS_PER_TURN,
  DEFAULT_NAVIS_CONFIG,
  DEFAULT_SHELL_TIMEOUT_MS,
  DEFAULT_SUBAGENT_CONCURRENCY,
  DaemonInfoSchema,
  DurableSessionEventSchema,
  HealthResponseSchema,
  MATRIX_CREW_ROLES,
  MAX_DELEGATION_DEPTH,
  MAX_TOOL_OUTPUT_BYTES,
  MCP_SERVER_ID_PATTERN,
  MCPServerConfigSchema,
  MCPServerStatusSchema,
  MatrixCrewRoleSchema,
  ModelConfigSchema,
  NAVIS_VERSION,
  NavisConfigSchema,
  ORCHESTRATOR_ROLE,
  OkResponseSchema,
  PROTECTED_NAVIS_FILES,
  PatchConfigRequestSchema,
  PatchMCPServerRequestSchema,
  PatchSessionRequestSchema,
  PatchSkillRequestSchema,
  PendingApprovalSchema,
  PostMessageRequestSchema,
  PostMessageResponseSchema,
  ProviderProfileSchema,
  ProviderTypeSchema,
  PutSecretRequestSchema,
  ResolveApprovalRequestSchema,
  RiskTierSchema,
  SECRET_KEY_PATTERN,
  SESSION_EVENT_TYPES,
  SESSION_STATUSES,
  SSEEventSchema,
  SecretKeySchema,
  SecretStatusSchema,
  SessionDetailResponseSchema,
  SessionMetaSchema,
  SessionStatusSchema,
  SessionSummarySchema,
  SkillDetailSchema,
  SkillSummarySchema,
  TokenUsageSchema,
  ToolCallRecordSchema,
  ToolSourceSchema,
  type DurableSessionEvent,
  type SSEEvent,
  type SessionEvent,
} from "../src/index.js";

function roundTrip<T>(schema: { parse: (v: unknown) => T }, value: unknown): T {
  const json = JSON.stringify(value);
  return schema.parse(JSON.parse(json));
}

describe("constants", () => {
  it("exports expected v0.1 spec defaults", () => {
    expect(DEFAULT_DAEMON_HOST).toBe("127.0.0.1");
    expect(DEFAULT_DAEMON_PORT).toBe(4721);
    expect(DEFAULT_MAX_STEPS_PER_TURN).toBe(25);
    expect(AUTO_COMPACT_RATIO).toBe(0.8);
    expect(MAX_DELEGATION_DEPTH).toBe(1);
    expect(MAX_TOOL_OUTPUT_BYTES).toBe(32768);
    expect(DEFAULT_SUBAGENT_CONCURRENCY).toBe(3);
    expect(DEFAULT_SHELL_TIMEOUT_MS).toBe(60_000);
    expect(CHARS_PER_TOKEN_ESTIMATE).toBe(3.5);
    expect(NAVIS_VERSION).toBe("0.1.0");
    expect(ORCHESTRATOR_ROLE).toBe("morpheus");
    expect(MATRIX_CREW_ROLES).toEqual([
      "trinity",
      "seraph",
      "mouse",
      "keymaker",
      "smith",
    ]);
    expect(PROTECTED_NAVIS_FILES).toEqual(["secrets.json", "daemon.json"]);
    expect(SECRET_KEY_PATTERN).toEqual(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/);
    expect(MCP_SERVER_ID_PATTERN.test("local_echo")).toBe(true);
    expect(MCP_SERVER_ID_PATTERN.test("a__b")).toBe(false);
  });

  it("validates MatrixCrewRoleSchema", () => {
    for (const role of MATRIX_CREW_ROLES) {
      expect(MatrixCrewRoleSchema.parse(role)).toBe(role);
    }
    expect(() => MatrixCrewRoleSchema.parse("morpheus")).toThrow();
    expect(() => MatrixCrewRoleSchema.parse("neo")).toThrow();
  });
});

describe("config schemas", () => {
  it("validates ProviderType, ModelConfig, and 1-to-many ProviderProfile", () => {
    expect(ProviderTypeSchema.parse("openai-compat")).toBe("openai-compat");
    expect(ProviderTypeSchema.parse("anthropic")).toBe("anthropic");
    expect(() => ProviderTypeSchema.parse("ollama")).toThrow();

    const model = roundTrip(ModelConfigSchema, {
      id: "deepseek-reasoner",
      label: "DeepSeek R1",
      contextWindow: 128000,
    });
    expect(model.contextWindow).toBe(128000);

    const profile = roundTrip(ProviderProfileSchema, {
      id: "deepseek",
      name: "DeepSeek",
      type: "openai-compat",
      baseUrl: "https://api.deepseek.com/v1",
      apiKeySecret: "DEEPSEEK_API_KEY",
      models: [
        { id: "deepseek-chat", label: "DeepSeek V3", contextWindow: 128000 },
        { id: "deepseek-reasoner", contextWindow: 128000 },
      ],
    });
    expect(profile.models).toHaveLength(2);
    expect(profile.apiKeySecret).toBe("DEEPSEEK_API_KEY");
  });

  it("validates MCPServerConfig discriminated union for stdio and http", () => {
    const stdio = roundTrip(MCPServerConfigSchema, {
      id: "git",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-git"],
      env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
    });
    expect(stdio.transport).toBe("stdio");
    expect(stdio.enabled).toBe(true);

    const http = roundTrip(MCPServerConfigSchema, {
      id: "remote-docs",
      transport: "http",
      url: "https://mcp.example.com/stream",
      headers: { Authorization: "Bearer ${MCP_TOKEN}" },
      enabled: false,
    });
    expect(http.transport).toBe("http");
    expect(http.enabled).toBe(false);

    expect(() =>
      MCPServerConfigSchema.parse({
        id: "bad-stdio",
        transport: "stdio",
        url: "https://wrong.example.com",
      }),
    ).toThrow();

    expect(() =>
      MCPServerConfigSchema.parse({
        id: "bad-http",
        transport: "http",
        url: "not-a-url",
      }),
    ).toThrow();
  });

  it("populates NavisConfig defaults and validates full config", () => {
    expect(NavisConfigSchema.parse({})).toEqual(DEFAULT_NAVIS_CONFIG);

    const full = roundTrip(NavisConfigSchema, {
      providers: [
        {
          id: "anthropic",
          name: "Anthropic",
          type: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKeySecret: "ANTHROPIC_API_KEY",
          models: [{ id: "claude-sonnet-4-5", contextWindow: 200000 }],
        },
      ],
      defaultProviderId: "anthropic",
      defaultModelId: "claude-sonnet-4-5",
      mcpServers: [
        {
          id: "fs",
          transport: "stdio",
          command: "mcp-fs",
          enabled: true,
        },
      ],
      skillPaths: ["/Users/demo/.navis/skills"],
      disabledSkills: ["old-skill"],
      defaultAutoApprove: false,
    });
    expect(full.defaultProviderId).toBe("anthropic");
    expect(full.defaultAutoApprove).toBe(false);
    expect(full.disabledSkills).toEqual(["old-skill"]);
  });

  it("validates SecretStatus and DaemonInfo", () => {
    const secret = roundTrip(SecretStatusSchema, {
      key: "DEEPSEEK_API_KEY",
      configured: true,
      last4: "9f2a",
    });
    expect(secret).toEqual({
      key: "DEEPSEEK_API_KEY",
      configured: true,
      last4: "9f2a",
    });

    const daemon = roundTrip(DaemonInfoSchema, {
      pid: 4242,
      port: 4721,
      token: "secret-bearer-token",
      startedAt: "2026-12-29T03:07:31.000Z",
      version: NAVIS_VERSION,
    });
    expect(daemon.port).toBe(DEFAULT_DAEMON_PORT);
    expect(daemon.host).toBeUndefined();

    const daemonIpv6 = roundTrip(DaemonInfoSchema, {
      pid: 4242,
      host: "::1",
      port: 4721,
      token: "secret-bearer-token",
      startedAt: "2026-12-29T03:07:31.000Z",
      version: NAVIS_VERSION,
    });
    expect(daemonIpv6.host).toBe("::1");

    expect(() =>
      DaemonInfoSchema.parse({
        pid: 4242,
        host: "",
        port: 4721,
        token: "secret-bearer-token",
        startedAt: "2026-12-29T03:07:31.000Z",
        version: NAVIS_VERSION,
      }),
    ).toThrow();
  });

  it("enforces http/https URL schemes and safe MCP server id charset", () => {
    // Provider baseUrl accepts http/https including IPv6 loopback
    expect(() =>
      ProviderProfileSchema.parse({
        id: "local",
        name: "Local",
        type: "openai-compat",
        baseUrl: "http://[::1]:11434/v1",
        apiKeySecret: "LOCAL_KEY",
        models: [{ id: "llama3", contextWindow: 32768 }],
      }),
    ).not.toThrow();

    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ftp://example.com/v1",
      "not-a-url",
      "https://api.example.com/v1\nX-Injected: 1",
    ]) {
      expect(() =>
        ProviderProfileSchema.parse({
          id: "bad",
          name: "Bad",
          type: "openai-compat",
          baseUrl: badUrl,
          apiKeySecret: "KEY",
          models: [],
        }),
      ).toThrow();

      expect(() =>
        MCPServerConfigSchema.parse({
          id: "bad_http",
          transport: "http",
          url: badUrl,
          enabled: true,
        }),
      ).toThrow();

      expect(() =>
        PatchMCPServerRequestSchema.parse({
          url: badUrl,
        }),
      ).toThrow();
    }

    // MCP server id charset (allows single _ and -, forbids consecutive __)
    for (const validId of [
      "a",
      "git",
      "local_echo",
      "a_b_c",
      "remote-docs-1",
      "A9_b-0",
      "a".repeat(64),
    ]) {
      expect(() =>
        MCPServerConfigSchema.parse({
          id: validId,
          transport: "stdio",
          command: "echo",
          enabled: true,
        }),
      ).not.toThrow();
    }

    for (const invalidId of [
      "",
      "-leading-dash",
      "_leading_underscore",
      "a__b",
      "server__1",
      "foo___bar",
      "a__",
      "has space",
      "bad/slash",
      "../escape",
      "a.b",
      "a".repeat(65),
    ]) {
      expect(() =>
        MCPServerConfigSchema.parse({
          id: invalidId,
          transport: "stdio",
          command: "echo",
          enabled: true,
        }),
      ).toThrow();
    }
  });

  it("enforces unified SECRET_KEY_PATTERN on ProviderProfileSchema.apiKeySecret", () => {
    for (const validKey of [
      "DEEPSEEK_API_KEY",
      "_PRIVATE_KEY",
      "A",
      "provider.key-1_2",
      `K${"a".repeat(127)}`,
    ]) {
      expect(SecretKeySchema.parse(validKey)).toBe(validKey);
      expect(() =>
        ProviderProfileSchema.parse({
          id: "test",
          name: "Test",
          type: "openai-compat",
          baseUrl: "https://api.example.com/v1",
          apiKeySecret: validKey,
          models: [],
        }),
      ).not.toThrow();
    }

    for (const invalidKey of [
      "",
      "1LEADING_DIGIT",
      "-LEADING_DASH",
      ".LEADING_DOT",
      "HAS SPACE",
      "BAD/SLASH",
      "BAD$CHAR",
      "KEY:COLON",
      "a".repeat(129),
    ]) {
      expect(() => SecretKeySchema.parse(invalidKey)).toThrow();
      expect(() =>
        ProviderProfileSchema.parse({
          id: "test",
          name: "Test",
          type: "openai-compat",
          baseUrl: "https://api.example.com/v1",
          apiKeySecret: invalidKey,
          models: [],
        }),
      ).toThrow();
    }
  });
});

describe("event schemas", () => {
  it("validates core enums and session metadata structures", () => {
    expect(ToolSourceSchema.options).toEqual(["builtin", "skill", "mcp", "crew"]);
    expect(RiskTierSchema.options).toEqual(["read", "write", "exec", "external"]);
    expect(ApprovalDecisionSchema.options).toEqual([
      "allow_once",
      "allow_session",
      "deny",
    ]);
    expect(SESSION_STATUSES).toEqual([
      "idle",
      "running",
      "awaiting_approval",
      "compacting",
    ]);
    expect(SessionStatusSchema.options).toEqual([
      "idle",
      "running",
      "awaiting_approval",
      "compacting",
    ]);
    expect(SessionStatusSchema.parse("compacting")).toBe("compacting");

    const usage = roundTrip(TokenUsageSchema, {
      promptTokens: 1200,
      completionTokens: 350,
      totalTokens: 1550,
      reasoningTokens: 120,
    });
    expect(usage.totalTokens).toBe(1550);

    const ctx = roundTrip(ContextUsageSchema, {
      usedTokens: 25600,
      contextWindow: 128000,
      ratio: 0.2,
    });
    expect(ctx.ratio).toBe(0.2);

    const call = roundTrip(ToolCallRecordSchema, {
      callId: "call_1",
      toolName: "read_file",
      args: { path: "package.json" },
    });
    expect(call.toolName).toBe("read_file");

    const pending = roundTrip(PendingApprovalSchema, {
      approvalId: "apr_1",
      callId: "call_2",
      toolName: "run_shell",
      args: { command: "pnpm test" },
      source: "builtin",
      riskTier: "exec",
      nonBypassable: true,
      reason: "boundary_escape",
      preview: "$ pnpm test",
      sessionGrantLabel: "pnpm",
      childSessionId: "sess_child_1",
      crewMember: "mouse",
      requestedAt: "2026-12-29T03:08:00.000Z",
    });
    expect(pending.nonBypassable).toBe(true);
    expect(pending.crewMember).toBe("mouse");

    const meta = roundTrip(SessionMetaSchema, {
      id: "sess_1",
      title: "Inspect repo",
      workspacePath: "/Users/demo/project",
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
      createdAt: "2026-12-29T03:07:31.000Z",
      updatedAt: "2026-12-29T03:07:35.000Z",
    });
    expect(meta.id).toBe("sess_1");
  });

  it("round-trips all 17 durable SessionEvent types from Spec 6.1", () => {
    const ts = "2026-12-29T03:10:00.000Z";
    const events: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "session.created",
        payload: {
          title: "Initial Session",
          workspacePath: "/Users/demo/repo",
          providerId: "deepseek",
          model: "deepseek-chat",
          autoApprove: false,
        },
      },
      {
        seq: 2,
        ts,
        type: "session.model_changed",
        payload: {
          providerId: "anthropic",
          model: "claude-sonnet-4-5",
          previousProviderId: "deepseek",
          previousModel: "deepseek-chat",
        },
      },
      {
        seq: 3,
        ts,
        type: "turn.start",
        payload: { turnId: "turn_1" },
      },
      {
        seq: 4,
        ts,
        type: "user.message",
        payload: { text: "Scan the repository", source: "user" },
      },
      {
        seq: 5,
        ts,
        type: "assistant.message",
        payload: {
          text: "I will inspect the files.",
          thinking: "Let's check package.json first.",
          thinkingProvider: "anthropic",
          toolCalls: [
            {
              callId: "call_1",
              toolName: "run_shell",
              args: { command: "pnpm test" },
            },
          ],
          usage: {
            promptTokens: 500,
            completionTokens: 80,
            totalTokens: 580,
          },
          providerId: "anthropic",
          model: "claude-sonnet-4-5",
        },
      },
      {
        seq: 6,
        ts,
        type: "tool.call",
        payload: {
          callId: "call_1",
          toolName: "run_shell",
          args: { command: "pnpm test" },
          source: "builtin",
          riskTier: "exec",
        },
      },
      {
        seq: 7,
        ts,
        type: "tool.approval_requested",
        payload: {
          approvalId: "apr_1",
          callId: "call_1",
          toolName: "run_shell",
          args: { command: "pnpm test" },
          riskTier: "exec",
          nonBypassable: false,
          childSessionId: "sess_child_1",
          crewMember: "trinity",
        },
      },
      {
        seq: 8,
        ts,
        type: "tool.approval_resolved",
        payload: {
          approvalId: "apr_1",
          decision: "allow_session",
          note: "safe test command",
        },
      },
      {
        seq: 9,
        ts,
        type: "tool.result",
        payload: {
          callId: "call_1",
          toolName: "run_shell",
          ok: true,
          output: "All tests passed",
          truncated: false,
          durationMs: 1240,
        },
      },
      {
        seq: 10,
        ts,
        type: "skill.loaded",
        payload: {
          name: "repo-audit",
          path: "/Users/demo/.navis/skills/repo-audit/SKILL.md",
          content: "# Repo Audit\nCheck dependencies.",
        },
      },
      {
        seq: 11,
        ts,
        type: "subagent.spawned",
        payload: {
          callId: "call_2",
          childSessionId: "sess_child_1",
          crewMember: "smith",
          prompt: "Find all API routes",
        },
      },
      {
        seq: 12,
        ts,
        type: "subagent.progress",
        payload: {
          callId: "call_2",
          childSessionId: "sess_child_1",
          crewMember: "smith",
          statusText: "Searching packages/daemon...",
          step: 2,
        },
      },
      {
        seq: 13,
        ts,
        type: "subagent.completed",
        payload: {
          callId: "call_2",
          childSessionId: "sess_child_1",
          crewMember: "smith",
          ok: true,
          summary: "Found 18 routes",
          usage: {
            promptTokens: 300,
            completionTokens: 90,
            totalTokens: 390,
          },
          durationMs: 2100,
        },
      },
      {
        seq: 14,
        ts,
        type: "context.compacted",
        payload: {
          summary: "## Handoff\nScanned repo successfully.",
          compactedThroughSeq: 13,
          tokensBefore: 105000,
          tokensAfter: 12000,
        },
      },
      {
        seq: 15,
        ts,
        type: "turn.end",
        payload: {
          turnId: "turn_1",
          steps: 3,
          usage: {
            promptTokens: 800,
            completionTokens: 170,
            totalTokens: 970,
          },
          contextUsage: {
            usedTokens: 12000,
            contextWindow: 200000,
            ratio: 0.06,
          },
          finishReason: "stop",
        },
      },
      {
        seq: 16,
        ts,
        type: "turn.error",
        payload: {
          turnId: "turn_2",
          message: "Provider returned 503",
          code: "PROVIDER_UNAVAILABLE",
        },
      },
      {
        seq: 17,
        ts,
        type: "turn.cancelled",
        payload: {
          turnId: "turn_3",
          reason: "user_cancelled",
        },
      },
    ];

    expect(SESSION_EVENT_TYPES).toHaveLength(17);
    expect(new Set(events.map((e) => e.type))).toEqual(
      new Set(SESSION_EVENT_TYPES),
    );

    for (const event of events) {
      const parsed = roundTrip(DurableSessionEventSchema, event);
      expect(parsed).toEqual(event);
      // Verify assignability to generic SessionEvent<T, P>
      const generic: SessionEvent = parsed;
      expect(generic.seq).toBe(event.seq);
    }

    expect(() =>
      DurableSessionEventSchema.parse({
        seq: 99,
        ts,
        type: "unknown.event",
        payload: {},
      }),
    ).toThrow();
  });
});

describe("protocol schemas", () => {
  it("round-trips all 7 SSEEvent variants", () => {
    const frames: SSEEvent[] = [
      { type: "thinking.delta", turnId: "turn_1", delta: "Considering..." },
      { type: "text.delta", turnId: "turn_1", delta: "Hello" },
      {
        type: "tool.call.delta",
        turnId: "turn_1",
        callId: "call_1",
        toolName: "read_file",
        argsDelta: '{"path":"README.md"}',
      },
      {
        type: "approval.required",
        approval: {
          approvalId: "apr_1",
          callId: "call_1",
          toolName: "write_file",
          args: { path: "a.txt", content: "hi" },
          riskTier: "write",
          nonBypassable: false,
        },
      },
      { type: "session.status", status: "awaiting_approval" },
      { type: "session.status", status: "compacting" },
      {
        type: "context.usage",
        usage: { usedTokens: 4000, contextWindow: 128000, ratio: 0.03125 },
      },
      {
        type: "session.event",
        event: {
          seq: 1,
          ts: "2026-12-29T03:10:00.000Z",
          type: "user.message",
          payload: { text: "hi", source: "user" },
        },
      },
    ];

    for (const frame of frames) {
      expect(roundTrip(SSEEventSchema, frame)).toEqual(frame);
    }
  });

  it("round-trips REST DTOs and enforces invariants", () => {
    const health = roundTrip(HealthResponseSchema, {
      ok: true,
      version: NAVIS_VERSION,
      pid: 12345,
      port: DEFAULT_DAEMON_PORT,
      activeSessions: 2,
      mcpSummary: { total: 2, connected: 1, errored: 1 },
    });
    expect(health.mcpSummary.connected).toBe(1);

    const createReq = roundTrip(CreateSessionRequestSchema, {
      workspacePath: "/Users/demo/app",
      title: "Fix bug",
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
    });
    expect(createReq.workspacePath).toBe("/Users/demo/app");

    const patchReq = roundTrip(PatchSessionRequestSchema, {
      title: "Renamed",
      model: "deepseek-reasoner",
      autoApprove: true,
    });
    expect(patchReq.autoApprove).toBe(true);

    // workspacePath is immutable and must be rejected by strict PatchSessionRequestSchema
    expect(() =>
      PatchSessionRequestSchema.parse({
        workspacePath: "/Users/demo/other",
      }),
    ).toThrow();

    const summary = roundTrip(SessionSummarySchema, {
      id: "sess_1",
      title: "Fix bug",
      workspacePath: "/Users/demo/app",
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
      createdAt: "2026-12-29T03:00:00.000Z",
      updatedAt: "2026-12-29T03:05:00.000Z",
      status: "idle",
      contextUsage: { usedTokens: 1000, contextWindow: 128000, ratio: 0.0078 },
    });
    expect(summary.status).toBe("idle");

    const detail = roundTrip(SessionDetailResponseSchema, {
      meta: {
        id: "sess_1",
        title: "Fix bug",
        workspacePath: "/Users/demo/app",
        providerId: "deepseek",
        model: "deepseek-chat",
        autoApprove: false,
        createdAt: "2026-12-29T03:00:00.000Z",
        updatedAt: "2026-12-29T03:05:00.000Z",
      },
      status: "idle",
      pendingApprovals: [],
      contextUsage: { usedTokens: 1000, contextWindow: 128000, ratio: 0.0078 },
      events: [],
    });
    expect(detail.meta.id).toBe("sess_1");

    const postMsgDefault = PostMessageRequestSchema.parse({ text: "Hello" });
    expect(postMsgDefault.mode).toBe("followup");
    const postMsgSteer = roundTrip(PostMessageRequestSchema, {
      text: "Check tests too",
      mode: "steer",
    });
    expect(postMsgSteer.mode).toBe("steer");

    expect(
      roundTrip(PostMessageResponseSchema, {
        accepted: true,
        mode: "followup",
        turnId: "turn_1",
      }).accepted,
    ).toBe(true);

    expect(
      roundTrip(CompactSessionResponseSchema, {
        compacted: true,
        contextUsage: { usedTokens: 2000, contextWindow: 128000, ratio: 0.015 },
      }).compacted,
    ).toBe(true);

    const resolveApproval = roundTrip(ResolveApprovalRequestSchema, {
      decision: "deny",
      note: "Use read-only command instead",
    });
    expect(resolveApproval.decision).toBe("deny");

    const skillSummary = roundTrip(SkillSummarySchema, {
      name: "repo-audit",
      description: "Audit repository layout",
      path: "/Users/demo/.navis/skills/repo-audit/SKILL.md",
      enabled: true,
      scope: "global",
    });
    expect(skillSummary.enabled).toBe(true);

    const skillDetail = roundTrip(SkillDetailSchema, {
      ...skillSummary,
      content: "---\nname: repo-audit\n---\n# Body",
    });
    expect(skillDetail.content).toContain("# Body");

    expect(PatchSkillRequestSchema.parse({ enabled: false }).enabled).toBe(
      false,
    );

    const mcpStatus = roundTrip(MCPServerStatusSchema, {
      config: {
        id: "git",
        transport: "stdio",
        command: "mcp-git",
        enabled: true,
      },
      status: "connected",
      tools: [
        {
          name: "status",
          registeredName: "mcp__git__status",
          description: "Show git status",
        },
      ],
    });
    expect(mcpStatus.tools[0]?.registeredName).toBe("mcp__git__status");

    expect(
      PatchMCPServerRequestSchema.parse({
        transport: "http",
        url: "https://mcp.example.com/v2",
        headers: { Authorization: "Bearer ${TOKEN}" },
        enabled: false,
      }),
    ).toEqual({
      transport: "http",
      url: "https://mcp.example.com/v2",
      headers: { Authorization: "Bearer ${TOKEN}" },
      enabled: false,
    });

    const configResp = roundTrip(ConfigResponseSchema, {
      config: DEFAULT_NAVIS_CONFIG,
      secrets: [{ key: "DEEPSEEK_API_KEY", configured: true, last4: "1234" }],
    });
    expect(configResp.secrets).toHaveLength(1);

    const patchConfig = roundTrip(PatchConfigRequestSchema, {
      defaultProviderId: "deepseek",
      defaultModelId: "deepseek-chat",
      defaultAutoApprove: true,
    });
    expect(patchConfig.defaultAutoApprove).toBe(true);

    const clearDefaults = roundTrip(PatchConfigRequestSchema, {
      defaultProviderId: null,
      defaultModelId: null,
    });
    expect(clearDefaults.defaultProviderId).toBeNull();
    expect(clearDefaults.defaultModelId).toBeNull();

    expect(PutSecretRequestSchema.parse({ value: "sk-1234" }).value).toBe(
      "sk-1234",
    );
    expect(OkResponseSchema.parse({ ok: true }).ok).toBe(true);

    const apiError = roundTrip(ApiErrorResponseSchema, {
      error: {
        code: "SESSION_BUSY",
        message: "Cannot submit followup while session is awaiting approval",
        details: { status: "awaiting_approval" },
      },
    });
    expect(apiError.error.code).toBe("SESSION_BUSY");
  });

  it("rejects invalid boundary inputs across schemas", () => {
    expect(() =>
      ContextUsageSchema.parse({
        usedTokens: 10,
        contextWindow: 0,
        ratio: 0,
      }),
    ).toThrow();
    expect(() =>
      DaemonInfoSchema.parse({
        pid: 100,
        port: 70000,
        token: "tok",
        startedAt: "2026-12-29T03:00:00.000Z",
        version: NAVIS_VERSION,
      }),
    ).toThrow();
    expect(() => PostMessageRequestSchema.parse({ text: "" })).toThrow();
    expect(() =>
      DurableSessionEventSchema.parse({
        seq: 0,
        ts: "2026-12-29T03:00:00.000Z",
        type: "turn.start",
        payload: { turnId: "t1" },
      }),
    ).toThrow();
    expect(() =>
      SSEEventSchema.parse({ type: "unknown.frame", data: {} }),
    ).toThrow();
    expect(() =>
      MCPServerStatusSchema.parse({
        config: {
          id: "broken",
          transport: "http",
          url: "https://mcp.example.com",
          enabled: true,
        },
        status: "error",
        error: "Connection refused",
        tools: [],
      }),
    ).not.toThrow();
  });

  it("trims & validates unique provider/model/MCP IDs, enforces .strict() on patch/create DTOs, rejects blank skillPaths and CR/LF/NUL in secrets/headers/env (C-P1-6)", () => {
    // 1. Trims ProviderProfileSchema.id and ModelConfigSchema.id, rejects empty/whitespace-only
    const trimmedProvider = ProviderProfileSchema.parse({
      id: "  deepseek  ",
      name: "  DeepSeek  ",
      type: "openai-compat",
      baseUrl: "https://api.deepseek.com/v1",
      apiKeySecret: "DEEPSEEK_API_KEY",
      models: [{ id: "  deepseek-chat  ", contextWindow: 128000 }],
    });
    expect(trimmedProvider.id).toBe("deepseek");
    expect(trimmedProvider.name).toBe("DeepSeek");
    expect(trimmedProvider.models[0]?.id).toBe("deepseek-chat");

    expect(() =>
      ModelConfigSchema.parse({ id: "   ", contextWindow: 128000 }),
    ).toThrow();
    expect(() =>
      ProviderProfileSchema.parse({
        id: "   ",
        name: "DeepSeek",
        type: "openai-compat",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeySecret: "DEEPSEEK_API_KEY",
        models: [],
      }),
    ).toThrow();

    // 2. Duplicate model IDs inside a provider (including after trimming) rejected
    expect(() =>
      ProviderProfileSchema.parse({
        id: "deepseek",
        name: "DeepSeek",
        type: "openai-compat",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeySecret: "DEEPSEEK_API_KEY",
        models: [
          { id: "deepseek-chat", contextWindow: 64000 },
          { id: " deepseek-chat ", contextWindow: 128000 },
        ],
      }),
    ).toThrow(/Duplicate model id/);

    // 3. Duplicate provider IDs rejected in both NavisConfigSchema and PatchConfigRequestSchema
    const dupProviders = [
      {
        id: "openai",
        name: "OpenAI 1",
        type: "openai-compat" as const,
        baseUrl: "https://api.openai.com/v1",
        apiKeySecret: "OPENAI_API_KEY",
        models: [],
      },
      {
        id: " openai ",
        name: "OpenAI 2",
        type: "openai-compat" as const,
        baseUrl: "https://api.openai.com/v1",
        apiKeySecret: "OPENAI_API_KEY",
        models: [],
      },
    ];
    expect(() =>
      NavisConfigSchema.parse({ providers: dupProviders }),
    ).toThrow(/Duplicate provider id/);
    expect(() =>
      PatchConfigRequestSchema.parse({ providers: dupProviders }),
    ).toThrow(/Duplicate provider id/);

    // Duplicate MCP server IDs rejected in NavisConfigSchema
    expect(() =>
      NavisConfigSchema.parse({
        mcpServers: [
          { id: "dup_srv", transport: "stdio", command: "echo", enabled: true },
          { id: "dup_srv", transport: "stdio", command: "echo", enabled: false },
        ],
      }),
    ).toThrow(/Duplicate MCP server id/);

    // 4. .strict() rejects extra unknown keys on CreateSessionRequestSchema, PatchConfigRequestSchema, PatchMCPServerRequestSchema
    expect(() =>
      CreateSessionRequestSchema.parse({
        workspacePath: "/tmp/ws",
        extraField: "nope",
      }),
    ).toThrow();
    expect(() =>
      PatchConfigRequestSchema.parse({
        defaultAutoApprove: true,
        unknownKey: 123,
      }),
    ).toThrow();
    expect(() =>
      PatchMCPServerRequestSchema.parse({
        enabled: true,
        id: "cannot-rename",
      }),
    ).toThrow();

    // 5. Rejects empty / whitespace-only entries in skillPaths (and trims valid entries)
    expect(
      NavisConfigSchema.parse({ skillPaths: ["  /tmp/skills  "] }).skillPaths,
    ).toEqual(["/tmp/skills"]);
    expect(() =>
      NavisConfigSchema.parse({ skillPaths: [""] }),
    ).toThrow();
    expect(() =>
      NavisConfigSchema.parse({ skillPaths: ["   \t  "] }),
    ).toThrow();
    expect(() =>
      PatchConfigRequestSchema.parse({ skillPaths: ["/valid", "   "] }),
    ).toThrow();

    // 6. Rejects \r, \n, \0 in PutSecretRequestSchema.value and MCP headers / env values
    for (const badVal of ["abc\ndef", "abc\rdef", "abc\r\ndef", "abc\0def"]) {
      expect(() =>
        PutSecretRequestSchema.parse({ value: badVal }),
      ).toThrow();
      expect(() =>
        MCPServerConfigSchema.parse({
          id: "http_srv",
          transport: "http",
          url: "https://mcp.example.com",
          headers: { Authorization: badVal },
          enabled: true,
        }),
      ).toThrow();
      expect(() =>
        MCPServerConfigSchema.parse({
          id: "stdio_srv",
          transport: "stdio",
          command: "echo",
          env: { MY_VAR: badVal },
          enabled: true,
        }),
      ).toThrow();
      expect(() =>
        PatchMCPServerRequestSchema.parse({
          headers: { "X-Test": badVal },
        }),
      ).toThrow();
      expect(() =>
        PatchMCPServerRequestSchema.parse({
          env: { MY_VAR: badVal },
        }),
      ).toThrow();
    }
  });
});
