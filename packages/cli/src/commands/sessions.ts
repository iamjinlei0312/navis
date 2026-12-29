import { DaemonClient } from "../daemon-client.js";
import {
  formatSessionDetail,
  formatSessionsTable,
  type CliOutputStreams,
} from "../render.js";

export interface SessionsCommandOptions {
  action: "list" | "show";
  dir?: string;
  sessionId?: string;
  navisHome?: string;
  client?: DaemonClient;
  streams: CliOutputStreams;
}

export async function runSessionsCommand(
  options: SessionsCommandOptions,
): Promise<number> {
  const client =
    options.client ??
    (await DaemonClient.connect({ navisHome: options.navisHome })).client;

  if (options.action === "list") {
    const sessions = await client.listSessions(options.dir);
    options.streams.stdout.write(formatSessionsTable(sessions));
    return 0;
  }

  const detail = await client.getSession(options.sessionId!);
  formatSessionDetail(detail, options.streams);
  return 0;
}
