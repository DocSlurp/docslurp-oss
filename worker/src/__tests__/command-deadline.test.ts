import { afterEach, describe, expect, it, vi } from "vitest";

import type { SandboxCommand, SandboxResult, SandboxSession } from "../sandbox/types.js";
import { CommandDeadlineError, CommandRunner } from "../tools/runner.js";

/**
 * CommandPlan.deadlineAt: one absolute deadline for the whole command, queue and transfer included. Past it the command is
 * not started, a remote provider receives it in its limits with the timeout clamped to what is left, and a result that
 * arrives after it is rejected however the command exited.
 */
function vmSession(answer: (command: SandboxCommand) => Promise<SandboxResult>, seen: SandboxCommand[]): SandboxSession {
  return {
    providerId: "modal",
    isolation: { filesystem: true, network: "full", processes: true, location: "remote" },
    run: async (command) => { seen.push(command); return await answer(command); },
    close: async () => {},
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("command deadline", () => {
  const plan = { binary: "pdftoppm", args: ["-png"], available: true, timeoutMs: 120_000 };

  it("refuses to start a command whose deadline has passed, without opening a session", async () => {
    const opened = vi.fn();
    const runner = new CommandRunner({ openSession: opened });
    await expect(runner.run({ ...plan, deadlineAt: Date.now() - 1 })).rejects.toBeInstanceOf(CommandDeadlineError);
    expect(opened).not.toHaveBeenCalled();
  });

  it("hands the provider the deadline and a timeout clamped to what is left of it", async () => {
    const seen: SandboxCommand[] = [];
    const runner = new CommandRunner({ openSession: async () => vmSession(async () => ({ exitCode: 0, stdout: "", stderr: "" }), seen) });
    const deadlineAt = Date.now() + 5_000;
    await runner.run({ ...plan, deadlineAt });
    expect(seen[0]!.limits.deadlineAt).toBe(deadlineAt);
    expect(seen[0]!.limits.timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("rejects a successful result that arrives after the deadline (the command exited in time, its output came late)", async () => {
    const seen: SandboxCommand[] = [];
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const runner = new CommandRunner({
      openSession: async () => vmSession(async () => {
        // The transfer finishes 2 s past the deadline.
        clock.mockReturnValue(now + 7_000);
        return { exitCode: 0, stdout: "", stderr: "" };
      }, seen),
    });
    await expect(runner.run({ ...plan, deadlineAt: now + 5_000 })).rejects.toThrow(/after its deadline/);
  });

  it("leaves a command without a deadline as it was", async () => {
    const seen: SandboxCommand[] = [];
    const runner = new CommandRunner({ openSession: async () => vmSession(async () => ({ exitCode: 0, stdout: "ok", stderr: "" }), seen) });
    await expect(runner.run(plan)).resolves.toMatchObject({ stdout: "ok" });
    expect(seen[0]!.limits).not.toHaveProperty("deadlineAt");
    expect(seen[0]!.limits.timeoutMs).toBe(120_000);
  });
});
