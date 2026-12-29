import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_TOOL_OUTPUT_BYTES,
} from "@navis/shared";
import { createUnifiedDiffPreview } from "./diff.js";
import {
  checkPathBoundary,
  checkShellCommandBoundary,
  getProtectedNavisPaths,
  isApprovedBoundaryEscape,
  isApprovedShellEscape,
  isInsideDirectory,
  isProtectedNavisPath,
  resolveCanonicalPath,
  type PathBoundaryCheck,
} from "./path-guard.js";
import { truncateToolOutput } from "./truncate.js";
import type { RegisteredTool, ToolExecutionContext } from "./types.js";

const DEFAULT_IGNORED_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  ".DS_Store",
]);

const GREP_IGNORED_DIRS = new Set([...DEFAULT_IGNORED_NAMES, ".navis"]);

const MAX_LIST_ENTRIES = 500;
const MAX_GREP_FILE_BYTES = 1024 * 1024; // 1 MB
export const MAX_GREP_DEPTH = 20;
export const MAX_GREP_FILES = 5_000;
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_SHELL_BUFFER_BYTES = MAX_TOOL_OUTPUT_BYTES * 4;
const MAX_GREP_PATTERN_LENGTH = 1024;
const MAX_GREP_REGEX_LENGTH = 500;
const STDIO_DRAIN_AFTER_EXIT_MS = 500;

