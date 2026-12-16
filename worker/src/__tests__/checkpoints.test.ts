import { recordRemoteUsage } from "../tools/runner.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordOcrEscalationPages } from "../ocr/escalation-stats.js";
import { baseOcrCheckpoint } from "../ocr/checkpoint.js";
import { describe, expect, it, vi } from "vitest";
import { memoryCheckpointStore } from "../pipeline/checkpoint-store-memory.js";

import {
  DocumentStageError,
  completeDocumentPages,
  hashContent,
  isCostCapExceeded,
  runSpentCents,
  runDocumentStage,
  skipCompletedPages,
} from "../pipeline/checkpoints.js";
import { RunPolicyError } from "../lib/document-failure.js";
import { HungWorkError } from "../lib/hung-work.js";
import { hasFailedDocumentStage } from "../pipeline/document-health.js";
import { WorkflowState, type CheckpointStore } from "../pipeline/pipeline.js";
import { MemoryPageBasisLedger } from "../pipeline/page-basis-memory.js";
import { defaultPipelineFeatures } from "@docslurp/shared";
import type { Document, StageState, ProjectRun } from "../models.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRun(overrides: Partial<ProjectRun> = {}): ProjectRun {
  return {
    id: "run-1",
    orgId: "org-1",
    userId: "user-1",
    kind: "bulk-upload",
    status: "processing",
    stage: "embed",
    totalDocuments: 1,
    processedDocuments: 0,
    pagesTotal: 10,
    pagesProcessed: 0,
    spentCents: 0,
    pipeline: { ...defaultPipelineFeatures },
    error: null,
    stats: {},
    artifacts: {},
    claimId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeState(runOverrides: Partial<ProjectRun> = {}): WorkflowState {
  return WorkflowState.create(makeRun(runOverrides), []);
}

function makeDocument(overrides: Partial<Document> = {}): Document {
  return {
    id: "doc-1",
    userId: "user-1",
    runId: "run-1",
    filename: "sample.pdf",
    mimeType: "application/pdf",
    sourceKey: "user-1/run-1/raw/sample.pdf",
    parseSourceDecision: "unscanned-allowed",
    status: "queued",
    extractionMode: "hybrid",
    pageCount: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeCheckpointStore(overrides: Partial<CheckpointStore> = {}): CheckpointStore {
  return memoryCheckpointStore({
    startDocumentStage: vi.fn(async () => undefined),
    completeDocumentStage: vi.fn(async () => undefined),
    failDocumentStage: vi.fn(async () => undefined),
    updateProgress: vi.fn(async () => undefined),
    startRunStage: vi.fn(async () => undefined),
    completeRunStage: vi.fn(async () => undefined),
    failRunStage: vi.fn(async () => undefined),
    appendEvent: vi.fn(async () => undefined),
    setPageStageComplete: vi.fn(async () => undefined),
    setPagesStageComplete: vi.fn(async () => undefined),
    getCompletedPages: vi.fn(async () => new Set<number>()),
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// hashContent
// ---------------------------------------------------------------------------

describe("hashContent", () => {
  it("returns a 64-character hex string for a string input", () => {
    const hash = hashContent("hello world");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("same content always produces the same hash", () => {
    expect(hashContent("abc")).toBe(hashContent("abc"));
  });

  it("different content produces different hashes", () => {
    expect(hashContent("abc")).not.toBe(hashContent("abd"));
  });

  it("accepts a Buffer input", () => {
    const hash = hashContent(Buffer.from("hello"));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("string 'hello' and Buffer.from('hello') produce the same hash", () => {
    expect(hashContent("hello")).toBe(hashContent(Buffer.from("hello")));
  });

  it("empty string has a stable hash", () => {
    const h1 = hashContent("");
    const h2 = hashContent("");
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });
});

// ---------------------------------------------------------------------------
// skipCompletedPages
// ---------------------------------------------------------------------------

describe("skipCompletedPages", () => {
  it("returns all pages when the completed set is empty", () => {
    expect(skipCompletedPages(new Set(), [1, 2, 3])).toEqual([1, 2, 3]);
  });

  it("filters out completed page numbers", () => {
    expect(skipCompletedPages(new Set([1, 3, 5]), [1, 2, 3, 4, 5])).toEqual([2, 4]);
  });

  it("returns an empty array when all pages are completed", () => {
    expect(skipCompletedPages(new Set([1, 2, 3]), [1, 2, 3])).toEqual([]);
  });

  it("returns an empty array when the page list is empty", () => {
    expect(skipCompletedPages(new Set([1, 2]), [])).toEqual([]);
  });

  it("handles pages not present in the completed set", () => {
    expect(skipCompletedPages(new Set([99]), [1, 2, 3])).toEqual([1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// isCostCapExceeded
// ---------------------------------------------------------------------------

describe("isCostCapExceeded", () => {
  it("returns false when maxCostCents is null (no cap)", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: null },
    });
    expect(isCostCapExceeded(state)).toBe(false);
  });

  it("returns false when maxCostCents is 0 (cap disabled)", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 0 },
      spentCents: 20,
    });
    expect(isCostCapExceeded(state)).toBe(false);
  });

  it("returns false when total cost is below the cap", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 100 },
      spentCents: 50,
    });
    expect(isCostCapExceeded(state)).toBe(false);
  });

  it("returns true when total cost exactly meets the cap", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 50 },
      spentCents: 50,
    });
    expect(isCostCapExceeded(state)).toBe(true);
  });

  it("allows an admitted vision stage to finish and enforces the cap in the next stage", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 10 },
      spentCents: 15,
    });
    state.visionStageSpendAdmitted = true;
    state.stage = "vision-extract";
    expect(isCostCapExceeded(state)).toBe(false);
    state.stage = "embed";
    expect(isCostCapExceeded(state)).toBe(true);
  });

  it("returns true when total cost exceeds the cap", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 10 },
      spentCents: 50,
    });
    expect(isCostCapExceeded(state)).toBe(true);
  });

  it("returns false when costs are zero and cap is positive", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 50 },
      spentCents: 0,
    });
    expect(isCostCapExceeded(state)).toBe(false);
  });

  it("adds billable events still buffered in the ledger to the committed spend", () => {
    const state = makeState({
      pipeline: { ...defaultPipelineFeatures, maxCostCents: 50 },
      spentCents: 40,
    });
    // Unbilled compute estimates persist at 0 and never count toward the cap.
    state.usageLedger.enqueue({ provider: "local-compute", model: "w", metric: "worker-stage", amount: 1, unit: "cent",
      costCents: 25, metadata: { billable: false, effectiveCostCents: 25 } });
    expect(runSpentCents(state)).toBe(40);
    expect(isCostCapExceeded(state)).toBe(false);
    state.usageLedger.enqueue({ provider: "docslurp", model: "price-card", metric: "ingest-page-rich", amount: 40, unit: "page",
      costCents: 10, metadata: { billable: true, unitCharge: true } });
    expect(runSpentCents(state)).toBe(50);
    expect(isCostCapExceeded(state)).toBe(true);
    // A committed checkpoint moves the events from pending into spent_cents.
    const batch = state.usageLedger.checkpoint();
    expect(runSpentCents(state)).toBe(50);
    batch.commit();
    state.run.spentCents = 50;
    expect(state.usageLedger.pendingBillableCents).toBe(0);
    expect(runSpentCents(state)).toBe(50);
  });
});

