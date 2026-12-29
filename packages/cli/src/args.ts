import os from "node:os";
import path from "node:path";

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type ParsedCliCommand =
  | {
      command: "chat";
      dir: string;
      sessionId?: string;
      navisHome?: string;
    }
  | {
      command: "run";
      prompt: string;
      dir: string;
      autoApprove: boolean;
      json?: boolean;
      providerId?: string;
      model?: string;
      navisHome?: string;
    }
  | {
      command: "daemon";
      action: "start" | "stop" | "status";
      port?: number;
      host?: string;
      navisHome?: string;
    }
  | {
      command: "sessions";
      action: "list";
      dir?: string;
      navisHome?: string;
    }
  | {
      command: "sessions";
      action: "show";
      sessionId: string;
      navisHome?: string;
    }
  | {
      command: "help";
    }
  | {
      command: "version";
    };

export const CLI_HELP_TEXT = `navis (nav) — Local-first personal AI agent CLI

Usage:
  navis                                      Start interactive chat in current directory
  navis chat [--dir <path>] [--session <id>] Interactive streaming REPL
  navis run "<prompt>" [--dir <path>] [--auto-approve] [--json] [--provider <id>] [--model <id>]
                                             Run a single-shot prompt and exit
  navis daemon start [--port <n>] [--host <h>]
                                             Start local navisd daemon
  navis daemon stop                          Stop local navisd daemon
  navis daemon status                        Show daemon health & status
  navis sessions list [--dir <path>]         List sessions
  navis sessions show <id>                   Inspect a session transcript

Global Options:
  --navis-home <path>                        Override NAVIS_HOME directory
  -h, --help                                 Show help
  -v, --version                              Show version
`;

export function resolveCliPath(raw: string, cwd: string): string {
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(cwd, raw);
}