const SHELL_METACHAR_RE = /[;&|\n\r`<>(){}\x00*?\[\]~$]/;
const SIMPLE_EXECUTABLE_RE = /^[A-Za-z0-9._+-]+$/;
const DANGEROUS_ENV_PREFIX_NAMES = new Set([
  "PATH",
  "IFS",
  "ENV",
  "BASH_ENV",
  "SHELLOPTS",
  "CDPATH",
  "FPATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PERL5OPT",
  "RUBYOPT",
  "GIT_EXEC_PATH",
  "GIT_SSH_COMMAND",
  "GIT_PAGER",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "NPM_CONFIG_SCRIPT_SHELL",
]);

const WRAPPER_EXECUTABLES = new Set([
  "env",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "xargs",
  "command",
  "exec",
  "eval",
  "nohup",
  "nice",
  "timeout",
  "sudo",
  "python",
  "python3",
  "node",
  "perl",
  "ruby",
]);

const COMMON_SECRET_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "XAI_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "PERPLEXITY_API_KEY",
  "DASHSCOPE_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPU_API_KEY",
  "ARK_API_KEY",
  "SILICONFLOW_API_KEY",
  "VOLCENGINE_API_KEY",
  "HF_TOKEN",
  "HUGGINGFACE_API_KEY",
  "HUGGING_FACE_HUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "AUTH_TOKEN",
  "CLIENT_SECRET",
  "JWT_SECRET",
  "PRIVATE_KEY",
  "DATABASE_URL",
  "NAVIS_API_KEY",
  "NAVIS_DAEMON_TOKEN",
  "NAVIS_TOKEN",
]);

const SECRET_ENV_PATTERN_RE =
  /(?:^|_)(?:API_KEY|API_SECRET|SECRET_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)$|^NAVIS_.*(?:SECRET|TOKEN|KEY)$/i;
const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;

export interface BuiltinToolsOptions {
  getSecretEnvKeys?: () => Iterable<string>;
}

function resolveTargetPath(rawPath: string, workspacePath: string): string {
  return path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(workspacePath, rawPath);
}

function displayRelativePath(absPath: string, workspacePath: string): string {
  const rel = path.relative(workspacePath, absPath);
  if (!rel || rel === "") return ".";
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return absPath;
  }
  return rel;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function rejectSpecialOrDirTarget(
  targetPath: string,
  rawPath: string,
): Promise<string | null> {
  let st;
  try {
    st = await fs.lstat(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    return `Failed to inspect "${rawPath}": ${(err as Error).message}`;
  }

  if (
    st.isFIFO() ||
    st.isCharacterDevice() ||
    st.isBlockDevice() ||
    st.isSocket()
  ) {
    return `Refusing to write to special file: ${rawPath}`;
  }
  if (st.isDirectory()) {
    return `Path is a directory: ${rawPath}`;
  }
  return null;
}

/**
 * Guards `grep_search` (`regex: true`) against obvious catastrophic backtracking (ReDoS):
 * nested repeating quantifiers (e.g. `(a+)+`, `(a*)*`, `([a-z]+){2,}`), overlapping/empty
 * repeated alternations (e.g. `(a|a)+`, `(|a)+`), and backreferences inside repeated groups.
 */
function detectUnsafeRegexPattern(pattern: string): string | null {
  interface GroupFrame {
    hasRepeatingQuantifier: boolean;
    hasBackreference: boolean;
    branches: string[];
    currentBranchStart: number;
  }

  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let lastClosedGroup: GroupFrame | null = null;

  const readQuantifier = (
    idx: number,
  ): { isRepeating: boolean; nextIdx: number } | null => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      let nextIdx = idx + 1;
      if (pattern[nextIdx] === "?") nextIdx++;
      return { isRepeating: true, nextIdx };
    }
    if (ch === "?") {
      let nextIdx = idx + 1;
      if (pattern[nextIdx] === "?") nextIdx++;
      return { isRepeating: false, nextIdx };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(idx));
      if (m) {
        const min = Number(m[1]);
        const hasComma = m[0].includes(",");
        const maxStr = m[2];
        const isRepeating =
          hasComma
            ? maxStr === undefined || maxStr === "" || Number(maxStr) >= 2
            : min >= 2;
        return { isRepeating, nextIdx: idx + m[0].length };
      }
    }
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;

    if (ch === "\\") {
      if (i + 1 < pattern.length) {
        const next = pattern[i + 1]!;
        if (!inCharClass && next >= "1" && next <= "9" && stack.length > 0) {
          stack[stack.length - 1]!.hasBackreference = true;
        }
        i++;
      }
      lastClosedGroup = null;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastClosedGroup = null;
      if (pattern[i + 1] === "^") i++;
      if (pattern[i + 1] === "]") i++;
      continue;
    }

    if (ch === "(") {
      let contentStart = i + 1;
      if (pattern[contentStart] === "?") {
        // Skip non-capturing / lookahead / named group prefix
        if (
          pattern.startsWith("?:", contentStart) ||
          pattern.startsWith("?=", contentStart) ||
          pattern.startsWith("?!", contentStart)
        ) {
          contentStart += 2;
        } else if (
          pattern.startsWith("?<=", contentStart) ||
          pattern.startsWith("?<!", contentStart)
        ) {
          contentStart += 3;
        } else if (pattern.startsWith("?<", contentStart)) {
          const closeAngle = pattern.indexOf(">", contentStart + 2);
          if (closeAngle !== -1) contentStart = closeAngle + 1;
        }
      }
      stack.push({
        hasRepeatingQuantifier: false,
        hasBackreference: false,
        branches: [],
        currentBranchStart: contentStart,
      });
      lastClosedGroup = null;
      i = contentStart - 1;
      continue;
    }

    if (ch === "|") {
      if (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        top.branches.push(pattern.slice(top.currentBranchStart, i));
        top.currentBranchStart = i + 1;
      }
      lastClosedGroup = null;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 0) {
        const closed = stack.pop()!;
        closed.branches.push(pattern.slice(closed.currentBranchStart, i));
        if (stack.length > 0) {
          const parent = stack[stack.length - 1]!;
          if (closed.hasRepeatingQuantifier) {
            parent.hasRepeatingQuantifier = true;
          }
          if (closed.hasBackreference) {
            parent.hasBackreference = true;
          }
        }
        lastClosedGroup = closed;
      } else {
        lastClosedGroup = null;
      }
      continue;
    }

    const quant = readQuantifier(i);
    if (quant) {
      if (quant.isRepeating) {
        if (lastClosedGroup) {
          if (lastClosedGroup.hasRepeatingQuantifier) {
            return "Regex rejected: nested repeating quantifiers may cause catastrophic backtracking";
          }
          if (lastClosedGroup.hasBackreference) {
            return "Regex rejected: repeated group containing backreference may cause catastrophic backtracking";
          }
          if (lastClosedGroup.branches.length > 1) {
            const seenBranches = new Set<string>();
            for (const br of lastClosedGroup.branches) {
              if (br.length === 0) {
                return "Regex rejected: repeated group with empty alternation branch may cause catastrophic backtracking";
              }
              if (seenBranches.has(br)) {
                return "Regex rejected: repeated group with duplicate alternation branch may cause catastrophic backtracking";
              }
              seenBranches.add(br);
            }
          }
        }
        if (stack.length > 0) {
          stack[stack.length - 1]!.hasRepeatingQuantifier = true;
        }
      }
      i = quant.nextIdx - 1;
      lastClosedGroup = null;
      continue;
    }

    lastClosedGroup = null;
  }

  return null;
}

async function verifyExecutionBoundary(
  rawPath: string,
  ctx: ToolExecutionContext,
): Promise<
  { ok: true; boundary: PathBoundaryCheck } | { ok: false; output: string }
> {
  const boundary = await checkPathBoundary(
    rawPath,
    ctx.workspacePath,
    ctx.navisHome,
  );
  if (
    boundary.escape &&
    !isApprovedBoundaryEscape(ctx, boundary.canonicalPath)
  ) {
    return {
      ok: false,
      output: `Blocked by workspace boundary check: ${boundary.reason ?? `path escapes workspace (${rawPath})`}`,
    };
  }
  return { ok: true, boundary };
}

function tokenizeSimpleShellWords(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\") {
        if (i + 1 >= command.length) return undefined;
        current += ch + command[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    hasToken = true;
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "\\") {
      if (i + 1 >= command.length) return undefined;
      current += ch + command[++i]!;
    } else {
      current += ch;
    }
  }

  if (inSingle || inDouble) {
    return undefined;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Extracts a safe first executable token from a simple shell command for `allow_session` scoping.
 * Returns `undefined` (refusing executable-level session grants) whenever the command contains
 * shell operators/metacharacters (`;`, `&`, `|`, newlines, backticks, `$(`, `<`, `>`, `()`, `{}`),
 * command substitution/expansion in env prefixes, dangerous env overrides (`PATH=`, `LD_*`, `DYLD_*`),
 * or path separators (`/`) in the executable token.
 *
 * Example: `NODE_ENV=test pnpm test` -> `"pnpm"`
 */
export function extractShellExecutableToken(
  command: string,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  // Refuse any compound command, redirection, subshell, pipeline, newline, or command substitution
  if (SHELL_METACHAR_RE.test(trimmed)) {
    return undefined;
  }

  const tokens = tokenizeSimpleShellWords(trimmed);
  if (!tokens || tokens.length === 0) {
    return undefined;
  }

  for (const tok of tokens) {
    const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok);
    if (envMatch) {
      const envName = envMatch[1]!;
      const envValue = envMatch[2] ?? "";
      const upperName = envName.toUpperCase();
      if (
        DANGEROUS_ENV_PREFIX_NAMES.has(upperName) ||
        upperName.startsWith("LD_") ||
        upperName.startsWith("DYLD_") ||
        upperName.startsWith("GIT_CONFIG_")
      ) {
        return undefined;
      }
      // Refuse variable/command substitution or escaping tricks inside env assignment values
      if (/[`$\\]/.test(envValue)) {
        return undefined;
      }
      continue;
    }

    // Refuse path separators, escapes, expansions, wrapper binaries, or non-simple executable names
    if (
      tok.includes("/") ||
      tok.includes("\\") ||
      tok === "." ||
      tok === ".." ||
      !SIMPLE_EXECUTABLE_RE.test(tok) ||
      WRAPPER_EXECUTABLES.has(tok.toLowerCase())
    ) {
      return undefined;
    }

    return tok;
  }

  return undefined;
}

