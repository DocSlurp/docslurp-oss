import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { normalizePipelineFeatures } from "@docslurp/shared";

import { fromEnv } from "../config.js";
import { SANDBOXED_PDF_MAX_MARKDOWN_BYTES } from "../extractors/plugins.js";
import { MAX_SCAN_OCR_COMPARE_CHARS, MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES } from "../lib/scan-ocr-agreement.js";
import { buildCanonicalDocumentFromMarkdown } from "../lib/canonical-document.js";
import { buildExtractionContract } from "../lib/extraction-contract.js";
import type { Document, ProjectRun } from "../models.js";
import type { PdfRasterCache } from "../pipeline/pdf-asset-cache.js";
import { FIRST_PASS_RESULT_ARTIFACT, recordFirstPassScanFill } from "../pipeline/first-pass.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { parsePageOffsets } from "../lib/page-offsets.js";
import { buildSummaryEvidence } from "../stages/summary-evidence.js";
import { refreshSummaryEvidence } from "../stages/summary-evidence-refresh.js";
import { readSummarySource } from "../stages/summary-source.js";
import { VisionExtractStage } from "../stages/vision-extract.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore, StorageReadOptions } from "../tools/storage.js";

const BUCKET = "b";

class MemoryStore {
  readonly bucket = BUCKET;
  readonly objects = new Map<string, Buffer>();
  uri(key: string) { return `s3://${BUCKET}/${key}`; }
  async getBytes(key: string, _options?: StorageReadOptions) { return this.objects.get(key)!; }
  async getJson<T>(key: string): Promise<T> { return JSON.parse(this.text(key)) as T; }
  async putJson(key: string, value: unknown) { this.objects.set(key, Buffer.from(JSON.stringify(value))); }
  async putBytes(key: string, data: Uint8Array) { this.objects.set(key, Buffer.from(data)); }
  async deleteKeys(keys: string[]) { for (const key of keys) this.objects.delete(key); }
  async objectSize(key: string) { return this.objects.get(key)?.length ?? null; }
  async getByteRange(key: string, start: number, end: number) { return this.objects.get(key)!.subarray(start, end + 1); }
  text(key: string) { const value = this.objects.get(key); if (!value) throw new Error(`missing ${key}`); return value.toString("utf8"); }
}

function setup() {
  const storage = new MemoryStore();
  const document: Document = {
    parseSourceDecision: "unscanned-allowed",
    id: "doc-1", userId: "u1", runId: "run-1", filename: "scan.pdf", mimeType: "application/pdf",
    sourceKey: "u1/run-1/source/doc-1", status: "processing", extractionMode: "hybrid", pageCount: 2,
    createdAt: new Date(), updatedAt: new Date(),
  };
  const run = { id: "run-1", userId: "u1", orgId: "o1", projectId: "w1", stage: "vision-extract", status: "processing",
    pipeline: normalizePipelineFeatures({ summarize: true, quality: "smartest" } as never), stats: {}, artifacts: {} } as unknown as ProjectRun;
  const state = WorkflowState.create(run, [document]);
  return { storage, document, state };
}

/** Extraction output as extract-markdown leaves it: markdown, canonical, contract and evidence bound to the markdown. */
function seedExtraction({ storage, document, state }: ReturnType<typeof setup>, markdown = "# Intake\n\nweak scan one\f# Notes\n\nkeep this page") {
  const canonicalDocument = buildCanonicalDocumentFromMarkdown({ documentId: document.id, text: markdown, pageCount: 2, extractor: "baseline" });
  const contract = buildExtractionContract({ documentId: document.id, markdown, extractor: "baseline", strategy: "fast",
    extractionTimeMs: 1, pageCount: 2, canonicalDocument });
  const markdownKey = "u1/run-1/markdown/doc-1.md";
  const evidenceKey = "u1/run-1/summary-evidence/doc-1.json";
  storage.objects.set(markdownKey, Buffer.from(markdown));
  storage.objects.set("u1/run-1/canonical/doc-1.json", Buffer.from(JSON.stringify(canonicalDocument)));
  storage.objects.set("u1/run-1/extraction/doc-1.contract.json", Buffer.from(JSON.stringify(contract)));
  storage.objects.set(evidenceKey, Buffer.from(JSON.stringify(buildSummaryEvidence({
    text: markdown, pageCount: 2, documentId: document.id, sourceUri: storage.uri(markdownKey) }))));
  const ledger = state.artifactLedger;
  ledger.recordDocument(document.id, "markdown", storage.uri(markdownKey));
  ledger.recordDocument(document.id, "canonical-document", storage.uri("u1/run-1/canonical/doc-1.json"));
  ledger.recordDocument(document.id, "extraction-contract", storage.uri("u1/run-1/extraction/doc-1.contract.json"));
  ledger.recordDocument(document.id, "summary-evidence", storage.uri(evidenceKey));
  return { evidenceKey };
}

