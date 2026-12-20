import { describe, expect, it } from "vitest";

import { unitChargeMetadata } from "./billing.js";
import { usageCostClass, usageCostStage, usageProviderCostCents } from "./usage-cost.js";

describe("usage provider cost", () => {
  it("counts a model call's provider cost, including a failed attempt, and never the customer's credits", () => {
    const call = { provider: "openrouter", metric: "page-analysis", unit: "page", costCents: 0, metadata: { providerCostCents: 0.02, billable: false } };
    const failed = { ...call, metric: "page-analysis-attempt", unit: "attempt", metadata: { providerCostCents: 0.01, outcome: "failure" } };
    const charge = { provider: "docslurp", metric: "ingest-page-rich", unit: "page", costCents: 0.15, metadata: unitChargeMetadata() };
    expect(usageCostClass(call)).toBe("model");
    expect(usageProviderCostCents(call)).toBe(0.02);
    expect(usageProviderCostCents(failed)).toBe(0.01);
    expect(usageCostClass(charge)).toBe("credit");
    expect(usageProviderCostCents(charge)).toBe(0);
    // A docslurp event that is not a unit charge is an internal marker, not a provider cost.
    expect(usageProviderCostCents({ provider: "docslurp", metric: "page-mapped", costCents: 0, metadata: { providerCostCents: 0.3 } })).toBe(0);
  });

  it("counts compute once: sandbox time at its provider cost, a rolled-up local attribution at 0", () => {
    const sandbox = { provider: "modal", metric: "sandbox_compute", unit: "cent", costCents: 0, metadata: { costRollup: "included", providerCostCents: 0.4, effectiveCostCents: 0.4 } };
    const attribution = { provider: "local-compute", metric: "chart-export-vm", unit: "cent", costCents: 0, metadata: { costRollup: "included", effectiveCostCents: 0.4 } };
    const slot = { provider: "local-compute", metric: "worker-stage", unit: "cent", costCents: 0, metadata: { costRollup: "authoritative", effectiveCostCents: 0.05, billable: false } };
    expect(usageCostClass(sandbox)).toBe("compute");
    expect(usageProviderCostCents(sandbox)).toBe(0.4);
    expect(usageProviderCostCents(attribution)).toBe(0);
    // Rows written before persisted metadata carried providerCostCents fall back to the effective estimate.
    expect(usageProviderCostCents(slot)).toBe(0.05);
    // Legacy rows (costs still in cost_cents): a billed slot's effective cost, else cost_cents. Hosts' SQL applies the same order.
    expect(usageProviderCostCents({ ...slot, costCents: 0.74, metadata: { costRollup: "authoritative", billable: true, effectiveCostCents: 0.31 } })).toBe(0.31);
    expect(usageProviderCostCents({ provider: "openrouter", metric: "document-summary", unit: "token", costCents: 0.0412, metadata: {} })).toBe(0.0412);
    // A host-time event from a plugin, recorded in cents, is compute.
    expect(usageCostClass({ provider: "gpu-host", metric: "page-reader-host", unit: "cent" })).toBe("compute");
  });

  it("attributes cost to the recorded stage, else the metric's stage, else unattributed", () => {
    expect(usageCostStage({ metric: "page-analysis", metadata: { stage: "materialize" } })).toBe("materialize");
    expect(usageCostStage({ metric: "page-analysis", metadata: {} })).toBe("vision-extract");
    expect(usageCostStage({ metric: "embedding-tokens" })).toBe("embed");
    expect(usageCostStage({ metric: "something-new" })).toBe("unattributed");
    // Only a plain stage name becomes a label.
    expect(usageCostStage({ metric: "page-analysis", metadata: { stage: "Bad Stage!" } })).toBe("vision-extract");
  });
});