async function collectConfiguredSecretKeysFromHome(
  navisHome: string,
): Promise<Set<string>> {
  const keys = new Set<string>();

  // Best-effort read config.json for apiKeySecret and MCP ${SECRET} references
  try {
    const rawConfig = await fs.readFile(
      path.join(navisHome, "config.json"),
      "utf8",
    );
    const parsed = JSON.parse(rawConfig) as {
      providers?: Array<{ apiKeySecret?: unknown }>;
      mcpServers?: Array<{
        env?: Record<string, unknown>;
        headers?: Record<string, unknown>;
      }>;
    };
    if (Array.isArray(parsed?.providers)) {
      for (const provider of parsed.providers) {
        if (
          typeof provider?.apiKeySecret === "string" &&
          provider.apiKeySecret.length > 0
        ) {
          keys.add(provider.apiKeySecret);
        }
      }
    }
    if (Array.isArray(parsed?.mcpServers)) {
      for (const server of parsed.mcpServers) {
        for (const record of [server?.env, server?.headers]) {
          if (!record || typeof record !== "object") continue;
          for (const val of Object.values(record)) {
            if (typeof val !== "string") continue;
            for (const match of val.matchAll(PLACEHOLDER_RE)) {
              if (match[1]) keys.add(match[1]);
            }
          }
        }
      }
    }
  } catch {
    // ignore missing or unreadable config.json
  }

  // Best-effort read secrets.json keys (never values) so env fallbacks with matching names are stripped
  try {
    const rawSecrets = await fs.readFile(
      path.join(navisHome, "secrets.json"),
      "utf8",
    );
    const parsed = JSON.parse(rawSecrets) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const k of Object.keys(parsed as Record<string, unknown>)) {
        if (k.length > 0) keys.add(k);
      }
    }
  } catch {
    // ignore missing or unreadable secrets.json
  }

  return keys;
}

async function buildSanitizedShellEnv(
  ctx: ToolExecutionContext,
  extraSecretKeys?: Iterable<string>,
): Promise<NodeJS.ProcessEnv> {
  const blockedUpper = new Set<string>(COMMON_SECRET_ENV_KEYS);
  if (ctx.secretEnvKeys) {
    for (const k of ctx.secretEnvKeys) {
      blockedUpper.add(k.toUpperCase());
    }
  }
  if (extraSecretKeys) {
    for (const k of extraSecretKeys) {
      blockedUpper.add(k.toUpperCase());
    }
  }
  const configuredKeys = await collectConfiguredSecretKeysFromHome(
    ctx.navisHome,
  );
  for (const k of configuredKeys) {
    blockedUpper.add(k.toUpperCase());
  }

  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (blockedUpper.has(upper) || SECRET_ENV_PATTERN_RE.test(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function killProcessGroup(
  pid: number | undefined,
): ReturnType<typeof setTimeout> | undefined {
  if (!pid) return undefined;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return undefined;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 500);
  timer.unref();
  return timer;
}

export function createListDirTool(): RegisteredTool {
  return {
    name: "list_dir",
    description:
      "List files and subdirectories inside a workspace directory (ignoring node_modules and .git by default).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path relative to workspace (default: '.')",
        },
        depth: {
          type: "integer",
          description: "Max recursion depth (1-5, default: 2)",
          minimum: 1,
          maximum: 5,
        },
        includeHidden: {
          type: "boolean",
          description: "Include dotfiles/hidden entries (default: false)",
        },
      },
      additionalProperties: false,
    },
    source: "builtin",
    riskTier: "read",
    isBoundaryEscape: async (args, ctx) => {
      const rawPath =
        typeof args.path === "string" && args.path.trim() ? args.path : ".";
      const check = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      return {
        escape: check.escape,
        reason: check.reason,
        canonicalPath: check.canonicalPath,
      };
    },
    execute: async (args, ctx) => {
      const rawPath =
        typeof args.path === "string" && args.path.trim() ? args.path : ".";
      const maxDepth = Math.min(
        5,
        Math.max(
          1,
          typeof args.depth === "number" ? Math.trunc(args.depth) : 2,
        ),
      );
      const includeHidden = args.includeHidden === true;

      const check = await verifyExecutionBoundary(rawPath, ctx);
      if (!check.ok) {
        return { ok: false, output: check.output };
      }
      const targetDir = check.boundary.canonicalPath;

      try {
        const stat = await fs.stat(targetDir);
        if (!stat.isDirectory()) {
          return {
            ok: false,
            output: `Not a directory: ${rawPath}`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          output: `Failed to access directory "${rawPath}": ${(err as Error).message}`,
        };
      }

      const lines: string[] = [];
      let capped = false;

      const walk = async (
        dir: string,
        currentDepth: number,
        prefix: string,
      ) => {
        if (ctx.signal.aborted || capped) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) {
            return a.isDirectory() ? -1 : 1;
          }
          return a.name.localeCompare(b.name);
        });

        for (const entry of entries) {
          if (ctx.signal.aborted) return;
          if (!includeHidden && entry.name.startsWith(".")) continue;
          if (DEFAULT_IGNORED_NAMES.has(entry.name)) continue;

          if (lines.length >= MAX_LIST_ENTRIES) {
            capped = true;
            return;
          }

          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            lines.push(`${rel}/`);
            if (currentDepth < maxDepth) {
              await walk(path.join(dir, entry.name), currentDepth + 1, rel);
            }
          } else {
            lines.push(rel);
          }
        }
      };

      await walk(targetDir, 1, "");

      if (capped) {
        lines.push(`... (truncated at ${MAX_LIST_ENTRIES} entries)`);
      }

      const rawOutput =
        lines.length > 0 ? lines.join("\n") : "(empty directory)";
      const { output, truncated } = truncateToolOutput(rawOutput);
      return { ok: true, output, ...(truncated ? { truncated: true } : {}) };
    },
  };
}