describe("runDocumentStage", () => {
  it("preserves failure artifact details from DocumentStageError", async () => {
    const state = makeState();
    const document = makeDocument();
    const failDocumentStage = vi.fn(async () => undefined);
    state.store = makeCheckpointStore({ failDocumentStage });

    // The Document is failed and recorded; the stage does not throw.
    await runDocumentStage(
      state,
      document,
      "quarantine",
      "doc-1:quarantine",
      "quarantine failed",
      async () => {
        throw new DocumentStageError("quarantined: mime mismatch", {
          artifactUri: "s3://docslurp/quarantine/doc-1.json",
          stats: { decision: "quarantined", reasonCodes: ["mime-mismatch"] }
        });
      }
    );

    expect(state.artifacts["doc-1:quarantine"]).toBe("s3://docslurp/quarantine/doc-1.json");
    expect(failDocumentStage).toHaveBeenCalledWith(
      state,
      "doc-1",
      "quarantine",
      "quarantined: mime mismatch",
      "s3://docslurp/quarantine/doc-1.json",
      { decision: "quarantined", reasonCodes: ["mime-mismatch"] },
      { code: "processing_failed", retryable: null }
    );
  });

  it("retries with the next strategy after a failed attempt", async () => {
    const state = makeState();
    const document = makeDocument();
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("default extractor failed"))
      .mockResolvedValueOnce({
        artifactUri: "s3://docslurp/doc-1/markdown.json",
        stats: { plausibilityScore: 0.91 },
      });

    await runDocumentStage(
      state,
      document,
      "extract-markdown",
      "doc-1:markdown",
      "markdown extracted",
      run,
      undefined,
      { retryStrategies: ["docling"] },
    );

    expect(run).toHaveBeenNthCalledWith(1, undefined);
    expect(run).toHaveBeenNthCalledWith(2, "docling");
    expect(state.artifacts["doc-1:markdown"]).toBe("s3://docslurp/doc-1/markdown.json");
    expect(state.artifacts["doc-1:retryCount"]).toBe("2");
    expect(state.documentStage("doc-1", "extract-markdown")).toMatchObject({
      status: "completed",
      attempts: 2,
      artifactUri: "s3://docslurp/doc-1/markdown.json",
    });
    expect(state.pendingPerformance).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metric: "stage-retry",
          value: 2,
          tags: ["document", "retry", "error"],
        }),
      ]),
    );
  });

  it("copies the document's OCR escalation record into the completed stage's stats, and nothing when there is none", async () => {
    const state = makeState();
    const document = makeDocument();
    await runDocumentStage(state, document, "vision-extract", "doc-1:vision", "vision", async () => ({ artifactUri: "s3://v", stats: { pages: 2 } }));
    expect(state.documentStage("doc-1", "vision-extract")?.stats).toEqual({ pages: 2 });
    recordOcrEscalationPages(state.artifactLedger, "doc-1", { escalated: [1], capped: [4, 5] });
    recordOcrEscalationPages(state.artifactLedger, "doc-2", { capped: [9] });
    await runDocumentStage(state, document, "extract-markdown", "doc-1:markdown", "markdown", async () => ({ artifactUri: "s3://m", stats: { plausibilityScore: 0.9 } }));
    expect(state.documentStage("doc-1", "extract-markdown")?.stats).toMatchObject({
      plausibilityScore: 0.9, ocrEscalation: { escalatedPages: 1, cappedPages: 2, capped: [4, 5] },
    });
  });

  it("escalates to the next strategy when plausibility is below threshold", async () => {
    const state = makeState();
    const document = makeDocument();
    const run = vi
      .fn()
      .mockResolvedValueOnce({
        artifactUri: "s3://docslurp/doc-1/low-plausibility.md",
        stats: { plausibilityScore: 0.12 },
      })
      .mockResolvedValueOnce({
        artifactUri: "s3://docslurp/doc-1/high-plausibility.md",
        stats: { plausibilityScore: 0.82 },
      });

    await runDocumentStage(
      state,
      document,
      "extract-markdown",
      "doc-1:markdown",
      "markdown extracted",
      run,
      undefined,
      { retryStrategies: ["poppler-text"] },
    );

    expect(run).toHaveBeenNthCalledWith(1, undefined);
    expect(run).toHaveBeenNthCalledWith(2, "poppler-text");
    expect(state.artifacts["doc-1:markdown"]).toBe("s3://docslurp/doc-1/high-plausibility.md");
    expect(state.artifacts["doc-1:retryCount"]).toBe("2");
    expect(state.pendingPerformance).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metric: "stage-retry",
          value: 2,
          tags: ["document", "retry", "low-plausibility"],
          metadata: expect.objectContaining({
            strategy: "poppler-text", previousStrategy: "default", previousAttempt: 1,
            plausibilityScore: 0.12,
          }),
        }),
      ]),
    );
  });

  it("keeps a partial artifact from a failed attempt when a retry later succeeds without an artifact", async () => {
    const state = makeState();
    const document = makeDocument();
    const run = vi
      .fn()
      .mockRejectedValueOnce(
        new DocumentStageError("partial manifest saved before timeout", {
          artifactUri: "s3://docslurp/doc-1/partial.json",
          stats: { partial: true },
        }),
      )
      .mockResolvedValueOnce({
        stats: { plausibilityScore: 0.75, recovered: true },
      });

    await runDocumentStage(
      state,
      document,
      "vision-extract",
      "doc-1:vision",
      "vision extracted",
      run,
      undefined,
      { retryStrategies: ["fallback"] },
    );

    expect(state.artifacts["doc-1:vision"]).toBe("s3://docslurp/doc-1/partial.json");
    expect(state.documentStage("doc-1", "vision-extract")).toMatchObject({
      status: "completed",
      attempts: 2,
      artifactUri: "s3://docslurp/doc-1/partial.json",
      stats: { plausibilityScore: 0.75, recovered: true },
    });
  });

  it("restores completed checkpoint artifacts and skips the stage body", async () => {
    const state = makeState();
    const document = makeDocument();
    const run = vi.fn(async () => ({
      artifactUri: "s3://docslurp/doc-1/new.json",
      stats: {},
    }));
    const completedStage: StageState = {
      runId: "run-1",
      documentId: "doc-1",
      stageName: "extract-markdown",
      status: "completed",
      attempts: 2,
      artifactUri: "s3://docslurp/doc-1/checkpoint.json",
      stats: { plausibilityScore: 0.9 },
      error: "",
      startedAt: null,
      completedAt: null,
      updatedAt: new Date(),
    };
    state.setDocumentStage(completedStage);
    state.store = makeCheckpointStore();

    await runDocumentStage(
      state,
      document,
      "extract-markdown",
      "doc-1:markdown",
      "markdown extracted",
      run,
    );

    expect(run).not.toHaveBeenCalled();
    expect(state.artifacts["doc-1:markdown"]).toBe("s3://docslurp/doc-1/checkpoint.json");
    expect(state.store.startDocumentStage).not.toHaveBeenCalled();
  });
});


