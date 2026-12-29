import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  MAX_TOOL_OUTPUT_BYTES,
  MCP_SERVER_ID_PATTERN,
  NAVIS_VERSION,
  type MCPConnectionState,
  type MCPHealthSummary,
  type MCPServerConfig,
  type MCPServerStatus,
  type MCPToolSummary,
} from "@navis/shared";
import { truncateToolOutput } from "../tools/truncate.js";
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../tools/types.js";
import { formatMCPToolResult } from "./format.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const MAX_STDERR_BUFFER_CHARS = 2048;
const MAX_LIST_TOOLS_PAGES = 50;
const MAX_DISCOVERED_TOOLS = 1000;
const TERMINATE_SESSION_TIMEOUT_MS = 1_500;
const SECRET_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;
const SENSITIVE_RECORD_KEY_RE =
  /(?:auth|token|secret|key|pass|cred|cookie|bearer)/i;
const AUTH_SCHEME_VALUE_RE = /^(?:Bearer|Basic|Token|ApiKey)\s+(\S+)$/i;
const SAFE_NON_SECRET_LITERALS = new Set([
  "application/json",
  "text/plain",
  "text/event-stream",
  "application/octet-stream",
  "charset=utf-8",
  "keep-alive",
  "no-cache",
  "production",
  "development",
]);
const VALID_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface MCPManagerOptions {
  resolveSecrets: (value: string) => string;
  resolveSecret?: (key: string) => string | undefined;
  getDesiredServers?: () => MCPServerConfig[];
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  closeTimeoutMs?: number;
}

interface ManagedServerEntry {
  config: MCPServerConfig;
  status: MCPConnectionState;
  error?: string;
  tools: MCPToolSummary[];
  registeredTools: RegisteredTool[];
  client?: Client;
  transport?: Transport;
  connectAbortController?: AbortController;
  generation: number;
}

interface StderrTailBuffer {
  tail: string;
}

function cloneServerConfig(config: MCPServerConfig): MCPServerConfig {
  if (config.transport === "stdio") {
    return {
      ...config,
      args: config.args ? [...config.args] : undefined,
      env: config.env ? { ...config.env } : undefined,
    };
  }
  return {
    ...config,
    headers: config.headers ? { ...config.headers } : undefined,
  };
}