export function createReadFileTool(): RegisteredTool {
  return {
    name: "read_file",
    description:
      "Read a UTF-8 text file inside the workspace, optionally slicing by 1-indexed startLine and endLine.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to workspace",
        },
        startLine: {
          type: "integer",
          description: "1-indexed start line (inclusive)",
          minimum: 1,
        },
        endLine: {
          type: "integer",
          description: "1-indexed end line (inclusive)",
          minimum: 1,
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    source: "builtin",
    riskTier: "read",
    isBoundaryEscape: async (args, ctx) => {
      const rawPath = typeof args.path === "string" ? args.path : "";
      if (!rawPath) return { escape: false };
      const check = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      return {
        escape: check.escape,
        reason: check.reason,
        canonicalPath: check.canonicalPath,
      };
    },
    execute: async (args, ctx) => {
      const rawPath = typeof args.path === "string" ? args.path : "";
      if (!rawPath) {
        return { ok: false, output: "Missing required parameter: path" };
      }

      const check = await verifyExecutionBoundary(rawPath, ctx);
      if (!check.ok) {
        return { ok: false, output: check.output };
      }
      const targetPath = check.boundary.resolvedPath;
      const ioPath = check.boundary.canonicalPath;

      let buf: Buffer;
      try {
        const stat = await fs.stat(ioPath);
        if (stat.isDirectory()) {
          return { ok: false, output: `Path is a directory: ${rawPath}` };
        }
        if (!stat.isFile()) {
          return {
            ok: false,
            output: `Path is not a regular file: ${rawPath}`,
          };
        }
        if (stat.size > MAX_TEXT_FILE_BYTES) {
          return {
            ok: false,
            output: `File "${rawPath}" is too large to read (${stat.size} bytes exceeds ${MAX_TEXT_FILE_BYTES} byte limit)`,
          };
        }
        buf = await fs.readFile(ioPath);
      } catch (err) {
        return {
          ok: false,
          output: `Failed to read "${rawPath}": ${(err as Error).message}`,
        };
      }

      if (isBinaryBuffer(buf)) {
        return {
          ok: false,
          output: `File "${rawPath}" appears to be binary (${buf.length} bytes)`,
        };
      }

      const text = buf.toString("utf8");
      const allLines = text.split(/\r?\n/);
      const totalLines = allLines.length;

      const start =
        typeof args.startLine === "number"
          ? Math.max(1, Math.trunc(args.startLine))
          : 1;
      const requestedEnd =
        typeof args.endLine === "number"
          ? Math.trunc(args.endLine)
          : undefined;

      if (requestedEnd !== undefined && start > requestedEnd) {
        return {
          ok: false,
          output: `Invalid line range: startLine (${start}) > endLine (${requestedEnd})`,
        };
      }

      if (start > totalLines) {
        return {
          ok: true,
          output: `File: ${displayRelativePath(targetPath, ctx.workspacePath)} (startLine ${start} exceeds total lines ${totalLines}; no lines in range)`,
        };
      }

      const end =
        requestedEnd !== undefined
          ? Math.min(totalLines, requestedEnd)
          : totalLines;

      const slice = allLines.slice(start - 1, end);
      const formatted = slice
        .map((line, idx) => `${start + idx}: ${line}`)
        .join("\n");
      const header = `File: ${displayRelativePath(targetPath, ctx.workspacePath)} (lines ${start}-${end} of ${totalLines})\n`;

      const { output, truncated } = truncateToolOutput(`${header}${formatted}`);
      return { ok: true, output, ...(truncated ? { truncated: true } : {}) };
    },
  };
}

export interface GrepSearchToolOptions {
  maxDepth?: number;
  maxFiles?: number;
}

