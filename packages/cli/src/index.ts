#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { NAVIS_VERSION } from "@navis/shared";
import { CLI_HELP_TEXT, CliUsageError, parseCliArgs } from "./args.js";
import { runChatCommand } from "./commands/chat.js";
import { runDaemonCommand } from "./commands/daemon.js";
import { runSingleShotCommand } from "./commands/run.js";
import { runSessionsCommand } from "./commands/sessions.js";
import { DaemonApiError, type DaemonClient } from "./daemon-client.js";
import { sanitizeTerminalText, type CliOutputStreams } from "./render.js";

export * from "./args.js";
export * from "./sse.js";
export * from "./daemon-client.js";
export * from "./render.js";
export * from "./commands/daemon.js";
export * from "./commands/sessions.js";
export * from "./commands/run.js";
export * from "./commands/chat.js";

export interface RunCliOptions {
  cwd?: string;
  streams?: CliOutputStreams;
  input?: NodeJS.ReadableStream;
  client?: DaemonClient;
}

export async function runCli(
  argv: string[],
  options?: RunCliOptions,
): Promise<number> {
  const streams: CliOutputStreams = options?.streams ?? {
    stdout: process.stdout,
    stderr: process.stderr,
  };

  try {
    const parsed = parseCliArgs(argv, options?.cwd ?? process.cwd());

    switch (parsed.command) {
      case "help":
        streams.stdout.write(CLI_HELP_TEXT);
        return 0;

      case "version":
        streams.stdout.write(`navis ${NAVIS_VERSION}\n`);
        return 0;

      case "daemon":
        return await runDaemonCommand({
          action: parsed.action,
          port: parsed.port,
          host: parsed.host,
          navisHome: parsed.navisHome,
          streams,
        });

      case "sessions":
        return await runSessionsCommand({
          action: parsed.action,
          dir: parsed.action === "list" ? parsed.dir : undefined,
          sessionId: parsed.action === "show" ? parsed.sessionId : undefined,
          navisHome: parsed.navisHome,
          client: options?.client,
          streams,
        });

      case "run":
        return await runSingleShotCommand({
          prompt: parsed.prompt,
          dir: parsed.dir,
          autoApprove: parsed.autoApprove,
          json: parsed.json,
          providerId: parsed.providerId,
          model: parsed.model,
          navisHome: parsed.navisHome,
          client: options?.client,
          streams,
        });

      case "chat":
        return await runChatCommand({
          dir: parsed.dir,
          sessionId: parsed.sessionId,
          navisHome: parsed.navisHome,
          client: options?.client,
          input: options?.input,
          streams,
        });
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      streams.stderr.write(`Usage error: ${sanitizeTerminalText(err.message)}\n`);
      return 2;
    }
    if (err instanceof DaemonApiError) {
      streams.stderr.write(
        `Error (${err.statusCode} ${sanitizeTerminalText(err.code)}): ${sanitizeTerminalText(err.message)}\n`,
      );
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    streams.stderr.write(`Error: ${sanitizeTerminalText(msg)}\n`);
    return 1;
  }
}

export function resolveInitialCwd(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  if (
    env.npm_lifecycle_event &&
    env.npm_lifecycle_event.trim().length > 0 &&
    env.INIT_CWD &&
    env.INIT_CWD.trim().length > 0
  ) {
    return env.INIT_CWD;
  }
  return cwd;
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const initialCwd = resolveInitialCwd();
  runCli(process.argv.slice(2), { cwd: initialCwd }).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal: ${sanitizeTerminalText(msg)}\n`);
      process.exitCode = 1;
    },
  );
}