function takeValue(
  argv: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const token = argv[index]!;
  const eqIndex = token.indexOf("=");
  if (eqIndex !== -1) {
    const val = token.slice(eqIndex + 1);
    if (!val) {
      throw new CliUsageError(`Missing value for ${flag}`);
    }
    return { value: val, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new CliUsageError(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function flagName(token: string): string {
  const eqIndex = token.indexOf("=");
  return eqIndex === -1 ? token : token.slice(0, eqIndex);
}

function parseBooleanFlag(token: string, expectedFlag: string): boolean {
  if (token === expectedFlag) {
    return true;
  }
  const eqIndex = token.indexOf("=");
  if (eqIndex === -1) {
    throw new CliUsageError(`Unknown option: ${token}`);
  }
  const rawVal = token.slice(eqIndex + 1);
  const normalized = rawVal.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new CliUsageError(
    `Invalid boolean value for ${expectedFlag}: "${rawVal}" (expected true, false, 1, or 0)`,
  );
}

export function parseCliArgs(
  argv: string[],
  cwd: string = process.cwd(),
): ParsedCliCommand {
  // Support package-manager argument forwarding (e.g. `pnpm dev:cli -- chat --dir ...`)
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;

  const remaining: string[] = [];
  let navisHome: string | undefined;

  for (let i = 0; i < effectiveArgv.length; i++) {
    const token = effectiveArgv[i]!;
    if (token === "--") {
      remaining.push(...effectiveArgv.slice(i));
      break;
    }
    if (token === "-h" || token === "--help") {
      return { command: "help" };
    }
    if (token === "-v" || token === "--version") {
      return { command: "version" };
    }
    const name = flagName(token);
    if (name === "--navis-home") {
      const res = takeValue(effectiveArgv, i, "--navis-home");
      navisHome = resolveCliPath(res.value, cwd);
      i = res.nextIndex;
      continue;
    }
    remaining.push(token);
  }

  if (remaining.length === 0) {
    return {
      command: "chat",
      dir: path.resolve(cwd),
      navisHome,
    };
  }

  const first = remaining[0]!;

  // Default to `chat` if flags like `--dir` or `--session` are passed directly to `navis`
  if (first.startsWith("-")) {
    return parseChatArgs(remaining, cwd, navisHome);
  }

  switch (first) {
    case "chat":
      return parseChatArgs(remaining.slice(1), cwd, navisHome);
    case "run":
      return parseRunArgs(remaining.slice(1), cwd, navisHome);
    case "daemon":
      return parseDaemonArgs(remaining.slice(1), navisHome);
    case "sessions":
      return parseSessionsArgs(remaining.slice(1), cwd, navisHome);
    case "help":
      return { command: "help" };
    default:
      throw new CliUsageError(
        `Unknown command "${first}". Run "navis --help" for usage.`,
      );
  }
}

function parseChatArgs(
  args: string[],
  cwd: string,
  navisHome?: string,
): ParsedCliCommand {
  let dir = path.resolve(cwd);
  let sessionId: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const name = flagName(token);
    if (name === "--dir" || name === "-d") {
      const res = takeValue(args, i, name);
      dir = resolveCliPath(res.value, cwd);
      i = res.nextIndex;
    } else if (name === "--session" || name === "-s") {
      const res = takeValue(args, i, name);
      sessionId = res.value;
      i = res.nextIndex;
    } else {
      throw new CliUsageError(`Unknown option for "chat": ${token}`);
    }
  }

  return {
    command: "chat",
    dir,
    sessionId,
    navisHome,
  };
}

function parseRunArgs(
  args: string[],
  cwd: string,
  navisHome?: string,
): ParsedCliCommand {
  let dir = path.resolve(cwd);
  let autoApprove = false;
  let json = false;
  let providerId: string | undefined;
  let model: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    const name = flagName(token);
    if (name === "--dir" || name === "-d") {
      const res = takeValue(args, i, name);
      dir = resolveCliPath(res.value, cwd);
      i = res.nextIndex;
    } else if (name === "--auto-approve") {
      autoApprove = parseBooleanFlag(token, "--auto-approve");
    } else if (name === "--json") {
      json = parseBooleanFlag(token, "--json");
    } else if (name === "--provider") {
      const res = takeValue(args, i, name);
      providerId = res.value;
      i = res.nextIndex;
    } else if (name === "--model") {
      const res = takeValue(args, i, name);
      model = res.value;
      i = res.nextIndex;
    } else if (token.startsWith("-")) {
      throw new CliUsageError(`Unknown option for "run": ${token}`);
    } else {
      positional.push(token);
    }
  }

  const prompt = positional.join(" ").trim();
  if (!prompt) {
    throw new CliUsageError(
      'Missing prompt for "navis run". Usage: navis run "<prompt>" [--dir <path>] [--auto-approve] [--json]',
    );
  }

  return {
    command: "run",
    prompt,
    dir,
    autoApprove,
    ...(json ? { json: true } : {}),
    providerId,
    model,
    navisHome,
  };
}

function parseDaemonArgs(args: string[], navisHome?: string): ParsedCliCommand {
  const action = args[0];
  if (action !== "start" && action !== "stop" && action !== "status") {
    throw new CliUsageError(
      "Usage: navis daemon <start|stop|status> [--port <n>] [--host <host>]",
    );
  }

  let port: number | undefined;
  let host: string | undefined;

  for (let i = 1; i < args.length; i++) {
    const token = args[i]!;
    const name = flagName(token);
    if (action === "start" && name === "--port") {
      const res = takeValue(args, i, "--port");
      if (!/^\d+$/.test(res.value)) {
        throw new CliUsageError(`Invalid --port value: ${res.value}`);
      }
      const parsed = Number.parseInt(res.value, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new CliUsageError(`Invalid --port value: ${res.value}`);
      }
      port = parsed;
      i = res.nextIndex;
    } else if (action === "start" && name === "--host") {
      const res = takeValue(args, i, "--host");
      host = res.value;
      i = res.nextIndex;
    } else {
      throw new CliUsageError(`Unknown option for "daemon ${action}": ${token}`);
    }
  }

  return {
    command: "daemon",
    action,
    port,
    host,
    navisHome,
  };
}

function parseSessionsArgs(
  args: string[],
  cwd: string,
  navisHome?: string,
): ParsedCliCommand {
  const action = args[0];
  if (action === "list") {
    let dir: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const token = args[i]!;
      const name = flagName(token);
      if (name === "--dir" || name === "-d") {
        const res = takeValue(args, i, name);
        dir = resolveCliPath(res.value, cwd);
        i = res.nextIndex;
      } else {
        throw new CliUsageError(`Unknown option for "sessions list": ${token}`);
      }
    }
    return {
      command: "sessions",
      action: "list",
      dir,
      navisHome,
    };
  }

  if (action === "show") {
    const sessionId = args[1];
    if (!sessionId || sessionId.startsWith("-")) {
      throw new CliUsageError("Usage: navis sessions show <session-id>");
    }
    if (args.length > 2) {
      throw new CliUsageError(
        `Unexpected argument for "sessions show": ${args[2]}`,
      );
    }
    return {
      command: "sessions",
      action: "show",
      sessionId,
      navisHome,
    };
  }

  throw new CliUsageError(
    "Usage: navis sessions <list [--dir <path>] | show <id>>",
  );
}
