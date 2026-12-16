import { AsyncResource } from "node:async_hooks";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { UsageEvent } from "../models.js";
import { attributeToCurrentDocument, runWithPerfContext } from "../lib/perf-context.js";
import { recordRemoteUsage } from "../tools/runner.js";

/**
 * Document-level compute attribution: a compute event measured under one document's stage code names that document
 * (`metadata.documentId`); time shared by several documents stays stage-level. Naming never changes an event's amounts or
 * costs, so provider totals (the fleet cap's `computeSpendCents`, cost reports) are the same with and without it.
 */
afterEach(() => vi.restoreAllMocks());

const modal = (costCents: number, metadata: Record<string, unknown> = {}): UsageEvent => ({
  provider: "modal", model: "modal-sandbox", metric: "sandbox_compute", amount: 10, unit: "second", costCents: 0,
  metadata: { providerCostCents: costCents, billable: false, ...metadata },
});

function ctx(scope: "document" | "run", documentId: string | undefined, sink: UsageEvent[], orgId = "org-a") {
  return { runId: "run-1", scope, stageName: "extract-markdown", ...(documentId ? { documentId } : {}), orgId,
    pushPerformance: () => {}, pushUsage: (event: UsageEvent) => void sink.push(event) };
}
const total = (events: UsageEvent[]) => events.reduce((sum, event) => sum + Number(event.metadata?.providerCostCents ?? 0), 0);

describe("attributeToCurrentDocument", () => {
  it("returns the event untouched outside a context, in a stage-level context, and without a document", async () => {
    const event = modal(0.5);
    expect(attributeToCurrentDocument(event)).toBe(event);
    await runWithPerfContext(ctx("run", "doc-1", []), async () => { expect(attributeToCurrentDocument(event)).toBe(event); });
    await runWithPerfContext(ctx("document", undefined, []), async () => { expect(attributeToCurrentDocument(event)).toBe(event); });
  });

  it("names the document of a document-scoped context and changes nothing else", async () => {
    const event = modal(0.5, { activityId: "a-1" });
    const frozen = structuredClone(event);
    await runWithPerfContext(ctx("document", "doc-1", []), async () => {
      const named = attributeToCurrentDocument(event);
      expect(named).toEqual({ ...event, metadata: { ...event.metadata, documentId: "doc-1" } });
      expect(named.amount).toBe(event.amount);
      expect(named.costCents).toBe(event.costCents);
    });
    expect(event).toEqual(frozen); // the input is never mutated
  });

  it("keeps a document the event already names", async () => {
    await runWithPerfContext(ctx("document", "doc-1", []), async () => {
      expect(attributeToCurrentDocument(modal(0.5, { documentId: "doc-9" })).metadata?.documentId).toBe("doc-9");
    });
  });
});

describe("recordRemoteUsage attribution", () => {
  it("names the issuing document on a command's usage and leaves stage-level hook usage unnamed, totals intact", async () => {
    const sink: UsageEvent[] = [];
    await runWithPerfContext(ctx("document", "doc-1", sink), async () => {
      recordRemoteUsage(modal(0.4));
      const hook = AsyncResource.bind((event: UsageEvent) => recordRemoteUsage(event, { stageLevel: true }));
      hook(modal(0.1, { kind: "idle" }));
    });
    expect(sink.map((event) => event.metadata?.documentId)).toEqual(["doc-1", undefined]);
    expect(sink.every((event) => event.metadata?.scope === "document" && event.metadata?.stage === "extract-markdown")).toBe(true);
    expect(total(sink)).toBeCloseTo(0.5, 10);
    expect(sink.reduce((sum, event) => sum + event.costCents, 0)).toBe(0);
  });

  it("names nothing in a stage-level context", async () => {
    const sink: UsageEvent[] = [];
    await runWithPerfContext(ctx("run", undefined, sink), async () => { recordRemoteUsage(modal(0.4)); });
    expect(sink).toHaveLength(1);
    expect(sink[0]!.metadata?.documentId).toBeUndefined();
  });

  it("keeps concurrent documents of one activity apart, one organization's and another's alike", async () => {
    const sinkA: UsageEvent[] = [];
    const sinkB: UsageEvent[] = [];
    await Promise.all([
      runWithPerfContext(ctx("document", "doc-a", sinkA, "org-a"), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        recordRemoteUsage(modal(0.3));
      }),
      runWithPerfContext(ctx("document", "doc-b", sinkB, "org-b"), async () => {
        recordRemoteUsage(modal(0.2));
        await new Promise((resolve) => setTimeout(resolve, 10));
        recordRemoteUsage(modal(0.2));
      }),
    ]);
    expect(sinkA.map((event) => event.metadata?.documentId)).toEqual(["doc-a"]);
    expect(sinkB.map((event) => event.metadata?.documentId)).toEqual(["doc-b", "doc-b"]);
    // Naming a document never moves an event to another context's ledger, and the totals are what each recorded.
    expect(total(sinkA)).toBeCloseTo(0.3, 10);
    expect(total(sinkB)).toBeCloseTo(0.4, 10);
  });
});
