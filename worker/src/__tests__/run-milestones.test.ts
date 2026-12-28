import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const recorded: Array<{ name: string; value: number; labels: Record<string, string>; kind: string }> = [];
const emitTelemetryLog = vi.fn<typeof import("@docslurp/shared/observability").emitTelemetryLog>();
vi.mock("@docslurp/shared/observability", () => ({
  emitTelemetryLog,
  pageCountBucket: (pages: number) => pages < 1 ? "unknown" : pages === 1 ? "1" : pages <= 10 ? "2-10" : pages <= 100 ? "11-100" : pages <= 1000 ? "101-1000" : "1001+",
  recordPipelineTelemetry: (name: string, value: number, labels: Record<string, string> = {}, kind = "counter") => {
    recorded.push({ name, value, labels, kind });
  },
}));

const {
  finalPageStage, noteDocumentStageComplete, pageCountsFinal, noteRunMilestone, noteRunOutcome, noteRunPageStage, recordDocumentStageRetry, runWorkload, recordPagesRouted, recordRunOutcome,
  resetRunMilestoneMemory, workerStartKind,
} = await import("../pipeline/run-milestones.js");
const { defaultPipelineFeatures: DEFAULT_PIPELINE } = await import("@docslurp/shared");

function fakeStore(hits: Partial<Record<string, { seconds: number; pages: number } | null>> = {}) {
  const calls: string[] = [];
  return {
    calls,
    async markRunMilestone(runId: string, milestone: string) {
      calls.push(`${runId}:${milestone}`);
      return milestone in hits ? hits[milestone]! : { seconds: 4, pages: 12 };
    },
  };
}

function state(store: ReturnType<typeof fakeStore>, runId = "run-1") {
  return { run: { id: runId, pipeline: DEFAULT_PIPELINE, createdAt: new Date(Date.now() - 30_000), pagesTotal: 12 }, store } as never;
}