async function seedScanFallback(ctx: ReturnType<typeof setup>, text = "Scanned invoice OCR\fOlder reading of page two") {
  const key = "u1/run-1/markdown/doc-1.vm-pdf.md.ocr.md";
  await ctx.storage.putBytes(key, Buffer.from(text));
  ctx.state.artifactLedger.recordDocument(ctx.document.id, FIRST_PASS_RESULT_ARTIFACT, ctx.storage.uri("u1/run-1/first-pass/doc-1.json"));
  await recordFirstPassScanFill(ctx.state, ctx.document, ctx.storage, {
    textUri: ctx.storage.uri(key), pages: [1, 2], sha256: createHash("sha256").update(text).digest("hex"),
  });
  return key;
}

const summarySource = (ctx: ReturnType<typeof setup>) => readSummarySource(ctx.storage, ctx.document,
  ctx.state.artifactLedger.readDocument(ctx.document.id, "markdown"), undefined,
  ctx.state.artifactLedger.readDocument(ctx.document.id, "summary-evidence"));

describe("summary evidence follows the current markdown", () => {
  it("vision reconciliation rebuilds the evidence from the reconciled markdown", async () => {
    const ctx = setup();
    const { evidenceKey } = seedExtraction(ctx);
    const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await (stage as unknown as { reconcileExtractionArtifacts: (...args: unknown[]) => Promise<{ changedPages: number[] }> })
      .reconcileExtractionArtifacts(ctx.state, ctx.document, { model: "vision-test" },
        [{ pageNumber: 1, text: "# Intake\n\nRecovered handwritten intake form", model: "vision-test" }], ctx.storage.uri("u1/run-1/vision/doc-1.json"));

    expect(result.changedPages).toEqual([1]);
    const markdownUri = ctx.state.artifactLedger.readDocument(ctx.document.id, "markdown");
    expect(markdownUri).toContain("markdown-reconciled");
    expect(JSON.parse(ctx.storage.text(evidenceKey))).toMatchObject({ sourceUri: markdownUri });
    // Before the fix this threw "Summary evidence does not match the current document artifact".
    const source = await summarySource(ctx);
    expect(source?.text).toContain("Recovered handwritten intake form");
    expect(source?.text).not.toContain("weak scan one");
    expect(source?.coverage?.pageReferences).toBe("verified");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("stale_summary_evidence"));
    warn.mockRestore();
  });

  it.each([false, true])("retains first-pass scan OCR when vision output is usable: %s", async (hasVision) => {
    const ctx = setup();
    seedExtraction(ctx, "\f# Native text\n\nkeep this");
    await seedScanFallback(ctx);
    const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const result = await (stage as unknown as { reconcileExtractionArtifacts: (...args: unknown[]) => Promise<{ changedPages: number[]; markdown: string }> })
      .reconcileExtractionArtifacts(ctx.state, ctx.document, { model: "vision-test" },
        hasVision ? [{ pageNumber: 1, text: "Scanned invoice vision", model: "vision-test" }] : [], ctx.storage.uri("u1/run-1/vision/doc-1.json"));

    expect(result.changedPages).toEqual([1]);
    expect(result.markdown).toBe(`Scanned invoice ${hasVision ? "vision" : "OCR"}\f# Native text\n\nkeep this`);
    expect((await summarySource(ctx))?.text).toContain(hasVision ? "Scanned invoice vision" : "Scanned invoice OCR");
  });

  it.each(["rewritten prose", "reordered paragraphs", "formula recovery"] as const)(
    "compares a whole-page transcription with saved OCR for %s", async (kind) => {
      const ctx = setup();
      seedExtraction(ctx, "\fNative page");
      const left = "The supplier agreed to deliver the leather jackets after the new warehouse was opened. ".repeat(8).trim();
      const right = "The quality team inspected the samples, counted the cartons, and signed the shipping documents. ".repeat(8).trim();
      const scan = `${left}\n\n${right}`;
      const translated = (
        "The team agreed the cartons were inspected after the supplier counted the jackets. The shipping documents opened the warehouse. "
      ).repeat(14).trim();
      const vision = kind === "reordered paragraphs" ? `${right}\n\n${left}`
        : kind === "formula recovery" ? `${translated}\n\n$$Q = 2x$$` : translated;
      await seedScanFallback(ctx, `${scan}\fOlder reading of page two`);
      const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);

      const result = await (stage as unknown as {
        reconcileExtractionArtifacts: (...args: unknown[]) => Promise<{
          markdown: string;
          decisions: Array<{ outcome: string; reason: string }>;
        }>;
      }).reconcileExtractionArtifacts(ctx.state, ctx.document, { prompt: "<OCR>" },
        [{ pageNumber: 1, text: vision, model: "vision-test" }], ctx.storage.uri("u1/run-1/vision/doc-1.json"));

      const disagreed = kind === "rewritten prose";
      expect(result.markdown).toContain(disagreed ? left : vision.split("\n\n")[0]);
      expect(result.markdown).toContain("Native page");
      expect(result.decisions.some((decision) => decision.outcome === "rejected" &&
        decision.reason === "disagrees-with-scan-ocr")).toBe(disagreed);
      expect((await summarySource(ctx))?.text).toContain(disagreed ? left : vision.split("\n\n")[0]);
    },
  );

  it.each([
    { name: "a near-empty model read", vision: "Table 3. Shipments", prompt: "<OCR>", kept: true },
    { name: "a near-empty read beside saved OCR only", vision: "Table 3. Shipments", prompt: "<OCR>", kept: true, scanned: true },
    { name: "a short answer to a custom prompt", vision: "Total 42 crates", prompt: "Return only the total.", kept: false },
    { name: "a short image description", vision: "A jacket on a hanger", prompt: "<OCR>", kept: true, caption: "figure" },
  ])("weighs a whole-page read against the page's readable text: $name", async ({ vision, prompt, kept, scanned, caption }) => {
    const ctx = setup();
    const full = "The MVIDIA manifest lists graphics cards, leather jackets, crate numbers, customs seals, pallet weights and harbour inspections for the week. ".repeat(10).trim();
    seedExtraction(ctx, `${scanned ? "" : full}\fNative page`);
    if (scanned) await seedScanFallback(ctx, `${full}\fOlder reading of page two`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const result = await (stage as unknown as {
      reconcileExtractionArtifacts: (...args: unknown[]) => Promise<{ markdown: string; decisions: Array<{ outcome: string; reason: string }> }>;
    }).reconcileExtractionArtifacts(ctx.state, ctx.document, { prompt },
      [{ pageNumber: 1, text: vision, model: "vision-test", ...(caption ? { caption } : {}) }], ctx.storage.uri("u1/run-1/vision/doc-1.json"));
    expect(result.markdown.includes(full)).toBe(kept);
    expect(result.markdown.includes(vision)).toBe(!kept || Boolean(caption));
    expect(result.decisions.some(({ reason }) => reason === "truncated-page-replacement")).toBe(kept && !caption);
    warn.mockRestore();
  });

  it.each(["under-cap", "over-cap", "large-vision-output"] as const)(
    "keeps the optional comparison bounded and preserves the independent OCR fallback: %s", async (mode) => {
      const ctx = setup();
      seedExtraction(ctx, "\f");
      const key = await seedScanFallback(ctx);
      const originalGetBytes = ctx.storage.getBytes.bind(ctx.storage);
      const reads = vi.spyOn(ctx.storage, "getBytes").mockImplementation(async (objectKey, options) => {
        if (mode === "over-cap" && objectKey === key && options?.maxBytes === MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES) {
          throw new Error("object exceeds the supplied read limit");
        }
        return originalGetBytes(objectKey, options);
      });
      const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
      const firstText = mode === "large-vision-output" ? "x ".repeat(MAX_SCAN_OCR_COMPARE_CHARS) : "Transcribed first page";
      const secondText = mode === "over-cap" ? "" : mode === "large-vision-output" ? firstText : "Transcribed second page";
      const result = await (stage as unknown as {
        reconcileExtractionArtifacts: (...args: unknown[]) => Promise<{ markdown: string }>;
      }).reconcileExtractionArtifacts(ctx.state, ctx.document, { prompt: "<OCR>" }, [
        { pageNumber: 1, text: firstText, model: "vision-test" },
        { pageNumber: 2, text: secondText, model: "vision-test" },
      ], ctx.storage.uri("u1/run-1/vision/doc-1.json"));

      const readLimits = reads.mock.calls.filter(([objectKey]) => objectKey === key).map(([, options]) => options?.maxBytes);
      if (mode === "over-cap") {
        expect(readLimits).toEqual([MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES, SANDBOXED_PDF_MAX_MARKDOWN_BYTES]);
        expect(result.markdown).toContain("Older reading of page two");
      } else {
        expect(readLimits).toEqual(mode === "under-cap" ? [MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES] : []);
        expect(result.markdown).toContain(firstText.trim());
      }
    },
  );

  it("restores saved OCR through the stage when the vision cost cap has been reached", async () => {
    const ctx = setup();
    seedExtraction(ctx, "\fNative page");
    await seedScanFallback(ctx);
    ctx.state.run.pipeline.visionFallback = true;
    ctx.state.run.pipeline.maxCostCents = 2;
    ctx.state.run.spentCents = 2;
    const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);

    await stage.run(ctx.state);
    expect(ctx.state.documentStage(ctx.document.id, "vision-extract")?.stats).toMatchObject({ reason: "cost-cap" });
    expect((await summarySource(ctx))?.text).toContain("Scanned invoice OCR");
    expect((await summarySource(ctx))?.text).toContain("Native page");
  });

  it("keeps saved OCR across retries of an unusable vision result", async () => {
    const ctx = setup();
    seedExtraction(ctx, "\fNative page");
    await seedScanFallback(ctx);
    const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const reconcile = () => (stage as unknown as { reconcileExtractionArtifacts: (...args: unknown[]) => Promise<unknown> })
      .reconcileExtractionArtifacts(ctx.state, ctx.document, { model: "vision-test" },
        [{ pageNumber: 1, text: "---", model: "vision-test" }], ctx.storage.uri("u1/run-1/vision/doc-1.json"));

    await reconcile();
    const first = await summarySource(ctx);
    await reconcile();
    expect((await summarySource(ctx))?.text).toEqual(first?.text);
    expect(first?.text).toContain("Scanned invoice OCR");
  });

  it.each(["changed-bytes", "withholding"] as const)("ignores the saved OCR under %s", async (condition) => {
    const ctx = setup();
    seedExtraction(ctx, "\fNative page");
    const key = await seedScanFallback(ctx);
    if (condition === "changed-bytes") await ctx.storage.putBytes(key, Buffer.from("Other bytes\fOther page"));
    else ctx.state.run.pipeline.piiPolicy = { ...ctx.state.run.pipeline.piiPolicy, enabled: true, action: "block_indexing" };
    const stage = new VisionExtractStage({} as CommandRunner, ctx.storage as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const before = ctx.state.artifactLedger.readDocument(ctx.document.id, "markdown");
    const result = await (stage as unknown as { reconcileExtractionArtifacts: (...args: unknown[]) => Promise<{ changedPages: number[] }> })
      .reconcileExtractionArtifacts(ctx.state, ctx.document, { model: "vision-test" }, [], ctx.storage.uri("u1/run-1/vision/doc-1.json"));

    expect(result.changedPages).toEqual([]);
    expect(ctx.state.artifactLedger.readDocument(ctx.document.id, "markdown")).toBe(before);
  });

  it("vision reconciliation issues its reads together and its writes together, and records the ledger after them", async () => {
    const ctx = setup();
    seedExtraction(ctx);
    ctx.state.artifactLedger.recordDocument(ctx.document.id, "classification", ctx.storage.uri("u1/run-1/classification/doc-1.json"));
    ctx.storage.objects.set("u1/run-1/classification/doc-1.json", Buffer.from(JSON.stringify({ status: "pending" })));
    // Each storage call takes one tick of latency; count how many are in flight at once per kind.
    let reads = 0; let writes = 0; let peakReads = 0; let peakWrites = 0;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const store = ctx.storage;
    const slow = Object.assign(Object.create(store), {
      async getJson(key: string) { reads += 1; peakReads = Math.max(peakReads, reads); await tick(); reads -= 1; return store.getJson(key); },
      async putJson(key: string, value: unknown) {
        writes += 1; peakWrites = Math.max(peakWrites, writes); await tick(); writes -= 1;
        expect(ctx.state.artifactLedger.readDocument(ctx.document.id, "markdown")).not.toContain("markdown-reconciled");
        return store.putJson(key, value);
      },
      async putBytes(key: string, data: Uint8Array) { writes += 1; peakWrites = Math.max(peakWrites, writes); await tick(); writes -= 1; return store.putBytes(key, data); },
    });
    const stage = new VisionExtractStage({} as CommandRunner, slow as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await (stage as unknown as { reconcileExtractionArtifacts: (...args: unknown[]) => Promise<unknown> })
      .reconcileExtractionArtifacts(ctx.state, ctx.document, { model: "vision-test" },
        [{ pageNumber: 1, text: "# Intake\n\nRecovered handwritten intake form", model: "vision-test" }], ctx.storage.uri("u1/run-1/vision/doc-1.json"));
    warn.mockRestore();
    // contract, canonical and classification; then canonical, contract, markdown and reconciliation record (evidence after).
    expect(peakReads).toBe(3);
    expect(peakWrites).toBe(4);
    expect(ctx.state.artifactLedger.readDocument(ctx.document.id, "markdown")).toContain("markdown-reconciled");
  });

  it("vision reconciliation leaves evidence and ledger unchanged, with no write pending, when a new-key write fails", async () => {
    const ctx = setup();
    const { evidenceKey } = seedExtraction(ctx);
    const evidenceBefore = ctx.storage.text(evidenceKey);
    const ledgerBefore = ["markdown", "canonical-document", "extraction-contract", "summary-evidence", "canonical-reconciliation"]
      .map((kind) => ctx.state.artifactLedger.readDocument(ctx.document.id, kind as "markdown"));
    let pending = 0;
    const written: string[] = [];
    const store = ctx.storage;
    const failing = Object.assign(Object.create(store), {
      async putJson(key: string, value: unknown) {
        pending += 1;
        try {
          // The contract write fails at once; its siblings are still running when it does.
          if (key.includes("extraction-reconciled")) throw new Error("storage down");
          await new Promise((resolve) => setTimeout(resolve, 10));
          written.push(key);
          return await store.putJson(key, value);
        } finally {
          pending -= 1;
        }
      },
      async putBytes(key: string, data: Uint8Array) {
        pending += 1;
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          written.push(key);
          return await store.putBytes(key, data);
        } finally {
          pending -= 1;
        }
      },
    });
    const stage = new VisionExtractStage({} as CommandRunner, failing as unknown as ArtifactStore, fromEnv(), {} as PdfRasterCache);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect((stage as unknown as { reconcileExtractionArtifacts: (...args: unknown[]) => Promise<unknown> })
      .reconcileExtractionArtifacts(ctx.state, ctx.document, { model: "vision-test" },
        [{ pageNumber: 1, text: "# Intake\n\nRecovered handwritten intake form", model: "vision-test" }], ctx.storage.uri("u1/run-1/vision/doc-1.json")))
      .rejects.toThrow("storage down");
    warn.mockRestore();
    expect(pending).toBe(0);
    expect(written).toHaveLength(3);
    expect(written).not.toContain(evidenceKey);
    expect(ctx.storage.text(evidenceKey)).toBe(evidenceBefore);
    expect(["markdown", "canonical-document", "extraction-contract", "summary-evidence", "canonical-reconciliation"]
      .map((kind) => ctx.state.artifactLedger.readDocument(ctx.document.id, kind as "markdown"))).toEqual(ledgerBefore);
  });

  it("is a no-op when no evidence was recorded", async () => {
    const ctx = setup();
    expect(await refreshSummaryEvidence({ storage: ctx.storage, ledger: ctx.state.artifactLedger, document: ctx.document,
      text: "anything", sourceUri: "s3://b/x.md" })).toBe("absent");
    expect(ctx.storage.objects.size).toBe(0);
  });

  it("overwrites the evidence in place, or deletes it when there is no text to rebuild from", async () => {
    const ctx = setup();
    const { evidenceKey } = seedExtraction(ctx);
    const args = { storage: ctx.storage, ledger: ctx.state.artifactLedger, document: ctx.document };
    expect(await refreshSummaryEvidence({ ...args, text: "new text", sourceUri: "s3://b/new.md" })).toBe("rebuilt");
    expect(JSON.parse(ctx.storage.text(evidenceKey))).toMatchObject({ text: "new text", sourceUri: "s3://b/new.md" });
    expect(await refreshSummaryEvidence({ ...args, text: null, sourceUri: "s3://b/new.md" })).toBe("deleted");
    expect(ctx.storage.objects.has(evidenceKey)).toBe(false);
  });

  it("a refresh without a key of its own never rewrites the PII scan's copy: it writes the document's own key (R21 HIGH-4)", async () => {
    const ctx = setup();
    seedExtraction(ctx);
    const scanCopy = "u1/run-1/pii/doc-1/0123456789abcdef01234567/summary-evidence.json";
    ctx.storage.objects.set(scanCopy, Buffer.from(JSON.stringify({ text: "[REDACTED:ssn]" })));
    ctx.state.artifactLedger.recordDocument("doc-1", "summary-evidence", ctx.storage.uri(scanCopy));
    expect(await refreshSummaryEvidence({ storage: ctx.storage, ledger: ctx.state.artifactLedger, document: ctx.document,
      text: "Jane 123-45-6789", sourceUri: "s3://b/u1/run-1/markdown-reconciled/doc-1.md" })).toBe("rebuilt");
    expect(ctx.storage.text(scanCopy)).toBe(JSON.stringify({ text: "[REDACTED:ssn]" }));
    expect(ctx.state.artifactLedger.readDocument("doc-1", "summary-evidence")).toBe("s3://b/u1/run-1/summary-evidence/doc-1.json");
    expect(ctx.storage.text("u1/run-1/summary-evidence/doc-1.json")).toContain("123-45-6789");
  });

  it("keeps the page offset index in step with the evidence", async () => {
    const ctx = setup();
    const { evidenceKey } = seedExtraction(ctx);
    const indexKey = "u1/run-1/summary-evidence/doc-1.pages.jsonl";
    const args = { storage: ctx.storage, ledger: ctx.state.artifactLedger, document: ctx.document };
    const text = "né\u{1F600}\fpage two";
    expect(await refreshSummaryEvidence({ ...args, text, sourceUri: "s3://b/m.md", textIsStored: true })).toBe("rebuilt");
    const index = parsePageOffsets(ctx.storage.objects.get(indexKey)!, { documentId: "doc-1", sourceUri: "s3://b/m.md", sourceBytes: Buffer.byteLength(text) });
    expect(index?.lengths).toEqual([Buffer.byteLength("né\u{1F600}"), 8]);
    // Text that is not what the object holds, or has the wrong page count: no index.
    expect(await refreshSummaryEvidence({ ...args, text, sourceUri: "s3://b/m.md" })).toBe("rebuilt");
    expect(ctx.storage.objects.has(indexKey)).toBe(false);
    await refreshSummaryEvidence({ ...args, text, sourceUri: "s3://b/m.md", textIsStored: true });
    await refreshSummaryEvidence({ ...args, text: "one page only", sourceUri: "s3://b/m.md", textIsStored: true });
    expect(ctx.storage.objects.has(indexKey)).toBe(false);
    await refreshSummaryEvidence({ ...args, text, sourceUri: "s3://b/m.md", textIsStored: true });
    expect(ctx.storage.objects.has(indexKey)).toBe(true);
    expect(await refreshSummaryEvidence({ ...args, text: null, sourceUri: "s3://b/m.md" })).toBe("deleted");
    expect(ctx.storage.objects.has(evidenceKey)).toBe(false);
    expect(ctx.storage.objects.has(indexKey)).toBe(false);
  });

  it("does not fail the refresh when the index cannot be written", async () => {
    const ctx = setup();
    seedExtraction(ctx);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = Object.assign(Object.create(ctx.storage), { putBytes: async () => { throw new Error("boom"); } });
    expect(await refreshSummaryEvidence({ storage, ledger: ctx.state.artifactLedger, document: ctx.document,
      text: "a\fb", sourceUri: "s3://b/m.md", textIsStored: true })).toBe("rebuilt");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("rejects evidence outside the configured bucket", async () => {
    const ctx = setup();
    ctx.state.artifactLedger.recordDocument(ctx.document.id, "summary-evidence", "s3://other/evidence.json");
    await expect(refreshSummaryEvidence({ storage: ctx.storage, ledger: ctx.state.artifactLedger, document: ctx.document,
      text: "x", sourceUri: "s3://b/x.md" })).rejects.toThrow("configured bucket");
  });
});
