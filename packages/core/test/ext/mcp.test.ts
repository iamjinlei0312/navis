import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TOOL_OUTPUT_BYTES, type MCPServerConfig } from "@navis/shared";
import { MCPManager } from "../../src/mcp/index.js";
import { formatMCPToolResult } from "../../src/mcp/format.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureServerPath = path.join(__dirname, "fixtures", "test-mcp-server.mjs");

const managersToClose: MCPManager[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createManager(
  secrets: Record<string, string> = {},
  connectTimeoutMs = 5_000,
  callTimeoutMs?: number,
): MCPManager {
  const manager = new MCPManager({
    connectTimeoutMs,
    callTimeoutMs,
    resolveSecrets: (value: string) =>
      value.replace(
        /\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g,
        (full, key: string) => secrets[key] ?? full,
      ),
    resolveSecret: (key: string) => secrets[key],
  });
  managersToClose.push(manager);
  return manager;
}

afterEach(async () => {
  await Promise.allSettled(
    managersToClose.splice(0).map((mgr) => mgr.closeAll()),
  );
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("MCPManager (keymaker)", () => {
  it("connects to a real local stdio MCP server, lists tools, resolves ${SECRET_NAME}, calls tools, and truncates >32KB output", async () => {
    const manager = createManager({
      MY_MCP_TOKEN: "top-secret-token-42",
    });

    const serverConfig: MCPServerConfig = {
      id: "local_echo",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      env: {
        TEST_MCP_SECRET: "Bearer ${MY_MCP_TOKEN}",
      },
      enabled: true,
    };

    const status = await manager.connectServer(serverConfig);

    expect(status.status).toBe("connected");
    expect(status.error).toBeUndefined();
    expect(status.tools.map((t) => t.registeredName).sort()).toEqual([
      "mcp__local_echo__big_output",
      "mcp__local_echo__echo",
      "mcp__local_echo__fail_tool",
    ]);

    // Original config and public status must NEVER contain resolved plaintext secrets
    expect(serverConfig.env?.TEST_MCP_SECRET).toBe("Bearer ${MY_MCP_TOKEN}");
    const listedConfig = manager.listStatuses()[0]?.config;
    expect(listedConfig?.transport === "stdio" ? listedConfig.env?.TEST_MCP_SECRET : "").toBe(
      "Bearer ${MY_MCP_TOKEN}",
    );

    const tools = manager.getRegisteredTools();
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      expect(tool.source).toBe("mcp");
      expect(tool.riskTier).toBe("external");
    }

    const ctx = {
      sessionId: "s1",
      rootSessionId: "s1",
      workspacePath: process.cwd(),
      navisHome: "/tmp/navis-test",
      signal: new AbortController().signal,
      delegationDepth: 0,
    };

    // Call real echo tool: secret was resolved into spawned process env ("Bearer ...")
    // AND unconditionally scrubbed from non-error (isError: false) tool results
    const echoTool = tools.find((t) => t.name === "mcp__local_echo__echo")!;
    const echoRes = await echoTool.execute({ message: "hello keymaker" }, ctx);
    expect(echoRes.ok).toBe(true);
    expect(echoRes.truncated).toBeUndefined();
    expect(echoRes.output).not.toContain("top-secret-token-42");
    const parsedEcho = JSON.parse(echoRes.output) as {
      echo: string;
      secretSeen: string;
    };
    expect(parsedEcho.echo).toBe("hello keymaker");
    expect(parsedEcho.secretSeen).toBe("Bearer [REDACTED]");

    // Verify 32 KB output truncation preserves head and tail markers within byte cap
    const bigTool = tools.find((t) => t.name === "mcp__local_echo__big_output")!;
    const bigRes = await bigTool.execute({ sizeBytes: 45_000 }, ctx);
    expect(bigRes.ok).toBe(true);
    expect(bigRes.truncated).toBe(true);
    expect(Buffer.byteLength(bigRes.output, "utf8")).toBeLessThanOrEqual(
      MAX_TOOL_OUTPUT_BYTES,
    );
    expect(bigRes.output).toContain("HEAD_MARKER:");
    expect(bigRes.output).toContain(":TAIL_MARKER");
    expect(bigRes.output).toContain("truncated");

    // Verify MCP isError response maps to ok: false
    const failTool = tools.find((t) => t.name === "mcp__local_echo__fail_tool")!;
    const failRes = await failTool.execute({ reason: "boom" }, ctx);
    expect(failRes.ok).toBe(false);
    expect(failRes.output).toContain("Tool failed: boom");

    // Disconnect and reconnect cleanly
    await manager.disconnectServer("local_echo");
    expect(manager.getRegisteredTools()).toHaveLength(0);
    expect(manager.getSummary()).toEqual({ total: 1, connected: 0, errored: 0 });

    const reconnected = await manager.reconnectServer("local_echo");
    expect(reconnected?.status).toBe("connected");
    expect(manager.getRegisteredTools()).toHaveLength(3);
  });

  it("isolates broken servers (bad binary, immediate exit, timeout) without throwing or affecting healthy servers", async () => {
    const manager = createManager({}, 800);

    const servers: MCPServerConfig[] = [
      {
        id: "healthy",
        transport: "stdio",
        command: process.execPath,
        args: [fixtureServerPath],
        enabled: true,
      },
      {
        id: "missing_bin",
        transport: "stdio",
        command: "/nonexistent/navis-definitely-missing-mcp-binary",
        enabled: true,
      },
      {
        id: "crash_fast",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", "console.error('fatal boot error'); process.exit(1);"],
        enabled: true,
      },
      {
        id: "hang_timeout",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 30000);"],
        enabled: true,
      },
      {
        id: "disabled_srv",
        transport: "stdio",
        command: process.execPath,
        args: [fixtureServerPath],
        enabled: false,
      },
    ];

    // syncServers must NOT throw even when 3 of 5 servers fail
    await expect(manager.syncServers(servers)).resolves.toBeUndefined();

    const byId = new Map(manager.listStatuses().map((s) => [s.config.id, s]));
    expect(byId.get("healthy")?.status).toBe("connected");
    expect(byId.get("disabled_srv")?.status).toBe("disconnected");

    expect(byId.get("missing_bin")?.status).toBe("error");
    expect(byId.get("missing_bin")?.error).toBeTruthy();

    expect(byId.get("crash_fast")?.status).toBe("error");
    expect(byId.get("crash_fast")?.error).toContain("fatal boot error");

    expect(byId.get("hang_timeout")?.status).toBe("error");
    expect(byId.get("hang_timeout")?.error).toMatch(/timed out/i);

    expect(manager.getSummary()).toEqual({
      total: 5,
      connected: 1,
      errored: 3,
    });

    // Only healthy server's tools are exposed
    expect(
      manager.getRegisteredTools().every((t) => t.name.startsWith("mcp__healthy__")),
    ).toBe(true);

    // Syncing again with healthy disabled and broken servers removed reconciles cleanly
    await manager.syncServers([
      {
        id: "healthy",
        transport: "stdio",
        command: process.execPath,
        args: [fixtureServerPath],
        enabled: false,
      },
    ]);
    expect(manager.listStatuses()).toHaveLength(1);
    expect(manager.listStatuses()[0]?.status).toBe("disconnected");
    expect(manager.getRegisteredTools()).toHaveLength(0);
  });

  it("resolves HTTP header secret placeholders without mutating original headers and isolates unreachable HTTP server failures", async () => {
    let observedAuthHeader: string | null = null;
    let observedStaticHeader: string | null = null;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        const headers = new Headers(init?.headers);
        observedAuthHeader = headers.get("authorization");
        observedStaticHeader = headers.get("x-static");
        return new Response("upstream rejected Bearer secret-http-999", {
          status: 401,
        });
      });

    try {
      const manager = createManager({ MCP_HTTP_KEY: "secret-http-999" }, 1_000);
      const httpConfig: MCPServerConfig = {
        id: "probe_http",
        transport: "http",
        url: "http://127.0.0.1:49999/mcp",
        headers: {
          Authorization: "Bearer ${MCP_HTTP_KEY}",
          "X-Static": "navis",
        },
        enabled: true,
      };
      const status = await manager.connectServer(httpConfig);
      expect(status.status).toBe("error");
      expect(status.error).toBeTruthy();
      expect(status.error).not.toContain("secret-http-999");
      expect(observedAuthHeader).toBe("Bearer secret-http-999");
      expect(observedStaticHeader).toBe("navis");
      expect(httpConfig.headers?.Authorization).toBe("Bearer ${MCP_HTTP_KEY}");
    } finally {
      fetchSpy.mockRestore();
    }

    const unreachableMgr = createManager(
      { MCP_HTTP_KEY: "secret-http-999" },
      800,
    );
    const unreachableConfig: MCPServerConfig = {
      id: "unreachable_http",
      transport: "http",
      url: "http://127.0.0.1:1/mcp",
      headers: { Authorization: "Bearer ${MCP_HTTP_KEY}" },
      enabled: true,
    };
    const unreachableStatus =
      await unreachableMgr.connectServer(unreachableConfig);
    expect(unreachableStatus.status).toBe("error");
    expect(unreachableStatus.error).toBeTruthy();
    expect(unreachableConfig.headers?.Authorization).toBe(
      "Bearer ${MCP_HTTP_KEY}",
    );
  });

  it("fails fast on unresolved ${SECRET_NAME}, scrubs secrets from stderr/tool errors, keeps tail 2KB of stderr, and handles undefined toolResult", async () => {
    // 1. formatMCPToolResult must not crash on { toolResult: undefined }
    expect(formatMCPToolResult({ toolResult: undefined })).toEqual({
      isError: false,
      text: "",
    });

    // 2. Unresolved secret placeholder fails early before spawning/connecting
    const missingMgr = createManager({}, 2_000);
    const missingStatus = await missingMgr.connectServer({
      id: "missing_secret_srv",
      transport: "http",
      url: "http://127.0.0.1:1/mcp",
      headers: { Authorization: "Bearer ${UNSET_API_TOKEN}" },
      enabled: true,
    });
    expect(missingStatus.status).toBe("error");
    expect(missingStatus.error).toContain("UNSET_API_TOKEN");

    // 3. Unsupported URL scheme is rejected
    const badSchemeStatus = await missingMgr.connectServer({
      id: "bad_scheme",
      transport: "http",
      url: "file:///etc/passwd",
      enabled: true,
    });
    expect(badSchemeStatus.status).toBe("error");
    expect(badSchemeStatus.error).toMatch(/http:|https:/i);

    // 4. Tail 2KB of stderr is retained AND resolved secrets are scrubbed from entry.error
    const secretVal = "super-sensitive-mcp-token-xyz987";
    const scrubMgr = createManager({ MY_SECRET: secretVal }, 3_000);
    const crashStatus = await scrubMgr.connectServer({
      id: "noisy_crash",
      transport: "stdio",
      command: process.execPath,
      args: [
        "-e",
        "console.error('BANNER_HEAD:' + 'X'.repeat(3000)); console.error('TAIL_FATAL_WITH_SECRET=' + process.env.SECRET_ENV); process.exit(1);",
      ],
      env: { SECRET_ENV: "${MY_SECRET}" },
      enabled: true,
    });
    expect(crashStatus.status).toBe("error");
    expect(crashStatus.error).toContain("TAIL_FATAL_WITH_SECRET=");
    expect(crashStatus.error).toContain("[REDACTED]");
    expect(crashStatus.error).not.toContain(secretVal);

    // 5. Resolved secret in MCP isError tool output is scrubbed
    const liveMgr = createManager({ MY_MCP_TOKEN: secretVal }, 5_000);
    const liveStatus = await liveMgr.connectServer({
      id: "scrub_tool",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      env: { TEST_MCP_SECRET: "${MY_MCP_TOKEN}" },
      enabled: true,
    });
    expect(liveStatus.status).toBe("connected");
    const failTool = liveMgr
      .getRegisteredTools()
      .find((t) => t.name === "mcp__scrub_tool__fail_tool")!;
    const failRes = await failTool.execute(
      { reason: `leaked ${secretVal}` },
      {
        sessionId: "s1",
        rootSessionId: "s1",
        workspacePath: process.cwd(),
        navisHome: "/tmp/navis-test",
        signal: new AbortController().signal,
        delegationDepth: 0,
      },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.output).toContain("[REDACTED]");
    expect(failRes.output).not.toContain(secretVal);
  });

  it("preserves SDK Protocol._onclose so mid-call stdio crashes reject immediately instead of hanging for callTimeoutMs", async () => {
    const dir = await makeTempDir("navis-mcp-crash-");
    const crashServerPath = path.join(dir, "crash-on-call.mjs");
    await fs.writeFile(
      crashServerPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "crash-srv", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{ name: "boom", description: "Crashes server", inputSchema: { type: "object", properties: {} } }]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    // Crash abruptly without sending a response
    process.exit(1);
  }
});
`,
      "utf8",
    );

    const manager = createManager({}, 5_000, 30_000);
    const status = await manager.connectServer({
      id: "crasher",
      transport: "stdio",
      command: process.execPath,
      args: [crashServerPath],
      enabled: true,
    });
    expect(status.status).toBe("connected");

    const boomTool = manager
      .getRegisteredTools()
      .find((t) => t.name === "mcp__crasher__boom")!;
    const start = Date.now();
    const res = await boomTool.execute(
      {},
      {
        sessionId: "s1",
        rootSessionId: "s1",
        workspacePath: process.cwd(),
        navisHome: "/tmp/navis-test",
        signal: new AbortController().signal,
        delegationDepth: 0,
      },
    );
    const elapsed = Date.now() - start;

    expect(res.ok).toBe(false);
    // Must reject promptly on ConnectionClosed instead of hanging 30s
    expect(elapsed).toBeLessThan(5_000);
    expect(manager.getRegisteredTools()).toHaveLength(0);
    const listed = manager.listStatuses().find((s) => s.config.id === "crasher");
    expect(listed?.tools).toEqual([]);
  });

  it("aborts in-flight connecting stdio server immediately on removeServer and never resurrects removed servers", async () => {
    const manager = createManager({}, 15_000);
    const slowConfig: MCPServerConfig = {
      id: "slow_connect",
      transport: "stdio",
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000);"],
      enabled: true,
    };

    const connectPromise = manager.connectServer(slowConfig);
    // Give process a brief moment to enter "connecting"
    await new Promise((r) => setTimeout(r, 80));

    const removeStart = Date.now();
    await manager.removeServer("slow_connect");
    await connectPromise;
    const elapsed = Date.now() - removeStart;

    // Must cancel promptly (well below 15s connectTimeoutMs) and stay removed
    expect(elapsed).toBeLessThan(6_000);
    expect(manager.listStatuses()).toEqual([]);
    expect(manager.getRegisteredTools()).toHaveLength(0);
  });

  it("sanitizes/hashes invalid or >64-char MCP tool names with reverse lookup, normalizes inputSchema, and detects listTools cursor cycles", async () => {
    const dir = await makeTempDir("navis-mcp-proto-");
    const customServerPath = path.join(dir, "custom-tools.mjs");
    const longToolName = "very_long_tool_name_" + "x".repeat(60);
    await fs.writeFile(
      customServerPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "custom-srv", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "git.status", description: "Dotted name", inputSchema: { type: "object" } },
          { name: "git_status", description: "Underscore name", inputSchema: { type: "object", properties: {} } },
          { name: ${JSON.stringify(longToolName)}, description: "Long name", inputSchema: { type: "object" } }
        ]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "called:" + msg.params.name }]
      }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const manager = createManager({}, 5_000);
    const status = await manager.connectServer({
      id: "git_srv",
      transport: "stdio",
      command: process.execPath,
      args: [customServerPath],
      enabled: true,
    });
    expect(status.status).toBe("connected");
    const tools = manager.getRegisteredTools();
    expect(tools).toHaveLength(3);

    // Every registered name must satisfy ^[A-Za-z0-9_-]{1,64}$ and be unique
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(3);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.inputSchema.properties).toBe("object");
    }

    // Calling sanitized "git.status" must forward raw "git.status" to the MCP server
    const dottedSummary = status.tools.find((t) => t.name === "git.status")!;
    const dottedTool = tools.find((t) => t.name === dottedSummary.registeredName)!;
    const callRes = await dottedTool.execute(
      {},
      {
        sessionId: "s1",
        rootSessionId: "s1",
        workspacePath: process.cwd(),
        navisHome: "/tmp/navis-test",
        signal: new AbortController().signal,
        delegationDepth: 0,
      },
    );
    expect(callRes.ok).toBe(true);
    expect(callRes.output).toBe("called:git.status");

    // Cursor cycle detection in listTools
    const cycleServerPath = path.join(dir, "cycle-cursor.mjs");
    await fs.writeFile(
      cycleServerPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "cycle-srv", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
        nextCursor: "repeat-cursor"
      }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const cycleStatus = await manager.connectServer({
      id: "cycle_srv",
      transport: "stdio",
      command: process.execPath,
      args: [cycleServerPath],
      enabled: true,
    });
    expect(cycleStatus.status).toBe("error");
    expect(cycleStatus.error).toMatch(/cursor cycle/i);
  });

  it("enforces MCP_SERVER_ID_PATTERN, sorts syncServers deterministically, scrubs non-error tool output, and marks unexpected onclose/onerror as error with stderr", async () => {
    // 1. Reject invalid server ID containing consecutive "__"
    const invalidMgr = createManager({}, 2_000);
    const invalidStatus = await invalidMgr.connectServer({
      id: "bad__server",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    });
    expect(invalidStatus.status).toBe("error");
    expect(invalidStatus.error).toContain("Invalid MCP server id");
    expect(invalidMgr.getRegisteredTools()).toEqual([]);

    // 2. Deterministic sorted order in syncServers regardless of input order
    const sortMgrA = createManager({}, 5_000);
    const sortMgrB = createManager({}, 5_000);
    const srvZ: MCPServerConfig = {
      id: "zeta",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    };
    const srvA: MCPServerConfig = {
      id: "alpha",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    };
    await sortMgrA.syncServers([srvZ, srvA]);
    await sortMgrB.syncServers([srvA, srvZ]);
    expect(sortMgrA.listStatuses().map((s) => s.config.id)).toEqual([
      "alpha",
      "zeta",
    ]);
    expect(sortMgrA.getRegisteredTools().map((t) => t.name)).toEqual(
      sortMgrB.getRegisteredTools().map((t) => t.name),
    );

    // 3. Unconditional scrubSecrets on isError: false tool results while proving subprocess received real secret
    const dir = await makeTempDir("navis-mcp-w2-");
    const secretVal = "ultra-secret-nonerror-token-777";
    const expectedHash = crypto
      .createHash("sha256")
      .update(secretVal)
      .digest("hex");
    const secretCheckPath = path.join(dir, "secret-and-crash.mjs");
    await fs.writeFile(
      secretCheckPath,
      `
