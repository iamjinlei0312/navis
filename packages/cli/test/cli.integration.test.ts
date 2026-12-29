import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  NavisRuntime,
  type LLMAdapter,
  type LLMStreamChunk,
} from "@navis/core";
import { createDaemonServer } from "@navis/daemon";
import { DaemonClient } from "../src/daemon-client.js";
import { runCli } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createCaptureStreams() {
  let stdout = "";
  let stderr = "";
  const waiters: Array<() => void> = [];

  const notify = () => {
    for (const fn of waiters.slice()) fn();
  };

  const waitFor = (
    getter: () => string,
    substr: string,
    timeoutMs = 5000,
  ): Promise<void> => {
    if (getter().includes(substr)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for output to include ${JSON.stringify(substr)}. Output so far:\n${getter()}`,
          ),
        );
      }, timeoutMs);
      const check = () => {
        if (getter().includes(substr)) {
          clearTimeout(timer);
          const idx = waiters.indexOf(check);
          if (idx !== -1) waiters.splice(idx, 1);
          resolve();
        }
      };
      waiters.push(check);
    });
  };

  const waitForPromptCount = (count: number, timeoutMs = 5000): Promise<void> => {
    const hasEnough = () => stdout.split("navis> ").length - 1 >= count;
    if (hasEnough()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for ${count} "navis> " prompts. Output so far:\n${stdout}`,
          ),
        );
      }, timeoutMs);
      const check = () => {
        if (hasEnough()) {
          clearTimeout(timer);
          const idx = waiters.indexOf(check);
          if (idx !== -1) waiters.splice(idx, 1);
          resolve();
        }
      };
      waiters.push(check);
    });
  };

  return {
    streams: {
      stdout: {
        isTTY: false,
        write(chunk: string | Uint8Array): boolean {
          stdout +=
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf8");
          notify();
          return true;
        },
      },
      stderr: {
        isTTY: false,
        write(chunk: string | Uint8Array): boolean {
          stderr +=
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf8");
          notify();
          return true;
        },
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
    waitForStdout: (substr: string, timeoutMs?: number) =>
      waitFor(() => stdout, substr, timeoutMs),
    waitForStderr: (substr: string, timeoutMs?: number) =>
      waitFor(() => stderr, substr, timeoutMs),
    waitForPromptCount,
  };
}

async function setupLiveTestDaemon(adapter: LLMAdapter) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "navis-cli-int-"));
  const navisHome = path.join(root, "navis-home");
  const workspaceDir = path.join(root, "workspace");
  await fs.mkdir(navisHome, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });

  const runtime = new NavisRuntime({
    navisHome,
    defaultAdapter: adapter,
  });
  await runtime.init();

  const daemon = createDaemonServer({
    runtime,
    navisHome,
    port: 0,
  });
  await daemon.start();

  cleanups.push(async () => {
    await daemon.close();
    await runtime.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  });

  const client = new DaemonClient({
    baseUrl: daemon.url,
    token: daemon.token,
  });

  return { root, navisHome, workspaceDir, runtime, daemon, client };
}