function configsEqual(a: MCPServerConfig, b: MCPServerConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function scrubSecrets(text: string, secretValues: readonly string[]): string {
  if (!text || secretValues.length === 0) {
    return text;
  }
  const uniqueSorted = [...new Set(secretValues.filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  let scrubbed = text;
  for (const secret of uniqueSorted) {
    scrubbed = scrubbed.split(secret).join("[REDACTED]");
  }
  return scrubbed;
}

function normalizeMCPInputSchema(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return {
      type: "object",
      properties: {},
    };
  }
  const normalized: Record<string, unknown> = { ...schema };
  if (normalized.type !== "object") {
    normalized.type = "object";
  }
  if (
    !normalized.properties ||
    typeof normalized.properties !== "object" ||
    Array.isArray(normalized.properties)
  ) {
    normalized.properties = {};
  }
  return normalized;
}

function buildRegisteredToolName(
  serverId: string,
  rawToolName: string,
  usedNames: Set<string>,
): string {
  const direct = `mcp__${serverId}__${rawToolName}`;
  if (VALID_TOOL_NAME_RE.test(direct) && !usedNames.has(direct)) {
    usedNames.add(direct);
    return direct;
  }

  const sanitize = (segment: string) =>
    segment.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
  const safeServer = sanitize(serverId).slice(0, 20);
  const safeTool = sanitize(rawToolName).slice(0, 24);

  let attempt = 0;
  while (true) {
    const hashInput =
      attempt === 0
        ? `${serverId}\0${rawToolName}`
        : `${serverId}\0${rawToolName}\0${attempt}`;
    const hash = crypto
      .createHash("sha256")
      .update(hashInput)
      .digest("hex")
      .slice(0, 8);
    const prefix = `mcp__${safeServer}__${safeTool}`;
    const maxPrefixLen = 64 - 1 - hash.length;
    const candidate = `${prefix.slice(0, maxPrefixLen)}_${hash}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    attempt++;
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`${label} aborted`);
  }

  // Prevent unhandled rejection if timeout/abort wins before the underlying promise settles
  void promise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();

        if (signal) {
          onAbort = () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error(`${label} aborted`),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function safeCloseConnection(
  client?: Client,
  transport?: Transport,
  closeTimeoutMs: number = DEFAULT_CLOSE_TIMEOUT_MS,
): Promise<void> {
  const maybeHttp = transport as
    | (Transport & { terminateSession?: () => Promise<void> })
    | undefined;
  if (typeof maybeHttp?.terminateSession === "function") {
    try {
      await withTimeout(
        maybeHttp.terminateSession(),
        Math.min(TERMINATE_SESSION_TIMEOUT_MS, closeTimeoutMs),
        "MCP terminateSession",
      );
    } catch {
      // Best-effort session cleanup (servers may return 405 or be unreachable)
    }
  }

  if (client) {
    try {
      await withTimeout(
        client.close(),
        closeTimeoutMs,
        "MCP client.close",
      );
    } catch {
      // Ignore close errors/timeouts and always fall back to transport.close()
    }
  }

  if (transport) {
    try {
      await withTimeout(
        transport.close(),
        closeTimeoutMs,
        "MCP transport.close",
      );
    } catch {
      // Ignore transport close errors/timeouts
    }
  }
}

/**
 * `keymaker` — MCP client lifecycle manager built on `@modelcontextprotocol/sdk`.
 *
 * Connects stdio and Streamable HTTP MCP servers with secret placeholder resolution,
 * exposes discovered tools as `mcp__<serverId>__<toolName>` with `riskTier: "external"`,
 * and isolates individual server failures without crashing the runtime.
 */
export class MCPManager {
  private readonly resolveSecrets: (value: string) => string;
  private readonly resolveSecret?: (key: string) => string | undefined;
  private readonly getDesiredServers?: () => MCPServerConfig[];
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly entries = new Map<string, ManagedServerEntry>();
  private readonly serverMutationEpochs = new Map<string, number>();
  private generationCounter = 0;
  private syncGeneration = 0;
  private mutationEpoch = 0;

  constructor(options: MCPManagerOptions) {
    this.resolveSecrets = options.resolveSecrets;
    this.resolveSecret = options.resolveSecret;
    this.getDesiredServers = options.getDesiredServers;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  }

  private recordServerMutation(id: string): void {
    this.serverMutationEpochs.set(id, ++this.mutationEpoch);
  }

  private toPublicStatus(entry: ManagedServerEntry): MCPServerStatus {
    return {
      config: cloneServerConfig(entry.config),
      status: entry.status,
      ...(entry.error ? { error: entry.error } : {}),
      tools: entry.tools.map((t) => ({ ...t })),
    };
  }

  private resolveConfigRecordSecrets(
    record: Record<string, string> | undefined,
  ): { resolved?: Record<string, string>; secretValues: string[] } {
    if (!record) {
      return { resolved: undefined, secretValues: [] };
    }

    const missingKeys = new Set<string>();
    const secretValues = new Set<string>();
    const resolved: Record<string, string> = {};

    for (const [key, rawValue] of Object.entries(record)) {
      let sawPlaceholder = false;
      if (this.resolveSecret) {
        resolved[key] = rawValue.replace(
          SECRET_PLACEHOLDER_RE,
          (fullMatch, secretKey: string) => {
            sawPlaceholder = true;
            const secretVal = this.resolveSecret!(secretKey);
            if (secretVal === undefined || secretVal.length === 0) {
              missingKeys.add(secretKey);
              return fullMatch;
            }
            secretValues.add(secretVal);
            return secretVal;
          },
        );
      } else {
        for (const match of rawValue.matchAll(SECRET_PLACEHOLDER_RE)) {
          sawPlaceholder = true;
          const secretKey = match[1];
          if (!secretKey) continue;
          const placeholder = `\${${secretKey}}`;
          const single = this.resolveSecrets(placeholder);
          if (!single || single === placeholder) {
            missingKeys.add(secretKey);
          } else {
            secretValues.add(single);
          }
        }
        resolved[key] = this.resolveSecrets(rawValue);
      }

      // Also redact literal (non-${SECRET}) credentials passed directly in MCP headers/env
      if (!sawPlaceholder) {
        const literal = resolved[key]!.trim();
        if (literal.length > 0) {
          const isSensitiveKey = SENSITIVE_RECORD_KEY_RE.test(key);
          const schemeMatch = AUTH_SCHEME_VALUE_RE.exec(literal);
          if (schemeMatch && schemeMatch[1] && schemeMatch[1].length >= 4) {
            secretValues.add(literal);
            secretValues.add(schemeMatch[1]);
          } else if (isSensitiveKey && literal.length >= 4) {
            secretValues.add(literal);
          } else if (
            literal.length >= 6 &&
            !SAFE_NON_SECRET_LITERALS.has(literal.toLowerCase())
          ) {
            secretValues.add(literal);
          }
        }
      }
    }

    if (missingKeys.size > 0) {
      throw new Error(
        `Missing required MCP secret(s): ${[...missingKeys].sort().join(", ")}`,
      );
    }

    return {
      resolved,
      secretValues: [...secretValues],
    };
  }

  private buildTransport(
    config: MCPServerConfig,
    stderrBuffer: StderrTailBuffer,
    onStderrData?: () => void,
  ): { transport: Transport; secretValues: string[] } {
    if (config.transport === "stdio") {
      const { resolved: resolvedEnv, secretValues } =
        this.resolveConfigRecordSecrets(config.env);
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args ? [...config.args] : undefined,
        env: resolvedEnv
          ? { ...getDefaultEnvironment(), ...resolvedEnv }
          : undefined,
        stderr: "pipe",
      });

      if (transport.stderr) {
        transport.stderr.on("data", (chunk: Buffer | string) => {
          const text =
            typeof chunk === "string" ? chunk : chunk.toString("utf8");
          if (!text) {
            return;
          }
          stderrBuffer.tail += text;
          if (stderrBuffer.tail.length > MAX_STDERR_BUFFER_CHARS) {
            stderrBuffer.tail = stderrBuffer.tail.slice(
              -MAX_STDERR_BUFFER_CHARS,
            );
          }
          onStderrData?.();
        });
      }

      return { transport, secretValues };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(config.url);
    } catch {
      throw new Error(`Invalid MCP HTTP URL: ${config.url}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(
        `Unsupported MCP URL scheme "${parsedUrl.protocol}"; only http: and https: are allowed`,
      );
    }

    const { resolved: resolvedHeaders, secretValues } =
      this.resolveConfigRecordSecrets(config.headers);
    const transport = new StreamableHTTPClientTransport(parsedUrl, {
      ...(resolvedHeaders
        ? { requestInit: { headers: resolvedHeaders } }
        : {}),
    });
    return { transport, secretValues };
  }

  private buildRegisteredTool(
    serverId: string,
    registeredName: string,
    tool: {
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
    },
    client: Client,
    generation: number,
    secretValues: readonly string[],
  ): RegisteredTool {
    return {
      name: registeredName,
      description:
        tool.description?.trim() ||
        `MCP tool "${tool.name}" from server "${serverId}"`,
      inputSchema: normalizeMCPInputSchema(tool.inputSchema),
      source: "mcp",
      riskTier: "external",
      sessionGrantLabel: () => ({
        key: registeredName.startsWith(`mcp__${serverId}__`)
          ? registeredName
          : `mcp__${serverId}__${tool.name}`,
        label: registeredName,
      }),
      execute: async (
        args: Record<string, unknown>,
        ctx: ToolExecutionContext,
      ): Promise<ToolExecutionResult> => {
        const entry = this.entries.get(serverId);
        if (
          !entry ||
          entry.generation !== generation ||
          entry.status !== "connected" ||
          entry.client !== client
        ) {
          return {
            ok: false,
            output: `MCP server "${serverId}" is not connected.`,
          };
        }

        try {
          const rawResult = await client.callTool(
            {
              name: tool.name,
              arguments: args,
            },
            undefined,
            {
              signal: ctx.signal,
              timeout: this.callTimeoutMs,
            },
          );

          const formatted = formatMCPToolResult(rawResult);
          const safeText = scrubSecrets(formatted.text, secretValues);
          const { output, truncated } = truncateToolOutput(
            safeText,
            MAX_TOOL_OUTPUT_BYTES,
          );
          return {
            ok: !formatted.isError,
            output,
            ...(truncated ? { truncated: true } : {}),
          };
        } catch (err) {
          const message = scrubSecrets(formatErrorMessage(err), secretValues);
          return {
            ok: false,
            output: `MCP tool "${registeredName}" failed: ${message}`,
          };
        }
      },
    };
  }

  /**
   * Reconciles live connections against a desired list of MCP server configs.
   * Disconnects removed/disabled servers and connects added/changed enabled servers.
   * Guards against stale-snapshot races with concurrent add/patch/delete/sync operations.
   */
  async syncServers(servers: MCPServerConfig[]): Promise<void> {
    const mySyncGen = ++this.syncGeneration;
    const startEpoch = this.mutationEpoch;
    const initialDesired = this.getDesiredServers
      ? this.getDesiredServers()
      : servers;
    const desiredIds = new Set(initialDesired.map((s) => s.id));

    // Remove servers no longer present in config (unless concurrently mutated after startEpoch)
    const removals: Promise<void>[] = [];
    for (const id of Array.from(this.entries.keys())) {
      if (
        !desiredIds.has(id) &&
        (this.serverMutationEpochs.get(id) ?? 0) <= startEpoch
      ) {
        removals.push(this.removeServerInternal(id, false));
      }
    }
    if (removals.length > 0) {
      await Promise.allSettled(removals);
    }

    // Abort stale sync if a newer syncServers() superseded this one
    if (this.syncGeneration !== mySyncGen) {
      return;
    }

    // Re-read latest desired config after awaiting removals when available
    const effectiveServers = this.getDesiredServers
      ? this.getDesiredServers()
      : servers;

    // Sort desired servers deterministically by id so entry order and tool naming are reproducible
    const sortedServers = [...effectiveServers].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );

    // Reconcile desired servers concurrently so a failing server never blocks others
    const tasks: Promise<unknown>[] = [];
    for (const rawConfig of sortedServers) {
      // Never resurrect a deleted server or overwrite a newly patched/connected server
      if ((this.serverMutationEpochs.get(rawConfig.id) ?? 0) > startEpoch) {
        continue;
      }

      const config = cloneServerConfig(rawConfig);
      const existing = this.entries.get(config.id);

      if (!config.enabled) {
        tasks.push(this.setDisabledServer(config, false));
        continue;
      }

      if (
        existing &&
        (existing.status === "connected" || existing.status === "connecting") &&
        configsEqual(existing.config, config)
      ) {
        continue;
      }

      tasks.push(this.connectServerInternal(config, false));
    }

    await Promise.allSettled(tasks);
  }

  private async setDisabledServer(
    config: MCPServerConfig,
    recordMutation: boolean = true,
  ): Promise<void> {
    const clonedConfig = cloneServerConfig(config);
    if (recordMutation) {
      this.recordServerMutation(clonedConfig.id);
    }
    const existing = this.entries.get(clonedConfig.id);
    const generation = ++this.generationCounter;

    const prevClient = existing?.client;
    const prevTransport = existing?.transport;
    const prevAbort = existing?.connectAbortController;

    const disabledEntry: ManagedServerEntry = {
      config: clonedConfig,
      status: "disconnected",
      tools: [],
      registeredTools: [],
      generation,
    };
    this.entries.set(clonedConfig.id, disabledEntry);

    prevAbort?.abort(new Error(`MCP server "${clonedConfig.id}" disabled`));
    await safeCloseConnection(prevClient, prevTransport, this.closeTimeoutMs);
  }

  /**
   * Connects a single MCP server, lists its tools, and registers them.
   * Never throws: connection or protocol errors are isolated into `status: "error"`.
   */
  async connectServer(config: MCPServerConfig): Promise<MCPServerStatus> {
    return this.connectServerInternal(config, true);
  }

  private async connectServerInternal(
    config: MCPServerConfig,
    recordMutation: boolean,
  ): Promise<MCPServerStatus> {
    const clonedConfig = cloneServerConfig(config);
    if (recordMutation) {
      this.recordServerMutation(clonedConfig.id);
    }
    const generation = ++this.generationCounter;

    const existing = this.entries.get(clonedConfig.id);
    const prevClient = existing?.client;
    const prevTransport = existing?.transport;
    const prevAbort = existing?.connectAbortController;

    if (!MCP_SERVER_ID_PATTERN.test(clonedConfig.id)) {
      const invalidEntry: ManagedServerEntry = {
        config: clonedConfig,
        status: "error",
        error: `Invalid MCP server id "${clonedConfig.id}": must match ${MCP_SERVER_ID_PATTERN.source} and must not contain consecutive underscores (__)`,
        tools: [],
        registeredTools: [],
        generation,
      };
      this.entries.set(clonedConfig.id, invalidEntry);
      prevAbort?.abort(
        new Error(`MCP server "${clonedConfig.id}" rejected (invalid id)`),
      );
      await safeCloseConnection(prevClient, prevTransport, this.closeTimeoutMs);

      const latest = this.entries.get(clonedConfig.id);
      return latest
        ? this.toPublicStatus(latest)
        : this.toPublicStatus(invalidEntry);
    }

    if (!clonedConfig.enabled) {
      const disabledEntry: ManagedServerEntry = {
        config: clonedConfig,
        status: "disconnected",
        tools: [],
        registeredTools: [],
        generation,
      };
      this.entries.set(clonedConfig.id, disabledEntry);
      prevAbort?.abort(new Error(`MCP server "${clonedConfig.id}" disabled`));
      await safeCloseConnection(prevClient, prevTransport, this.closeTimeoutMs);

      const latest = this.entries.get(clonedConfig.id);
      if (!latest || latest.generation !== generation) {
        return latest
          ? this.toPublicStatus(latest)
          : {
              config: clonedConfig,
              status: "disconnected",
              tools: [],
            };
      }
      return this.toPublicStatus(latest);
    }

    const connectAbortController = new AbortController();
    const entry: ManagedServerEntry = {
      config: clonedConfig,
      status: "connecting",
      tools: [],
      registeredTools: [],
      connectAbortController,
      generation,
    };
    // Register the new generation synchronously BEFORE awaiting teardown of any previous connection
    this.entries.set(clonedConfig.id, entry);

    prevAbort?.abort(
      new Error(`MCP server "${clonedConfig.id}" superseded by new connect`),
    );
    await safeCloseConnection(prevClient, prevTransport, this.closeTimeoutMs);

    // Re-check generation after awaiting previous connection close (prevents TOCTOU resurrection)
    const afterClose = this.entries.get(clonedConfig.id);
    if (
      !afterClose ||
      afterClose.generation !== generation ||
      connectAbortController.signal.aborted
    ) {
      return afterClose
        ? this.toPublicStatus(afterClose)
        : {
            config: clonedConfig,
            status: "disconnected",
            tools: [],
          };
    }

    const stderrBuffer: StderrTailBuffer = { tail: "" };
    let client: Client | undefined;
    let transport: Transport | undefined;
    let secretValues: string[] = [];

    try {
      const built = this.buildTransport(clonedConfig, stderrBuffer, () => {
        const current = this.entries.get(clonedConfig.id);
        if (
          current &&
          current.generation === generation &&
          current.status === "error" &&
          current.error?.startsWith(
            `MCP server "${clonedConfig.id}" closed unexpectedly`,
          )
        ) {
          const stderrNote = scrubSecrets(
            stderrBuffer.tail.trim(),
            secretValues,
          );
          if (stderrNote) {
            current.error = `MCP server "${clonedConfig.id}" closed unexpectedly (stderr: ${stderrNote})`;
          }
        }
      });
      transport = built.transport;
      secretValues = built.secretValues;

      client = new Client(
        {
          name: "navis-keymaker",
          version: NAVIS_VERSION,
        },
        {
          capabilities: {},
        },
      );

      // Attach live handles during "connecting" so disconnectServer/removeServer/closeAll
      // can immediately terminate in-flight spawns and connections.
      entry.transport = transport;
      entry.client = client;

      // Hook Client/Protocol callbacks rather than overwriting transport.onclose/onerror
      // so SDK Protocol._onclose still rejects in-flight requests on crash.
      client.onclose = () => {
        const current = this.entries.get(clonedConfig.id);
        if (
          !current ||
          current.generation !== generation ||
          (current.status !== "connected" && current.status !== "error")
        ) {
          return;
        }
        const stderrNote = scrubSecrets(stderrBuffer.tail.trim(), secretValues);
        if (current.status === "connected") {
          // Unexpected close (intentional disconnect/remove/reconnect always advances generation first)
          current.status = "error";
          current.error = stderrNote
            ? `MCP server "${clonedConfig.id}" closed unexpectedly (stderr: ${stderrNote})`
            : `MCP server "${clonedConfig.id}" closed unexpectedly`;
        } else if (
          stderrNote &&
          current.error &&
          !current.error.includes(stderrNote)
        ) {
          current.error = `${current.error} (stderr: ${stderrNote})`;
        }
        current.tools = [];
        current.registeredTools = [];
        current.client = undefined;
        current.transport = undefined;
        current.connectAbortController = undefined;
      };

      client.onerror = (err: Error) => {
        const current = this.entries.get(clonedConfig.id);
        if (
          !current ||
          current.generation !== generation ||
          current.status !== "connected"
        ) {
          return;
        }
        const message = formatErrorMessage(err);
        // StreamableHTTPClientTransport emits a transient SSE disconnect error before
        // automatically scheduling SSE reconnection; avoid permanently failing the server.
        const isRecoverableHttpSseError =
          clonedConfig.transport === "http" &&
          /SSE stream disconnected/i.test(message) &&
          !/Failed to reconnect|Maximum reconnection attempts/i.test(message);
        if (isRecoverableHttpSseError) {
          return;
        }
        const errClient = current.client ?? client;
        const errTransport = current.transport ?? transport;
        const stderrNote = stderrBuffer.tail.trim();
        const rawErr =
          stderrNote && !message.includes(stderrNote)
            ? `${message} (stderr: ${stderrNote})`
            : message;
        current.status = "error";
        current.error = scrubSecrets(rawErr, secretValues);
        current.tools = [];
        current.registeredTools = [];
        current.client = undefined;
        current.transport = undefined;
        current.connectAbortController = undefined;
        void safeCloseConnection(errClient, errTransport, this.closeTimeoutMs);
      };

      const deadlineMs = Date.now() + this.connectTimeoutMs;
      const remainingTimeoutMs = (label: string): number => {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `${label} timed out after ${this.connectTimeoutMs}ms`,
          );
        }
        return remaining;
      };

      const connectBudget = remainingTimeoutMs(
        `MCP connect (${clonedConfig.id})`,
      );
      await withTimeout(
        client.connect(transport, {
          timeout: connectBudget,
          signal: connectAbortController.signal,
        }),
        connectBudget,
        `MCP connect (${clonedConfig.id})`,
        connectAbortController.signal,
      );

      // Fetch all tools with cycle detection, page/tool caps, and a single overall deadline
      const discoveredTools: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }> = [];

      const seenCursors = new Set<string>();
      let pages = 0;
      let cursor: string | undefined;
      do {
        pages++;
        if (pages > MAX_LIST_TOOLS_PAGES) {
          throw new Error(
            `MCP listTools (${clonedConfig.id}) exceeded maximum page limit (${MAX_LIST_TOOLS_PAGES})`,
          );
        }

        const listBudget = remainingTimeoutMs(
          `MCP listTools (${clonedConfig.id})`,
        );
        const listed = await withTimeout(
          client.listTools(cursor ? { cursor } : undefined, {
            timeout: listBudget,
            signal: connectAbortController.signal,
          }),
          listBudget,
          `MCP listTools (${clonedConfig.id})`,
          connectAbortController.signal,
        );
        for (const tool of listed.tools) {
          if (discoveredTools.length >= MAX_DISCOVERED_TOOLS) {
            throw new Error(
              `MCP listTools (${clonedConfig.id}) exceeded maximum tool limit (${MAX_DISCOVERED_TOOLS})`,
            );
          }
          if (typeof tool.name !== "string" || tool.name.trim().length === 0) {
            throw new Error(
              `MCP listTools (${clonedConfig.id}) returned a tool with an empty or invalid name`,
            );
          }
          discoveredTools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema as Record<string, unknown>,
          });
        }
        const nextCursor = listed.nextCursor;
        if (nextCursor) {
          if (seenCursors.has(nextCursor)) {
            throw new Error(
              `MCP listTools (${clonedConfig.id}) detected pagination cursor cycle`,
            );
          }
          seenCursors.add(nextCursor);
        }
        cursor = nextCursor;
      } while (cursor);

      // Guard against a newer disconnect/remove/reconnect having superseded this attempt
      const latest = this.entries.get(clonedConfig.id);
      if (
        !latest ||
        latest.generation !== generation ||
        connectAbortController.signal.aborted
      ) {
        await safeCloseConnection(client, transport, this.closeTimeoutMs);
        return latest
          ? this.toPublicStatus(latest)
          : {
              config: clonedConfig,
              status: "disconnected",
              tools: [],
            };
      }

      // Reserve names already taken by other servers to prevent cross-server collisions
      const usedToolNames = new Set<string>();
      for (const [otherId, otherEntry] of this.entries.entries()) {
        if (otherId === clonedConfig.id) continue;
        for (const t of otherEntry.registeredTools) {
          usedToolNames.add(t.name);
        }
      }

      const toolSummaries: MCPToolSummary[] = [];
      const registeredTools: RegisteredTool[] = [];
      for (const tool of discoveredTools) {
        const registeredName = buildRegisteredToolName(
          clonedConfig.id,
          tool.name,
          usedToolNames,
        );
        toolSummaries.push({
          name: tool.name,
          registeredName,
          ...(tool.description ? { description: tool.description } : {}),
        });
        registeredTools.push(
          this.buildRegisteredTool(
            clonedConfig.id,
            registeredName,
            tool,
            client,
            generation,
            secretValues,
          ),
        );
      }

      entry.client = client;
      entry.transport = transport;
      entry.connectAbortController = undefined;
      entry.status = "connected";
      entry.error = undefined;
      entry.tools = toolSummaries;
      entry.registeredTools = registeredTools;

      return this.toPublicStatus(entry);
    } catch (err) {
      await safeCloseConnection(client, transport, this.closeTimeoutMs);

      const stderrNote = stderrBuffer.tail.trim();
      const baseError = formatErrorMessage(err);
      const rawFullError =
        stderrNote && !baseError.includes(stderrNote)
          ? `${baseError} (stderr: ${stderrNote})`
          : baseError;
      const fullError = scrubSecrets(rawFullError, secretValues);

      const latest = this.entries.get(clonedConfig.id);
      if (latest && latest.generation === generation) {
        latest.status = "error";
        latest.error = fullError;
        latest.tools = [];
        latest.registeredTools = [];
        latest.client = undefined;
        latest.transport = undefined;
        latest.connectAbortController = undefined;
        return this.toPublicStatus(latest);
      }

      return latest
        ? this.toPublicStatus(latest)
        : {
            config: clonedConfig,
            status: "disconnected",
            tools: [],
          };
    }
  }

  /**
   * Disconnects an active or connecting server while retaining its config entry as `"disconnected"`.
   */
  async disconnectServer(id: string): Promise<void> {
    this.recordServerMutation(id);
    const entry = this.entries.get(id);
    if (!entry) {
      return;
    }

    const prevClient = entry.client;
    const prevTransport = entry.transport;
    const prevAbort = entry.connectAbortController;
    entry.generation = ++this.generationCounter;
    entry.status = "disconnected";
    entry.error = undefined;
    entry.tools = [];
    entry.registeredTools = [];
    entry.client = undefined;
    entry.transport = undefined;
    entry.connectAbortController = undefined;

    prevAbort?.abort(new Error(`MCP server "${id}" disconnected`));
    await safeCloseConnection(prevClient, prevTransport, this.closeTimeoutMs);
  }

  /**
   * Disconnects and removes a server entry completely.
   */
  async removeServer(id: string): Promise<void> {
    await this.removeServerInternal(id, true);
  }

  private async removeServerInternal(
    id: string,
    recordMutation: boolean,
  ): Promise<void> {
    if (recordMutation) {
      this.recordServerMutation(id);
    }
    const entry = this.entries.get(id);
    if (!entry) {
      return;
    }

    const prevClient = entry.client;
    const prevTransport = entry.transport;
    const prevAbort = entry.connectAbortController;
    entry.generation = ++this.generationCounter;
    entry.client = undefined;
    entry.transport = undefined;
    entry.connectAbortController = undefined;
    this.entries.delete(id);

    prevAbort?.abort(new Error(`MCP server "${id}" removed`));
    await safeCloseConnection(prevClient, prevTransport, this.closeTimeoutMs);
  }

  /**
   * Reconnects a tracked server by ID, or returns `null` if unknown.
   */
  async reconnectServer(id: string): Promise<MCPServerStatus | null> {
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    return this.connectServer(entry.config);
  }

  listStatuses(): MCPServerStatus[] {
    return Array.from(this.entries.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, entry]) => this.toPublicStatus(entry));
  }

  getSummary(): MCPHealthSummary {
    let connected = 0;
    let errored = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === "connected") {
        connected++;
      } else if (entry.status === "error") {
        errored++;
      }
    }
    return {
      total: this.entries.size,
      connected,
      errored,
    };
  }

  getRegisteredTools(): RegisteredTool[] {
    const tools: RegisteredTool[] = [];
    const sortedEntries = Array.from(this.entries.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [, entry] of sortedEntries) {
      if (entry.status === "connected") {
        tools.push(...entry.registeredTools);
      }
    }
    return tools;
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.entries.keys());
    await Promise.allSettled(ids.map((id) => this.disconnectServer(id)));
  }
}