beforeEach(() => { recorded.length = 0; emitTelemetryLog.mockClear(); resetRunMilestoneMemory(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("run milestones", () => {
  it("picks the last page-checkpointing stage of the plan, ignoring reused stages", () => {
    expect(finalPageStage(["split-pages", "extract-markdown", "embed", "index"])).toBe("embed");
    expect(finalPageStage(["split-pages", "extract-markdown", "embed", "index"], ["embed"])).toBe("extract-markdown");
    expect(finalPageStage(["format-detect", "index"])).toBeNull();
  });

  it("calls page counts final once every page-counting stage of the plan has completed", async () => {
    const { compilePipelinePlan } = await import("@docslurp/shared");
    const plan = compilePipelinePlan(DEFAULT_PIPELINE);
    const counting = plan.stageOrder.filter((stage) => ["format-detect", "split-pages", "extract-markdown", "extract-html", "vision-extract"].includes(stage));
    expect(counting.length).toBeGreaterThan(0);
    const stages = new Map<string, { status: string }>();
    expect(pageCountsFinal(DEFAULT_PIPELINE, stages)).toBe(false);
    for (const stage of counting.slice(0, -1)) stages.set(stage, { status: "completed" });
    stages.set(counting.at(-1)!, { status: "processing" });
    // Later stages finishing first (execution order may differ from plan order) does not make the total final.
    stages.set("index", { status: "completed" });
    expect(pageCountsFinal(DEFAULT_PIPELINE, stages)).toBe(false);
    stages.set(counting.at(-1)!, { status: "completed" });
    expect(pageCountsFinal(DEFAULT_PIPELINE, stages)).toBe(true);
    // A plan that cannot be read is never final: completion stamps the run instead.
    expect(pageCountsFinal({ configVersion: 999_999 } as never, stages)).toBe(false);
  });

  it("records a milestone once per process and only when the store stamped it", async () => {
    const store = fakeStore();
    await noteRunMilestone(store, "run-1", "worker_started", { start: "cold" });
    await noteRunMilestone(store, "run-1", "worker_started", { start: "cold" });
    expect(store.calls).toEqual(["run-1:worker_started"]);
    expect(recorded).toEqual([{ name: "run.milestone.duration", value: 4, labels: { milestone: "worker_started", start: "cold" }, kind: "duration" }]);

    recorded.length = 0;
    const already = fakeStore({ worker_started: null });
    await noteRunMilestone(already, "run-2", "worker_started");
    expect(already.calls).toHaveLength(1);
    expect(recorded).toEqual([]);
  });

  it("never throws when the stamp fails, logs the cause without credentials, and tries again later", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let calls = 0;
    const store = { async markRunMilestone() { calls += 1; if (calls === 1) throw new Error("connection lost: postgres://user:secret-dsn@host/db"); return { seconds: 9, pages: 3 }; } };
    await expect(noteRunMilestone(store, "run-1", "first_page_extracted")).resolves.toBeUndefined();
    expect(recorded).toEqual([]);
    expect(warn.mock.calls.flat().join(" ")).toContain("connection lost");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("secret-dsn");
    await noteRunMilestone(store, "run-1", "first_page_extracted");
    await noteRunMilestone(store, "run-1", "first_page_extracted");
    expect(calls).toBe(2);
    expect(recorded).toHaveLength(1);
  });

  it("records a run's outcome only for the caller that stamped it", async () => {
    const run = { id: "run-9", createdAt: new Date(Date.now() - 60_000), pagesTotal: 8 };
    await noteRunOutcome(fakeStore(), run, "completed");
    await noteRunOutcome(fakeStore({ outcome_recorded: null }), run, "failed", "embed");
    await noteRunOutcome(undefined, run, "failed", "embed");
    expect(recorded.filter((entry) => entry.name === "run.outcomes").map((entry) => entry.labels)).toEqual([{ outcome: "completed", pages: "2-10", workload: "unclassified" }]);
    expect(emitTelemetryLog.mock.calls.filter(([log]) => log.eventName === "docslurp.rollout.run.terminal")).toHaveLength(1);
  });

  it("stamps first-extracted on an extraction stage and first-completed on the plan's last page stage", async () => {
    const store = fakeStore();
    await noteRunPageStage(state(store), "split-pages");
    expect(store.calls).toEqual([]);
    await noteRunPageStage(state(store), "extract-markdown");
    expect(store.calls).toEqual(["run-1:first_page_extracted"]);
    const { compilePipelinePlan } = await import("@docslurp/shared");
    const final = finalPageStage(compilePipelinePlan(DEFAULT_PIPELINE).stageOrder)!;
    await noteRunPageStage(state(store), final);
    expect(store.calls).toContain("run-1:first_page_completed");
  });

  it("closes both page milestones when a document is indexed and records document milestones from run acceptance", async () => {
    const store = fakeStore();
    await noteDocumentStageComplete(state(store), "embed", 250);
    expect(store.calls).toEqual([]);
    await noteDocumentStageComplete(state(store), "index", 250);
    expect(store.calls).toEqual(["run-1:first_page_extracted", "run-1:first_page_completed"]);
    const documents = recorded.filter((entry) => entry.name === "document.milestone.duration");
    expect(documents.map((entry) => entry.labels)).toEqual([{ milestone: "embedded", pages: "101-1000" }, { milestone: "indexed", pages: "101-1000" }]);
    expect(documents[0]!.value).toBeGreaterThanOrEqual(30);
    await noteDocumentStageComplete(state(store), "summary-tree", 250);
    expect(recorded.filter((entry) => entry.name === "document.milestone.duration")).toHaveLength(2);
  });

  it("records run outcomes with bounded labels and throughput only for runs that completed", () => {
    recordRunOutcome({ createdAt: new Date(Date.now() - 120_000), pagesTotal: 600 }, "completed");
    recordRunOutcome({ createdAt: new Date(Date.now() - 120_000), pagesTotal: 600 }, "failed", "run 8f2c customer.pdf");
    expect(recorded.filter((entry) => entry.name === "run.outcomes").map((entry) => entry.labels)).toEqual([
      { outcome: "completed", pages: "101-1000", workload: "unclassified" },
      { outcome: "failed", pages: "101-1000", workload: "unclassified", stage: "other" },
    ]);
    const rates = recorded.filter((entry) => entry.name === "run.pages_per_minute");
    expect(rates).toHaveLength(1);
    expect(rates[0]!.value).toBeGreaterThan(290);
    expect(rates[0]!.value).toBeLessThanOrEqual(300);
  });

  it.each(["completed", "completed_with_failures", "failed"] as const)("emits one fixed rollout event for a %s run", (outcome) => {
    const run = { id: "run-9", createdAt: new Date(Number.NaN), pagesTotal: 600 };
    recordRunOutcome(run, outcome, "customer.pdf");
    expect(emitTelemetryLog.mock.calls).toStrictEqual([[{
      severityText: "info",
      body: "Worker rollout terminal run",
      eventName: "docslurp.rollout.run.terminal",
      attributes: { "docslurp.rollout.outcome": outcome },
    }]]);
  });

  it("labels only configured workload IDs, without trusting user labels", () => {
    try {
      vi.stubEnv("DOCSLURP_BENCHMARK_PROJECT_IDS", "");
      vi.stubEnv("DOCSLURP_BENCHMARK_API_KEY_IDS", "");
      expect(runWorkload({ stats: { apiKeyId: "k2", benchmarkKey: true } })).toBe("benchmark");
      expect(runWorkload({ stats: { apiKeyId: "k2", benchmarkKey: "true" } })).toBe("unclassified");
      expect(runWorkload({ stats: { benchmarkKey: true } })).toBe("unclassified");
      vi.stubEnv("DOCSLURP_BENCHMARK_PROJECT_IDS", " p1, p2 ");
      vi.stubEnv("DOCSLURP_BENCHMARK_API_KEY_IDS", " k1 ");
      expect(runWorkload({ projectId: "p2" })).toBe("benchmark");
      expect(runWorkload({ stats: { apiKeyId: "k1" } })).toBe("benchmark");
      expect(runWorkload({ projectId: "p", stats: { workload: "benchmark" } })).toBe("other");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("emits one fixed rollout event for a stage retry", () => {
    recordDocumentStageRetry("embed", "provider_timeout", "other");
    expect(emitTelemetryLog.mock.calls).toStrictEqual([[{
      severityText: "info",
      body: "Worker rollout stage retry",
      eventName: "docslurp.rollout.stage.retry",
    }]]);
    expect(recorded).toEqual([{
      name: "document.stage.retries",
      value: 1,
      labels: { stage: "embed", reason: "provider_timeout", workload: "other" },
      kind: "counter",
    }]);
  });

  it("skips empty route counts and collapses unbounded reasons", () => {
    recordPagesRouted("read", "raster", 0);
    recordPagesRouted("read", "Customer Name Ltd", 3);
    expect(recorded).toEqual([{ name: "pages.routed", value: 3, labels: { route: "read", reason: "other" }, kind: "counter" }]);
  });

  it("calls a young worker process a cold start", () => {
    expect(workerStartKind(5)).toBe("cold");
    expect(workerStartKind(3_600)).toBe("warm");
  });
});
