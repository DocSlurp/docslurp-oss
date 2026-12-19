import { afterEach, expect, it, vi } from "vitest";

import { checkRunPolicyLocked } from "../db/run-policy.js";

afterEach(() => { vi.restoreAllMocks(); });

const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });

it("retries the locked policy check after a lock timeout, logging each wait, then succeeds", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let calls = 0;
  const sql = { begin: async () => { calls += 1; if (calls < 3) throw lockTimeout; } };
  const slept: number[] = [];
  await checkRunPolicyLocked(sql as never, "run-1", [0, 10, 20], async (ms) => { slept.push(ms); });
  expect(calls).toBe(3);
  expect(slept).toEqual([10, 20]);
  expect(warn.mock.calls.filter(([line]) => String(line).includes("metric=run_policy_lock_wait run=run-1"))).toHaveLength(2);
});

it("gives up after its bounded attempts with the lock timeout, and never retries another error", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const always = { begin: async () => { throw lockTimeout; } };
  await expect(checkRunPolicyLocked(always as never, "run-1", [0, 1], async () => {})).rejects.toMatchObject({ code: "55P03" });
  let calls = 0;
  const refused = { begin: async () => { calls += 1; throw new Error("refused"); } };
  await expect(checkRunPolicyLocked(refused as never, "run-1", [0, 1], async () => {})).rejects.toThrow("refused");
  expect(calls).toBe(1);
});
