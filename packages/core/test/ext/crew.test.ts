import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SUBAGENT_CONCURRENCY,
  MAX_DELEGATION_DEPTH,
} from "@navis/shared";
import type { ToolExecutionContext } from "../../src/tools/types.js";
import {
  ConcurrencySemaphore,
  MATRIX_CREW_PRESETS,
  buildCrewGuidePrompt,
  createDelegateTaskTool,
  runBoundedParallel,
  type ChildTurnRequest,
  type ChildTurnRunner,
} from "../../src/crew/index.js";

function makeCtx(overrides?: Partial<ToolExecutionContext>): ToolExecutionContext {
  return {
    sessionId: "root-session",
    rootSessionId: "root-session",
    workspacePath: "/tmp/workspace",
    navisHome: "/tmp/navis-home",
    signal: new AbortController().signal,
    delegationDepth: 0,
    ...overrides,
  };
}

describe("Matrix Crew orchestrator", () => {
  it("defines exact Matrix Crew presets and tool allowlists matching Spec Section 6.8", () => {
    expect(MATRIX_CREW_PRESETS.trinity.allowedBuiltinTools).toEqual([
      "list_dir",
      "read_file",
      "grep_search",
      "write_file",
      "edit_file",
      "run_shell",
    ]);
    expect(MATRIX_CREW_PRESETS.trinity.allowSkills).toBe(true);
    expect(MATRIX_CREW_PRESETS.trinity.allowMCP).toBe(false);

    expect(MATRIX_CREW_PRESETS.seraph.allowedBuiltinTools).toEqual([
      "list_dir",
      "read_file",
      "grep_search",
    ]);
    expect(MATRIX_CREW_PRESETS.seraph.allowSkills).toBe(true);
    expect(MATRIX_CREW_PRESETS.seraph.allowMCP).toBe(false);

    expect(MATRIX_CREW_PRESETS.mouse.allowedBuiltinTools).toEqual([
      "list_dir",
      "read_file",
      "grep_search",
      "write_file",
      "edit_file",
      "run_shell",
    ]);
    expect(MATRIX_CREW_PRESETS.mouse.allowSkills).toBe(true);
    expect(MATRIX_CREW_PRESETS.mouse.allowMCP).toBe(false);

    expect(MATRIX_CREW_PRESETS.keymaker.allowedBuiltinTools).toEqual([
      "list_dir",
      "read_file",
      "grep_search",
      "run_shell",
    ]);
    expect(MATRIX_CREW_PRESETS.keymaker.allowSkills).toBe(true);
    expect(MATRIX_CREW_PRESETS.keymaker.allowMCP).toBe(true);

    expect(MATRIX_CREW_PRESETS.smith.allowedBuiltinTools).toEqual([
      "list_dir",
      "read_file",
      "grep_search",
    ]);
    expect(MATRIX_CREW_PRESETS.smith.allowSkills).toBe(false);
    expect(MATRIX_CREW_PRESETS.smith.allowMCP).toBe(false);

    const guide = buildCrewGuidePrompt();
    for (const role of ["trinity", "seraph", "mouse", "keymaker", "smith"]) {
      expect(guide).toContain(`\`${role}\``);
    }
    expect(guide).toContain("delegate_task");
  });

  it("enforces MAX_DELEGATION_DEPTH and rejects nested delegation from child sessions", async () => {
    const runner = vi.fn<ChildTurnRunner>(async (req) => ({
      childSessionId: "child-1",
      crewMember: req.crewMember,
      ok: true,
      summary: "Done",
    }));

    const delegateTool = createDelegateTaskTool(runner);
    expect(delegateTool.name).toBe("delegate_task");
    expect(delegateTool.source).toBe("crew");
    expect(delegateTool.riskTier).toBe("read");

    const blocked = await delegateTool.execute(
      { crewMember: "smith", task: "Search src/" },
      makeCtx({ delegationDepth: MAX_DELEGATION_DEPTH, crewMember: "trinity" }),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toContain("maximum delegation depth");
    expect(runner).not.toHaveBeenCalled();

    // Invalid crewMember also rejected without calling runner
    const invalidRole = await delegateTool.execute(
      { crewMember: "neo", task: "Do everything" },
      makeCtx(),
    );
    expect(invalidRole.ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("bounds parallel delegated subagents to DEFAULT_SUBAGENT_CONCURRENCY (3) and preserves handoff summaries", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seenRequests: ChildTurnRequest[] = [];

    const runner: ChildTurnRunner = async (req) => {
      seenRequests.push(req);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 40));
      inFlight--;
      return {
        childSessionId: `child-${req.task}`,
        crewMember: req.crewMember,
        ok: true,
        summary: `Completed ${req.task} (${req.contextNotes ?? "no-notes"})`,
      };
    };

    const delegateTool = createDelegateTaskTool(runner);
    const ctx = makeCtx();

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        delegateTool.execute(
          {
            crewMember: i % 2 === 0 ? "smith" : "seraph",
            task: `job-${i}`,
            contextNotes: `scope-${i}`,
          },
          ctx,
        ),
      ),
    );

    expect(maxInFlight).toBe(DEFAULT_SUBAGENT_CONCURRENCY);
    expect(seenRequests).toHaveLength(6);
    for (const req of seenRequests) {
      expect(req.delegationDepth).toBe(1);
      expect(req.parentSessionId).toBe("root-session");
      expect(req.rootSessionId).toBe("root-session");
      expect(req.preset).toBe(MATRIX_CREW_PRESETS[req.crewMember]);
    }

    results.forEach((res, i) => {
      expect(res.ok).toBe(true);
      expect(res.output).toContain(`session=child-job-${i}`);
      expect(res.output).toContain(`Completed job-${i} (scope-${i})`);
    });
  });

  it("runs tasks with bounded concurrency via runBoundedParallel preserving order", async () => {
    let active = 0;
    let peak = 0;

    const tasks = [50, 10, 40, 20, 30].map((delay, idx) => async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, delay));
      active--;
      return `item-${idx}`;
    });

    const out = await runBoundedParallel(tasks, 2);
    expect(peak).toBeLessThanOrEqual(2);
    expect(out).toEqual(["item-0", "item-1", "item-2", "item-3", "item-4"]);
  });

  it("aborts queued delegated subagents by rethrowing cancellation instead of returning fake failed tool.result (C-P1-8)", async () => {
    const controller = new AbortController();

    const runner: ChildTurnRunner = async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return {
        childSessionId: "child-slow",
        crewMember: req.crewMember,
        ok: true,
        summary: "finished",
      };
    };

    const delegateTool = createDelegateTaskTool(runner, { maxConcurrency: 1 });
    const ctx = makeCtx({ signal: controller.signal });

    const first = delegateTool.execute({ crewMember: "smith", task: "first" }, ctx);
    const second = delegateTool.execute({ crewMember: "smith", task: "second" }, ctx);

    // Abort while second task is queued on semaphore
    setTimeout(() => controller.abort(new Error("User cancelled")), 20);

    const [firstRes, secondOutcome] = await Promise.all([
      first,
      second.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      ),
    ]);
    expect(firstRes.ok).toBe(true);
    expect(secondOutcome.status).toBe("rejected");
    expect(
      secondOutcome.status === "rejected"
        ? (secondOutcome.reason as Error).message
        : "",
    ).toContain("User cancelled");
  });

  it("rechecks signal.aborted after ConcurrencySemaphore.run microtask wakeup without leaking permit, and propagates abort from delegate_task (C-P1-8)", async () => {
    const sem = new ConcurrencySemaphore(1);
    await sem.acquire();

    const ac = new AbortController();
    const fnSpy = vi.fn(async () => "should-not-run");

    // Enqueue waiter while permit is held
    const queuedRun = sem.run(fnSpy, ac.signal);

    // Release permit (resolving queued acquire promise) and IMMEDIATELY abort in the same tick
    // before queuedRun's microtask continuation executes!
    sem.release();
    ac.abort(new Error("Microtask race abort"));

    await expect(queuedRun).rejects.toThrow("Microtask race abort");
    expect(fnSpy).not.toHaveBeenCalled();

    // Permit MUST have been released cleanly in finally (no permit leak / deadlock)
    await expect(sem.acquire()).resolves.toBeUndefined();
    sem.release();

    // delegate_task must rethrow when runner rejects or returns !ok under an aborted signal
    const abort2 = new AbortController();
    const failingRunner: ChildTurnRunner = async () => {
      abort2.abort(new Error("Turn aborted mid-subagent"));
      throw new Error("Child cancelled");
    };
    const tool1 = createDelegateTaskTool(failingRunner);
    await expect(
      tool1.execute(
        { crewMember: "smith", task: "check" },
        makeCtx({ signal: abort2.signal }),
      ),
    ).rejects.toThrow("Child cancelled");

    const abort3 = new AbortController();
    const cancelledResultRunner: ChildTurnRunner = async (req) => {
      abort3.abort(new Error("Parent aborted"));
      return {
        childSessionId: "child-cancel",
        crewMember: req.crewMember,
        ok: false,
        summary: "Cancelled by user",
      };
    };
    const tool2 = createDelegateTaskTool(cancelledResultRunner);
    await expect(
      tool2.execute(
        { crewMember: "smith", task: "check" },
        makeCtx({ signal: abort3.signal }),
      ),
    ).rejects.toThrow("Parent aborted");
  });

  it("forwards live subagent progress updates and handles failing child handoffs cleanly", async () => {
    const progressLog: Array<{
      parentSessionId: string;
      crewMember: string;
      statusText: string;
      step?: number;
    }> = [];

    const runner: ChildTurnRunner = async (req) => {
      req.onProgress?.("Scanning repository files", 1);
      req.onProgress?.("Checking security boundaries", 2);
      if (req.task === "trigger-failure") {
        return {
          childSessionId: "child-err",
          crewMember: req.crewMember,
          ok: false,
          summary: "Found blocking test failure in auth.test.ts",
        };
      }
      return {
        childSessionId: "child-ok",
        crewMember: req.crewMember,
        ok: true,
        summary: "Audit clean: 0 high-severity issues",
      };
    };

    const delegateTool = createDelegateTaskTool(runner, {
      onProgress: (info) => progressLog.push(info),
    });

    const okRes = await delegateTool.execute(
      { crewMember: "seraph", task: "Audit auth middleware" },
      makeCtx({ sessionId: "parent-42" }),
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.output).toContain("[Subagent seraph | session=child-ok | status=ok]");
    expect(okRes.output).toContain("Audit clean: 0 high-severity issues");
    expect(progressLog).toEqual([
      {
        parentSessionId: "parent-42",
        crewMember: "seraph",
        statusText: "Scanning repository files",
        step: 1,
      },
      {
        parentSessionId: "parent-42",
        crewMember: "seraph",
        statusText: "Checking security boundaries",
        step: 2,
      },
    ]);

    const failRes = await delegateTool.execute(
      { crewMember: "mouse", task: "trigger-failure" },
      makeCtx({ sessionId: "parent-42" }),
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.output).toContain("[Subagent mouse | session=child-err | status=error]");
    expect(failRes.output).toContain("Found blocking test failure");
  });

  it("plumbs callId from ToolExecutionContext into ChildTurnRequest and skips already-aborted waiters in semaphore release()", async () => {
    const receivedCallIds: Array<string | undefined> = [];
    const runner: ChildTurnRunner = async (req) => {
      receivedCallIds.push(req.callId);
      return {
        childSessionId: "child-callid",
        crewMember: req.crewMember,
        ok: true,
        summary: "ok",
      };
    };

    const delegateTool = createDelegateTaskTool(runner);
    const ctxWithCallId = makeCtx({ callId: "call_delegate_42" });

    const res = await delegateTool.execute(
      { crewMember: "smith", task: "Check callId" },
      ctxWithCallId,
    );
    expect(res.ok).toBe(true);
    expect(receivedCallIds).toEqual(["call_delegate_42"]);

    // Verify semaphore skips already-aborted queued waiter without leaking permits
    const sem = new ConcurrencySemaphore(1);
    await sem.acquire();

    const ac = new AbortController();
    const abortedWaiter = sem.acquire(ac.signal);
    const healthyWaiter = sem.acquire();

    // Abort waiter 1 before release
    ac.abort(new Error("aborted waiter"));
    await expect(abortedWaiter).rejects.toThrow("aborted waiter");

    // Releasing permit must wake healthyWaiter cleanly
    sem.release();
    await expect(healthyWaiter).resolves.toBeUndefined();
    sem.release();

    // Permit count must return to 0 so another immediate acquire succeeds
    await expect(sem.acquire()).resolves.toBeUndefined();
    sem.release();
  });

  it("shares an injected per-root-session ConcurrencySemaphore across distinct delegate_task tool instances", async () => {
    let active = 0;
    let peak = 0;

    const runner: ChildTurnRunner = async (req) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 35));
      active--;
      return {
        childSessionId: `child-${req.task}`,
        crewMember: req.crewMember,
        ok: true,
        summary: `done ${req.task}`,
      };
    };

    const sharedSemaphore = new ConcurrencySemaphore(2);
    const toolStep1 = createDelegateTaskTool(runner, {
      semaphore: sharedSemaphore,
    });
    const toolStep2 = createDelegateTaskTool(runner, {
      semaphore: sharedSemaphore,
    });
    const ctx = makeCtx();

    const results = await Promise.all([
      toolStep1.execute({ crewMember: "smith", task: "a" }, ctx),
      toolStep1.execute({ crewMember: "smith", task: "b" }, ctx),
      toolStep2.execute({ crewMember: "smith", task: "c" }, ctx),
      toolStep2.execute({ crewMember: "smith", task: "d" }, ctx),
    ]);

    expect(peak).toBeLessThanOrEqual(2);
    expect(results.every((r) => r.ok)).toBe(true);
  });
});
