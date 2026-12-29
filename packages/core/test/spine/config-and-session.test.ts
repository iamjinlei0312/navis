import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DurableSessionEvent } from "@navis/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../../src/config/index.js";
import { NavisError } from "../../src/errors.js";
import {
  SessionStore,
  deriveModelMessages,
  normalizeToolCallId,
} from "../../src/session/index.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("ConfigStore", () => {
  let tmpHome: string;
  let store: ConfigStore;

  beforeEach(async () => {
    tmpHome = await makeTempDir("navis-config-test-");
    store = new ConfigStore(tmpHome);
    await store.load();
  });

  afterEach(async () => {
    delete process.env.NAVIS_TEST_ENV_SECRET;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("loads DEFAULT_NAVIS_CONFIG when files do not exist", () => {
    const resp = store.getConfigResponse();
    expect(resp.config.providers).toEqual([]);
    expect(resp.config.mcpServers).toEqual([]);
    expect(resp.config.defaultAutoApprove).toBe(false);
    expect(resp.secrets).toEqual([]);
  });

  it("stores secrets with 0600 permissions, masks in getConfigResponse, and resolves env fallback", async () => {
    process.env.NAVIS_TEST_ENV_SECRET = "env-secret-9999";

    await store.patchConfig({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          type: "openai-compat",
          baseUrl: "https://api.deepseek.com/v1",
          apiKeySecret: "DEEPSEEK_API_KEY",
          models: [{ id: "deepseek-chat", contextWindow: 64000 }],
        },
        {
          id: "envprov",
          name: "EnvProv",
          type: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKeySecret: "NAVIS_TEST_ENV_SECRET",
          models: [{ id: "claude-sonnet", contextWindow: 200000 }],
        },
      ],
      defaultProviderId: "deepseek",
      defaultModelId: "deepseek-chat",
    });

    const putStatus = await store.putSecret(
      "DEEPSEEK_API_KEY",
      "sk-super-secret-abcd",
    );
    expect(putStatus).toEqual({
      key: "DEEPSEEK_API_KEY",
      configured: true,
      last4: "abcd",
    });

    const stat = await fs.stat(store.secretsPath);
    expect(stat.mode & 0o777).toBe(0o600);

    // secrets.json takes priority over env
    process.env.DEEPSEEK_API_KEY = "env-should-not-win";
    expect(store.resolveSecret("DEEPSEEK_API_KEY")).toBe(
      "sk-super-secret-abcd",
    );
    delete process.env.DEEPSEEK_API_KEY;

    // Fallback to process.env when not in secrets.json
    expect(store.resolveSecret("NAVIS_TEST_ENV_SECRET")).toBe(
      "env-secret-9999",
    );

    // Placeholder interpolation
    expect(
      store.resolveSecretPlaceholders(
        "Bearer ${DEEPSEEK_API_KEY} / ${NAVIS_TEST_ENV_SECRET} / ${UNKNOWN_VAR}",
      ),
    ).toBe("Bearer sk-super-secret-abcd / env-secret-9999 / ${UNKNOWN_VAR}");

    // getConfigResponse NEVER leaks plaintext
    const response = store.getConfigResponse();
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("sk-super-secret-abcd");
    expect(serialized).not.toContain("env-secret-9999");

    expect(response.secrets).toEqual([
      { key: "DEEPSEEK_API_KEY", configured: true, last4: "abcd" },
      { key: "NAVIS_TEST_ENV_SECRET", configured: true, last4: "9999" },
    ]);

    // Reload from disk and verify persistence
    const reloaded = new ConfigStore(tmpHome);
    await reloaded.load();
    expect(reloaded.resolveSecret("DEEPSEEK_API_KEY")).toBe(
      "sk-super-secret-abcd",
    );
    expect(reloaded.getConfig().defaultProviderId).toBe("deepseek");

    // Delete secret
    await store.deleteSecret("DEEPSEEK_API_KEY");
    expect(store.resolveSecret("DEEPSEEK_API_KEY")).toBeUndefined();
    const afterDelete = store.getConfigResponse();
    expect(
      afterDelete.secrets.find((s) => s.key === "DEEPSEEK_API_KEY"),
    ).toEqual({ key: "DEEPSEEK_API_KEY", configured: false });
  });

  it("toggles skills and supports MCP server CRUD without clobbering config", async () => {
    await store.setSkillEnabled("repo-audit", false);
    expect(store.getConfig().disabledSkills).toContain("repo-audit");
    await store.setSkillEnabled("repo-audit", true);
    expect(store.getConfig().disabledSkills).not.toContain("repo-audit");

    await store.addMCPServer({
      id: "git",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-git"],
      env: { TOKEN: "${MCP_GIT_TOKEN}" },
      enabled: true,
    });

    const patched = await store.patchMCPServer("git", { enabled: false });
    expect(patched.enabled).toBe(false);
    expect(patched.transport === "stdio" && patched.env?.TOKEN).toBe(
      "${MCP_GIT_TOKEN}",
    );

    await store.deleteMCPServer("git");
    expect(store.getConfig().mcpServers).toEqual([]);
  });

  it("returns undefined on explicit providerId/modelId miss instead of silently falling back (H8)", async () => {
    await store.patchConfig({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          type: "openai-compat",
          baseUrl: "https://api.deepseek.com/v1",
          apiKeySecret: "DEEPSEEK_API_KEY",
          models: [
            { id: "deepseek-chat", contextWindow: 64000 },
            { id: "deepseek-reasoner", contextWindow: 64000 },
          ],
        },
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
    });

    // Omitted IDs fall back to defaultProviderId / defaultModelId
    expect(store.findProvider()?.id).toBe("anthropic");
    expect(store.findProvider("")?.id).toBe("anthropic");
    const defaultModel = store.findModel();
    expect(defaultModel.provider?.id).toBe("anthropic");
    expect(defaultModel.model?.id).toBe("claude-sonnet-4-5");
    expect(defaultModel.contextWindow).toBe(200000);

    // Explicit match works
    expect(store.findProvider("deepseek")?.id).toBe("deepseek");
    const explicitMatch = store.findModel("deepseek", "deepseek-reasoner");
    expect(explicitMatch.provider?.id).toBe("deepseek");
    expect(explicitMatch.model?.id).toBe("deepseek-reasoner");
    expect(explicitMatch.contextWindow).toBe(64000);

    // Explicit miss MUST NOT silently fall back to default or providers[0]
    expect(store.findProvider("deleted-provider")).toBeUndefined();
    const missingProvider = store.findModel("deleted-provider", "deepseek-chat");
    expect(missingProvider.provider).toBeUndefined();
    expect(missingProvider.model).toBeUndefined();

    // Explicit model miss MUST NOT silently fall back to provider.models[0]
    const missingModel = store.findModel("deepseek", "nonexistent-model");
    expect(missingModel.provider?.id).toBe("deepseek");
    expect(missingModel.model).toBeUndefined();
  });

  it("quarantines non-object secrets.json to a 0600 backup and recovers safely without wiping original (C-P0-4)", async () => {
    await fs.writeFile(store.secretsPath, '["not","an","object"]\n', "utf8");
    const reload = new ConfigStore(tmpHome);
    await expect(reload.load()).resolves.toBeUndefined();

    const warnings = reload.getWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("SECRETS_CORRUPT_QUARANTINED");
    expect(warnings[0]?.backupPath).toContain("secrets.json.corrupt.");

    // Quarantined backup preserves original corrupt content with 0600 permissions
    const backupPath = warnings[0]!.backupPath;
    expect(await fs.readFile(backupPath, "utf8")).toBe(
      '["not","an","object"]\n',
    );
    const backupStat = await fs.stat(backupPath);
    expect(backupStat.mode & 0o777).toBe(0o600);
    expect(reload.getSecretKeys()).toEqual([]);
  });

  it("hardens secrets map against prototype keys, tightens 0600/0700 perms, masks secrets < 8 chars, and exposes getSecretKeys", async () => {
    const freshHome = path.join(tmpHome, "nested-home");
    await fs.mkdir(freshHome, { recursive: true, mode: 0o755 });
    const looseSecretsPath = path.join(freshHome, "secrets.json");
    await fs.writeFile(
      looseSecretsPath,
      JSON.stringify({ EXISTING_KEY: "super-long-secret-9876" }) + "\n",
      { encoding: "utf8", mode: 0o644 },
    );
    await fs.chmod(looseSecretsPath, 0o644);

    const hardened = new ConfigStore(freshHome);
    await hardened.load();

    // Pre-existing secrets.json with loose 0644 mode must be tightened to 0600 on load
    const tightStat = await fs.stat(looseSecretsPath);
    expect(tightStat.mode & 0o777).toBe(0o600);

    // Newly created $NAVIS_HOME directory uses 0700 mode
    const brandNewHome = path.join(tmpHome, "brand-new-home");
    const brandNewStore = new ConfigStore(brandNewHome);
    await brandNewStore.load();
    const dirStat = await fs.stat(brandNewHome);
    expect(dirStat.mode & 0o777).toBe(0o700);

    // Prototype chain keys must NEVER resolve or trigger delete writes
    expect(hardened.resolveSecret("toString")).toBeUndefined();
    expect(hardened.resolveSecret("constructor")).toBeUndefined();
    expect(hardened.resolveSecret("valueOf")).toBeUndefined();
    await hardened.deleteSecret("toString");
    expect(hardened.getSecretKeys()).toEqual(["EXISTING_KEY"]);

    // Rejects >128 char secret keys per shared SECRET_KEY_PATTERN
    await expect(
      hardened.putSecret("A".repeat(129), "valid-secret-value"),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_SECRET_KEY" });

    // Secrets shorter than 8 chars omit last4; >= 8 chars include last4
    const short5 = await hardened.putSecret("SHORT_5", "12345");
    expect(short5).toEqual({ key: "SHORT_5", configured: true });
    expect(short5.last4).toBeUndefined();

    const short7 = await hardened.putSecret("SHORT_7", "1234567");
    expect(short7).toEqual({ key: "SHORT_7", configured: true });
    expect(short7.last4).toBeUndefined();

    const exact8 = await hardened.putSecret("EXACT_8", "12345678");
    expect(exact8).toEqual({ key: "EXACT_8", configured: true, last4: "5678" });

    // getSecretKeys exposes key names ONLY, never values
    expect(hardened.getSecretKeys().sort()).toEqual([
      "EXACT_8",
      "EXISTING_KEY",
      "SHORT_5",
      "SHORT_7",
    ]);
  });
});

