#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_DAEMON_HOST } from "@navis/shared";
import { NavisRuntime, type NavisRuntimeOptions } from "@navis/core";
import { formatHostForUrl, isLoopbackHost } from "./auth.js";
import { DaemonHttpError } from "./http-utils.js";
import {
  acquireDaemonStartupLock,
  DAEMON_HELP_TEXT,
  DaemonAlreadyRunningError,
  parseDaemonCliArgs,
  probeLiveDaemonInfo,
  readDaemonInfoFile,
  resolveNavisHome,
} from "./lifecycle.js";
import {
  createDaemonServer,
  type CreateDaemonServerOptions,
  type DaemonServer,
} from "./server.js";

export * from "./runtime-interface.js";
export * from "./auth.js";
export * from "./lifecycle.js";
export * from "./http-utils.js";
export * from "./sse.js";
export * from "./server.js";

export interface StartDaemonOptions
  extends Omit<CreateDaemonServerOptions, "runtime"> {
  runtime?: NavisRuntime;
  runtimeOptions?: NavisRuntimeOptions;
  /** Optional AbortSignal to cancel daemon startup cleanly (releasing locks, daemon.json, and MCP children). */
  signal?: AbortSignal;
}

export class DaemonStartupAbortedError extends Error {
  constructor(message = "Daemon startup aborted") {
    super(message);
    this.name = "DaemonStartupAbortedError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof DaemonStartupAbortedError) {
    throw signal.reason;
  }
  const msg =
    signal.reason instanceof Error
      ? signal.reason.message
      : typeof signal.reason === "string" && signal.reason.length > 0
        ? signal.reason
        : "Daemon startup aborted";
  throw new DaemonStartupAbortedError(msg);
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  // Prevent unhandled rejections if abort wins before promise settles
  void promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      try {
        throwIfAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function startDaemon(
  options: StartDaemonOptions = {},
): Promise<{ daemon: DaemonServer; runtime: NavisRuntime }> {
  const signal = options.signal;
  throwIfAborted(signal);

  const rawHost = options.host ?? DEFAULT_DAEMON_HOST;
  if (!isLoopbackHost(rawHost)) {
    throw new DaemonHttpError(
      400,
      "INVALID_HOST",
      `navisd must bind strictly to a loopback host (127.0.0.1 / localhost / ::1), got "${rawHost}"`,
    );
  }

  const navisHome = resolveNavisHome(
    options.navisHome ?? options.runtimeOptions?.navisHome,
  );
  const writeDaemonFile = options.writeDaemonFile ?? true;

  const initAndStart = async (
    startupLock?: Awaited<ReturnType<typeof acquireDaemonStartupLock>>,
  ): Promise<{ daemon: DaemonServer; runtime: NavisRuntime }> => {
    throwIfAborted(signal);
    const runtime =
      options.runtime ??
      new NavisRuntime({
        ...options.runtimeOptions,
        navisHome,
      });

    let daemon: DaemonServer | undefined;
    try {
      await raceWithAbort(runtime.init(), signal);
      throwIfAborted(signal);

      daemon = createDaemonServer({
        ...options,
        runtime,
        navisHome,
      });
      await raceWithAbort(
        daemon.start({
          ...(startupLock ? { startupLock } : {}),
          ...(signal ? { signal } : {}),
        }),
        signal,
      );
      throwIfAborted(signal);
      return { daemon, runtime };
    } catch (err) {
      if (daemon) {
        await withTimeout(
          daemon.close(),
          2_000,
          "Timed out closing daemon during aborted startup",
        ).catch(() => {});
      }
      await withTimeout(
        runtime.shutdown(),
        4_000,
        "Timed out shutting down runtime during aborted startup",
      ).catch(() => {});
      throw err;
    }
  };

  if (!writeDaemonFile) {
    return initAndStart();
  }

  const startupLock = await acquireDaemonStartupLock(navisHome, { signal });
  try {
    throwIfAborted(signal);
    const existing = await readDaemonInfoFile(navisHome);
    if (existing) {
      const health = await probeLiveDaemonInfo(existing, 1200, { signal });
      if (health) {
        throw new DaemonAlreadyRunningError(existing, health);
      }
    }
    throwIfAborted(signal);
    return await initAndStart(startupLock);
  } finally {
    await startupLock.release();
  }
}

async function main(): Promise<void> {
  const parsed = parseDaemonCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(DAEMON_HELP_TEXT);
    return;
  }

  const navisHome = resolveNavisHome(parsed.navisHome);
  const startupAbort = new AbortController();
  let daemon: DaemonServer | undefined;
  let runtime: NavisRuntime | undefined;
  let startupDone = false;
  let shuttingDown = false;
  let resolveStartupSettled!: () => void;
  const startupSettled = new Promise<void>((resolve) => {
    resolveStartupSettled = resolve;
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`navisd received ${signal}, shutting down...\n`);

    if (!startupDone) {
      startupAbort.abort(
        new DaemonStartupAbortedError(`navisd received ${signal} during startup`),
      );
      await withTimeout(
        startupSettled,
        5_000,
        "Timed out waiting for startup cleanup",
      ).catch(() => {});
      process.exit(0);
      return;
    }

    let exitCode = 0;
    try {
      await daemon!.close({
        beforeCloseStreams: async () => {
          await withTimeout(
            runtime!.shutdown(),
            4_000,
            "Timed out waiting for runtime.shutdown()",
          );
        },
      });
    } catch (err) {
      exitCode = 1;
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`navisd shutdown error: ${msg}\n`);
    } finally {
      process.exit(exitCode);
    }
  };

  // Register signal handlers BEFORE startDaemon() so SIGINT/SIGTERM during
  // lock acquisition, runtime.init(), or MCP startup always runs cleanup.
  const onSigInt = () => {
    void shutdown("SIGINT");
  };
  const onSigTerm = () => {
    void shutdown("SIGTERM");
  };
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  try {
    const started = await startDaemon({
      navisHome,
      host: parsed.host,
      port: parsed.port,
      signal: startupAbort.signal,
    });
    daemon = started.daemon;
    runtime = started.runtime;
    startupDone = true;
    if (shuttingDown) {
      await daemon
        .close({
          beforeCloseStreams: async () => {
            await withTimeout(
              runtime!.shutdown(),
              4_000,
              "Timed out waiting for runtime.shutdown()",
            );
          },
        })
        .catch(() => {});
      return;
    }
  } catch (err) {
    startupDone = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    if (err instanceof DaemonStartupAbortedError) {
      return;
    }
    if (err instanceof DaemonAlreadyRunningError) {
      const host = formatHostForUrl(
        err.existingInfo.host ?? DEFAULT_DAEMON_HOST,
      );
      process.stdout.write(
        `navisd already running on http://${host}:${err.existingInfo.port} (pid ${err.existingInfo.pid}, NAVIS_HOME=${navisHome})\n`,
      );
      return;
    }
    throw err;
  } finally {
    resolveStartupSettled();
  }

  const info = daemon.info!;
  process.stdout.write(
    `navisd v${info.version} listening on ${daemon.url} (pid ${info.pid}, NAVIS_HOME=${navisHome})\n`,
  );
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
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`navisd fatal: ${msg}\n`);
    process.exit(1);
  });
}