export function createGrepSearchTool(
  options?: GrepSearchToolOptions,
): RegisteredTool {
  const maxDepth = Math.max(1, options?.maxDepth ?? MAX_GREP_DEPTH);
  const maxFiles = Math.max(1, options?.maxFiles ?? MAX_GREP_FILES);

  return {
    name: "grep_search",
    description:
      "Search for a literal string or regular expression across text files in the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Text or regex pattern to search for",
        },
        path: {
          type: "string",
          description: "Directory or file relative to workspace (default: '.')",
        },
        regex: {
          type: "boolean",
          description: "Treat pattern as a regular expression (default: false)",
        },
        caseSensitive: {
          type: "boolean",
          description: "Case-sensitive search (default: true)",
        },
        maxResults: {
          type: "integer",
          description: "Maximum matching lines to return (default: 100)",
          minimum: 1,
          maximum: 500,
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    source: "builtin",
    riskTier: "read",
    isBoundaryEscape: async (args, ctx) => {
      const rawPath =
        typeof args.path === "string" && args.path.trim() ? args.path : ".";
      const check = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      return {
        escape: check.escape,
        reason: check.reason,
        canonicalPath: check.canonicalPath,
      };
    },
    execute: async (args, ctx) => {
      const pattern = typeof args.pattern === "string" ? args.pattern : "";
      if (!pattern) {
        return { ok: false, output: "Missing required parameter: pattern" };
      }
      const useRegex = args.regex === true;
      if (useRegex && pattern.length > MAX_GREP_REGEX_LENGTH) {
        return {
          ok: false,
          output: `Regex pattern exceeds maximum length of ${MAX_GREP_REGEX_LENGTH} characters`,
        };
      }
      if (!useRegex && pattern.length > MAX_GREP_PATTERN_LENGTH) {
        return {
          ok: false,
          output: `Search pattern exceeds maximum length of ${MAX_GREP_PATTERN_LENGTH} characters`,
        };
      }

      const rawPath =
        typeof args.path === "string" && args.path.trim() ? args.path : ".";
      const caseSensitive = args.caseSensitive !== false;
      const maxResults = Math.min(
        500,
        Math.max(
          1,
          typeof args.maxResults === "number"
            ? Math.trunc(args.maxResults)
            : 100,
        ),
      );

      let matcher: (line: string) => boolean;
      if (useRegex) {
        const unsafeReason = detectUnsafeRegexPattern(pattern);
        if (unsafeReason) {
          return {
            ok: false,
            output: unsafeReason,
          };
        }
        try {
          const re = new RegExp(pattern, caseSensitive ? "" : "i");
          matcher = (line) => re.test(line);
        } catch (err) {
          return {
            ok: false,
            output: `Invalid regex "${pattern}": ${(err as Error).message}`,
          };
        }
      } else {
        const needle = caseSensitive ? pattern : pattern.toLowerCase();
        matcher = (line) =>
          (caseSensitive ? line : line.toLowerCase()).includes(needle);
      }

      const check = await verifyExecutionBoundary(rawPath, ctx);
      if (!check.ok) {
        return { ok: false, output: check.output };
      }
      const targetPath = check.boundary.resolvedPath;
      const canonicalTarget = check.boundary.canonicalPath;

      let rootStat;
      try {
        rootStat = await fs.stat(canonicalTarget);
      } catch (err) {
        return {
          ok: false,
          output: `Failed to access "${rawPath}": ${(err as Error).message}`,
        };
      }

      const [protectedPaths, canonicalWorkspace] = await Promise.all([
        getProtectedNavisPaths(ctx.navisHome),
        resolveCanonicalPath(ctx.workspacePath),
      ]);
      const rootInsideWorkspace = isInsideDirectory(
        canonicalTarget,
        canonicalWorkspace,
      );

      const matches: string[] = [];
      let limitHit = false;
      let filesScanned = 0;
      let filesCapped = false;
      let depthCapped = false;

      const searchFile = async (
        filePath: string,
        displayPath: string,
        fromDirectoryWalk: boolean,
      ) => {
        if (ctx.signal.aborted || limitHit) return;
        let ioFilePath = filePath;
        if (fromDirectoryWalk) {
          let canonicalFile: string;
          try {
            canonicalFile = await resolveCanonicalPath(filePath);
          } catch {
            return;
          }
          // Never silently read protected $NAVIS_HOME files during directory scans
          if (isProtectedNavisPath(canonicalFile, protectedPaths)) {
            return;
          }
          if (
            rootInsideWorkspace &&
            !isInsideDirectory(canonicalFile, canonicalWorkspace)
          ) {
            return;
          }
          ioFilePath = canonicalFile;
        }
        let stat;
        try {
          stat = await fs.stat(ioFilePath);
        } catch {
          return;
        }
        if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) return;

        let buf: Buffer;
        try {
          buf = await fs.readFile(ioFilePath);
        } catch {
          return;
        }
        if (isBinaryBuffer(buf)) return;

        const rel = displayRelativePath(displayPath, ctx.workspacePath);
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (matcher(lines[i]!)) {
            matches.push(`${rel}:${i + 1}:${lines[i]}`);
            if (matches.length >= maxResults) {
              limitHit = true;
              return;
            }
          }
        }
      };

      const walkDir = async (dir: string, displayDir: string, depth: number) => {
        if (ctx.signal.aborted || limitHit || filesCapped) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (ctx.signal.aborted || limitHit || filesCapped) return;
          const full = path.join(dir, entry.name);
          const displayFull = path.join(displayDir, entry.name);
          if (entry.isDirectory()) {
            if (GREP_IGNORED_DIRS.has(entry.name)) continue;
            if (depth >= maxDepth) {
              depthCapped = true;
              continue;
            }
            await walkDir(full, displayFull, depth + 1);
          } else if (entry.isFile()) {
            if (DEFAULT_IGNORED_NAMES.has(entry.name)) continue;
            if (filesScanned >= maxFiles) {
              filesCapped = true;
              return;
            }
            filesScanned++;
            await searchFile(full, displayFull, true);
          }
        }
      };

      if (rootStat.isFile()) {
        await searchFile(canonicalTarget, targetPath, false);
      } else if (rootStat.isDirectory()) {
        await walkDir(canonicalTarget, targetPath, 0);
      }

      if (limitHit) {
        matches.push(`... (reached maxResults=${maxResults})`);
      } else if (filesCapped) {
        matches.push(`... (stopped after scanning maxFiles=${maxFiles})`);
      } else if (depthCapped && matches.length > 0) {
        matches.push(`... (skipped directories deeper than maxDepth=${maxDepth})`);
      }

      const rawOutput =
        matches.length > 0
          ? matches.join("\n")
          : depthCapped
            ? `No matches found (skipped directories deeper than maxDepth=${maxDepth}).`
            : "No matches found.";
      const { output, truncated } = truncateToolOutput(rawOutput);
      return { ok: true, output, ...(truncated ? { truncated: true } : {}) };
    },
  };
}