describe("SessionStore & deriveModelMessages", () => {
  let tmpHome: string;
  let workspace: string;
  let store: SessionStore;

  beforeEach(async () => {
    tmpHome = await makeTempDir("navis-session-test-");
    workspace = await makeTempDir("navis-ws-test-");
    store = new SessionStore(tmpHome);
  });

  afterEach(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it("writes monotonic JSONL events under concurrent appends, rejects duplicate explicit IDs, and enforces immutable workspacePath", async () => {
    const { meta, createdEvent } = await store.createSession({
      id: "ses_fixed_1",
      workspacePath: workspace,
      title: "Alpha",
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
    });
    expect(createdEvent.seq).toBe(1);

    // Duplicate explicit ID must fail with 409 instead of overwriting
    await expect(
      store.createSession({
        id: "ses_fixed_1",
        workspacePath: workspace,
        title: "Overwrite Attempt",
        providerId: "deepseek",
        model: "deepseek-chat",
        autoApprove: false,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "SESSION_ALREADY_EXISTS" });

    // Concurrent appends must serialize cleanly into 2..11
    const appended = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.appendEvent(meta.id, "user.message", {
          text: `msg-${i}`,
          source: "user",
        }),
      ),
    );
    expect(appended.map((e) => e.seq)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    const after5 = await store.readEvents(meta.id, 5);
    expect(after5.map((e) => e.seq)).toEqual([6, 7, 8, 9, 10, 11]);

    // Patching workspacePath MUST fail with 400
    await expect(
      store.patchMeta(meta.id, {
        workspacePath: "/tmp/other",
      } as unknown as Parameters<SessionStore["patchMeta"]>[1]),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Switching model logs session.model_changed
    const patched = await store.patchMeta(meta.id, {
      providerId: "anthropic",
      model: "claude-sonnet-4-5",
      autoApprove: true,
    });
    expect(patched.meta.autoApprove).toBe(true);
    expect(patched.modelChangedEvent?.type).toBe("session.model_changed");
    expect(patched.modelChangedEvent?.seq).toBe(12);

    // Create child session; root listing hides children; deleting parent cascades
    const { meta: childMeta } = await store.createSession({
      workspacePath: workspace,
      providerId: "anthropic",
      model: "claude-sonnet-4-5",
      autoApprove: true,
      parentSessionId: meta.id,
      crewMember: "trinity",
    });

    const roots = await store.listSessions({ workspacePath: workspace });
    expect(roots.map((s) => s.id)).toEqual([meta.id]);

    const deleted = await store.deleteSession(meta.id);
    expect(deleted.sort()).toEqual([meta.id, childMeta.id].sort());
    expect(await store.getMeta(meta.id)).toBeNull();
    expect(await store.getMeta(childMeta.id)).toBeNull();
  });

  it("tolerates truncated trailing JSONL lines, repairs cleanly on next append, and isolates corrupt meta.json (H9)", async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    try {
      const { meta: healthy } = await store.createSession({
        workspacePath: workspace,
        title: "Healthy Session",
        providerId: "deepseek",
        model: "deepseek-chat",
        autoApprove: false,
      });
      await store.appendEvent(healthy.id, "user.message", {
        text: "Before crash",
        source: "user",
      });

      // Simulate crash leaving a truncated trailing JSONL line (without newline)
      const logFile = path.join(store.sessionsDir, healthy.id, "session.jsonl");
      await fs.appendFile(logFile, '{"seq":3,"ts":"2026-12-29T00:00', "utf8");

      // Fresh store (empty seqCache) recovers valid events with stderr warning
      const freshStore = new SessionStore(tmpHome);
      const recovered = await freshStore.readEvents(healthy.id);
      expect(recovered.map((e) => e.seq)).toEqual([1, 2]);
      expect(stderrSpy).toHaveBeenCalled();

      // Appending a new event repairs the truncated tail and assigns seq=3 cleanly
      const nextEv = await freshStore.appendEvent(healthy.id, "user.message", {
        text: "After recovery",
        source: "user",
      });
      expect(nextEv.seq).toBe(3);

      stderrSpy.mockClear();
      const reRead = await freshStore.readEvents(healthy.id);
      expect(reRead.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(stderrSpy).not.toHaveBeenCalled();

      // Create a corrupt session directory with invalid meta.json
      const corruptDir = path.join(store.sessionsDir, "ses_corrupt_meta");
      await fs.mkdir(corruptDir, { recursive: true });
      await fs.writeFile(
        path.join(corruptDir, "meta.json"),
        "{not valid json",
        "utf8",
      );

      // listSessions skips corrupt session without breaking healthy ones
      const listed = await freshStore.listSessions();
      expect(listed.map((s) => s.id)).toEqual([healthy.id]);

      // Corrupt session itself remains deletable
      const deletedCorrupt = await freshStore.deleteSession("ses_corrupt_meta");
      expect(deletedCorrupt).toEqual(["ses_corrupt_meta"]);
      await expect(fs.access(corruptDir)).rejects.toThrow();

      // Healthy session remains deletable too
      const deletedHealthy = await freshStore.deleteSession(healthy.id);
      expect(deletedHealthy).toEqual([healthy.id]);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("merges consecutive user messages post-compaction, caps tool IDs at 40 chars, and gates reasoning_content strictly (H14 & #10-12)", () => {
    const messyId =
      "functions.read_file:call/0#very.long.id.exceeding.sixty.four.characters.limit.1234567890";
    const normalized = normalizeToolCallId(messyId);
    expect(normalized).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
    expect(normalizeToolCallId(messyId)).toBe(normalized);

    // 41-64 char alphanumeric IDs must also be capped to <= 40 chars for OpenAI
    const longValidId = "call_1234567890_abcdefghijklmnopqrstuvwxyz_99999";
    expect(longValidId.length).toBeGreaterThan(40);
    const normalizedLong = normalizeToolCallId(longValidId);
    expect(normalizedLong).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
    expect(normalizedLong.length).toBeLessThanOrEqual(40);

    const ts = "2026-12-29T00:00:00.000Z";
    const events: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "session.created",
        payload: {
          workspacePath: "/ws",
          providerId: "deepseek",
          model: "deepseek-reasoner",
          autoApprove: false,
        },
      },
      {
        seq: 2,
        ts,
        type: "user.message",
        payload: { text: "Old compacted question", source: "user" },
      },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "Old compacted answer",
          providerId: "deepseek",
          model: "deepseek-reasoner",
        },
      },
      // Kept tail turn (seq 4..7) occurs BEFORE compaction event (seq 8)
      {
        seq: 4,
        ts,
        type: "user.message",
        payload: { text: "Read package.json", source: "user" },
      },
      {
        seq: 5,
        ts,
        type: "assistant.message",
        payload: {
          text: "Reading file...",
          thinking: "Prior-turn DeepSeek chain of thought",
          thinkingProvider: "openai-compat",
          toolCalls: [
            {
              callId: messyId,
              toolName: "read_file",
              args: { path: "package.json" },
            },
          ],
          providerId: "deepseek",
          model: "deepseek-reasoner",
        },
      },
      {
        seq: 6,
        ts,
        type: "tool.result",
        payload: {
          callId: messyId,
          toolName: "read_file",
          ok: true,
          output: '{"name":"demo"}',
          durationMs: 12,
        },
      },
      {
        seq: 7,
        ts,
        type: "assistant.message",
        payload: {
          text: "It is named demo.",
          thinking: "Anthropic internal thought",
          thinkingProvider: "anthropic",
          providerId: "anthropic",
          model: "claude-sonnet",
        },
      },
      // Compaction event summarizing seq 1..3 while keeping seq 4..7 intact
      {
        seq: 8,
        ts,
        type: "context.compacted",
        payload: {
          summary: "## Goal\nAudit demo repo.",
          compactedThroughSeq: 3,
          tokensBefore: 1000,
          tokensAfter: 120,
        },
      },
      // Active turn (seq 9..11): user + steer + deepseek tool call + tool result
      {
        seq: 9,
        ts,
        type: "user.message",
        payload: { text: "Next step?", source: "user" },
      },
      {
        seq: 10,
        ts,
        type: "user.message",
        payload: { text: "Also inspect tsconfig", source: "steer" },
      },
      {
        seq: 11,
        ts,
        type: "assistant.message",
        payload: {
          text: "Inspecting tsconfig...",
          thinking: "Active-turn DeepSeek reasoning",
          thinkingProvider: "openai-compat",
          toolCalls: [
            {
              callId: "call_active",
              toolName: "read_file",
              args: { path: "tsconfig.json" },
            },
          ],
          providerId: "deepseek",
          model: "deepseek-reasoner",
        },
      },
      {
        seq: 12,
        ts,
        type: "tool.result",
        payload: {
          callId: "call_active",
          toolName: "read_file",
          ok: true,
          output: "{}",
          durationMs: 5,
        },
      },
    ];

    // No consecutive user messages anywhere!
    const forOpenAI = deriveModelMessages(events, "openai-compat");
    for (let i = 1; i < forOpenAI.length; i++) {
      expect(
        !(forOpenAI[i - 1]?.role === "user" && forOpenAI[i]?.role === "user"),
        `found consecutive user messages at index ${i - 1}/${i}`,
      ).toBe(true);
    }

    // Handoff + kept user message merged into messages[0]
    expect(forOpenAI[0]?.role).toBe("user");
    expect(forOpenAI[0]?.content).toContain("## Goal\nAudit demo repo.");
    expect(forOpenAI[0]?.content).toContain("Read package.json");

    // Prior-turn DeepSeek thinking MUST be stripped; active-turn DeepSeek tool-loop thinking MUST be preserved
    const priorAsst = forOpenAI[1];
    expect(priorAsst?.role).toBe("assistant");
    if (priorAsst?.role === "assistant") {
      expect(priorAsst.thinking).toBeUndefined();
      expect(priorAsst.toolCalls?.[0]?.callId).toBe(normalized);
    }
    expect(forOpenAI[2]).toEqual({
      role: "tool",
      toolCallId: normalized,
      toolName: "read_file",
      content: '{"name":"demo"}',
    });

    // Consecutive user + steer merged into a single user turn
    expect(forOpenAI[4]?.role).toBe("user");
    expect(forOpenAI[4]?.content).toContain("Next step?");
    expect(forOpenAI[4]?.content).toContain("Also inspect tsconfig");

    const activeAsst = forOpenAI[5];
    expect(activeAsst?.role).toBe("assistant");
    if (activeAsst?.role === "assistant") {
      expect(activeAsst.thinking).toBe("Active-turn DeepSeek reasoning");
    }

    // Switching from DeepSeek to OpenAI/Gemini MUST strip DeepSeek thinking even in the active turn!
    const afterSwitchToOpenAI: DurableSessionEvent[] = [
      ...events,
      {
        seq: 13,
        ts,
        type: "session.model_changed",
        payload: {
          providerId: "openai",
          model: "gpt-4o",
          previousProviderId: "deepseek",
          previousModel: "deepseek-reasoner",
        },
      },
    ];
    const switchedMsgs = deriveModelMessages(
      afterSwitchToOpenAI,
      "openai-compat",
    );
    const activeAsstAfterSwitch = switchedMsgs[5];
    expect(activeAsstAfterSwitch?.role).toBe("assistant");
    if (activeAsstAfterSwitch?.role === "assistant") {
      expect(activeAsstAfterSwitch.thinking).toBeUndefined();
    }

    // Replaying into Anthropic strips DeepSeek thinking and retains same-provider Anthropic thinking
    const forAnthropic = deriveModelMessages(events, "anthropic", {
      providerId: "anthropic",
      model: "claude-sonnet",
    });
    const antPrior = forAnthropic[1];
    const antMsg = forAnthropic[3];
    if (antPrior?.role === "assistant") {
      expect(antPrior.thinking).toBeUndefined();
    }
    if (antMsg?.role === "assistant") {
      expect(antMsg.thinking).toBe("Anthropic internal thought");
    }
  });

  it("synthesizes interruption tool results for dangling tool calls and throws NavisError on invalid session ID", async () => {
    await expect(store.getMeta("../escape")).rejects.toBeInstanceOf(NavisError);

    const ts = "2026-12-29T00:00:00.000Z";
    const events: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "user.message",
        payload: { text: "Run shell", source: "user" },
      },
      {
        seq: 2,
        ts,
        type: "assistant.message",
        payload: {
          text: "",
          toolCalls: [
            {
              callId: "call_interrupted",
              toolName: "run_shell",
              args: { command: "sleep 30" },
            },
          ],
          providerId: "deepseek",
          model: "deepseek-chat",
        },
      },
      {
        seq: 3,
        ts,
        type: "turn.cancelled",
        payload: { turnId: "t1", reason: "Cancelled by user" },
      },
      {
        seq: 4,
        ts,
        type: "user.message",
        payload: { text: "Try something else", source: "user" },
      },
    ];

    const derived = deriveModelMessages(events, "openai-compat");
    expect(derived.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(derived[2]).toMatchObject({
      role: "tool",
      toolCallId: "call_interrupted",
      isError: true,
    });
  });

  it("serializes readEvents with concurrent appendEvent and deleteSession without cache resurrection", async () => {
    const { meta } = await store.createSession({
      id: "ses_race_1",
      workspacePath: workspace,
      title: "Race Test",
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
    });

    // Interleave concurrent appends and reads
    const ops = [
      store.appendEvent(meta.id, "user.message", { text: "m1", source: "user" }),
      store.readEvents(meta.id),
      store.appendEvent(meta.id, "user.message", { text: "m2", source: "user" }),
      store.readEvents(meta.id),
    ] as const;
    const [e1, r1, e2, r2] = await Promise.all(ops);
    expect(e1.seq).toBe(2);
    expect(r1.map((e) => e.seq)).toEqual([1, 2]);
    expect(e2.seq).toBe(3);
    expect(r2.map((e) => e.seq)).toEqual([1, 2, 3]);

    // Race deleteSession against readEvents; after delete, recreating same ID must start cleanly at seq 1
    const deletePromise = store.deleteSession(meta.id);
    const readAfterDelete = store.readEvents(meta.id);
    await deletePromise;
    await expect(readAfterDelete).rejects.toMatchObject({
      statusCode: 404,
      code: "SESSION_NOT_FOUND",
    });

    const recreated = await store.createSession({
      id: "ses_race_1",
      workspacePath: workspace,
      title: "Recreated",
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
    });
    expect(recreated.createdEvent.seq).toBe(1);
    const nextEv = await store.appendEvent("ses_race_1", "user.message", {
      text: "fresh",
      source: "user",
    });
    expect(nextEv.seq).toBe(2);
  });

  it("isolates normalizeToolCallId hash domain, disambiguates duplicate step IDs, and strips thinking on same-provider model switches or vendor-prefixed models", () => {
    // Raw ID already matching tc_<prefix>_<12hex> must be hashed so it cannot collide with hashed domain
    const fakeHashed = "tc_call_0123456789ab";
    const normalizedFake = normalizeToolCallId(fakeHashed);
    expect(normalizedFake).not.toBe(fakeHashed);
    expect(normalizedFake).toMatch(/^tc_[A-Za-z0-9_-]+_[0-9a-f]{12}$/);
    expect(normalizedFake.length).toBeLessThanOrEqual(40);
    // Normal valid IDs stay passthrough
    expect(normalizeToolCallId("call_regular_1")).toBe("call_regular_1");

    const ts = "2026-12-29T00:00:00.000Z";
    // Duplicate tool call IDs within the same assistant step must preserve both tool results
    const dupEvents: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "session.created",
        payload: {
          workspacePath: "/ws",
          providerId: "openrouter",
          model: "deepseek/deepseek-r1",
          autoApprove: false,
        },
      },
      { seq: 2, ts, type: "user.message", payload: { text: "Inspect files", source: "user" } },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "Running two calls",
          thinking: "DeepSeek R1 active reasoning",
          thinkingProvider: "openai-compat",
          toolCalls: [
            { callId: "dup_id", toolName: "read_file", args: { path: "a.ts" } },
            { callId: "dup_id", toolName: "grep_search", args: { pattern: "foo" } },
          ],
          providerId: "openrouter",
          model: "deepseek/deepseek-r1",
        },
      },
      // Out-of-order completion: grep_search finishes before read_file
      {
        seq: 4,
        ts,
        type: "tool.result",
        payload: {
          callId: "dup_id",
          toolName: "grep_search",
          ok: true,
          output: "match in b.ts",
          durationMs: 3,
        },
      },
      {
        seq: 5,
        ts,
        type: "tool.result",
        payload: {
          callId: "dup_id",
          toolName: "read_file",
          ok: true,
          output: "content of a.ts",
          durationMs: 5,
        },
      },
    ];

    const derivedSameModel = deriveModelMessages(dupEvents, "openai-compat");
    const asst = derivedSameModel[1];
    expect(asst?.role).toBe("assistant");
    if (asst?.role === "assistant") {
      expect(asst.thinking).toBe("DeepSeek R1 active reasoning");
      expect(asst.toolCalls).toHaveLength(2);
      const id0 = asst.toolCalls![0]!.callId;
      const id1 = asst.toolCalls![1]!.callId;
      expect(id0).not.toBe(id1);
      expect(id0.length).toBeLessThanOrEqual(40);
      expect(id1.length).toBeLessThanOrEqual(40);
      // Both sibling tool results are preserved and paired to their matching tool call
      expect(derivedSameModel[2]).toMatchObject({
        role: "tool",
        toolCallId: id1,
        toolName: "grep_search",
        content: "match in b.ts",
      });
      expect(derivedSameModel[3]).toMatchObject({
        role: "tool",
        toolCallId: id0,
        toolName: "read_file",
        content: "content of a.ts",
      });
    }

    // Switching model within the SAME provider profile (openrouter) strips reasoning_content
    const sameProfileModelSwitch: DurableSessionEvent[] = [
      ...dupEvents,
      {
        seq: 6,
        ts,
        type: "session.model_changed",
        payload: {
          providerId: "openrouter",
          model: "deepseek/deepseek-chat",
          previousProviderId: "openrouter",
          previousModel: "deepseek/deepseek-r1",
        },
      },
    ];
    const derivedAfterModelSwitch = deriveModelMessages(
      sameProfileModelSwitch,
      "openai-compat",
    );
    expect(
      derivedAfterModelSwitch[1]?.role === "assistant"
        ? derivedAfterModelSwitch[1].thinking
        : "unexpected",
    ).toBeUndefined();

    // Vendor-prefixed non-reasoning models (openai/gpt-4o, google/gemini-2.5-pro) also strip reasoning_content
    const vendorPrefixedEvents: DurableSessionEvent[] = [
      {
        seq: 1,
        ts,
        type: "session.created",
        payload: {
          workspacePath: "/ws",
          providerId: "openrouter",
          model: "google/gemini-2.5-pro",
          autoApprove: false,
        },
      },
      { seq: 2, ts, type: "user.message", payload: { text: "Check", source: "user" } },
      {
        seq: 3,
        ts,
        type: "assistant.message",
        payload: {
          text: "",
          thinking: "Should be stripped for gemini",
          thinkingProvider: "openai-compat",
          toolCalls: [{ callId: "c1", toolName: "list_dir", args: {} }],
          providerId: "openrouter",
          model: "google/gemini-2.5-pro",
        },
      },
      {
        seq: 4,
        ts,
        type: "tool.result",
        payload: { callId: "c1", toolName: "list_dir", ok: true, output: ".", durationMs: 1 },
      },
    ];
    const derivedVendor = deriveModelMessages(vendorPrefixedEvents, "openai-compat");
    expect(
      derivedVendor[1]?.role === "assistant" ? derivedVendor[1].thinking : "unexpected",
    ).toBeUndefined();
  });

  it("enforces 0700/0600 permissions, writes session.jsonl before meta.json, appends model_changed before meta write, wraps mid-file corrupt JSONL as SESSION_LOG_CORRUPT, and deletes corrupt child sessions (C-P1-2)", async () => {
    // 1. Track rename order during createSession: session.jsonl MUST land before meta.json
    const renameTargets: string[] = [];
    const origRename = fs.rename;
    const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      renameTargets.push(path.basename(String(newPath)));
      return origRename(oldPath, newPath);
    });

    let rootId: string;
    try {
      const { meta: root } = await store.createSession({
        id: "ses_perm_root",
        workspacePath: workspace,
        title: "Permissions Root",
        providerId: "deepseek",
        model: "deepseek-chat",
        autoApprove: false,
      });
      rootId = root.id;
    } finally {
      renameSpy.mockRestore();
    }

    expect(renameTargets).toEqual(["session.jsonl", "meta.json"]);

    // Verify 0700 on session directory and 0600 on meta.json & session.jsonl
    const sessionDir = path.join(store.sessionsDir, rootId);
    const dirStat = await fs.stat(sessionDir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    const metaStat = await fs.stat(path.join(sessionDir, "meta.json"));
    expect(metaStat.mode & 0o777).toBe(0o600);
    const logStat = await fs.stat(path.join(sessionDir, "session.jsonl"));
    expect(logStat.mode & 0o777).toBe(0o600);

    // 2. Mid-file corrupt JSONL line is wrapped as NavisError(500, "SESSION_LOG_CORRUPT")
    const { meta: corruptMid } = await store.createSession({
      id: "ses_mid_corrupt",
      workspacePath: workspace,
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
    });
    const midLogPath = path.join(store.sessionsDir, corruptMid.id, "session.jsonl");
    const validLine1 = (await fs.readFile(midLogPath, "utf8")).trim();
    const validLine3 = JSON.stringify({
      seq: 3,
      ts: "2026-12-29T00:00:02.000Z",
      type: "user.message",
      payload: { text: "after corrupt", source: "user" },
    });
    await fs.writeFile(
      midLogPath,
      `${validLine1}\n{not valid json mid-file\n${validLine3}\n`,
      "utf8",
    );

    const freshStore = new SessionStore(tmpHome);
    await expect(freshStore.readEvents(corruptMid.id)).rejects.toMatchObject({
      statusCode: 500,
      code: "SESSION_LOG_CORRUPT",
    });

    // 3. patchMeta MUST append session.model_changed BEFORE writing meta.json:
    //    if session.jsonl is corrupt mid-file, patchMeta rejects and meta.json stays untouched!
    await expect(
      freshStore.patchMeta(corruptMid.id, {
        providerId: "anthropic",
        model: "claude-sonnet-4-5",
      }),
    ).rejects.toMatchObject({
      statusCode: 500,
      code: "SESSION_LOG_CORRUPT",
    });
    const untouchedMeta = await freshStore.requireMeta(corruptMid.id);
    expect(untouchedMeta.providerId).toBe("deepseek");
    expect(untouchedMeta.model).toBe("deepseek-chat");

    // 4. deleteSession scans sessionsDir directly and deletes child sessions even when child meta.json is corrupt or missing
    const { meta: child1 } = await store.createSession({
      id: "ses_child_corrupt_meta",
      workspacePath: workspace,
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
      parentSessionId: rootId,
      crewMember: "trinity",
    });
    const { meta: child2 } = await store.createSession({
      id: "ses_child_missing_meta",
      workspacePath: workspace,
      providerId: "deepseek",
      model: "deepseek-chat",
      autoApprove: false,
      parentSessionId: rootId,
      crewMember: "smith",
    });

    // Corrupt child1 meta.json with truncated JSON; remove child2 meta.json completely (only session.jsonl remains)
    await fs.writeFile(
      path.join(store.sessionsDir, child1.id, "meta.json"),
      `{"id":"${child1.id}","parentSessionId":"${rootId}","broken":`,
      "utf8",
    );
    await fs.unlink(path.join(store.sessionsDir, child2.id, "meta.json"));

    const deleted = await freshStore.deleteSession(rootId);
    expect(deleted.sort()).toEqual([rootId, child1.id, child2.id].sort());
    await expect(fs.access(path.join(store.sessionsDir, child1.id))).rejects.toThrow();
    await expect(fs.access(path.join(store.sessionsDir, child2.id))).rejects.toThrow();

    // Clean up mid-corrupt session
    await freshStore.deleteSession(corruptMid.id);
  });
});
