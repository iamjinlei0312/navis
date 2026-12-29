import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { MAX_TOOL_OUTPUT_BYTES } from "@navis/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalCancelledError,
  ApprovalGate,
} from "../../src/approval/index.js";
import {
  MAX_TEXT_FILE_BYTES,
  ToolRegistry,
  checkPathBoundary,
  checkShellCommandBoundary,
  createBuiltinTools,
  createGrepSearchTool,
  extractShellExecutableToken,
  getProtectedNavisPaths,
  isInsideDirectory,
  isProtectedNavisPath,
  truncateToolOutput,
  type ToolExecutionContext,
} from "../../src/tools/index.js";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("Built-in tools, path boundary guard, and truncation", () => {
  let workspace: string;
  let navisHome: string;
  let outsideDir: string;
  let registry: ToolRegistry;
  let ctx: ToolExecutionContext;

  beforeEach(async () => {
    workspace = await makeTempDir("navis-tools-ws-");
    navisHome = await makeTempDir("navis-tools-home-");
    outsideDir = await makeTempDir("navis-tools-out-");

    await fs.mkdir(path.join(workspace, "src"), { recursive: true });
    await fs.mkdir(path.join(workspace, "node_modules", "pkg"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspace, "src", "hello.ts"),
      "export function greet(name: string) {\n  return `Hello, ${name}!`;\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(workspace, "node_modules", "pkg", "index.js"),
      "ignored content",
      "utf8",
    );
    await fs.writeFile(
      path.join(navisHome, "secrets.json"),
      '{"API_KEY":"top-secret"}',
      "utf8",
    );
    await fs.writeFile(
      path.join(navisHome, "daemon.json"),
      '{"token":"secret-token"}',
      "utf8",
    );
    await fs.writeFile(
      path.join(outsideDir, "secret.txt"),
      "outside data",
      "utf8",
    );

    registry = new ToolRegistry();
    registry.registerMany(createBuiltinTools());

    ctx = {
      sessionId: "ses_root",
      rootSessionId: "ses_root",
      workspacePath: workspace,
      navisHome,
      signal: new AbortController().signal,
      delegationDepth: 0,
    };
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(navisHome, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it("executes all 6 built-in tools cleanly inside workspace", async () => {
    // 1. list_dir ignores node_modules
    const listRes = await registry.get("list_dir")!.execute({}, ctx);
    expect(listRes.ok).toBe(true);
    expect(listRes.output).toContain("src/");
    expect(listRes.output).toContain("src/hello.ts");
    expect(listRes.output).not.toContain("node_modules");

    // 2. read_file with line range
    const readRes = await registry
      .get("read_file")!
      .execute({ path: "src/hello.ts", startLine: 1, endLine: 2 }, ctx);
    expect(readRes.ok).toBe(true);
    expect(readRes.output).toContain("1: export function greet");
    expect(readRes.output).toContain("2:   return");
    expect(readRes.output).not.toContain("3: }");

    // 3. grep_search (ignores node_modules)
    const grepRes = await registry
      .get("grep_search")!
      .execute({ pattern: "greet" }, ctx);
    expect(grepRes.ok).toBe(true);
    expect(grepRes.output).toContain("src/hello.ts:1:");

    // 4. write_file with diff preview
    const writeTool = registry.get("write_file")!;
    const writePreview = await writeTool.preview!(
      { path: "notes/todo.txt", content: "line 1\nline 2\n" },
      ctx,
    );
    expect(writePreview).toContain("+++ b/notes/todo.txt");
    expect(writePreview).toContain("+line 1");

    const writeRes = await writeTool.execute(
      { path: "notes/todo.txt", content: "line 1\nline 2\n" },
      ctx,
    );
    expect(writeRes.ok).toBe(true);
    expect(
      await fs.readFile(path.join(workspace, "notes/todo.txt"), "utf8"),
    ).toBe("line 1\nline 2\n");

    // 5. edit_file with exact match, duplicate-match ambiguity rejection, replaceAll, and diff preview
    const editTool = registry.get("edit_file")!;
    const editPreview = await editTool.preview!(
      { path: "notes/todo.txt", oldText: "line 2", newText: "line TWO ($&)" },
      ctx,
    );
    expect(editPreview).toContain("-line 2");
    expect(editPreview).toContain("+line TWO ($&)");

    const editRes = await editTool.execute(
      { path: "notes/todo.txt", oldText: "line 2", newText: "line TWO ($&)" },
      ctx,
    );
    expect(editRes.ok).toBe(true);
    expect(
      await fs.readFile(path.join(workspace, "notes/todo.txt"), "utf8"),
    ).toBe("line 1\nline TWO ($&)\n");

    const missingRes = await editTool.execute(
      { path: "notes/todo.txt", oldText: "nonexistent", newText: "x" },
      ctx,
    );
    expect(missingRes.ok).toBe(false);

    // Duplicate match rejected unless replaceAll: true
    await fs.writeFile(
      path.join(workspace, "notes/dup.txt"),
      "alpha\nbeta\nalpha\n",
      "utf8",
    );
    const dupFail = await editTool.execute(
      { path: "notes/dup.txt", oldText: "alpha", newText: "omega" },
      ctx,
    );
    expect(dupFail.ok).toBe(false);
    expect(dupFail.output).toContain("matched 2 times");
    expect(
      await fs.readFile(path.join(workspace, "notes/dup.txt"), "utf8"),
    ).toBe("alpha\nbeta\nalpha\n");

    const dupOk = await editTool.execute(
      {
        path: "notes/dup.txt",
        oldText: "alpha",
        newText: "omega",
        replaceAll: true,
      },
      ctx,
    );
    expect(dupOk.ok).toBe(true);
    expect(dupOk.output).toContain("2 replacement(s)");
    expect(
      await fs.readFile(path.join(workspace, "notes/dup.txt"), "utf8"),
    ).toBe("omega\nbeta\nomega\n");

    // 6. run_shell executes in cwd = workspacePath
    const shellTool = registry.get("run_shell")!;
    const shellRes = await shellTool.execute({ command: "pwd" }, ctx);
    expect(shellRes.ok).toBe(true);
    const realWs = await fs.realpath(workspace);
    expect(shellRes.output).toContain(realWs);
  });

  it("kills run_shell child process cleanly on timeout and AbortSignal", async () => {
    const shellTool = registry.get("run_shell")!;

    // Timeout
    const timedOut = await shellTool.execute(
      { command: "sleep 5", timeoutMs: 150 },
      ctx,
    );
    expect(timedOut.ok).toBe(false);
    expect(timedOut.output).toContain("timed out");

    // AbortSignal
    const controller = new AbortController();
    const abortCtx: ToolExecutionContext = { ...ctx, signal: controller.signal };
    setTimeout(() => controller.abort(), 120);
    const aborted = await shellTool.execute(
      { command: "sleep 5", timeoutMs: 5000 },
      abortCtx,
    );
    expect(aborted.ok).toBe(false);
    expect(aborted.output).toContain("aborted");
  });

  it("detects relative, absolute, symlink, dangling symlink, ELOOP, EACCES, and protected $NAVIS_HOME escapes (C1 & H1)", async () => {
    // Inside workspace -> safe (including '..'-prefixed filenames like ..notes)
    const inside = await checkPathBoundary("src/hello.ts", workspace, navisHome);
    expect(inside.escape).toBe(false);

    await fs.writeFile(path.join(workspace, "..notes"), "dotdot file", "utf8");
    expect(
      isInsideDirectory(
        path.join(workspace, "..notes"),
        workspace,
      ),
    ).toBe(true);
    const dotDotFile = await checkPathBoundary("..notes", workspace, navisHome);
    expect(dotDotFile.escape).toBe(false);

    // Relative .. escape
    const relEscape = await checkPathBoundary(
      "../outside.txt",
      workspace,
      navisHome,
    );
    expect(relEscape.escape).toBe(true);

    // Symlink inside workspace pointing outside (existing and non-existent child)
    const linkDir = path.join(workspace, "link_out");
    await fs.symlink(outsideDir, linkDir);
    const symlinkExisting = await checkPathBoundary(
      "link_out/secret.txt",
      workspace,
      navisHome,
    );
    expect(symlinkExisting.escape).toBe(true);

    const symlinkNewFile = await checkPathBoundary(
      "link_out/new-file.txt",
      workspace,
      navisHome,
    );
    expect(symlinkNewFile.escape).toBe(true);

    // C1: Dangling symlink pointing to non-existent file outside workspace MUST escape!
    const danglingTarget = path.join(outsideDir, "created-via-dangling.txt");
    await fs.symlink(danglingTarget, path.join(workspace, "dangling_out"));
    const danglingCheck = await checkPathBoundary(
      "dangling_out",
      workspace,
      navisHome,
    );
    expect(danglingCheck.escape).toBe(true);

    // write_file.execute MUST refuse to write through unapproved dangling symlink
    const danglingWrite = await registry
      .get("write_file")!
      .execute({ path: "dangling_out", content: "pwned" }, ctx);
    expect(danglingWrite.ok).toBe(false);
    await expect(fs.access(danglingTarget)).rejects.toThrow();

    // C1: Dangling symlink pointing to non-existent $NAVIS_HOME/secrets.json MUST flag protected file!
    const emptyNavisHome = await makeTempDir("navis-empty-home-");
    try {
      await fs.symlink(
        path.join(emptyNavisHome, "secrets.json"),
        path.join(workspace, "dangling_secret"),
      );
      const danglingSecretCheck = await checkPathBoundary(
        "dangling_secret",
        workspace,
        emptyNavisHome,
      );
      expect(danglingSecretCheck.escape).toBe(true);
      expect(danglingSecretCheck.reason).toContain("secrets.json");

      // H1: Non-existent protected file uppercase check on darwin/win32
      if (process.platform === "darwin" || process.platform === "win32") {
        const upperSecrets = await checkPathBoundary(
          "SECRETS.JSON",
          emptyNavisHome,
          emptyNavisHome,
        );
        expect(upperSecrets.escape).toBe(true);
        expect(upperSecrets.reason).toContain("secrets.json");

        const upperDaemon = await checkPathBoundary(
          "DAEMON.JSON",
          emptyNavisHome,
          emptyNavisHome,
        );
        expect(upperDaemon.escape).toBe(true);
        expect(upperDaemon.reason).toContain("daemon.json");
      }
    } finally {
      await fs.rm(emptyNavisHome, { recursive: true, force: true });
    }

    // C1: Symlink loop (ELOOP) MUST fail closed (escape: true)
    await fs.symlink(
      path.join(workspace, "loop_b"),
      path.join(workspace, "loop_a"),
    );
    await fs.symlink(
      path.join(workspace, "loop_a"),
      path.join(workspace, "loop_b"),
    );
    const loopCheck = await checkPathBoundary("loop_a", workspace, navisHome);
    expect(loopCheck.escape).toBe(true);

    // C1: Unreadable directory (EACCES) MUST fail closed (escape: true)
    if (process.getuid?.() !== 0) {
      const lockedDir = path.join(workspace, "locked_dir");
      await fs.mkdir(lockedDir, { recursive: true });
      await fs.symlink(outsideDir, path.join(lockedDir, "hidden_escape"));
      await fs.chmod(lockedDir, 0o000);
      try {
        const lockedCheck = await checkPathBoundary(
          "locked_dir/hidden_escape",
          workspace,
          navisHome,
        );
        expect(lockedCheck.escape).toBe(true);
      } finally {
        await fs.chmod(lockedDir, 0o700);
      }
    }

    // Protected $NAVIS_HOME files even when workspacePath IS navisHome!
    const secretsCheck = await checkPathBoundary(
      "secrets.json",
      navisHome,
      navisHome,
    );
    expect(secretsCheck.escape).toBe(true);
    expect(secretsCheck.reason).toContain("secrets.json");

    const daemonCheck = await checkPathBoundary(
      path.join(navisHome, "daemon.json"),
      navisHome,
      navisHome,
    );
    expect(daemonCheck.escape).toBe(true);
    expect(daemonCheck.reason).toContain("daemon.json");

    // H1: Hardened shell boundary detection (case-insensitive, globs, quote splits, archives, $NAVIS_HOME)
    const shellPayloads = [
      `cat ${navisHome}/secrets.json`,
      `cat ${navisHome}/SECRETS.JSON`,
      `cat ${navisHome}/sec*`,
      `tar czf - ${navisHome}`,
      `cat ~/.navis/SECRETS.JSON`,
      `cat ~/.navis/sec*`,
      `cat ~/.navis/*`,
      `cat ~/.navis/sec''rets.json`,
      `cat ~/.navis/s\\ecrets.json`,
      `tar czf - ~/.navis`,
      `cat $NAVIS_HOME/secrets.json`,
      `cat \${NAVIS_HOME}/sec*`,
      `cat SECRETS.JSON`,
    ];
    for (const cmd of shellPayloads) {
      const res = await checkShellCommandBoundary(cmd, navisHome, workspace);
      expect(res.escape, `expected escape=true for: ${cmd}`).toBe(true);
    }

    // Normal benign shell commands do not falsely trigger boundary escape
    for (const benign of ["pnpm test", "git status", "ls -la src", "ls src/*.ts", "echo $HOME"]) {
      const res = await checkShellCommandBoundary(benign, navisHome, workspace);
      expect(res.escape, `expected escape=false for: ${benign}`).toBe(false);
    }

    // Wave 2: glob/wildcard and variable-expansion shell escapes
    const globAndVarPayloads = [
      "cat ~/.navi?/secret?.json",
      "cat ~/.[n]avis/secrets.json",
      "cat ~/.nav[i]s/daemo?.json",
      "cat ~/.*/secret?.json",
      "cat $NAVIS_HOME/secret*",
      "cat $HOME/.navi?/secret*.json",
      "cat ${HOME}/.nav[i]s/daem*",
      "cat ~/.$DIR/file.txt",
      "cat ~/.nav$SUFFIX/config",
      "cat $SECRETS_FILE",
      "cat secret?.json",
      "cat [s]ecrets.json",
      "cat daemo?.json",
    ];
    for (const cmd of globAndVarPayloads) {
      const res = await checkShellCommandBoundary(cmd, navisHome, workspace);
      expect(res.escape, `expected escape=true for: ${cmd}`).toBe(true);
    }
  });

  it("handles macOS NFC/NFD and case-insensitive path comparisons without false escapes or protected-file bypasses", async () => {
    if (process.platform !== "darwin") {
      return;
    }

    // macOS case variants inside workspace must NOT falsely trigger boundary escape
    const upperWorkspace = workspace.toUpperCase();
    expect(
      isInsideDirectory(path.join(workspace, "src", "hello.ts"), upperWorkspace),
    ).toBe(true);
    const caseCheck = await checkPathBoundary(
      "src/hello.ts",
      upperWorkspace,
      navisHome,
    );
    expect(caseCheck.escape).toBe(false);

    // macOS NFC vs NFD normalization in isInsideDirectory and protected $NAVIS_HOME checks
    const nfcDir = path.join(workspace, "caf\u00e9");
    const nfdDir = path.join(workspace, "cafe\u0301");
    expect(isInsideDirectory(path.join(nfdDir, "notes.txt"), nfcDir)).toBe(true);
    expect(isInsideDirectory(path.join(nfcDir, "notes.txt"), nfdDir)).toBe(true);

    const nfcHome = path.join(workspace, "navis-caf\u00e9-home");
    const nfdHome = path.join(workspace, "navis-cafe\u0301-home");
    await fs.mkdir(nfcHome, { recursive: true });
    await fs.writeFile(path.join(nfcHome, "secrets.json"), '{"K":"V"}', "utf8");

    const protectedPaths = await getProtectedNavisPaths(nfcHome);
    const canonicalNfdHome = path.join(
      await fs.realpath(workspace),
      "navis-cafe\u0301-home",
    );
    expect(
      isProtectedNavisPath(
        path.join(canonicalNfdHome, "SECRETS.JSON"),
        protectedPaths,
      ),
    ).toBe(true);
    const nfdEscape = await checkPathBoundary(
      path.join(nfdHome, "SECRETS.JSON"),
      workspace,
      nfcHome,
    );
    expect(nfdEscape.escape).toBe(true);
    expect(nfdEscape.reason).toContain("secrets.json");
  });

  it("truncates output exceeding MAX_TOOL_OUTPUT_BYTES cleanly without splitting multi-byte UTF-8", () => {
    const big = `${"A".repeat(20_000)}MIDDLE${"Z".repeat(25_000)}`;
    const result = truncateToolOutput(big, MAX_TOOL_OUTPUT_BYTES);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(
      MAX_TOOL_OUTPUT_BYTES,
    );
    expect(result.output.startsWith("AAAA")).toBe(true);
    expect(result.output.endsWith("ZZZZ")).toBe(true);
    expect(result.output).toContain("output truncated");

    // Multi-byte CJK & 4-byte emoji must never produce replacement characters
    const unicodeBig = `${"你好世界🚀".repeat(4000)}END`;
    const uniResult = truncateToolOutput(unicodeBig, 4096);
    expect(uniResult.truncated).toBe(true);
    expect(Buffer.byteLength(uniResult.output, "utf8")).toBeLessThanOrEqual(
      4096,
    );
    expect(uniResult.output).not.toContain("\uFFFD");
  });

  it("extracts executable token safely for run_shell and rejects compound/metacharacter/path-spoof commands (C2)", () => {
    expect(extractShellExecutableToken("pnpm test")).toBe("pnpm");
    expect(extractShellExecutableToken("NODE_ENV=test git status")).toBe("git");
    expect(extractShellExecutableToken('"npm" run build')).toBe("npm");
    expect(
      extractShellExecutableToken("git diff packages/core/src/index.ts"),
    ).toBe("git");

    // All C2 bypass payloads MUST return undefined (refuse executable-level allow_session)
    const unsafeCommands = [
      "pnpm test && rm -rf ~",
      "pnpm test || rm -rf ~",
      "pnpm test; rm -rf ~",
      "pnpm test\nrm -rf ~",
      "pnpm test\rrm -rf ~",
      "FOO=$(id) pnpm test",
      "FOO=`id` pnpm test",
      "FOO=$BAR pnpm test",
      "PATH=/tmp/evil pnpm test",
      "DYLD_INSERT_LIBRARIES=/tmp/x.dylib pnpm test",
      "pnpm $(evil)",
      "pnpm `evil`",
      "pnpm test > ~/.zshrc",
      "pnpm test < /etc/passwd",
      "./evil/pnpm",
      "/usr/bin/git status",
      "(pnpm test)",
      "{ pnpm test; }",
      "echo 'unterminated",
      // Wave 2: glob/tilde/variable metacharacters
      "rm *.txt",
      "ls src/?",
      "cat [a].txt",
      "ls ~",
      "echo $HOME",
      // Wave 2: dangerous env overrides
      "GIT_EXEC_PATH=/tmp/evil git status",
      "GIT_SSH_COMMAND=evil git fetch",
      "GIT_PAGER=evil git log",
      "GIT_CONFIG_PARAMETERS=evil git status",
      "GIT_CONFIG_GLOBAL=/tmp/evil git status",
      "GIT_CONFIG_SYSTEM=/tmp/evil git status",
      "GIT_CONFIG_COUNT=1 git status",
      "GIT_CONFIG_KEY_0=core.fsmonitor git status",
      "PYTHONPATH=/tmp/evil python3 -m unittest",
      "NODE_PATH=/tmp/evil node index.js",
      "npm_config_script_shell=/tmp/evil npm test",
      // Wave 2: wrapper executables
      "env git status",
      "sh -c true",
      "bash -c true",
      "zsh -c true",
      "dash -c true",
      "ksh -c true",
      "fish -c true",
      "xargs rm",
      "command ls",
      "exec ls",
      "eval ls",
      "nohup ls",
      "nice ls",
      "timeout 5 ls",
    ];
    for (const cmd of unsafeCommands) {
      expect(
        extractShellExecutableToken(cmd),
        `expected undefined for: ${cmd}`,
      ).toBeUndefined();
    }
  });

  it("scrubs expanded common secrets and sensitive suffix env vars from run_shell child env", async () => {
    const vars: Record<string, string> = {
      GITHUB_TOKEN: "ghp_secret_1",
      GH_TOKEN: "gho_secret_2",
      NPM_TOKEN: "npm_secret_3",
      AUTH_TOKEN: "auth_secret_4",
      CLIENT_SECRET: "client_secret_5",
      JWT_SECRET: "jwt_secret_6",
      PRIVATE_KEY: "priv_key_7",
      DATABASE_URL: "postgres://user:pass@host/db",
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      CUSTOM_SERVICE_TOKEN: "svc_tok_8",
      DB_PASSWORD: "db_pass_9",
      LEGACY_PASSWD: "legacy_pw_10",
      SIGNING_PRIVATE_KEY: "sign_pk_11",
      CLOUD_ACCESS_KEY: "cloud_ak_12",
      EXT_CREDENTIAL: "ext_cred_13",
      NAVIS_SAFE_FLAG: "keep-safe-flag",
    };
    const prev = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(vars)) {
      prev.set(k, process.env[k]);
      process.env[k] = v;
    }

    try {
      const shellTool = registry.get("run_shell")!;
      const res = await shellTool.execute(
        {
          command: `${JSON.stringify(process.execPath)} -e 'const keys = ${JSON.stringify(Object.keys(vars))}; console.log(JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k] ?? null]))));'`,
        },
        ctx,
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain('"NAVIS_SAFE_FLAG":"keep-safe-flag"');
      for (const [k, v] of Object.entries(vars)) {
        if (k === "NAVIS_SAFE_FLAG") continue;
        expect(res.output, `expected ${k} to be scrubbed`).not.toContain(v);
      }
    } finally {
      for (const [k, v] of prev.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("blocks write_file to special files (FIFO) and never mkdirs outside workspace before boundary checks", async () => {
    const writeTool = registry.get("write_file")!;

    // Unapproved escape to a nested new directory outside workspace must NOT create that directory
    const outsideNestedDir = path.join(outsideDir, "must-not-be-created");
    const escRes = await writeTool.execute(
      {
        path: path.join(outsideNestedDir, "file.txt"),
        content: "nope",
      },
      ctx,
    );
    expect(escRes.ok).toBe(false);
    expect(escRes.output).toContain("Blocked by workspace boundary check");
    await expect(fs.access(outsideNestedDir)).rejects.toThrow();

    // Existing FIFO inside workspace must be rejected immediately via lstat without hanging
    if (process.platform !== "win32") {
      const fifoPath = path.join(workspace, "test.fifo");
      await execFileAsync("mkfifo", [fifoPath]);
      const fifoRes = await writeTool.execute(
        { path: "test.fifo", content: "would-hang-if-opened" },
        ctx,
      );
      expect(fifoRes.ok).toBe(false);
      expect(fifoRes.output).toContain("special file");
    }
  });

  it("guards grep_search regex mode against oversized patterns and catastrophic nested quantifiers (ReDoS)", async () => {
    const grepTool = registry.get("grep_search")!;

    // Oversized regex (>500 chars) rejected cleanly
    const tooLongRegex = await grepTool.execute(
      { pattern: "a".repeat(501), regex: true },
      ctx,
    );
    expect(tooLongRegex.ok).toBe(false);
    expect(tooLongRegex.output).toContain("500");

    // Catastrophic nested quantifier patterns rejected cleanly without hanging
    const badPatterns = [
      "(a+)+$",
      "([a-z]+)*$",
      "(a+){2,10}",
      "((a+b)+c)+",
      "(a|a)+$",
      "(|a)+$",
      "(?:.*a)+$",
    ];
    for (const pat of badPatterns) {
      const res = await grepTool.execute({ pattern: pat, regex: true }, ctx);
      expect(res.ok, `expected rejection for regex: ${pat}`).toBe(false);
      expect(res.output).toContain("Regex rejected");
    }

    // Valid benign regex still works cleanly
    const goodRegex = await grepTool.execute(
      { pattern: "export\\s+(async\\s+)?function\\s+greet", regex: true },
      ctx,
    );
    expect(goodRegex.ok).toBe(true);
    expect(goodRegex.output).toContain("src/hello.ts:1:");
  });

  it("strips host provider API keys and configured secret env vars from run_shell child env (#10-13)", async () => {
    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevDeepSeek = process.env.DEEPSEEK_API_KEY;
    const prevCustom = process.env.MY_CUSTOM_NAVIS_CRED;
    const prevBenign = process.env.NAVIS_TEST_BENIGN_VAR;

    process.env.OPENAI_API_KEY = "sk-openai-leak-check";
    process.env.DEEPSEEK_API_KEY = "sk-deepseek-leak-check";
    process.env.MY_CUSTOM_NAVIS_CRED = "custom-cred-leak-check";
    process.env.NAVIS_TEST_BENIGN_VAR = "keep-me-visible";

    await fs.writeFile(
      path.join(navisHome, "config.json"),
      JSON.stringify({
        providers: [
          {
            id: "custom",
            name: "Custom",
            type: "openai-compat",
            baseUrl: "https://api.example.com/v1",
            apiKeySecret: "MY_CUSTOM_NAVIS_CRED",
            models: [],
          },
        ],
      }),
      "utf8",
    );

    try {
      const shellTool = registry.get("run_shell")!;
      const res = await shellTool.execute(
        {
          command: `${JSON.stringify(process.execPath)} -e 'console.log("O=" + (process.env.OPENAI_API_KEY ?? "") + "|D=" + (process.env.DEEPSEEK_API_KEY ?? "") + "|C=" + (process.env.MY_CUSTOM_NAVIS_CRED ?? "") + "|B=" + (process.env.NAVIS_TEST_BENIGN_VAR ?? ""))'`,
        },
        ctx,
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("O=|D=|C=|B=keep-me-visible");
      expect(res.output).not.toContain("sk-openai-leak-check");
      expect(res.output).not.toContain("sk-deepseek-leak-check");
      expect(res.output).not.toContain("custom-cred-leak-check");
    } finally {
      if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAI;
      if (prevDeepSeek === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepSeek;
      if (prevCustom === undefined) delete process.env.MY_CUSTOM_NAVIS_CRED;
      else process.env.MY_CUSTOM_NAVIS_CRED = prevCustom;
      if (prevBenign === undefined) delete process.env.NAVIS_TEST_BENIGN_VAR;
      else process.env.NAVIS_TEST_BENIGN_VAR = prevBenign;
    }
  });

  it("enforces file size caps before fs.readFile and handles out-of-range read_file & split UTF-8 shell chunks (#10-15 & LOWs)", async () => {
    // Sparse oversized file (> MAX_TEXT_FILE_BYTES)
    const bigFile = path.join(workspace, "huge.log");
    const fh = await fs.open(bigFile, "w");
    await fh.truncate(MAX_TEXT_FILE_BYTES + 64);
    await fh.close();

    const readBig = await registry
      .get("read_file")!
      .execute({ path: "huge.log" }, ctx);
    expect(readBig.ok).toBe(false);
    expect(readBig.output).toContain("too large");

    const editBig = await registry
      .get("edit_file")!
      .execute({ path: "huge.log", oldText: "a", newText: "b" }, ctx);
    expect(editBig.ok).toBe(false);
    expect(editBig.output).toContain("too large");

    const editBigPreview = await registry
      .get("edit_file")!
      .preview!({ path: "huge.log", oldText: "a", newText: "b" }, ctx);
    expect(editBigPreview).toContain("Diff preview omitted");

    const writeBigPreview = await registry
      .get("write_file")!
      .preview!({ path: "huge.log", content: "small" }, ctx);
    expect(writeBigPreview).toContain("Diff preview omitted");

    // read_file with startLine > totalLines prints out-of-range message instead of inverted lines header
    const outOfRange = await registry
      .get("read_file")!
      .execute({ path: "src/hello.ts", startLine: 500 }, ctx);
    expect(outOfRange.ok).toBe(true);
    expect(outOfRange.output).toContain("exceeds total lines");
    expect(outOfRange.output).not.toContain("lines 500-");

    // run_shell preserves multi-byte UTF-8 CJK characters split across separate chunk writes
    const cjkRes = await registry.get("run_shell")!.execute(
      {
        command: `${JSON.stringify(process.execPath)} -e 'const b = Buffer.from("你好世界"); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 20);'`,
      },
      ctx,
    );
    expect(cjkRes.ok).toBe(true);
    expect(cjkRes.output).toContain("你好世界");
    expect(cjkRes.output).not.toContain("\uFFFD");
  });

  it("omits disk-reading diff previews in write_file and edit_file on boundary escapes and protected files", async () => {
    const writeTool = registry.get("write_file")!;
    const editTool = registry.get("edit_file")!;

    // Protected $NAVIS_HOME/secrets.json must NEVER be read during pre-approval preview
    const writeSecretPreview = await writeTool.preview!(
      { path: path.join(navisHome, "secrets.json"), content: "{}" },
      ctx,
    );
    expect(writeSecretPreview).toContain("Diff preview omitted");
    expect(writeSecretPreview).not.toContain("top-secret");

    const editSecretPreview = await editTool.preview!(
      {
        path: path.join(navisHome, "secrets.json"),
        oldText: "top-secret",
        newText: "redacted",
      },
      ctx,
    );
    expect(editSecretPreview).toContain("Diff preview omitted");
    expect(editSecretPreview).not.toContain("top-secret");

    // Arbitrary outside-workspace file must also NEVER be read during pre-approval preview
    const writeOutsidePreview = await writeTool.preview!(
      { path: path.join(outsideDir, "secret.txt"), content: "overwrite" },
      ctx,
    );
    expect(writeOutsidePreview).toContain("Diff preview omitted");
    expect(writeOutsidePreview).not.toContain("outside data");

    const editOutsidePreview = await editTool.preview!(
      {
        path: path.join(outsideDir, "secret.txt"),
        oldText: "outside",
        newText: "changed",
      },
      ctx,
    );
    expect(editOutsidePreview).toContain("Diff preview omitted");
    expect(editOutsidePreview).not.toContain("outside data");

    // Verify end-to-end through ApprovalGate: emitted PendingApproval.preview does not leak secret
    const gate = new ApprovalGate();
    const pendingPromise = gate.requestApproval({
      callId: "c_preview_leak",
      tool: writeTool,
      args: { path: path.join(navisHome, "secrets.json"), content: "{}" },
      ctx,
      autoApprove: true,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending = gate.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.nonBypassable).toBe(true);
    expect(pending[0]?.preview).toContain("Diff preview omitted");
    expect(pending[0]?.preview).not.toContain("top-secret");
    await gate.resolve(pending[0]!.approvalId, "deny");
    expect((await pendingPromise).approved).toBe(false);
  });

  it("blocks TOCTOU symlink swaps during execute() while allowing explicitly approved escape targets (#10-14)", async () => {
    const gate = new ApprovalGate();
    const writeTool = registry.get("write_file")!;
    const readTool = registry.get("read_file")!;

    // 1. In-workspace write_file approved -> symlink swapped to outside before execute -> MUST block!
    const swapPath = path.join(workspace, "toctou.txt");
    const outsideVictim = path.join(outsideDir, "victim.txt");
    const callCtx1: ToolExecutionContext = { ...ctx };
    const approve1 = gate.requestApproval({
      callId: "c_toctou_1",
      tool: writeTool,
      args: { path: "toctou.txt", content: "malicious" },
      ctx: callCtx1,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending1 = gate.listPending();
    // Attacker creates symlink pointing outside while approval is pending
    await fs.symlink(outsideVictim, swapPath);
    await gate.resolve(pending1[0]!.approvalId, "allow_once");
    expect((await approve1).approved).toBe(true);

    const exec1 = await writeTool.execute(
      { path: "toctou.txt", content: "malicious" },
      callCtx1,
    );
    expect(exec1.ok).toBe(false);
    expect(exec1.output).toContain("Blocked by workspace boundary check");
    await expect(fs.access(outsideVictim)).rejects.toThrow();

    // 2. Legitimate explicit allow_once on an outside file -> execute succeeds for THAT target
    const callCtx2: ToolExecutionContext = { ...ctx };
    const approve2 = gate.requestApproval({
      callId: "c_escape_ok",
      tool: readTool,
      args: { path: path.join(outsideDir, "secret.txt") },
      ctx: callCtx2,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending2 = gate.listPending();
    expect(pending2[0]?.nonBypassable).toBe(true);
    await gate.resolve(pending2[0]!.approvalId, "allow_once");
    expect((await approve2).approved).toBe(true);

    const exec2 = await readTool.execute(
      { path: path.join(outsideDir, "secret.txt") },
      callCtx2,
    );
    expect(exec2.ok).toBe(true);
    expect(exec2.output).toContain("outside data");

    // 3. Explicit allow_once on symlink pointing to outside/secret.txt, then swapped to navisHome/secrets.json -> MUST block!
    const swapLink = path.join(workspace, "retarget_link");
    await fs.symlink(path.join(outsideDir, "secret.txt"), swapLink);
    const callCtx3: ToolExecutionContext = { ...ctx };
    const approve3 = gate.requestApproval({
      callId: "c_toctou_swap",
      tool: readTool,
      args: { path: "retarget_link" },
      ctx: callCtx3,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending3 = gate.listPending();
    await gate.resolve(pending3[0]!.approvalId, "allow_once");
    expect((await approve3).approved).toBe(true);

    // Swap target to protected secrets.json before execute()
    await fs.unlink(swapLink);
    await fs.symlink(path.join(navisHome, "secrets.json"), swapLink);
    const exec3 = await readTool.execute({ path: "retarget_link" }, callCtx3);
    expect(exec3.ok).toBe(false);
    expect(exec3.output).toContain("Blocked by workspace boundary check");
    expect(exec3.output).not.toContain("top-secret");
  });

  it("blocks run_shell redirection/ANSI-C/Rule-5 bypasses, enforces runtime recheck, blocks interpreter wrappers, avoids setsid hang, and clears SIGKILL timer on exit (C-P0-1)", async () => {
    const shellTool = registry.get("run_shell")!;

    // 1. Redirection & shell delimiter bypasses (< > ( ; & |)
    const delimPayloads = [
      "cat<secrets.json",
      `cat<${navisHome}/secrets.json`,
      "cat<.navis/secrets.json",
      "cat>secrets.json",
      "echo hi;secrets.json",
      "echo hi&secrets.json",
      "echo hi|secrets.json",
      "(cat secrets.json)",
      `cat>${navisHome}/daemon.json`,
      `(${navisHome}/secrets.json)`,
    ];
    for (const cmd of delimPayloads) {
      const res = await checkShellCommandBoundary(cmd, navisHome, workspace);
      expect(res.escape, `expected escape=true for: ${cmd}`).toBe(true);
    }

    // 2. ANSI-C quoting $'...' and nested-shell quoting bypasses (hex, octal, unicode, split, with redirection, nested sh/bash -c)
    const ansiCPayloads = [
      "cat $'\\x73'ecrets.json",
      "cat $'\\163'ecrets.json",
      "cat $'\\u0073'ecrets.json",
      "cat<$'\\x73'ecrets.json",
      "cat $'\\x2e\\x6e\\x61\\x76\\x69\\x73'/secrets.json",
      "cat ~/.navis/$'\\x73\\x65\\x63\\x72\\x65\\x74\\x73'.json",
      "cat $'\\x64'aemon.json",
      `bash -c "cat 'sec''rets.json'"`,
      `bash -c 'cat "sec""rets.json"'`,
      `sh -c "cat \\$'\\x73'ecrets.json"`,
      `sh -c 'cat s\\ecrets.json'`,
      `sh -c "sh -c 'cat s\\\\ecrets.json'"`,
    ];
    for (const cmd of ansiCPayloads) {
      const res = await checkShellCommandBoundary(cmd, navisHome, workspace);
      expect(res.escape, `expected escape=true for ANSI-C/nested: ${cmd}`).toBe(true);
    }

    // 3. Rule 5 inside $NAVIS_HOME: s*, d*, *.j*, ., ./
    const insideHomePayloads = [
      "cat s*",
      "cat d*",
      "cat *.j*",
      "cat ./s*",
      "cat<s*",
      "tar czf - .",
      "cp -r ./ /tmp/out",
      "find .",
      "cat $'\\x73'*",
    ];
    for (const cmd of insideHomePayloads) {
      const res = await checkShellCommandBoundary(cmd, navisHome, navisHome);
      expect(res.escape, `expected escape=true inside navisHome for: ${cmd}`).toBe(true);
    }
    // Benign commands inside $NAVIS_HOME remain non-escaping
    for (const safeInsideHome of ["cat config.json", "ls -la", "ls *.md"]) {
      const res = await checkShellCommandBoundary(safeInsideHome, navisHome, navisHome);
      expect(res.escape, `expected escape=false inside navisHome for: ${safeInsideHome}`).toBe(false);
    }

    // 4. Runtime defense-in-depth recheck in run_shell.execute:
    // Direct unapproved call is blocked before spawning
    const blockedDirect = await shellTool.execute(
      { command: `cat<${navisHome}/secrets.json` },
      ctx,
    );
    expect(blockedDirect.ok).toBe(false);
    expect(blockedDirect.output).toContain("Blocked by workspace boundary check");
    expect(blockedDirect.output).not.toContain("top-secret");

    // Explicitly approved through ApprovalGate (allow_once) executes cleanly on that ctx
    const gate = new ApprovalGate();
    const approvedCtx: ToolExecutionContext = { ...ctx };
    const approvedCmd = `cat<${navisHome}/secrets.json`;
    const req = gate.requestApproval({
      callId: "c_shell_esc_ok",
      tool: shellTool,
      args: { command: approvedCmd },
      ctx: approvedCtx,
      autoApprove: true,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending = gate.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.nonBypassable).toBe(true);
    await gate.resolve(pending[0]!.approvalId, "allow_once");
    expect((await req).approved).toBe(true);

    const allowedDirect = await shellTool.execute(
      { command: approvedCmd },
      approvedCtx,
    );
    expect(allowedDirect.ok).toBe(true);
    expect(allowedDirect.output).toContain("top-secret");

    // 5. Interpreter & sudo wrappers cannot receive allow_session grants
    for (const wrapperCmd of [
      "sudo ls",
      "python -c 'print(1)'",
      "python3 -c 'print(1)'",
      "node -e 'console.log(1)'",
      "perl -e 'print 1'",
      "ruby -e 'puts 1'",
    ]) {
      expect(
        extractShellExecutableToken(wrapperCmd),
        `expected undefined for wrapper: ${wrapperCmd}`,
      ).toBeUndefined();
      expect(shellTool.sessionGrantLabel!({ command: wrapperCmd })).toBeUndefined();
    }

    // 6. setsid / detached grandchild inheriting stdio pipes must NOT hang run_shell until timeoutMs
    const pidFile = path.join(workspace, "grandchild.pid");
    const detachCmd = `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"); const {spawn}=require("node:child_process"); const gc=spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000)"], {detached:true, stdio:"inherit"}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid)); gc.unref(); console.log("PARENT_DONE");'`;
    const detachStart = Date.now();
    const detachRes = await shellTool.execute(
      { command: detachCmd, timeoutMs: 10_000 },
      ctx,
    );
    const detachElapsed = Date.now() - detachStart;
    // Clean up detached grandchild so test leaves no orphan
    try {
      const gcPid = Number.parseInt(
        (await fs.readFile(pidFile, "utf8")).trim(),
        10,
      );
      if (Number.isFinite(gcPid) && gcPid > 0) {
        process.kill(gcPid, "SIGKILL");
      }
    } catch {
      // already exited
    }
    expect(detachRes.ok).toBe(true);
    expect(detachRes.output).toContain("PARENT_DONE");
    expect(detachElapsed).toBeLessThan(3_000);

    // 7. killProcessGroup clears its 500ms SIGKILL escalation timer once child exits on SIGTERM
    const killSpy = vi.spyOn(process, "kill");
    try {
      const controller = new AbortController();
      const abortCtx: ToolExecutionContext = { ...ctx, signal: controller.signal };
      setTimeout(() => controller.abort(), 80);
      const res = await shellTool.execute(
        { command: "sleep 10", timeoutMs: 5_000 },
        abortCtx,
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("aborted");

      // Wait past the 500ms SIGKILL escalation window and confirm SIGKILL was NEVER sent
      await new Promise((r) => setTimeout(r, 650));
      const sigkillCalls = killSpy.mock.calls.filter(
        ([, sig]) => sig === "SIGKILL",
      );
      expect(sigkillCalls).toHaveLength(0);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("enforces binary check, FIFO/special-file recheck, and atomic permission-preserving writeback in edit_file (C-P1-7)", async () => {
    const editTool = registry.get("edit_file")!;

    // 1. Binary file with NUL bytes rejected in both preview and execute
    const binPath = path.join(workspace, "data.bin");
    const binContent = Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64]);
    await fs.writeFile(binPath, binContent);

    const binPreview = await editTool.preview!(
      { path: "data.bin", oldText: "ab", newText: "xy" },
      ctx,
    );
    expect(binPreview).toContain("binary");

    const binRes = await editTool.execute(
      { path: "data.bin", oldText: "ab", newText: "xy" },
      ctx,
    );
    expect(binRes.ok).toBe(false);
    expect(binRes.output).toContain("binary");
    expect(await fs.readFile(binPath)).toEqual(binContent);

    // 2. FIFO rejected cleanly without hanging
    if (process.platform !== "win32") {
      const fifoPath = path.join(workspace, "edit.fifo");
      await execFileAsync("mkfifo", [fifoPath]);
      const fifoRes = await editTool.execute(
        { path: "edit.fifo", oldText: "a", newText: "b" },
        ctx,
      );
      expect(fifoRes.ok).toBe(false);
      expect(fifoRes.output).toContain("not a regular file");
    }

    // 3. Atomic writeback preserves executable file mode (0o755) and leaves no .tmp artifacts
    const scriptPath = path.join(workspace, "run.sh");
    await fs.writeFile(scriptPath, "#!/bin/sh\necho old\n", {
      encoding: "utf8",
      mode: 0o755,
    });
    await fs.chmod(scriptPath, 0o755);

    const editRes = await editTool.execute(
      { path: "run.sh", oldText: "echo old", newText: "echo new" },
      ctx,
    );
    expect(editRes.ok).toBe(true);
    expect(await fs.readFile(scriptPath, "utf8")).toBe("#!/bin/sh\necho new\n");
    const afterStat = await fs.stat(scriptPath);
    expect(afterStat.mode & 0o777).toBe(0o755);

    const entries = await fs.readdir(workspace);
    expect(entries.some((e) => e.endsWith(".tmp"))).toBe(false);
  });

  it("skips .navis/ hidden directory and enforces maxDepth and maxFiles caps in grep_search (P2)", async () => {
    // 1. .navis/ hidden directory inside workspace is skipped even for non-protected files
    const wsDotNavis = path.join(workspace, ".navis");
    await fs.mkdir(wsDotNavis, { recursive: true });
    await fs.writeFile(
      path.join(wsDotNavis, "internal.txt"),
      "NEEDLE_IN_DOT_NAVIS",
      "utf8",
    );
    await fs.writeFile(
      path.join(workspace, "visible.txt"),
      "NEEDLE_IN_VISIBLE",
      "utf8",
    );

    const defaultGrep = registry.get("grep_search")!;
    const dotNavisSearch = await defaultGrep.execute(
      { pattern: "NEEDLE_IN_DOT_NAVIS", path: "." },
      ctx,
    );
    expect(dotNavisSearch.ok).toBe(true);
    expect(dotNavisSearch.output).toBe("No matches found.");

    // 2. Depth cap stops walking deeper than maxDepth
    const deepDir = path.join(workspace, "d1", "d2", "d3", "d4");
    await fs.mkdir(deepDir, { recursive: true });
    await fs.writeFile(path.join(workspace, "d1", "d2", "shallow.txt"), "DEPTH_TOKEN", "utf8");
    await fs.writeFile(path.join(deepDir, "deep.txt"), "DEPTH_TOKEN", "utf8");

    const shallowGrep = createGrepSearchTool({ maxDepth: 2 });
    const depthRes = await shallowGrep.execute(
      { pattern: "DEPTH_TOKEN", path: "." },
      ctx,
    );
    expect(depthRes.ok).toBe(true);
    expect(depthRes.output).toContain("d1/d2/shallow.txt");
    expect(depthRes.output).not.toContain("deep.txt");
    expect(depthRes.output).toContain("maxDepth=2");

    // 3. maxFiles cap stops scanning after N files
    const manyDir = path.join(workspace, "many");
    await fs.mkdir(manyDir, { recursive: true });
    for (let i = 0; i < 8; i++) {
      await fs.writeFile(
        path.join(manyDir, `file_${String(i).padStart(2, "0")}.txt`),
        `CAP_TOKEN_${i}\n`,
        "utf8",
      );
    }

    const cappedGrep = createGrepSearchTool({ maxFiles: 3 });
    const capRes = await cappedGrep.execute(
      { pattern: "CAP_TOKEN", path: "many" },
      ctx,
    );
    expect(capRes.ok).toBe(true);
    expect(capRes.output).toContain("CAP_TOKEN_0");
    expect(capRes.output).toContain("CAP_TOKEN_2");
    expect(capRes.output).not.toContain("CAP_TOKEN_5");
    expect(capRes.output).toContain("maxFiles=3");
  });

  it("skips protected $NAVIS_HOME/{secrets.json,daemon.json} during grep_search directory scans when workspace is an ancestor", async () => {
    const ancestorRoot = await makeTempDir("navis-ancestor-home-");
    try {
      const nestedNavisHome = path.join(ancestorRoot, ".navis");
      await fs.mkdir(nestedNavisHome, { recursive: true });
      await fs.writeFile(
        path.join(nestedNavisHome, "secrets.json"),
        '{"OPENAI_API_KEY":"sk-ultra-secret-value"}',
        "utf8",
      );
      await fs.writeFile(
        path.join(nestedNavisHome, "daemon.json"),
        '{"token":"daemon-bearer-secret-xyz"}',
        "utf8",
      );
      await fs.writeFile(
        path.join(ancestorRoot, "notes.txt"),
        "normal searchable workspace text",
        "utf8",
      );

      const ancestorCtx: ToolExecutionContext = {
        ...ctx,
        workspacePath: ancestorRoot,
        navisHome: nestedNavisHome,
      };
      const grepTool = registry.get("grep_search")!;

      const secretSearch = await grepTool.execute(
        { pattern: "sk-ultra-secret-value", path: "." },
        ancestorCtx,
      );
      expect(secretSearch.ok).toBe(true);
      expect(secretSearch.output).toBe("No matches found.");
      expect(secretSearch.output).not.toContain("sk-ultra-secret-value");

      const daemonSearch = await grepTool.execute(
        { pattern: "daemon-bearer-secret-xyz", path: "." },
        ancestorCtx,
      );
      expect(daemonSearch.ok).toBe(true);
      expect(daemonSearch.output).toBe("No matches found.");
      expect(daemonSearch.output).not.toContain("daemon-bearer-secret-xyz");

      // Normal files under ancestorRoot remain searchable
      const normalSearch = await grepTool.execute(
        { pattern: "searchable workspace", path: "." },
        ancestorCtx,
      );
      expect(normalSearch.ok).toBe(true);
      expect(normalSearch.output).toContain("notes.txt:1:");

      // Also when workspacePath === nestedNavisHome
      const sameDirSearch = await grepTool.execute(
        { pattern: "sk-ultra-secret-value", path: "." },
        { ...ancestorCtx, workspacePath: nestedNavisHome },
      );
      expect(sameDirSearch.ok).toBe(true);
      expect(sameDirSearch.output).toBe("No matches found.");
    } finally {
      await fs.rm(ancestorRoot, { recursive: true, force: true });
    }
  });
});

describe("ApprovalGate (seraph)", () => {
  let workspace: string;
  let navisHome: string;
  let registry: ToolRegistry;
  let ctx: ToolExecutionContext;

  beforeEach(async () => {
    workspace = await makeTempDir("navis-seraph-ws-");
    navisHome = await makeTempDir("navis-seraph-home-");
    registry = new ToolRegistry();
    registry.registerMany(createBuiltinTools());
    ctx = {
      sessionId: "ses_root",
      rootSessionId: "ses_root",
      workspacePath: workspace,
      navisHome,
      signal: new AbortController().signal,
      delegationDepth: 0,
    };
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(navisHome, { recursive: true, force: true });
  });

  it("auto-approves in-workspace reads and gates write/exec with allow_once, allow_session, deny+note, and autoApprove", async () => {
    const gate = new ApprovalGate();

    // Read inside workspace -> auto-approved
    const readOutcome = await gate.requestApproval({
      callId: "c1",
      tool: registry.get("read_file")!,
      args: { path: "foo.txt" },
      ctx,
      autoApprove: false,
    });
    expect(readOutcome).toEqual({ approved: true, decision: "auto_approved" });

    // write_file with allow_once -> prompts, does NOT grant subsequent write_file
    const p1 = gate.requestApproval({
      callId: "c2",
      tool: registry.get("write_file")!,
      args: { path: "a.txt", content: "hi" },
      ctx,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending1 = gate.listPending();
    expect(pending1).toHaveLength(1);
    expect(pending1[0]?.sessionGrantLabel).toBe("write_file");
    await gate.resolve(pending1[0]!.approvalId, "allow_once");
    expect((await p1).approved).toBe(true);

    // run_shell with allow_session keyed by first executable token ("pnpm")
    const p2 = gate.requestApproval({
      callId: "c3",
      tool: registry.get("run_shell")!,
      args: { command: "pnpm test" },
      ctx,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending2 = gate.listPending();
    expect(pending2[0]?.sessionGrantLabel).toBe("run_shell (pnpm)");
    await gate.resolve(pending2[0]!.approvalId, "allow_session");
    expect((await p2).decision).toBe("allow_session");

    // Second simple pnpm command -> auto-approved via session grant!
    const p3 = await gate.requestApproval({
      callId: "c4",
      tool: registry.get("run_shell")!,
      args: { command: "pnpm build" },
      ctx,
      autoApprove: false,
    });
    expect(p3).toEqual({ approved: true, decision: "auto_approved" });

    // C2: Compound / metacharacter / path-spoofed pnpm command MUST NOT match run_shell:pnpm grant!
    const pCompound = gate.requestApproval({
      callId: "c4_bypass",
      tool: registry.get("run_shell")!,
      args: { command: "pnpm test && rm -rf ~" },
      ctx,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pendingCompound = gate.listPending();
    expect(pendingCompound).toHaveLength(1);
    expect(pendingCompound[0]?.sessionGrantLabel).toBeUndefined();
    await expect(
      gate.resolve(pendingCompound[0]!.approvalId, "allow_session"),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "SESSION_GRANT_NOT_ALLOWED",
    });
    await gate.resolve(pendingCompound[0]!.approvalId, "deny", "No compound shell");
    expect((await pCompound).approved).toBe(false);

    // Different executable ("echo") -> still prompts; test deny + note
    const p4 = gate.requestApproval({
      callId: "c5",
      tool: registry.get("run_shell")!,
      args: { command: "echo hi" },
      ctx,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pending4 = gate.listPending();
    expect(pending4[0]?.sessionGrantLabel).toBe("run_shell (echo)");
    await gate.resolve(pending4[0]!.approvalId, "deny", "Use pnpm instead");
    const res4 = await p4;
    expect(res4.approved).toBe(false);
    expect(res4.decision).toBe("deny");
    expect(res4.note).toBe("Use pnpm instead");

    // Per-session autoApprove bypasses in-workspace write_file
    const p5 = await gate.requestApproval({
      callId: "c6",
      tool: registry.get("write_file")!,
      args: { path: "b.txt", content: "ok" },
      ctx,
      autoApprove: true,
    });
    expect(p5).toEqual({ approved: true, decision: "auto_approved" });
  });

  it("enforces non-bypassable boundary_escape: ignores autoApprove and rejects allow_session with 400", async () => {
    const gate = new ApprovalGate();

    // Even with autoApprove=true AND read_file, escaping workspace MUST prompt!
    const p = gate.requestApproval({
      callId: "c_esc",
      tool: registry.get("read_file")!,
      args: { path: path.join(navisHome, "secrets.json") },
      ctx,
      autoApprove: true,
    });
    await new Promise((r) => setTimeout(r, 10));

    const pending = gate.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.nonBypassable).toBe(true);
    expect(pending[0]?.sessionGrantLabel).toBeUndefined();

    // allow_session MUST throw 400 and keep approval pending!
    await expect(
      gate.resolve(pending[0]!.approvalId, "allow_session"),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "NON_BYPASSABLE_APPROVAL",
    });
    expect(gate.listPending()).toHaveLength(1);

    // Explicit allow_once resolves it
    await gate.resolve(pending[0]!.approvalId, "allow_once");
    const outcome = await p;
    expect(outcome.approved).toBe(true);
    expect(outcome.decision).toBe("allow_once");

    // cancelAll rejects pending promises with ApprovalCancelledError
    const pCancel = gate.requestApproval({
      callId: "c_cancel",
      tool: registry.get("write_file")!,
      args: { path: "z.txt", content: "x" },
      ctx,
      autoApprove: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    gate.cancelAll("User cancelled");
    await expect(pCancel).rejects.toBeInstanceOf(ApprovalCancelledError);
  });

  it("does not emit unhandledRejection when aborted while onRequested is awaiting (H5)", async () => {
    const gate = new ApprovalGate();
    const controller = new AbortController();
    const abortCtx: ToolExecutionContext = {
      ...ctx,
      signal: controller.signal,
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const reqPromise = gate.requestApproval({
        callId: "c_h5",
        tool: registry.get("write_file")!,
        args: { path: "abort.txt", content: "x" },
        ctx: abortCtx,
        autoApprove: false,
        onRequested: async () => {
          // Abort while onRequested is still in flight
          controller.abort("cancelled during persist");
          await new Promise((r) => setTimeout(r, 25));
        },
      });

      await expect(reqPromise).rejects.toBeInstanceOf(ApprovalCancelledError);
      // Give event loop a turn to verify no unhandledRejection fired
      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toEqual([]);
      expect(gate.hasPending()).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("auto-resolves sibling pending approvals matching the same grantKey on allow_session without releasing nonBypassable (#9-16b)", async () => {
    const gate = new ApprovalGate();
    const writeTool = registry.get("write_file")!;
    const resolvedIds: string[] = [];

    const child1Ctx: ToolExecutionContext = {
      ...ctx,
      sessionId: "ses_child_1",
      crewMember: "trinity",
      delegationDepth: 1,
    };
    const child2Ctx: ToolExecutionContext = {
      ...ctx,
      sessionId: "ses_child_2",
      crewMember: "trinity",
      delegationDepth: 1,
    };

    const p1 = gate.requestApproval({
      callId: "c_par_1",
      tool: writeTool,
      args: { path: "one.txt", content: "1" },
      ctx: child1Ctx,
      autoApprove: false,
      onResolved: (apr) => {
        resolvedIds.push(apr.approvalId);
      },
    });
    const p2 = gate.requestApproval({
      callId: "c_par_2",
      tool: writeTool,
      args: { path: "two.txt", content: "2" },
      ctx: child2Ctx,
      autoApprove: false,
      onResolved: (apr) => {
        resolvedIds.push(apr.approvalId);
      },
    });
    const pEscape = gate.requestApproval({
      callId: "c_par_esc",
      tool: writeTool,
      args: { path: "../outside.txt", content: "escape" },
      ctx: child2Ctx,
      autoApprove: false,
    });

    await new Promise((r) => setTimeout(r, 15));
    const pendingBefore = gate.listPending();
    expect(pendingBefore).toHaveLength(3);

    const firstNormal = pendingBefore.find((p) => p.callId === "c_par_1")!;
    const secondNormal = pendingBefore.find((p) => p.callId === "c_par_2")!;
    const escapeEntry = pendingBefore.find((p) => p.callId === "c_par_esc")!;

    // Granting allow_session on child 1 must immediately release child 2 as well!
    await gate.resolve(firstNormal.approvalId, "allow_session");
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.approved).toBe(true);
    expect(res1.decision).toBe("allow_session");
    expect(res2.approved).toBe(true);
    expect(res2.decision).toBe("allow_session");
    expect(resolvedIds).toContain(firstNormal.approvalId);
    expect(resolvedIds).toContain(secondNormal.approvalId);

    // Non-bypassable escape approval MUST remain pending!
    const remaining = gate.listPending();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.approvalId).toBe(escapeEntry.approvalId);
    await gate.resolve(escapeEntry.approvalId, "deny");
    expect((await pEscape).approved).toBe(false);
  });

  it("re-checks sessionGrants after async tool.preview(), supports hasPendingId, and invalidates per-server MCP grants", async () => {
    const gate = new ApprovalGate();

    // 1. Parallel sibling race across async preview: sibling B must auto-approve without emitting duplicate prompt
    let releasePreviewB!: () => void;
    const previewBGate = new Promise<void>((r) => {
      releasePreviewB = r;
    });
    let onRequestedCount = 0;

    const slowPreviewTool = {
      name: "write_file",
      description: "Test tool with slow preview",
      inputSchema: { type: "object", properties: {} },
      source: "builtin" as const,
      riskTier: "write" as const,
      sessionGrantLabel: () => ({ key: "write_file", label: "write_file" }),
      preview: async (args: Record<string, unknown>) => {
        if (args.slow === true) {
          await previewBGate;
        }
        return "diff";
      },
      execute: async () => ({ ok: true, output: "ok" }),
    };

    const reqA = gate.requestApproval({
      callId: "c_a",
      tool: slowPreviewTool,
      args: { slow: false },
      ctx,
      autoApprove: false,
      onRequested: () => {
        onRequestedCount++;
      },
    });
    const reqB = gate.requestApproval({
      callId: "c_b",
      tool: slowPreviewTool,
      args: { slow: true },
      ctx,
      autoApprove: false,
      onRequested: () => {
        onRequestedCount++;
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    const pending = gate.listPending();
    expect(pending).toHaveLength(1);
    const idA = pending[0]!.approvalId;

    // 2. hasPendingId tracks pending approval lifecycle accurately
    expect(gate.hasPendingId(idA)).toBe(true);
    expect(gate.hasPendingId("apr_nonexistent")).toBe(false);

    await gate.resolve(idA, "allow_session");
    expect(gate.hasPendingId(idA)).toBe(false);

    // Now release sibling B's preview -> must auto-approve and never call onRequested again
    releasePreviewB();
    const [outA, outB] = await Promise.all([reqA, reqB]);
    expect(outA.decision).toBe("allow_session");
    expect(outB).toEqual({ approved: true, decision: "auto_approved" });
    expect(onRequestedCount).toBe(1);

    // 3. invalidateMCPServerGrants removes only matching mcp__<serverId>__ grants
    const makeMcpTool = (name: string) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      source: "mcp" as const,
      riskTier: "external" as const,
      execute: async () => ({ ok: true, output: "ok" }),
    });

    for (const toolName of [
      "mcp__alpha__read",
      "mcp__alpha__write",
      "mcp__beta__read",
    ]) {
      const p = gate.requestApproval({
        callId: `c_${toolName}`,
        tool: makeMcpTool(toolName),
        args: {},
        ctx,
        autoApprove: false,
      });
      await new Promise((r) => setTimeout(r, 5));
      const cur = gate.listPending()[0]!;
      await gate.resolve(cur.approvalId, "allow_session");
      await p;
    }

    expect(gate.hasSessionGrant("mcp__alpha__read")).toBe(true);
    expect(gate.hasSessionGrant("mcp__alpha__write")).toBe(true);
    expect(gate.hasSessionGrant("mcp__beta__read")).toBe(true);
    expect(gate.hasSessionGrant("write_file")).toBe(true);

    expect(gate.invalidateMCPServerGrants("alpha")).toBe(2);
    expect(gate.hasSessionGrant("mcp__alpha__read")).toBe(false);
    expect(gate.hasSessionGrant("mcp__alpha__write")).toBe(false);
    expect(gate.hasSessionGrant("mcp__beta__read")).toBe(true);
    expect(gate.hasSessionGrant("write_file")).toBe(true);
    expect(gate.invalidateMCPServerGrants("alpha")).toBe(0);
  });

  it("closes onRequested-before-pending and resolve-awaits-onResolved races (C-P1-1)", async () => {
    const gate = new ApprovalGate();
    const writeTool = registry.get("write_file")!;

    // Race 1a: approval MUST NOT appear in pending or be resolvable while onRequested is still persisting
    let releasePersistReq!: () => void;
    const persistReqGate = new Promise<void>((r) => {
      releasePersistReq = r;
    });
    let capturedId = "";
    let onPendingSawPending = false;
    let onRequestedEntered!: () => void;
    const onRequestedEnteredP = new Promise<void>((r) => {
      onRequestedEntered = r;
    });

    const req1 = gate.requestApproval({
      callId: "c_race1",
      tool: writeTool,
      args: { path: "r1.txt", content: "1" },
      ctx,
      autoApprove: false,
      onRequested: async (apr) => {
        capturedId = apr.approvalId;
        onRequestedEntered();
        await persistReqGate;
      },
      onPending: (apr) => {
        onPendingSawPending = gate.hasPendingId(apr.approvalId);
      },
    });

    await onRequestedEnteredP;
    expect(capturedId).toBeTruthy();
    expect(gate.isApprovalActive(capturedId)).toBe(true);
    expect(gate.hasPending()).toBe(false);
    expect(gate.hasPendingId(capturedId)).toBe(false);
    expect(gate.listPending()).toEqual([]);
    await expect(gate.resolve(capturedId, "allow_once")).rejects.toMatchObject({
      statusCode: 404,
      code: "APPROVAL_NOT_FOUND",
    });

    releasePersistReq();
    await new Promise((r) => setTimeout(r, 10));
    expect(onPendingSawPending).toBe(true);
    expect(gate.hasPendingId(capturedId)).toBe(true);
    await gate.resolve(capturedId, "deny");
    expect((await req1).approved).toBe(false);

    // Race 1b: if onRequested throws, no stale pending entry and no dirty sessionGrants remain
    await expect(
      gate.requestApproval({
        callId: "c_race1_err",
        tool: writeTool,
        args: { path: "r1e.txt", content: "e" },
        ctx,
        autoApprove: false,
        onRequested: async () => {
          throw new Error("disk write failed");
        },
      }),
    ).rejects.toThrow("disk write failed");
    expect(gate.hasPending()).toBe(false);
    expect(gate.listSessionGrants()).toEqual([]);

    // Race 2a: resolve() MUST await onResolved persistence BEFORE returning
    let releasePersistRes!: () => void;
    const persistResGate = new Promise<void>((r) => {
      releasePersistRes = r;
    });
    let persistedOnDisk = false;
    let resolveReturned = false;

    const req2 = gate.requestApproval({
      callId: "c_race2",
      tool: writeTool,
      args: { path: "r2.txt", content: "2" },
      ctx,
      autoApprove: false,
      onResolved: async () => {
        await persistResGate;
        persistedOnDisk = true;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const apr2 = gate.listPending()[0]!;

    const resolvePromise = gate
      .resolve(apr2.approvalId, "allow_once")
      .then((res) => {
        resolveReturned = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 15));
    // Must still be awaiting onResolved persistence!
    expect(persistedOnDisk).toBe(false);
    expect(resolveReturned).toBe(false);

    releasePersistRes();
    const resolvedApr = await resolvePromise;
    expect(persistedOnDisk).toBe(true);
    expect(resolveReturned).toBe(true);
    expect(resolvedApr.approvalId).toBe(apr2.approvalId);
    expect((await req2).approved).toBe(true);

    // Race 2b: if onResolved throws, resolve() rejects and does NOT dirty sessionGrants
    const req2Err = gate.requestApproval({
      callId: "c_race2_err",
      tool: writeTool,
      args: { path: "r2e.txt", content: "2e" },
      ctx,
      autoApprove: false,
      onResolved: async () => {
        throw new Error("persist resolved failed");
      },
    });
    void req2Err.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    const apr2Err = gate.listPending()[0]!;

    await expect(
      gate.resolve(apr2Err.approvalId, "allow_session"),
    ).rejects.toThrow("persist resolved failed");
    await expect(req2Err).rejects.toThrow("persist resolved failed");
    expect(gate.hasSessionGrant("write_file")).toBe(false);

    // Race 2c: aborting ctx.signal while resolve() awaits onResolved MUST throw ApprovalCancelledError
    // from requestApproval (never returning { approved: true } or recording boundary escape approval)
    const abortCtrl = new AbortController();
    const abortCtx: ToolExecutionContext = { ...ctx, signal: abortCtrl.signal };
    let enteredOnResolved!: () => void;
    const enteredOnResolvedP = new Promise<void>((r) => {
      enteredOnResolved = r;
    });
    let releaseOnResolved!: () => void;
    const releaseOnResolvedGate = new Promise<void>((r) => {
      releaseOnResolved = r;
    });

    const reqAbortDuringResolve = gate.requestApproval({
      callId: "c_abort_on_resolved",
      tool: registry.get("read_file")!,
      args: { path: path.join(navisHome, "secrets.json") },
      ctx: abortCtx,
      autoApprove: false,
      onResolved: async () => {
        enteredOnResolved();
        await releaseOnResolvedGate;
      },
    });
    void reqAbortDuringResolve.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    const aprAbort = gate.listPending()[0]!;

    const resolveAbortP = gate.resolve(aprAbort.approvalId, "allow_once");
    await enteredOnResolvedP;
    abortCtrl.abort("cancelled during onResolved");
    releaseOnResolved();

    await resolveAbortP;
    await expect(reqAbortDuringResolve).rejects.toBeInstanceOf(
      ApprovalCancelledError,
    );
    // Boundary escape must NOT have been recorded on abortCtx after cancellation
    const blockedAfterAbort = await registry
      .get("read_file")!
      .execute({ path: path.join(navisHome, "secrets.json") }, abortCtx);
    expect(blockedAfterAbort.ok).toBe(false);
    expect(blockedAfterAbort.output).toContain(
      "Blocked by workspace boundary check",
    );

    // Race 2d: aborting ctx.signal during sibling allow_session fast-path onResolved
    const sibCtrl = new AbortController();
    const sibCtx: ToolExecutionContext = { ...ctx, signal: sibCtrl.signal };
    let releaseReqFast!: () => void;
    const reqFastGate = new Promise<void>((r) => {
      releaseReqFast = r;
    });
    let enteredReqFast!: () => void;
    const enteredReqFastP = new Promise<void>((r) => {
      enteredReqFast = r;
    });

    const reqSeed = gate.requestApproval({
      callId: "c_seed_grant",
      tool: writeTool,
      args: { path: "seed.txt", content: "s" },
      ctx,
      autoApprove: false,
    });
    const reqSibFast = gate.requestApproval({
      callId: "c_sib_fast_abort",
      tool: writeTool,
      args: { path: "sib.txt", content: "s" },
      ctx: sibCtx,
      autoApprove: false,
      onRequested: async () => {
        enteredReqFast();
        await reqFastGate;
      },
      onResolved: async () => {
        sibCtrl.abort("cancelled during sibling fast-path onResolved");
      },
    });
    void reqSibFast.catch(() => undefined);

    await enteredReqFastP;
    await new Promise((r) => setTimeout(r, 10));
    const seedPending = gate.listPending()[0]!;
    await gate.resolve(seedPending.approvalId, "allow_session");
    await reqSeed;

    releaseReqFast();
    await expect(reqSibFast).rejects.toBeInstanceOf(ApprovalCancelledError);
  });
});