export function createWriteFileTool(): RegisteredTool {
  return {
    name: "write_file",
    description:
      "Create or overwrite a UTF-8 file inside the workspace (creates parent directories as needed).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Target file path relative to workspace",
        },
        content: {
          type: "string",
          description: "Full UTF-8 file content to write",
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    source: "builtin",
    riskTier: "write",
    sessionGrantLabel: () => ({ key: "write_file", label: "write_file" }),
    isBoundaryEscape: async (args, ctx) => {
      const rawPath = typeof args.path === "string" ? args.path : "";
      if (!rawPath) return { escape: false };
      const check = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      return {
        escape: check.escape,
        reason: check.reason,
        canonicalPath: check.canonicalPath,
      };
    },
    preview: async (args, ctx) => {
      const rawPath = typeof args.path === "string" ? args.path : "";
      const content = typeof args.content === "string" ? args.content : "";
      if (!rawPath) return undefined;
      const boundary = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      if (boundary.escape) {
        return `[Diff preview omitted: ${boundary.reason ?? "target path is outside workspace boundary"}]`;
      }
      const targetPath = boundary.resolvedPath;
      let existing: string | null = null;
      try {
        const stat = await fs.stat(boundary.canonicalPath);
        if (stat.isFile()) {
          if (stat.size > MAX_TEXT_FILE_BYTES) {
            return `[Diff preview omitted: existing file exceeds ${MAX_TEXT_FILE_BYTES} byte preview limit (${stat.size} bytes)]`;
          }
          existing = await fs.readFile(boundary.canonicalPath, "utf8");
        }
      } catch {
        existing = null;
      }
      return createUnifiedDiffPreview(
        displayRelativePath(targetPath, ctx.workspacePath),
        existing,
        content,
      );
    },
    execute: async (args, ctx) => {
      const rawPath = typeof args.path === "string" ? args.path : "";
      if (!rawPath) {
        return { ok: false, output: "Missing required parameter: path" };
      }
      if (typeof args.content !== "string") {
        return { ok: false, output: "Missing required parameter: content" };
      }

      const preCheck = await verifyExecutionBoundary(rawPath, ctx);
      if (!preCheck.ok) {
        return { ok: false, output: preCheck.output };
      }

      const preTargetErr = await rejectSpecialOrDirTarget(
        preCheck.boundary.canonicalPath,
        rawPath,
      );
      if (preTargetErr) {
        return { ok: false, output: preTargetErr };
      }

      const targetPath = preCheck.boundary.resolvedPath;
      try {
        await fs.mkdir(path.dirname(preCheck.boundary.canonicalPath), {
          recursive: true,
        });
        // Re-verify canonical boundary and target type immediately before write to close TOCTOU swaps
        const writeCheck = await verifyExecutionBoundary(rawPath, ctx);
        if (!writeCheck.ok) {
          return { ok: false, output: writeCheck.output };
        }
        const writeTargetErr = await rejectSpecialOrDirTarget(
          writeCheck.boundary.canonicalPath,
          rawPath,
        );
        if (writeTargetErr) {
          return { ok: false, output: writeTargetErr };
        }
        await fs.writeFile(
          writeCheck.boundary.canonicalPath,
          args.content,
          "utf8",
        );
        const bytes = Buffer.byteLength(args.content, "utf8");
        return {
          ok: true,
          output: `Wrote ${bytes} bytes to ${displayRelativePath(targetPath, ctx.workspacePath)}`,
        };
      } catch (err) {
        return {
          ok: false,
          output: `Failed to write "${rawPath}": ${(err as Error).message}`,
        };
      }
    },
  };
}

function resolveEditArgs(args: Record<string, unknown>): {
  rawPath: string;
  oldText: string | undefined;
  newText: string | undefined;
  replaceAll: boolean;
} {
  const rawPath = typeof args.path === "string" ? args.path : "";
  const oldText =
    typeof args.oldText === "string"
      ? args.oldText
      : typeof args.target === "string"
        ? args.target
        : undefined;
  const newText =
    typeof args.newText === "string"
      ? args.newText
      : typeof args.replacement === "string"
        ? args.replacement
        : undefined;
  const replaceAll = args.replaceAll === true;
  return { rawPath, oldText, newText, replaceAll };
}

function applyExactEdit(
  original: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
):
  | { ok: true; updated: string; count: number }
  | { ok: false; error: string } {
  if (oldText.length === 0) {
    return { ok: false, error: "oldText must be a non-empty string" };
  }
  const parts = original.split(oldText);
  const count = parts.length - 1;
  if (count === 0) {
    return { ok: false, error: "Target text not found in file" };
  }
  if (count > 1 && !replaceAll) {
    return {
      ok: false,
      error: `Target text matched ${count} times; provide more surrounding context or set replaceAll: true`,
    };
  }
  const updated = replaceAll
    ? parts.join(newText)
    : `${parts[0]}${newText}${parts.slice(1).join(oldText)}`;
  return { ok: true, updated, count: replaceAll ? count : 1 };
}

