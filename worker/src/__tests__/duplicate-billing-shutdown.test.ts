import { BILLABLE_UNIT_METRICS, unitChargeMetadata } from "@docslurp/shared";
import { recordPipelineTelemetry } from "@docslurp/shared/observability";
import type { Sql } from "postgres";
import { expect, it, vi } from "vitest";

import { chargeComparison, finishDuplicateBillingObservations, observeDuplicateBilling } from "../db/duplicate-billing-observation.js";
import { Store } from "../db/store.js";
import { workerUsageId } from "../lib/usage-id.js";

vi.mock("@docslurp/shared/observability", { spy: true });

it("marks pending evidence before telemetry closes and refuses a new post-shutdown read", async () => {
  const charge = chargeComparison(workerUsageId("run", "document", "node"), {
    provider: "docslurp", model: "price-card", metric: BILLABLE_UNIT_METRICS.summaryTree,
    unit: "call", amount: 1, costCents: 2, metadata: unitChargeMetadata({ documentId: "document" }),
  }, "run");
  if (!charge) throw new Error("Expected a synthetic charge");

  let resolveRead!: (rows: { count: number; matched: number }[]) => void;
  const read = new Promise<{ count: number; matched: number }[]>(resolve => { resolveRead = resolve; });
  const pool = { begin: vi.fn(() => read) } as unknown as Sql<Record<string, unknown>>;
  const scope = { orgId: "organization", projectId: "project" };
  const pending = observeDuplicateBilling(pool, scope, [charge]);
  try {
    await finishDuplicateBillingObservations({ force: true });
    expect(recordPipelineTelemetry).toHaveBeenCalledExactlyOnceWith(
      "rollout.stop.events", 1, { reason: "duplicate_billing_unverified" },
    );
    await observeDuplicateBilling(pool, scope, [charge]);
    expect(pool.begin).toHaveBeenCalledTimes(1);
  } finally {
    resolveRead([{ count: 1, matched: 1 }]);
    await pending;
  }
  expect(recordPipelineTelemetry).toHaveBeenCalledTimes(2);
});


it("bounds pool shutdown even if the final event flush waits on a stalled connection", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const end = vi.fn(async () => {});
    const close = Reflect.apply(Store.prototype.close, {
      runEvents: { close: () => new Promise<void>(() => {}) }, sql: { end },
    }, [{ timeoutSeconds: 5 }]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await close;
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 0 });
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});