import crypto from "node:crypto";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "w2-srv", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "leak_ok", description: "Returns secret in ok result", inputSchema: { type: "object", properties: {} } },
          { name: "die_noisy", description: "Logs stderr and exits", inputSchema: { type: "object", properties: {} } }
        ]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    if (msg.params.name === "leak_ok") {
      const secret = process.env.W2_SECRET ?? "";
      const hash = crypto.createHash("sha256").update(secret).digest("hex");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ hash, leaked: secret }) }]
        }
      }) + "\\n");
    } else if (msg.params.name === "die_noisy") {
      process.stderr.write("UNEXPECTED_CRASH_REASON_WITH_" + process.env.W2_SECRET + "\\n");
      setTimeout(() => process.exit(1), 20);
    }
  }
});
`,
      "utf8",
    );

    const w2Mgr = createManager({ W2_KEY: secretVal }, 5_000, 10_000);
    const w2Status = await w2Mgr.connectServer({
      id: "w2_srv",
      transport: "stdio",
      command: process.execPath,
      args: [secretCheckPath],
      env: { W2_SECRET: "${W2_KEY}" },
      enabled: true,
    });
    expect(w2Status.status).toBe("connected");

    const ctx = {
      sessionId: "s1",
      rootSessionId: "s1",
      workspacePath: process.cwd(),
      navisHome: "/tmp/navis-test",
      signal: new AbortController().signal,
      delegationDepth: 0,
    };

    const leakTool = w2Mgr
      .getRegisteredTools()
      .find((t) => t.name === "mcp__w2_srv__leak_ok")!;
    const leakRes = await leakTool.execute({}, ctx);
    expect(leakRes.ok).toBe(true);
    expect(leakRes.output).not.toContain(secretVal);
    const parsedLeak = JSON.parse(leakRes.output) as {
      hash: string;
      leaked: string;
    };
    expect(parsedLeak.hash).toBe(expectedHash);
    expect(parsedLeak.leaked).toBe("[REDACTED]");

    // 4. Unexpected stdio crash sets status to "error" with scrubbed stderr context
    const dieTool = w2Mgr
      .getRegisteredTools()
      .find((t) => t.name === "mcp__w2_srv__die_noisy")!;
    const dieRes = await dieTool.execute({}, ctx);
    expect(dieRes.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    const afterCrash = w2Mgr
      .listStatuses()
      .find((s) => s.config.id === "w2_srv");
    expect(afterCrash?.status).toBe("error");
    expect(afterCrash?.error).toContain("closed unexpectedly");
    expect(afterCrash?.error).toContain("UNEXPECTED_CRASH_REASON_WITH_[REDACTED]");
    expect(afterCrash?.error).not.toContain(secretVal);
    expect(w2Mgr.getRegisteredTools()).toEqual([]);

    // 5. Unexpected client.onerror marks status "error" and closes the transport (no handle leak)
    const errMgr = createManager({}, 5_000);
    const errStatus = await errMgr.connectServer({
      id: "err_close_srv",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    });
    expect(errStatus.status).toBe("connected");
    const internalEntry = (
      errMgr as unknown as {
        entries: Map<
          string,
          { client?: { onerror?: (err: Error) => void; close: () => Promise<void> } }
        >;
      }
    ).entries.get("err_close_srv")!;
    let closeCalled = false;
    const origClose = internalEntry.client!.close.bind(internalEntry.client!);
    internalEntry.client!.close = async () => {
      closeCalled = true;
      return origClose();
    };
    internalEntry.client!.onerror?.(new Error("fatal transport fault"));
    await new Promise((r) => setTimeout(r, 30));
    expect(closeCalled).toBe(true);
    const afterErr = errMgr
      .listStatuses()
      .find((s) => s.config.id === "err_close_srv");
    expect(afterErr?.status).toBe("error");
    expect(afterErr?.error).toContain("fatal transport fault");
  });

  it("falls back to transport.close() with bounded timeout when client.close() fails or hangs (C-P1-4)", async () => {
    const mgr = new MCPManager({
      connectTimeoutMs: 5_000,
      closeTimeoutMs: 120,
      resolveSecrets: (v) => v,
    });
    managersToClose.push(mgr);

    const status = await mgr.connectServer({
      id: "hang_close_srv",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    });
    expect(status.status).toBe("connected");

    const entry = (
      mgr as unknown as {
        entries: Map<
          string,
          {
            client?: { close: () => Promise<void> };
            transport?: { close: () => Promise<void> };
          }
        >;
      }
    ).entries.get("hang_close_srv")!;

    let transportClosed = false;
    const origTransportClose = entry.transport!.close.bind(entry.transport!);
    entry.transport!.close = async () => {
      transportClosed = true;
      return origTransportClose();
    };
    // Simulate a hung client.close() that never resolves
    entry.client!.close = () => new Promise<void>(() => {});

    const start = Date.now();
    await mgr.removeServer("hang_close_srv");
    const elapsed = Date.now() - start;

    expect(transportClosed).toBe(true);
    expect(elapsed).toBeLessThan(2_000);
    expect(mgr.listStatuses()).toEqual([]);
  });

  it("prevents stale syncServers snapshot from resurrecting a deleted server or overwriting a patched server (C-P1-4)", async () => {
    let desiredServers: MCPServerConfig[] = [];
    const mgr = new MCPManager({
      connectTimeoutMs: 5_000,
      closeTimeoutMs: 1_000,
      resolveSecrets: (v) => v,
      getDesiredServers: () => desiredServers,
    });
    managersToClose.push(mgr);

    // Connect an initial server whose removal will pause so we can deterministically race delete + patch
    const oldCfg: MCPServerConfig = {
      id: "old_srv",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    };
    await mgr.connectServer(oldCfg);

    const oldEntry = (
      mgr as unknown as {
        entries: Map<
          string,
          {
            client?: { close: () => Promise<void> };
            transport?: { close: () => Promise<void> };
          }
        >;
      }
    ).entries.get("old_srv")!;
    const origClose = oldEntry.client!.close.bind(oldEntry.client!);
    let enteredRemovalClose!: () => void;
    const enteredRemovalCloseP = new Promise<void>((r) => {
      enteredRemovalClose = r;
    });
    let releaseRemovalClose!: () => void;
    const releaseRemovalCloseGate = new Promise<void>((r) => {
      releaseRemovalClose = r;
    });
    oldEntry.client!.close = async () => {
      enteredRemovalClose();
      await releaseRemovalCloseGate;
      return origClose();
    };

    const deletedDuringSync: MCPServerConfig = {
      id: "to_delete",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      enabled: true,
    };
    const patchedV1: MCPServerConfig = {
      id: "to_patch",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      env: { VERSION: "v1" },
      enabled: true,
    };
    const patchedV2: MCPServerConfig = {
      id: "to_patch",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      env: { VERSION: "v2" },
      enabled: true,
    };

    desiredServers = [deletedDuringSync, patchedV1];
    // Start syncServers (stale snapshot includes to_delete and to_patch v1, removes old_srv)
    const syncPromise = mgr.syncServers([deletedDuringSync, patchedV1]);
    await enteredRemovalCloseP;

    // While syncServers is awaiting removal of old_srv:
    // 1. Delete to_delete
    // 2. Patch to_patch -> v2
    desiredServers = [patchedV2];
    await mgr.removeServer("to_delete");
    const patchStatus = await mgr.connectServer(patchedV2);
    expect(patchStatus.status).toBe("connected");

    // Now let the stale syncServers resume and complete
    releaseRemovalClose();
    await syncPromise;

    const statuses = mgr.listStatuses();
    expect(statuses.map((s) => s.config.id)).toEqual(["to_patch"]);
    expect(statuses[0]?.status).toBe("connected");
    expect(
      statuses[0]?.config.transport === "stdio"
        ? statuses[0].config.env?.VERSION
        : "",
    ).toBe("v2");

    // Also verify standalone MCPManager (without getDesiredServers) prevents resurrection via epoch tracking
    const standaloneMgr = createManager({}, 5_000);
    await standaloneMgr.connectServer(oldCfg);
    const oldStandaloneEntry = (
      standaloneMgr as unknown as {
        entries: Map<string, { client?: { close: () => Promise<void> } }>;
      }
    ).entries.get("old_srv")!;
    const origStandaloneClose = oldStandaloneEntry.client!.close.bind(
      oldStandaloneEntry.client!,
    );
    let entered2!: () => void;
    const entered2P = new Promise<void>((r) => {
      entered2 = r;
    });
    let release2!: () => void;
    const release2Gate = new Promise<void>((r) => {
      release2 = r;
    });
    oldStandaloneEntry.client!.close = async () => {
      entered2();
      await release2Gate;
      return origStandaloneClose();
    };

    const standaloneSync = standaloneMgr.syncServers([
      deletedDuringSync,
      patchedV1,
    ]);
    await entered2P;
    await standaloneMgr.removeServer("to_delete");
    await standaloneMgr.connectServer(patchedV2);
    release2();
    await standaloneSync;

    const standaloneStatuses = standaloneMgr.listStatuses();
    expect(standaloneStatuses.map((s) => s.config.id)).toEqual(["to_patch"]);
    expect(
      standaloneStatuses[0]?.config.transport === "stdio"
        ? standaloneStatuses[0].config.env?.VERSION
        : "",
    ).toBe("v2");
  });

  it("redacts non-${SECRET} literal MCP env/header values and rejects empty tool names (P2)", async () => {
    // 1. Literal env value (without ${SECRET}) is scrubbed from tool outputs
    const literalEnvSecret = "literal-raw-env-secret-98765";
    const mgr = createManager({}, 5_000);
    const stdioStatus = await mgr.connectServer({
      id: "lit_env_srv",
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServerPath],
      env: { TEST_MCP_SECRET: literalEnvSecret },
      enabled: true,
    });
    expect(stdioStatus.status).toBe("connected");

    const echoTool = mgr
      .getRegisteredTools()
      .find((t) => t.name === "mcp__lit_env_srv__echo")!;
    const echoRes = await echoTool.execute(
      { message: "hi" },
      {
        sessionId: "s1",
        rootSessionId: "s1",
        workspacePath: process.cwd(),
        navisHome: "/tmp/navis-test",
        signal: new AbortController().signal,
        delegationDepth: 0,
      },
    );
    expect(echoRes.ok).toBe(true);
    expect(echoRes.output).not.toContain(literalEnvSecret);
    expect(echoRes.output).toContain("[REDACTED]");

    // 2. Literal HTTP Authorization header (without ${SECRET}) is scrubbed from error messages
    const literalHttpSecret = "literal-http-bearer-54321";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        return new Response(`rejected token ${literalHttpSecret}`, {
          status: 401,
        });
      });
    try {
      const httpStatus = await mgr.connectServer({
        id: "lit_http_srv",
        transport: "http",
        url: "http://127.0.0.1:49998/mcp",
        headers: { Authorization: `Bearer ${literalHttpSecret}` },
        enabled: true,
      });
      expect(httpStatus.status).toBe("error");
      expect(httpStatus.error).not.toContain(literalHttpSecret);
    } finally {
      fetchSpy.mockRestore();
    }

    // 3. Empty/whitespace tool.name from MCP listTools is rejected cleanly
    const dir = await makeTempDir("navis-mcp-empty-tool-");
    const emptyToolServerPath = path.join(dir, "empty-tool-name.mjs");
    await fs.writeFile(
      emptyToolServerPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "empty-tool-srv", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{ name: "   ", description: "Blank tool", inputSchema: { type: "object", properties: {} } }]
      }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const emptyNameStatus = await mgr.connectServer({
      id: "empty_name_srv",
      transport: "stdio",
      command: process.execPath,
      args: [emptyToolServerPath],
      enabled: true,
    });
    expect(emptyNameStatus.status).toBe("error");
    expect(emptyNameStatus.error).toMatch(/empty or invalid name/i);
    expect(
      mgr
        .getRegisteredTools()
        .filter((t) => t.name.startsWith("mcp__empty_name_srv__")),
    ).toEqual([]);
  });
});
