import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_NAVIS_CONFIG,
  MCPServerConfigSchema,
  NavisConfigSchema,
  PatchConfigRequestSchema,
  PatchMCPServerRequestSchema,
  SECRET_KEY_PATTERN,
  type ConfigResponse,
  type MCPServerConfig,
  type ModelConfig,
  type NavisConfig,
  type PatchConfigRequest,
  type PatchMCPServerRequest,
  type ProviderProfile,
  type SecretStatus,
} from "@navis/shared";
import { NavisError } from "../errors.js";

const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;
const NO_CONTROL_CRLF_NULL_RE = /[\r\n\0]/;

export interface ConfigRecoveryWarning {
  code: "CONFIG_CORRUPT_QUARANTINED" | "SECRETS_CORRUPT_QUARANTINED";
  filePath: string;
  backupPath: string;
  reason: string;
  timestamp: string;
}

export interface ConfigStoreOptions {
  onWarning?: (warning: ConfigRecoveryWarning) => void;
}

function createEmptySecretsMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

async function atomicWriteFile(
  filePath: string,
  content: string,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode });
    if (mode !== undefined) {
      await fs.chmod(tmpPath, mode);
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function maskSecretLast4(value: string): string | undefined {
  if (value.length < 8) {
    return undefined;
  }
  return value.slice(-4);
}

function collectReferencedSecretKeys(config: NavisConfig): Set<string> {
  const keys = new Set<string>();
  for (const provider of config.providers) {
    if (provider.apiKeySecret) {
      keys.add(provider.apiKeySecret);
    }
  }
  for (const server of config.mcpServers) {
    const record = server.transport === "stdio" ? server.env : server.headers;
    if (!record) continue;
    for (const val of Object.values(record)) {
      for (const match of val.matchAll(PLACEHOLDER_RE)) {
        if (match[1]) {
          keys.add(match[1]);
        }
      }
    }
  }
  return keys;
}

export class ConfigStore {
  readonly navisHome: string;
  readonly configPath: string;
  readonly secretsPath: string;

  private config: NavisConfig = structuredClone(DEFAULT_NAVIS_CONFIG);
  private secrets: Record<string, string> = createEmptySecretsMap();
  private warnings: ConfigRecoveryWarning[] = [];
  private readonly onWarning?: (warning: ConfigRecoveryWarning) => void;
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(navisHome?: string, options?: ConfigStoreOptions) {
    this.navisHome = path.resolve(
      navisHome ?? process.env.NAVIS_HOME ?? path.join(os.homedir(), ".navis"),
    );
    this.configPath = path.join(this.navisHome, "config.json");
    this.secretsPath = path.join(this.navisHome, "secrets.json");
    this.onWarning = options?.onWarning;
  }

  getWarnings(): ConfigRecoveryWarning[] {
    return this.warnings.map((w) => ({ ...w }));
  }

  clearWarnings(): void {
    this.warnings = [];
  }

  private async quarantineCorruptFile(
    filePath: string,
    code: ConfigRecoveryWarning["code"],
    reason: string,
    mode?: number,
  ): Promise<ConfigRecoveryWarning> {
    const now = new Date();
    const ts = now.getTime();
    let backupPath = `${filePath}.corrupt.${ts}`;

    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate =
        attempt === 0
          ? `${filePath}.corrupt.${ts}`
          : `${filePath}.corrupt.${ts}-${crypto.randomBytes(3).toString("hex")}`;
      try {
        await fs.link(filePath, candidate);
        await fs.unlink(filePath);
        backupPath = candidate;
        break;
      } catch (err) {
        const errCode = (err as NodeJS.ErrnoException)?.code;
        if (errCode === "EEXIST") {
          continue;
        }
        // Fallback to atomic rename when hard links are unsupported
        await fs.rename(filePath, candidate);
        backupPath = candidate;
        break;
      }
    }

    if (mode !== undefined) {
      await fs.chmod(backupPath, mode).catch(() => undefined);
    }

    const warning: ConfigRecoveryWarning = {
      code,
      filePath,
      backupPath,
      reason,
      timestamp: now.toISOString(),
    };
    this.warnings.push(warning);
    if (this.onWarning) {
      try {
        this.onWarning(warning);
      } catch {
        // Isolate observer callback failures during config recovery
      }
    }
    return warning;
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async load(): Promise<void> {
    await fs.mkdir(this.navisHome, { recursive: true, mode: 0o700 });
    this.warnings = [];

    // Load config.json (quarantine corrupt/schema-invalid files instead of crashing startup)
    let rawConfig: string | undefined;
    try {
      rawConfig = await fs.readFile(this.configPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.config = structuredClone(DEFAULT_NAVIS_CONFIG);
      } else {
        throw new NavisError(
          500,
          "CONFIG_LOAD_FAILED",
          `Failed to load config.json: ${(err as Error).message}`,
        );
      }
    }

    if (rawConfig !== undefined) {
      let configCorruptReason: string | undefined;
      try {
        const parsedJson: unknown = JSON.parse(rawConfig);
        const result = NavisConfigSchema.safeParse(parsedJson);
        if (!result.success) {
          configCorruptReason = `Invalid config.json schema: ${result.error.message}`;
        } else {
          this.config = result.data;
        }
      } catch (err) {
        configCorruptReason = `Malformed config.json: ${(err as Error).message}`;
      }

      if (configCorruptReason) {
        await this.quarantineCorruptFile(
          this.configPath,
          "CONFIG_CORRUPT_QUARANTINED",
          configCorruptReason,
        );
        this.config = structuredClone(DEFAULT_NAVIS_CONFIG);
      }
    }

    // Load secrets.json (quarantine corrupt/invalid files with 0600 permissions preserved)
    let rawSecrets: string | undefined;
    try {
      rawSecrets = await fs.readFile(this.secretsPath, "utf8");
      try {
        const stat = await fs.stat(this.secretsPath);
        if ((stat.mode & 0o777) !== 0o600) {
          await fs.chmod(this.secretsPath, 0o600);
        }
      } catch {
        // Best-effort POSIX permission tightening
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.secrets = createEmptySecretsMap();
      } else {
        throw new NavisError(
          500,
          "SECRETS_LOAD_FAILED",
          `Failed to load secrets.json: ${(err as Error).message}`,
        );
      }
    }

    if (rawSecrets !== undefined) {
      let secretsCorruptReason: string | undefined;
      try {
        const parsedJson: unknown = JSON.parse(rawSecrets);
        if (
          !parsedJson ||
          typeof parsedJson !== "object" ||
          Array.isArray(parsedJson)
        ) {
          secretsCorruptReason =
            "Invalid secrets.json: expected a JSON object mapping secret keys to string values";
        } else {
          const cleaned = createEmptySecretsMap();
          for (const [k, v] of Object.entries(
            parsedJson as Record<string, unknown>,
          )) {
            if (typeof v !== "string") {
              secretsCorruptReason = `Invalid secrets.json: secret value for "${k}" must be a string`;
              break;
            }
            cleaned[k] = v;
          }
          if (!secretsCorruptReason) {
            this.secrets = cleaned;
          }
        }
      } catch (err) {
        secretsCorruptReason = `Malformed secrets.json: ${(err as Error).message}`;
      }

      if (secretsCorruptReason) {
        await this.quarantineCorruptFile(
          this.secretsPath,
          "SECRETS_CORRUPT_QUARANTINED",
          secretsCorruptReason,
          0o600,
        );
        this.secrets = createEmptySecretsMap();
      }
    }

    this.loaded = true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  getConfig(): NavisConfig {
    return structuredClone(this.config);
  }

  /**
   * Returns stored secret key names only (never values) for shell env sanitization.
   */
  getSecretKeys(): string[] {
    return Object.keys(this.secrets);
  }

  resolveSecret(key: string): string | undefined {
    const stored = Object.hasOwn(this.secrets, key)
      ? this.secrets[key]
      : undefined;
    if (typeof stored === "string" && stored.length > 0) {
      return stored;
    }
    const envVal = Object.hasOwn(process.env, key)
      ? process.env[key]
      : undefined;
    if (typeof envVal === "string" && envVal.length > 0) {
      return envVal;
    }
    return undefined;
  }

  resolveSecretPlaceholders(str: string): string {
    return str.replace(PLACEHOLDER_RE, (fullMatch, key: string) => {
      const resolved = this.resolveSecret(key);
      return resolved !== undefined ? resolved : fullMatch;
    });
  }

  getConfigResponse(): ConfigResponse {
    const allKeys = new Set<string>([
      ...Object.keys(this.secrets),
      ...collectReferencedSecretKeys(this.config),
    ]);

    const secrets: SecretStatus[] = [...allKeys].sort().map((key) => {
      const value = this.resolveSecret(key);
      if (value === undefined) {
        return { key, configured: false };
      }
      const last4 = maskSecretLast4(value);
      return last4 !== undefined
        ? { key, configured: true, last4 }
        : { key, configured: true };
    });

    return {
      config: this.getConfig(),
      secrets,
    };
  }

  async patchConfig(patch: PatchConfigRequest): Promise<NavisConfig> {
    const parsed = PatchConfigRequestSchema.safeParse(patch);
    if (!parsed.success) {
      throw new NavisError(
        400,
        "INVALID_CONFIG_PATCH",
        `Invalid config patch: ${parsed.error.message}`,
        parsed.error.flatten(),
      );
    }

    return this.enqueueWrite(async () => {
      const next: NavisConfig = structuredClone(this.config);
      const data = parsed.data;

      if (data.providers !== undefined) {
        next.providers = data.providers;
      }
      if (data.defaultProviderId !== undefined) {
        if (data.defaultProviderId === null) {
          delete next.defaultProviderId;
        } else {
          next.defaultProviderId = data.defaultProviderId;
        }
      }
      if (data.defaultModelId !== undefined) {
        if (data.defaultModelId === null) {
          delete next.defaultModelId;
        } else {
          next.defaultModelId = data.defaultModelId;
        }
      }
      if (data.skillPaths !== undefined) {
        next.skillPaths = data.skillPaths;
      }
      if (data.disabledSkills !== undefined) {
        next.disabledSkills = data.disabledSkills;
      }
      if (data.defaultAutoApprove !== undefined) {
        next.defaultAutoApprove = data.defaultAutoApprove;
      }

      const validated = NavisConfigSchema.safeParse(next);
      if (!validated.success) {
        throw new NavisError(
          400,
          "INVALID_CONFIG",
          `Resulting config is invalid: ${validated.error.message}`,
          validated.error.flatten(),
        );
      }

      await atomicWriteFile(
        this.configPath,
        `${JSON.stringify(validated.data, null, 2)}\n`,
      );
      this.config = validated.data;
      return this.getConfig();
    });
  }

  async putSecret(key: string, value: string): Promise<SecretStatus> {
    if (!SECRET_KEY_PATTERN.test(key)) {
      throw new NavisError(
        400,
        "INVALID_SECRET_KEY",
        `Invalid secret key "${key}"`,
      );
    }
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      NO_CONTROL_CRLF_NULL_RE.test(value)
    ) {
      throw new NavisError(
        400,
        "INVALID_SECRET_VALUE",
        "Secret value must be a non-empty string without CR, LF, or NUL characters",
      );
    }

    return this.enqueueWrite(async () => {
      const nextSecrets = Object.assign(createEmptySecretsMap(), this.secrets);
      nextSecrets[key] = value;
      await atomicWriteFile(
        this.secretsPath,
        `${JSON.stringify(nextSecrets, null, 2)}\n`,
        0o600,
      );
      this.secrets = nextSecrets;
      const last4 = maskSecretLast4(value);
      return last4 !== undefined
        ? { key, configured: true, last4 }
        : { key, configured: true };
    });
  }

  async deleteSecret(key: string): Promise<void> {
    if (!SECRET_KEY_PATTERN.test(key)) {
      throw new NavisError(
        400,
        "INVALID_SECRET_KEY",
        `Invalid secret key "${key}"`,
      );
    }

    await this.enqueueWrite(async () => {
      if (!Object.hasOwn(this.secrets, key)) {
        return;
      }
      const nextSecrets = Object.assign(createEmptySecretsMap(), this.secrets);
      delete nextSecrets[key];
      await atomicWriteFile(
        this.secretsPath,
        `${JSON.stringify(nextSecrets, null, 2)}\n`,
        0o600,
      );
      this.secrets = nextSecrets;
    });
  }

  async setSkillEnabled(name: string, enabled: boolean): Promise<void> {
    await this.enqueueWrite(async () => {
      const disabled = new Set(this.config.disabledSkills);
      if (enabled) {
        disabled.delete(name);
      } else {
        disabled.add(name);
      }
      const next: NavisConfig = {
        ...this.config,
        disabledSkills: [...disabled].sort(),
      };
      await atomicWriteFile(
        this.configPath,
        `${JSON.stringify(next, null, 2)}\n`,
      );
      this.config = next;
    });
  }

  async addMCPServer(server: MCPServerConfig): Promise<MCPServerConfig> {
    const parsed = MCPServerConfigSchema.safeParse(server);
    if (!parsed.success) {
      throw new NavisError(
        400,
        "INVALID_MCP_SERVER",
        `Invalid MCP server config: ${parsed.error.message}`,
        parsed.error.flatten(),
      );
    }

    return this.enqueueWrite(async () => {
      if (this.config.mcpServers.some((s) => s.id === parsed.data.id)) {
        throw new NavisError(
          409,
          "MCP_SERVER_EXISTS",
          `MCP server "${parsed.data.id}" already exists`,
        );
      }
      const next: NavisConfig = {
        ...this.config,
        mcpServers: [...this.config.mcpServers, parsed.data],
      };
      await atomicWriteFile(
        this.configPath,
        `${JSON.stringify(next, null, 2)}\n`,
      );
      this.config = next;
      return structuredClone(parsed.data);
    });
  }

  async patchMCPServer(
    id: string,
    patch: PatchMCPServerRequest,
  ): Promise<MCPServerConfig> {
    const parsedPatch = PatchMCPServerRequestSchema.safeParse(patch);
    if (!parsedPatch.success) {
      throw new NavisError(
        400,
        "INVALID_MCP_PATCH",
        `Invalid MCP server patch: ${parsedPatch.error.message}`,
        parsedPatch.error.flatten(),
      );
    }

    return this.enqueueWrite(async () => {
      const idx = this.config.mcpServers.findIndex((s) => s.id === id);
      if (idx === -1) {
        throw new NavisError(
          404,
          "MCP_SERVER_NOT_FOUND",
          `MCP server "${id}" not found`,
        );
      }

      const existing = this.config.mcpServers[idx]!;
      const p = parsedPatch.data;
      const transport = p.transport ?? existing.transport;

      let merged: unknown;
      if (transport === "stdio") {
        const prevStdio = existing.transport === "stdio" ? existing : undefined;
        merged = {
          id,
          transport: "stdio",
          command: p.command ?? prevStdio?.command,
          args: p.args ?? prevStdio?.args,
          env: p.env ?? prevStdio?.env,
          enabled: p.enabled ?? existing.enabled,
        };
      } else {
        const prevHttp = existing.transport === "http" ? existing : undefined;
        merged = {
          id,
          transport: "http",
          url: p.url ?? prevHttp?.url,
          headers: p.headers ?? prevHttp?.headers,
          enabled: p.enabled ?? existing.enabled,
        };
      }

      const validated = MCPServerConfigSchema.safeParse(merged);
      if (!validated.success) {
        throw new NavisError(
          400,
          "INVALID_MCP_SERVER",
          `Resulting MCP server config is invalid: ${validated.error.message}`,
          validated.error.flatten(),
        );
      }

      const nextServers = [...this.config.mcpServers];
      nextServers[idx] = validated.data;
      const next: NavisConfig = {
        ...this.config,
        mcpServers: nextServers,
      };
      await atomicWriteFile(
        this.configPath,
        `${JSON.stringify(next, null, 2)}\n`,
      );
      this.config = next;
      return structuredClone(validated.data);
    });
  }

  async deleteMCPServer(id: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const idx = this.config.mcpServers.findIndex((s) => s.id === id);
      if (idx === -1) {
        throw new NavisError(
          404,
          "MCP_SERVER_NOT_FOUND",
          `MCP server "${id}" not found`,
        );
      }
      const nextServers = this.config.mcpServers.filter((s) => s.id !== id);
      const next: NavisConfig = {
        ...this.config,
        mcpServers: nextServers,
      };
      await atomicWriteFile(
        this.configPath,
        `${JSON.stringify(next, null, 2)}\n`,
      );
      this.config = next;
    });
  }

  findProvider(providerId?: string): ProviderProfile | undefined {
    const explicitId = providerId?.trim();
    if (explicitId) {
      const found = this.config.providers.find((p) => p.id === explicitId);
      return found ? structuredClone(found) : undefined;
    }
    if (this.config.defaultProviderId) {
      const foundDefault = this.config.providers.find(
        (p) => p.id === this.config.defaultProviderId,
      );
      if (foundDefault) return structuredClone(foundDefault);
    }
    return this.config.providers[0]
      ? structuredClone(this.config.providers[0])
      : undefined;
  }

  findModel(
    providerId?: string,
    modelId?: string,
  ): {
    provider?: ProviderProfile;
    model?: ModelConfig;
    contextWindow: number;
  } {
    const provider = this.findProvider(providerId);
    if (!provider) {
      return { contextWindow: 128_000 };
    }

    const explicitModelId = modelId?.trim();
    if (explicitModelId) {
      const found = provider.models.find((m) => m.id === explicitModelId);
      if (found) {
        return {
          provider,
          model: found,
          contextWindow: found.contextWindow,
        };
      }
      return { provider, contextWindow: 128_000 };
    }

    if (this.config.defaultModelId) {
      const foundDefault = provider.models.find(
        (m) => m.id === this.config.defaultModelId,
      );
      if (foundDefault) {
        return {
          provider,
          model: foundDefault,
          contextWindow: foundDefault.contextWindow,
        };
      }
    }

    if (provider.models[0]) {
      return {
        provider,
        model: provider.models[0],
        contextWindow: provider.models[0].contextWindow,
      };
    }

    return { provider, contextWindow: 128_000 };
  }
}