describe("navis CLI integration against live local test daemon", () => {
  it("runs `navis run --auto-approve` (scoped per-session) and inspects via `navis sessions list/show`", async () => {
    let calls = 0;
    const adapter: LLMAdapter = {
      providerType: "openai-compat",
      async *streamChat(): AsyncIterable<LLMStreamChunk> {
        calls += 1;
        if (calls === 1) {
          yield { type: "thinking_delta", delta: "Planning file write..." };
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "cli_write_1",
            toolName: "write_file",
            argsDelta: JSON.stringify({
              path: "hello.txt",
              content: "from navis run\n",
            }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", delta: "Created hello.txt cleanly!" };
        yield {
          type: "usage",
          usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 },
        };
        yield { type: "finish", finishReason: "stop" };
      },
    };

    const { navisHome, workspaceDir, client } = await setupLiveTestDaemon(adapter);

    const runCap = createCaptureStreams();
    const exitCode = await runCli(
      [
        "run",
        "Create hello.txt",
        "--dir",
        workspaceDir,
        "--auto-approve",
        "--navis-home",
        navisHome,
      ],
      { streams: runCap.streams, client },
    );

    expect(exitCode).toBe(0);
    expect(runCap.getStdout()).toContain("Planning file write...");
    expect(runCap.getStdout()).toContain("write_file");
    expect(runCap.getStdout()).toContain("Created hello.txt cleanly!");

    const written = await fs.readFile(path.join(workspaceDir, "hello.txt"), "utf8");
    expect(written).toBe("from navis run\n");

    // Global defaultAutoApprove MUST remain false; only the ephemeral run session had autoApprove=true
    const cfg = await client.getConfig();
    expect(cfg.config.defaultAutoApprove).toBe(false);

    // `navis sessions list --dir <workspace>`
    const listCap = createCaptureStreams();
    const listExit = await runCli(
      ["sessions", "list", "--dir", workspaceDir, "--navis-home", navisHome],
      { streams: listCap.streams, client },
    );
    expect(listExit).toBe(0);
    const sessions = await client.listSessions(workspaceDir);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.autoApprove).toBe(true);
    expect(listCap.getStdout()).toContain(sessions[0]!.id);

    // `navis sessions show <id>`
    const showCap = createCaptureStreams();
    const showExit = await runCli(
      ["sessions", "show", sessions[0]!.id, "--navis-home", navisHome],
      { streams: showCap.streams, client },
    );
    expect(showExit).toBe(0);
    expect(showCap.getStdout()).toContain(sessions[0]!.id);
    expect(showCap.getStdout()).toContain("Create hello.txt");
    expect(showCap.getStdout()).toContain("Created hello.txt cleanly!");

    // Workspace-scoped skill toggle forwards ?workspacePath=...
    const skillDir = path.join(workspaceDir, ".navis", "skills", "ws-audit");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: ws-audit\ndescription: Workspace audit skill\n---\n# Body\n",
      "utf8",
    );
    const toggledOff = await client.patchSkill("ws-audit", false, workspaceDir);
    expect(toggledOff.name).toBe("ws-audit");
    expect(toggledOff.enabled).toBe(false);
    const toggledOn = await client.patchSkill("ws-audit", true, workspaceDir);
    expect(toggledOn.enabled).toBe(true);
  });

  it("exits non-zero on `navis run` when a turn fails with an error", async () => {
    const failingAdapter: LLMAdapter = {
      providerType: "openai-compat",
      async *streamChat(): AsyncIterable<LLMStreamChunk> {
        throw new Error("Simulated upstream LLM outage");
      },
    };
    const { navisHome, workspaceDir, client } = await setupLiveTestDaemon(failingAdapter);

    const cap = createCaptureStreams();
    const exitCode = await runCli(
      ["run", "trigger failure", "--dir", workspaceDir, "--navis-home", navisHome],
      { streams: cap.streams, client },
    );

    expect(exitCode).toBe(1);
    expect(cap.getStderr()).toContain("Simulated upstream LLM outage");
  });

  it("exits non-zero on `navis run` when SSE stream closes prematurely before turn completion", async () => {
    const adapter: LLMAdapter = {
      providerType: "openai-compat",
      async *streamChat(_req, signal): AsyncIterable<LLMStreamChunk> {
        yield { type: "thinking_delta", delta: "starting..." };
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      },
    };
    const { navisHome, workspaceDir, daemon, client } =
      await setupLiveTestDaemon(adapter);

    const cap = createCaptureStreams();
    const runPromise = runCli(
      ["run", "premature eof", "--dir", workspaceDir, "--navis-home", navisHome],
      { streams: cap.streams, client },
    );

    // Wait deterministically for thinking delta output before force-closing daemon mid-turn
    await cap.waitForStdout("starting...");
    await daemon.close();

    const exitCode = await runPromise;
    expect(exitCode).toBe(1);
    expect(cap.getStderr()).toContain("SSE stream closed before turn completed");
  });

  it("supports interactive `navis chat` slash commands and inline seraph approval", async () => {
    let calls = 0;
    const adapter: LLMAdapter = {
      providerType: "openai-compat",
      async *streamChat(): AsyncIterable<LLMStreamChunk> {
        calls += 1;
        if (calls === 1) {
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "chat_write_1",
            toolName: "write_file",
            argsDelta: JSON.stringify({
              path: "approved-in-chat.txt",
              content: "ok\n",
            }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", delta: "File saved after approval." };
        yield { type: "finish", finishReason: "stop" };
      },
    };
    const { navisHome, workspaceDir, client } = await setupLiveTestDaemon(adapter);

    const input = new PassThrough();
    const cap = createCaptureStreams();

    const chatPromise = runCli(
      ["chat", "--dir", workspaceDir, "--navis-home", navisHome],
      { streams: cap.streams, client, input },
    );

    // Output-driven interactive REPL flow (zero timing sleeps)
    await cap.waitForPromptCount(1);
    input.write("Write approved-in-chat.txt\n");
    await cap.waitForStdout("Approve?");
    input.write("y\n");
    await cap.waitForStdout("File saved after approval.");
    await cap.waitForPromptCount(2);
    input.write("/status\n");
    await cap.waitForStdout("Daemon:");
    await cap.waitForPromptCount(3);
    input.write("/quit\n");
    input.end();

    const exitCode = await chatPromise;
    expect(exitCode).toBe(0);
    expect(cap.getStdout()).toContain("Permission required (seraph)");
    expect(cap.getStdout()).toContain("File saved after approval.");
    expect(cap.getStdout()).toContain("Daemon:");

    const content = await fs.readFile(
      path.join(workspaceDir, "approved-in-chat.txt"),
      "utf8",
    );
    expect(content).toBe("ok\n");
  });

  it(
    "starts, checks status of, and stops a real detached `navisd` daemon via `navis daemon`",
    async () => {
      const navisHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "navis-cli-daemon-"),
      );
      cleanups.push(async () => {
        await runCli(["daemon", "stop", "--navis-home", navisHome], {
          streams: createCaptureStreams().streams,
        }).catch(() => {});
        await fs.rm(navisHome, { recursive: true, force: true });
      });

      // Initially offline
      const offCap = createCaptureStreams();
      const offCode = await runCli(
        ["daemon", "status", "--navis-home", navisHome],
        { streams: offCap.streams },
      );
      expect(offCode).toBe(1);
      expect(offCap.getStdout()).toContain("offline");

      // Start detached navisd on ephemeral port 0
      const startCap = createCaptureStreams();
      const startCode = await runCli(
        ["daemon", "start", "--port", "0", "--navis-home", navisHome],
        { streams: startCap.streams },
      );
      expect(startCode).toBe(0);
      expect(startCap.getStdout()).toContain("Started: navisd");

      try {
        // Status is online
        const statusCap = createCaptureStreams();
        const statusCode = await runCli(
          ["daemon", "status", "--navis-home", navisHome],
          { streams: statusCap.streams },
        );
        expect(statusCode).toBe(0);
        expect(statusCap.getStdout()).toContain("Status:   online");
      } finally {
        // Stop cleanly
        const stopCap = createCaptureStreams();
        const stopCode = await runCli(
          ["daemon", "stop", "--navis-home", navisHome],
          { streams: stopCap.streams },
        );
        expect(stopCode).toBe(0);
        expect(stopCap.getStdout()).toContain("Stopped navisd");
      }

      // daemon.json cleaned up
      await expect(
        fs.access(path.join(navisHome, "daemon.json")),
      ).rejects.toThrow();
    },
    15_000,
  );

  it("exercises /skills, /skill <name>, /skill disable|enable, and /skill <name> <prompt> against live daemon", async () => {
    let calls = 0;
    const seenUserTexts: string[] = [];
    const adapter: LLMAdapter = {
      providerType: "openai-compat",
      async *streamChat(req): AsyncIterable<LLMStreamChunk> {
        calls += 1;
        const lastUser = [...req.messages]
          .reverse()
          .find((m) => m.role === "user");
        if (lastUser && typeof lastUser.content === "string") {
          seenUserTexts.push(lastUser.content);
        }
        if (calls === 1) {
          yield {
            type: "tool_call_delta",
            index: 0,
            callId: "cli_load_skill_1",
            toolName: "load_skill",
            argsDelta: JSON.stringify({ name: "ws-audit" }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
          return;
        }
        yield {
          type: "text_delta",
          delta: "Applied ws-audit checklist cleanly.",
        };
        yield { type: "finish", finishReason: "stop" };
      },
    };

    const { navisHome, workspaceDir, client } =
      await setupLiveTestDaemon(adapter);

    const skillDir = path.join(workspaceDir, ".navis", "skills", "ws-audit");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: ws-audit\ndescription: Audit workspace hygiene\n---\n# Audit Steps\n1. Check files.\n",
      "utf8",
    );

    const input = new PassThrough();
    const cap = createCaptureStreams();
    const chatPromise = runCli(
      ["chat", "--dir", workspaceDir, "--navis-home", navisHome],
      { streams: cap.streams, client, input },
    );

    await cap.waitForPromptCount(1);
    input.write("/skills\n");
    await cap.waitForStdout("ws-audit");
    await cap.waitForPromptCount(2);

    input.write("/skill ws-audit\n");
    await cap.waitForStdout("# Audit Steps");
    await cap.waitForPromptCount(3);

    input.write("/skill disable ws-audit\n");
    await cap.waitForStdout('Skill "ws-audit" is now disabled.');
    await cap.waitForPromptCount(4);

    // Invoking a disabled skill with a prompt must be refused without starting a turn
    input.write("/skill ws-audit check repo\n");
    await cap.waitForStderr('Skill "ws-audit" is disabled.');
    await cap.waitForPromptCount(5);
    expect(calls).toBe(0);

    input.write("/skill enable ws-audit\n");
    await cap.waitForStdout('Skill "ws-audit" is now enabled.');
    await cap.waitForPromptCount(6);

    input.write("/skill ws-audit check repo\n");
    await cap.waitForStdout("Applied ws-audit checklist cleanly.");
    await cap.waitForPromptCount(7);

    input.write("/quit\n");
    input.end();

    expect(await chatPromise).toBe(0);
    expect(cap.getStdout()).toContain("[skill:tank] Loaded ws-audit");
    expect(seenUserTexts[0]).toContain('Load the "ws-audit" skill via load_skill');
    expect(seenUserTexts[0]).toContain("check repo");
  });
});
