import { describe, expect, it } from "vitest";
import { SandboxInfrastructureError, SandboxRunError } from "../../types.js";
import { VmBudget } from "./vm-budget.js";

describe("VmBudget", () => {
  it("a session closing while its command waits for a VM is a session-level sandbox failure, never the document's", async () => {
    const budget = new VmBudget(1);
    await budget.acquire(() => false);
    let closed = false;
    const waiting = budget.acquire(() => closed).catch((error: unknown) => error);
    closed = true;
    budget.wake();
    const failure = await waiting;
    expect(failure).toBeInstanceOf(SandboxInfrastructureError);
    expect((failure as SandboxInfrastructureError).sessionLevel).toBe(true);
    expect((failure as SandboxInfrastructureError).afterCommand).toBe(false);
    expect(budget.inUse).toBe(1);
  });

  it("an abort while waiting stays an aborted run", async () => {
    const budget = new VmBudget(1);
    await budget.acquire(() => false);
    const controller = new AbortController();
    const waiting = budget.acquire(() => false, controller.signal).catch((error: unknown) => error);
    controller.abort();
    const failure = await waiting;
    expect(failure).toBeInstanceOf(SandboxRunError);
    expect(failure).not.toBeInstanceOf(SandboxInfrastructureError);
  });
});