describe("completed page batches", () => {
  it("checkpoints every page with bounded writes and incremental progress", async () => {
    const state = makeState({ pagesTotal: 250 });
    const store = makeCheckpointStore({ setPagesStageComplete: vi.fn(async () => undefined) });
    state.store = store;
    await completeDocumentPages(state, makeDocument({ pageCount: 250 }), "extract-markdown", Array.from({ length: 250 }, (_, i) => i + 1), 250);
    expect(store.setPagesStageComplete).toHaveBeenCalledTimes(3);
    expect(vi.mocked(store.setPagesStageComplete!).mock.calls.flatMap(call => call[3])).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    expect(store.setPageStageComplete).not.toHaveBeenCalled();
    expect(store.appendEvent).toHaveBeenCalledTimes(3);
    expect(state.run.pagesProcessed).toBe(250);
  });
  it("does not report completed extraction for virtual or raster page manifests", async () => {
    const state = makeState();
    state.store = makeCheckpointStore({ setPagesStageComplete: vi.fn(async () => undefined) });
    await completeDocumentPages(state, makeDocument(), "split-pages", [1], 1, false);
    expect(state.run.pagesProcessed).toBe(0);
    expect(state.store.appendEvent).not.toHaveBeenCalled();
  });
  it("does not emit success when persistence fails", async () => {
    const state = makeState();
    state.store = makeCheckpointStore({ setPagesStageComplete: vi.fn(async () => { throw new Error("database unavailable"); }) });
    await expect(completeDocumentPages(state, makeDocument(), "extract-markdown", [1], 1)).rejects.toThrow("database unavailable");
    expect(state.run.pagesProcessed).toBe(0);
    expect(state.store.appendEvent).not.toHaveBeenCalled();
  });
});

