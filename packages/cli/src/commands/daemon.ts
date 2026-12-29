import {
  ensureDaemonRunning,
  getDaemonBaseUrl,
  probeDaemonHealth,
  readDaemonInfo,
  resolveNavisHome,
  stopRunningDaemon,
} from "../daemon-client.js";
import type { CliOutputStreams } from "../render.js";

export interface DaemonCommandOptions {
  action: "start" | "stop" | "status";
  port?: number;
  host?: string;
  navisHome?: string;
  streams: CliOutputStreams;
}

export async function runDaemonCommand(
  options: DaemonCommandOptions,
): Promise<number> {
  const { action, port, host, navisHome, streams } = options;
  const home = resolveNavisHome(navisHome);

  switch (action) {
    case "start": {
      const { info, health, started } = await ensureDaemonRunning({
        navisHome: home,
        port,
        host,
      });
      const verb = started ? "Started" : "Already running";
      streams.stdout.write(
        `${verb}: navisd v${health.version} (pid ${info.pid}) on ${getDaemonBaseUrl(info, host)}\n`,
      );
      return 0;
    }

    case "stop": {
      const result = await stopRunningDaemon({ navisHome: home, host });
      if (result.stopped) {
        streams.stdout.write(`Stopped navisd (pid ${result.pid}).\n`);
      } else if (result.wasStale) {
        streams.stdout.write(
          `Removed stale daemon.json (pid ${result.pid} was not a running navisd).\n`,
        );
      } else {
        streams.stdout.write("navisd is not running.\n");
      }
      return 0;
    }

    case "status": {
      const info = await readDaemonInfo(home);
      if (!info) {
        streams.stdout.write(`Status: offline (no daemon.json in ${home})\n`);
        return 1;
      }
      const health = await probeDaemonHealth(info, { host });
      if (!health) {
        streams.stdout.write(
          `Status: unreachable (stale daemon.json pid=${info.pid} port=${info.port})\n`,
        );
        return 1;
      }
      streams.stdout.write(`Status:   online\n`);
      streams.stdout.write(`Version:  ${health.version}\n`);
      streams.stdout.write(`PID:      ${health.pid}\n`);
      streams.stdout.write(`Address:  ${getDaemonBaseUrl(info, host)}\n`);
      streams.stdout.write(`Sessions: ${health.activeSessions} active\n`);
      streams.stdout.write(
        `MCP:      ${health.mcpSummary.connected}/${health.mcpSummary.total} connected (${health.mcpSummary.errored} errored)\n`,
      );
      return 0;
    }
  }
}