export function createEditFileTool(): RegisteredTool {
  return {
    name: "edit_file",
    description:
      "Edit an existing UTF-8 file using exact string search and replace.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to workspace",
        },
        oldText: {
          type: "string",
          description: "Exact existing text to replace",
        },
        newText: {
          type: "string",
          description: "Replacement text",
        },
        replaceAll: {
          type: "boolean",
          description: "Replace all occurrences (default: false)",
        },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
    source: "builtin",
    riskTier: "write",
    sessionGrantLabel: () => ({ key: "edit_file", label: "edit_file" }),
    isBoundaryEscape: async (args, ctx) => {
      const { rawPath } = resolveEditArgs(args);
      if (!rawPath) return { escape: false };
      const check = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      return {
        escape: check.escape,
        reason: check.reason,
        canonicalPath: check.canonicalPath,
      };
    },
    preview: async (args, ctx) => {
      const { rawPath, oldText, newText, replaceAll } = resolveEditArgs(args);
      if (!rawPath || oldText === undefined || newText === undefined) {
        return undefined;
      }
      const boundary = await checkPathBoundary(
        rawPath,
        ctx.workspacePath,
        ctx.navisHome,
      );
      if (boundary.escape) {
        return `[Diff preview omitted: ${boundary.reason ?? "target path is outside workspace boundary"}]`;
      }
      const targetPath = boundary.resolvedPath;
      const display = displayRelativePath(targetPath, ctx.workspacePath);
      let original: string;
      try {
        const stat = await fs.stat(boundary.canonicalPath);
        if (!stat.isFile()) {
          return `Edit preview warning (${display}): path is not a regular file`;
        }
        if (stat.size > MAX_TEXT_FILE_BYTES) {
          return `[Diff preview omitted: file exceeds ${MAX_TEXT_FILE_BYTES} byte limit (${stat.size} bytes)]`;
        }
        const buf = await fs.readFile(boundary.canonicalPath);
        if (isBinaryBuffer(buf)) {
          return `[Diff preview omitted: file appears to be binary (${buf.length} bytes)]`;
        }
        original = buf.toString("utf8");
      } catch {
        return `File not found: ${display}`;
      }
      const applied = applyExactEdit(original, oldText, newText, replaceAll);
      if (!applied.ok) {
        return `Edit preview warning (${display}): ${applied.error}`;
      }
      return createUnifiedDiffPreview(display, original, applied.updated);
    },
    execute: async (args, ctx) => {
      const { rawPath, oldText, newText, replaceAll } = resolveEditArgs(args);
      if (!rawPath) {
        return { ok: false, output: "Missing required parameter: path" };
      }
      if (oldText === undefined) {
        return { ok: false, output: "Missing required parameter: oldText" };
      }
      if (newText === undefined) {
        return { ok: false, output: "Missing required parameter: newText" };
      }

      const readCheck = await verifyExecutionBoundary(rawPath, ctx);
      if (!readCheck.ok) {
        return { ok: false, output: readCheck.output };
      }
      const targetPath = readCheck.boundary.resolvedPath;
      const display = displayRelativePath(targetPath, ctx.workspacePath);
      let buf: Buffer;
      let origMode = 0o644;
      try {
        const stat = await fs.stat(readCheck.boundary.canonicalPath);
        if (stat.isDirectory()) {
          return { ok: false, output: `Path is a directory: ${rawPath}` };
        }
        if (!stat.isFile()) {
          return {
            ok: false,
            output: `Path is not a regular file: ${rawPath}`,
          };
        }
        if (stat.size > MAX_TEXT_FILE_BYTES) {
          return {
            ok: false,
            output: `File "${rawPath}" is too large to edit (${stat.size} bytes exceeds ${MAX_TEXT_FILE_BYTES} byte limit)`,
          };
        }
        origMode = stat.mode & 0o777;
        buf = await fs.readFile(readCheck.boundary.canonicalPath);
      } catch (err) {
        return {
          ok: false,
          output: `Failed to read "${rawPath}": ${(err as Error).message}`,
        };
      }

      if (isBinaryBuffer(buf)) {
        return {
          ok: false,
          output: `File "${rawPath}" appears to be binary (${buf.length} bytes)`,
        };
      }

      const original = buf.toString("utf8");
      const applied = applyExactEdit(original, oldText, newText, replaceAll);
      if (!applied.ok) {
        return { ok: false, output: `${display}: ${applied.error}` };
      }

      const writeCheck = await verifyExecutionBoundary(rawPath, ctx);
      if (!writeCheck.ok) {
        return { ok: false, output: writeCheck.output };
      }

      // Pre-write special-file / FIFO / non-regular-file recheck
      const preWriteTargetErr = await rejectSpecialOrDirTarget(
        writeCheck.boundary.canonicalPath,
        rawPath,
      );
      if (preWriteTargetErr) {
        return { ok: false, output: preWriteTargetErr };
      }
      try {
        const writeStat = await fs.stat(writeCheck.boundary.canonicalPath);
        if (!writeStat.isFile()) {
          return {
            ok: false,
            output: `Path is not a regular file: ${rawPath}`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          output: `Failed to inspect "${rawPath}" before write: ${(err as Error).message}`,
        };
      }

      const targetCanonical = writeCheck.boundary.canonicalPath;
      const dir = path.dirname(targetCanonical);
      const tmpPath = path.join(
        dir,
        `.${path.basename(targetCanonical)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
      );
      try {
        await fs.writeFile(tmpPath, applied.updated, {
          encoding: "utf8",
          mode: origMode,
        });
        await fs.chmod(tmpPath, origMode);

        // Final TOCTOU boundary + regular-file recheck before atomic rename
        const finalCheck = await verifyExecutionBoundary(rawPath, ctx);
        if (!finalCheck.ok) {
          await fs.unlink(tmpPath).catch(() => undefined);
          return { ok: false, output: finalCheck.output };
        }
        const finalTargetErr = await rejectSpecialOrDirTarget(
          finalCheck.boundary.canonicalPath,
          rawPath,
        );
        if (finalTargetErr) {
          await fs.unlink(tmpPath).catch(() => undefined);
          return { ok: false, output: finalTargetErr };
        }
        const finalStat = await fs.stat(finalCheck.boundary.canonicalPath);
        if (!finalStat.isFile()) {
          await fs.unlink(tmpPath).catch(() => undefined);
          return {
            ok: false,
            output: `Path is not a regular file: ${rawPath}`,
          };
        }

        await fs.rename(tmpPath, finalCheck.boundary.canonicalPath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => undefined);
        return {
          ok: false,
          output: `Failed to write "${rawPath}": ${(err as Error).message}`,
        };
      }

      const diff = createUnifiedDiffPreview(display, original, applied.updated);
      const { output, truncated } = truncateToolOutput(
        `Edited ${display} (${applied.count} replacement(s))\n${diff}`,
      );
      return { ok: true, output, ...(truncated ? { truncated: true } : {}) };
    },
  };
}

export function createRunShellTool(
  options?: BuiltinToolsOptions,
): RegisteredTool {
  return {
    name: "run_shell",
    description:
      "Execute a shell command in the workspace directory (cwd = workspacePath) with timeout and output capping.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute via /bin/sh -c",
        },
        timeoutMs: {
          type: "integer",
          description: `Timeout in milliseconds (default: ${DEFAULT_SHELL_TIMEOUT_MS})`,
          minimum: 100,
          maximum: 600000,
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    source: "builtin",
    riskTier: "exec",
    preview: (args) =>
      typeof args.command === "string" ? args.command : undefined,
    sessionGrantLabel: (args) => {
      const cmd = typeof args.command === "string" ? args.command : "";
      const token = extractShellExecutableToken(cmd);
      if (!token) {
        return undefined;
      }
      return {
        key: `run_shell:${token}`,
        label: `run_shell (${token})`,
      };
    },
    isBoundaryEscape: async (args, ctx) => {
      const cmd = typeof args.command === "string" ? args.command : "";
      if (!cmd) return { escape: false };
      const check = await checkShellCommandBoundary(
        cmd,
        ctx.navisHome,
        ctx.workspacePath,
      );
      return check.escape
        ? { escape: true, reason: check.reason, shellCommand: cmd.trim() }
        : check;
    },
    execute: async (args, ctx: ToolExecutionContext) => {
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) {
        return { ok: false, output: "Missing required parameter: command" };
      }
      if (ctx.signal.aborted) {
        return { ok: false, output: "Command aborted before start" };
      }

      // Defense-in-depth runtime boundary recheck before spawning
      const boundaryCheck = await checkShellCommandBoundary(
        command,
        ctx.navisHome,
        ctx.workspacePath,
      );
      if (boundaryCheck.escape && !isApprovedShellEscape(ctx, command)) {
        return {
          ok: false,
          output: `Blocked by workspace boundary check: ${boundaryCheck.reason ?? "shell command references protected Navis path"}`,
        };
      }

      const timeoutMs =
        typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
          ? Math.min(600_000, Math.max(100, Math.trunc(args.timeoutMs)))
          : DEFAULT_SHELL_TIMEOUT_MS;

      const childEnv = await buildSanitizedShellEnv(
        ctx,
        options?.getSecretEnvKeys?.(),
      );

      if (ctx.signal.aborted) {
        return { ok: false, output: "Command aborted before start" };
      }

      return new Promise((resolve) => {
        const child = spawn("/bin/sh", ["-c", command], {
          cwd: ctx.workspacePath,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: childEnv,
        });

        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        let stdout = "";
        let stderr = "";
        let bufferedBytes = 0;
        let bufferOverflow = false;
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let childExited = false;
        let exitCode: number | null = null;
        let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;

        const clearKillEscalation = () => {
          if (killEscalationTimer !== undefined) {
            clearTimeout(killEscalationTimer);
            killEscalationTimer = undefined;
          }
        };

        const terminateChild = () => {
          if (childExited || killEscalationTimer !== undefined) return;
          killEscalationTimer = killProcessGroup(child.pid);
        };

        const appendChunk = (target: "stdout" | "stderr", chunk: Buffer) => {
          if (bufferedBytes >= MAX_SHELL_BUFFER_BYTES) {
            bufferOverflow = true;
            return;
          }
          const remaining = MAX_SHELL_BUFFER_BYTES - bufferedBytes;
          const slice =
            chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          bufferedBytes += slice.length;
          if (chunk.length > remaining) {
            bufferOverflow = true;
          }
          if (target === "stdout") {
            stdout += stdoutDecoder.write(slice);
          } else {
            stderr += stderrDecoder.write(slice);
          }
        };

        child.stdout?.on("data", (chunk: Buffer) =>
          appendChunk("stdout", chunk),
        );
        child.stderr?.on("data", (chunk: Buffer) =>
          appendChunk("stderr", chunk),
        );

        const timer = setTimeout(() => {
          timedOut = true;
          terminateChild();
        }, timeoutMs);

        const onAbort = () => {
          aborted = true;
          terminateChild();
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });

        const finish = (code: number | null, errMessage?: string) => {
          if (settled) return;
          settled = true;
          childExited = true;
          clearTimeout(timer);
          if (drainTimer !== undefined) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          clearKillEscalation();
          ctx.signal.removeEventListener("abort", onAbort);

          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();

          const sections: string[] = [];
          if (errMessage) {
            sections.push(`Error: ${errMessage}`);
          }
          if (aborted) {
            sections.push("Command aborted by cancellation signal.");
          } else if (timedOut) {
            sections.push(`Command timed out after ${timeoutMs}ms.`);
          }
          sections.push(`Exit code: ${code ?? -1}`);
          if (stdout.length > 0) {
            sections.push(`STDOUT:\n${stdout}`);
          }
          if (stderr.length > 0) {
            sections.push(`STDERR:\n${stderr}`);
          }
          if (bufferOverflow) {
            sections.push("(additional process output was discarded after cap)");
          }

          const { output, truncated } = truncateToolOutput(
            sections.join("\n\n"),
          );
          resolve({
            ok: code === 0 && !timedOut && !aborted && !errMessage,
            output,
            ...(truncated || bufferOverflow ? { truncated: true } : {}),
          });
        };

        child.on("error", (err) => finish(null, err.message));
        child.on("exit", (code) => {
          childExited = true;
          exitCode = code;
          // Clear SIGKILL escalation once the child exits so a reused PID is never killed later
          clearKillEscalation();
          if (settled || drainTimer !== undefined) return;
          // Bounded stdio drain so a setsid/detached grandchild holding stdout/stderr never hangs forever
          drainTimer = setTimeout(() => {
            if (settled) return;
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(exitCode);
          }, STDIO_DRAIN_AFTER_EXIT_MS);
          drainTimer.unref?.();
        });
        child.on("close", (code) => finish(code));
      });
    },
  };
}

export function createBuiltinTools(
  options?: BuiltinToolsOptions,
): RegisteredTool[] {
  return [
    createListDirTool(),
    createReadFileTool(),
    createGrepSearchTool(),
    createWriteFileTool(),
    createEditFileTool(),
    createRunShellTool(options),
  ];
}