describe("runDocumentStage keeps the Run going when one Document fails", () => {
  const failing = async () => {
    throw new Error("corrupt pdf");
  };

  it("records the failure, does not throw, and skips the Document in later stages", async () => {
    const state = makeState();
    const document = makeDocument();
    state.store = makeCheckpointStore();
    const later = vi.fn(async () => ({ artifactUri: "s3://x" }));

    await runDocumentStage(state, document, "extract", "doc-1:extract", "x", failing);
    expect(state.pendingPerformance.filter(event => event.metric === "stage-retry")).toHaveLength(0);
    expect(hasFailedDocumentStage(state, document.id)).toBe(true);
    expect(state.store.failDocumentStage).toHaveBeenCalledTimes(1);

    await runDocumentStage(state, document, "embed", "doc-1:embed", "x", later);
    expect(later).not.toHaveBeenCalled();
  });

  it.each([
    ["a run policy stop", () => new RunPolicyError("Embedding cost cap reached")],
    ["a stalled stage", () => new HungWorkError("stage-stalled", "no progress")],
    ["a database outage", () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["a worker shutdown", () => new Error("WORKER_SHUTDOWN")],
  ])("still fails the stage on %s", async (_name, makeError) => {
    const state = makeState();
    state.store = makeCheckpointStore();
    await expect(
      runDocumentStage(state, makeDocument(), "extract", "doc-1:extract", "x", async () => {
        throw makeError();
      }, undefined, { retryStrategies: ["unused"] }),
    ).rejects.toThrow();
    expect(state.pendingPerformance.filter(event => event.metric === "stage-retry")).toHaveLength(0);
    expect(state.artifacts["doc-1:retryCount"]).toBe("1");
  });

  it("marks receipt costs on each local strategy without reassigning another document", async () => {
    const state = makeState();
    const receipt = (documentId: string) => state.usageLedger.enqueue({
      provider: "local-compute", model: "vm", metric: "sandbox_compute", amount: 1, unit: "cent",
      costCents: 2, metadata: { documentId, billable: false, providerCostCents: 2 },
    });
    const seen: unknown[] = [];
    await runDocumentStage(state, makeDocument(), "extract", "doc-1:extract", "x", async strategy => {
      recordRemoteUsage({ provider: "modal", model: "vm", metric: "sandbox_compute", amount: 1, unit: "cent",
        costCents: 0, metadata: { providerCostCents: 2 } });
      seen.push(receipt("doc-1")?.metadata);
      if (!strategy) throw new Error("unreadable");
      seen.push(receipt("doc-2")?.metadata);
      return { stats: {} };
    }, undefined, { retryStrategies: ["fallback"] });
    const commands = state.usageLedger.checkpoint().events.filter(event => event.provider === "modal");
    expect(commands.map(event => [event.metadata?.documentId, event.metadata?.strategyAttempt])).toEqual([["doc-1", 1], ["doc-1", 2]]);
    expect(seen[0]).toMatchObject({ strategyAttempt: 1, strategyStage: "extract", providerCostCents: 2 });
    expect(seen[1]).toMatchObject({ strategyAttempt: 2, strategyStage: "extract", providerCostCents: 2 });
    expect(seen[2]).not.toHaveProperty("strategyAttempt");
    expect(receipt("doc-1")?.metadata).not.toHaveProperty("strategyAttempt");
    expect(state.usageLedger.pendingBillableCents).toBe(0);
  });

  it("counts only fallback invocations when every strategy fails", async () => {
    const state = makeState();
    const run = vi.fn(failing);
    await runDocumentStage(state, makeDocument(), "extract", "doc-1:extract", "x", run, undefined, {
      retryStrategies: ["second", "third"],
    });
    expect(run).toHaveBeenCalledTimes(3);
    expect(state.pendingPerformance.filter(event => event.metric === "stage-retry").map(event => event.value)).toEqual([2, 3]);
    expect(state.documentStage("doc-1", "extract")?.attempts).toBe(3);
  });

  it("still fails the stage when the Run was aborted", async () => {
    const state = makeState();
    state.store = makeCheckpointStore();
    const controller = new AbortController();
    await expect(
      runDocumentStage(state, makeDocument(), "extract", "doc-1:extract", "x", async () => {
        controller.abort(new Error("cancelled"));
        throw new Error("aborted mid-flight");
      }, controller.signal),
    ).rejects.toThrow("aborted mid-flight");
  });
});

describe("OCR batch checkpoints after a first-pass extraction", () => {
  // The stage registers one OCR batch checkpoint, as ocrDocument does, then completes.
  async function completeWithCheckpoint(state: WorkflowState) {
    const dir = await mkdtemp(path.join(tmpdir(), "first-pass-ocr-"));
    const source = path.join(dir, "source.pdf");
    await writeFile(source, "synthetic opaque source");
    const objects = new Map<string, Buffer>();
    const storage = {
      getBytes: vi.fn(async (key: string) => objects.get(key) ?? Buffer.alloc(0)),
      putBytes: vi.fn(async (key: string, bytes: Uint8Array) => { objects.set(key, Buffer.from(bytes)); }),
      deleteKeys: vi.fn(async (keys: string[]) => { keys.forEach((key) => objects.delete(key)); }),
    };
    try {
      await runDocumentStage(state, makeDocument(), "extract-markdown", "doc-1:markdown", "markdown", async () => {
        await baseOcrCheckpoint({ storage, state, scope: ["org-1", "user-1", "run-1"], documentId: "doc-1", stage: "extract-markdown", source, settings: { pages: [1] } });
        return { artifactUri: "s3://m", stats: {} };
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return storage.deleteKeys;
  }

  it("keeps them when the ordinary loop will extract the document again, and deletes them otherwise", async () => {
    const rerun = makeState();
    rerun.firstPassShard = true;
    rerun.firstPassExtractionDiffers = true;
    expect(await completeWithCheckpoint(rerun)).not.toHaveBeenCalled();

    const final = makeState();
    final.firstPassShard = true;
    final.firstPassExtractionDiffers = false;
    expect(await completeWithCheckpoint(final)).toHaveBeenCalledOnce();

    const loop = makeState();
    loop.firstPassExtractionDiffers = true;
    expect(await completeWithCheckpoint(loop)).toHaveBeenCalledOnce();
  });
});
