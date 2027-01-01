import { formatLogError } from "@docslurp/shared/error-details";
import { autoScanPageReaderTableMode } from "../ocr/page-reader-mode.js";
import { discoverMixedRasterRegion, mixedRasterRegionsEnabled } from "../lib/mixed-raster-region.js";
import { discoverTableRegion, imageScanTableRegion, pageHoldsAnyTable, readAutoTextTableReads, scanTableRegion, selectBornDigitalTableRegion, tableRegionReadsAllowed, uncroppableTableRegion } from "../lib/table-region.js";
import { repairExtractedMarkdownArtifacts } from "../lib/markdown-artifact-repair.js";
import { providerCostEvidence } from "../extractors/plugins.js";
import { FIGURE_CHARTS_SCHEMA, FIGURE_CHARTS_SLOT, figureChartsHaveWork, figureChartsObjectName, figureChartsRequest, takeFigureCharts, validateFigureCharts, type TakenFigureCharts } from "../chart-export/figure-charts.js";
import { createHash } from "node:crypto";
import { committedDocumentUris, countDeferredPdfPages, firstPassServesDocument, primeFirstPassResults, readMarkdownSlotBytes } from "../pipeline/first-pass.js";
import { reserveOrientationAttempt } from "../lib/image-orientation.js";
import { EMBEDDED_IMAGE_TARGETS, embeddedImageGraph, resolveEmbeddedImageRequest } from "../extractors/embedded-images.js";
import { anchorImageMarkdownFile } from "../extractors/image-markdown.js";
import { DOPPLER_FURNITURE_SLOT, DOPPLER_PAGE_FACTS_SLOT, DopplerFigureRejection, DopplerFigureStoreError, disposeDopplerFigureSet, dopplerFolderKey, dopplerSourcePointer, DOPPLER_MARKDOWN_SLOT, readDopplerFigureDir, storeDopplerFigures } from "../extractors/doppler-figures.js";
import { figureLedgerHooks, ledgerWriteForFailedFigures, ledgerWriteForMarkdownCommitted, ledgerWriteForNoFigures, ledgerWriteForStoredFigures, queueAssetLedger } from "../db/document-asset-ledger.js";
import {
  SANDBOXED_PDF_MAX_MARKDOWN_BYTES, VM_PDF_EXTRACTOR_ID, firstPassServedFigures, requireSandboxedPdfProvider, sandboxedPdfFigures, sandboxedPdfSalvagedFigures, sandboxedPdfProvider, sandboxedPdfGridSettlement, sandboxedPdfLayoutFacts, sandboxedPdfLayoutFactsSource, sandboxedPdfLayoutWalkerUnknown, sandboxedPdfOcrPages,
} from "../extractors/plugins.js";
import { buildSummaryEvidence } from "./summary-evidence.js";
import { syncPageOffsets } from "./summary-evidence-refresh.js";
import type { CapacityLeaseStore } from "../media/capacity/types.js";
import { extractMedia } from "../media/extract.js";
import type { MediaJournal } from "../media/types.js";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { ladderForbidsVision,
  DOCUMENT_FAILURE_MARKERS,
  defaultDocumentExtractionConfig,
  isProviderCallAllowed,
  resolveVisionRoute,
  splitTextIntoPagesStrict,
  parserPlaybookCatalog,
  documentLadderPolicy,
  effectiveLadder,
  parserPlaybookForQuality,
  qualityAllowsPageReading,
  documentExtractionForQuality,
  deriveDocumentTitle,
  htmlDocumentTitle,
  ocrLedgerPageText,
  ocrPageHasWords,
  scanFillPageNumbers,
  resolvePdfExtractorSetting,
  hostPdfExtractorsUnderSandbox,
  sandboxedPdfConfigured,
  type ExtractionContract,
  type ExtractionArtifactRef, switchDisabled } from "@docslurp/shared";
import { keyFromStorageUri, readJsonFile } from "../tools/storage.js";
import { mayHaveHtmlTables, storeEmbedTableCells, tableCellsInactiveStatus, type StoreEmbedTableCellsStats } from "./embed-table-cells.js";
import { visionMayReadDocumentPages } from "../lib/vision-reads-pages.js";
import { additiveCaption, CAPTION_SOURCE_SCAN_PAGES } from "./caption-policy.js";
import { documentArtifactRoot, runArtifactRoot } from "../lib/artifact-root.js";
import { pushPerfMetric, runWithOcrQueuedPages } from "../lib/perf-context.js";
import { buildExtractionContract } from "../lib/extraction-contract.js";

import type { Config } from "../config.js";
import type { Stage } from "../pipeline/pipeline.js";
import { adaptiveUnstructuredSettingsForStage } from "../pipeline/adaptive-tuning.js";
import {
  checkDedup,
  isCostCapExceeded,
  DocumentStageError,
  type DocumentStageResult,
  emitDocumentPageProgress,
  completeDocumentPages,
  registerHash,
  runDocumentStage,
  runDocuments,
  skipCompletedPages,
} from "../pipeline/checkpoints.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import { remoteImageLane } from "../pipeline/remote-image-lane.js";
import { buildCanonicalDocumentFromMarkdown } from "../lib/canonical-document.js";
import { dopplerImageLimits, figuresEnabled, ladderSkipsOcr, type CanonicalDocument } from "@docslurp/shared";
import { enrichCanonicalDocumentWithPptx, enrichCanonicalDocumentWithXlsx } from "../lib/office-structure.js";
import {
  enrichCanonicalDocumentWithBestParser,
  scoreParserEnrichments,
} from "../lib/parser-canonical.js";
import {
  normalizeExtractedMarkdown,
  sanitizeExtractedMarkdown,
  scoreExtractionPlausibility,
} from "../lib/extracted-markdown.js";
import { evaluateParserPolicy } from "../lib/parser-policy.js";
import {
  SPARSE_PAGE_WORDS,
  collectPageImageEvidence,
  drawnBytesPerPage,
  imageFilePageEvidence,
  totalEmbeddedImageBytes,
  pageAlignedTexts,
  type PageImageEvidence,
  type PageImageEvidenceArtifact,
} from "../lib/page-image-evidence.js";
export { scoreExtractionPlausibility } from "../lib/extracted-markdown.js";
import type { CommandPlan } from "../tools/runner.js";
import { resolveNativePdfEngine } from "../native-pdf/engine.js";
import { buildNativeParserPayload } from "../native-pdf/parser-payload.js";
import { buildNativePdfRegions } from "../native-pdf/regions.js";
import { nativePdfEmphasisEnabled, resolveNativePdfMode } from "../native-pdf/mode.js";
import { runNativePdfShadow } from "../native-pdf/shadow.js";
import { nativePdfEngineState } from "../native-pdf/loader.js";
import { logNativePdfFallback } from "../native-pdf/types.js";
import { isDocumentLevelFailure, RunPolicyError } from "../lib/document-failure.js";
import { ExtractorsFailedError } from "../lib/trusted-document-failure.js";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";
import { SpendCheckUnavailableError } from "../db/spend-check.js";
import { reportExtractionDecision, summarizeNativePdfShadow, type NativePdfStageStats } from "../native-pdf/telemetry.js";
import { documentExtractorRegistry, serializeExtractorOptions, unsupportedSourceReason, type CandidateExecutors, type ExtractedCandidate, type PreparedExtractor } from "../extractors/registry.js";
import { ExtractorAttemptLedger } from "../extractors/attempt-ledger.js";
import { runLocalPdfArtifactGraph } from "../extractors/local-graph-runner.js";
import type { CommandRunner } from "../tools/runner.js";
import { type ArtifactStore } from "../tools/storage.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { repairDocumentTables } from "../pipeline/table-routing-vm.js";
import { buildRoutingPageFacts, pageFactsEnabled, probePdfPageFacts, recordPageFacts, splitFormFeedPages } from "../pipeline/page-facts.js";
import { configuredVisionServedRoute, executeVisionRuntime, visionCall } from "../tools/vision-runtime.js";
import { guardedVisionCall, priceVisionResult } from "../lib/guarded-vision-call.js";
import type { VisionServedRoute } from "../lib/vision-pricing.js";
import { visionGuardFor } from "../lib/vision-attempt-guard.js";
import { allowHostedCall } from "../lib/privacy-guard.js";
import { resolveRunRoutingV2 } from "../lib/vision-routing-v2.js";
import { createHostedOcrReader } from "../ocr/hosted-reader.js";
import { affordableImageFrames, authorizeImageFrames, authorizeImageRead, authorizeOcrRead, refuseUnfundedImageFrames } from "../ocr/image-frames.js";
import type { OcrPageRulings } from "../lib/table-region.js";
import { readAutoPdfScanBatch } from "../ocr/auto-pdf-scan.js";
import { settleShortReads, splitShortReads } from "../ocr/short-reads.js";
import { extractEscalatedPages, inheritExtractEscalatedPages, ladderKeepsImageUnread, recordExtractEscalatedPages } from "../routing/auto-ladder.js";
import { errorCauseCode, findOcrInfrastructureError, noteOcrOutageDegraded, ocrInfrastructureExhausted } from "../ocr/infrastructure-error.js";
import { OCR_FAILED_PAGES_KEY, OcrInfrastructureError, OcrRefusedError, ocrFailedPages, recordOcrFailedPages, resolveOcrMode } from "../ocr/mode.js";
import { ocrDocumentParallelism } from "../ocr/engine.js";
import { ocrDocument } from "../ocr/read-document.js";
import { recordMeasuredPageCount, type PageCountResult } from "../lib/office-page-count.js";
import { processedPdfPages, reconcileProcessedPdfPages } from "../lib/pdf-page-count.js";
import { recordExtractedPageEquivalents } from "../lib/page-equivalents.js";
import { collectPageLayoutFacts } from "../lib/page-layout-evidence.js";
import { routingFactsWithDopplerFacts } from "../lib/page-evidence-doppler.js";
import { dopplerPageFactsJsonl } from "../lib/doppler-page-facts.js";
import { pageEncodingRoute } from "../lib/doppler-encoding-facts.js";
import { dopplerFurnitureJsonl } from "../lib/doppler-furniture.js";
import { sandboxedPdfFurniture } from "../extractors/sandboxed-pdf-furniture.js";
import { furnitureBudgetByPage, furnitureBudgetTotal, mergeSplitFurniture, pageFurnitureSplitEnabled, splitMarkdownPageFurniture } from "../lib/page-furniture-split.js";
import { sandboxedPdfPageFacts } from "../extractors/sandboxed-pdf-page-facts.js";
import { pageLayoutFactsFromDopplerFacts, withEncodingRoutes, withScanLayerFacts, withTableTrust } from "../lib/page-evidence-doppler.js";
import { sandboxedPdfPageFactsMathRead } from "../extractors/sandboxed-pdf-page-facts.js";
import { dopplerPageFactsMode } from "../lib/doppler-page-facts.js";
import { documentCostStats } from "../lib/document-cost-stats.js";
import { DOPPLER_FACTS_EVIDENCE_SOURCE, checkDopplerFactsEvidence, pageFactRowsFromCheckedFacts, pageImageEvidenceFromCheckedFacts } from "../lib/doppler-page-facts-evidence.js";
import { runHasNoPageBillingPin } from "../db/page-base-fee.js";
import { extractionPageRecords, recordPageExtracts, type ScanFillPageRead } from "../pipeline/page-extracts.js";
import { runUsesOcrPageClass } from "../pipeline/ocr-page-class.js";
import { PAGE_RENDITION, pageRenditionKey } from "../lib/page-rendition.js";
import { extractorFailureReason, extractorFallbackFor, recordExtractorFallback } from "../lib/extractor-fallback.js";

interface PageHeatmapEntry {
  pageNumber: number;
  plausibilityScore: number;
  strategy: string;
  charCount: number;
  tokenEstimate: number;
}

type SelfCritiqueCorrection = {
  pageNumber: number;
  accepted: boolean;
  originalPlausibilityScore: number;
  correctedPlausibilityScore: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  costCents: number;
  text: string;
  reason: string;
};

type SelfCritiqueResult = {
  correctedText: string;
  correctedTextUri: string | null;
  critiqueArtifactUri: string;
  reviewedPages: number[];
  acceptedPages: number[];
  corrections: SelfCritiqueCorrection[];
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  costCents: number;
};

export function buildPerPageHeatmap(
  text: string,
  pageCount: number,
  strategy: string,
): PageHeatmapEntry[] {
  // Only page breaks the text itself carries: equal-length slices would score invented pages, and the critique
  // that reads this heatmap would re-read and rewrite them.
  const pageTexts = splitTextIntoPagesStrict(text, pageCount);
  if (pageTexts === null || pageTexts.length === 0) {
    return [];
  }

  return pageTexts.map((pageText, i) => {
    const charCount = pageText.length;
    const words = pageText.trim() ? pageText.trim().split(/\s+/).length : 0;
    const tokenEstimate = words === 0 ? 0 : Math.floor(words * 1.3);
    return {
      pageNumber: i + 1,
      plausibilityScore: scoreExtractionPlausibility(pageText, 1).plausibilityScore,
      strategy,
      charCount,
      tokenEstimate,
    };
  });
}

/** Refuse provider Markdown that is not a regular file or exceeds SANDBOXED_PDF_MAX_MARKDOWN_BYTES, before it is read. */
export async function assertSandboxedPdfMarkdownBounded(outputPath: string): Promise<void> {
  const info = await lstat(outputPath);
  if (!info.isFile()) throw new Error("Sandboxed PDF provider output is not a regular file");
  if (info.size > SANDBOXED_PDF_MAX_MARKDOWN_BYTES) {
    throw new Error(`Sandboxed PDF provider output exceeds ${SANDBOXED_PDF_MAX_MARKDOWN_BYTES} bytes`);
  }
}

/** Scanned PDF pages one OCR job reads; a long scan runs as several jobs. */
export const OCR_PDF_BATCH_PAGES = 32;

function splitOcrFillPages(text: string, pageCount: number): string[] | null {
  // A fully scanned PDF can come back with no page breaks when the extractor found no words at all.
  return splitFormFeedPages(text, pageCount)
    ?? (pageCount === 1 ? [text] : !ocrPageHasWords(text) ? Array<string>(pageCount).fill("") : null);
}

/**
 * OCR read stats for a document: every page OCR read (the winner's, reported or inferred, plus the scan-fill engine's),
 * where the reads came from, how many pages scan-fill read, and how many pages' OCR failed.
 */
export function ocrReadStats(
  winnerPages: readonly number[],
  winnerSource: "extractor-reported" | "inferred",
  scanFilledPages: readonly number[],
  failedPages: number,
): { ocrReadPages: number; ocrReadSource: string; scanFilledPages: number; ocrFailedPages: number } {
  const scanFilled = new Set(scanFilledPages);
  const winnerOnly = winnerPages.filter((page) => !scanFilled.has(page));
  const sources = [
    ...(winnerSource === "extractor-reported" || winnerOnly.length ? [winnerSource] : []),
    ...(scanFilled.size ? ["scan-fill"] : []),
  ];
  return {
    ocrReadPages: new Set([...winnerPages, ...scanFilledPages]).size,
    ocrReadSource: sources.length ? sources.join("+") : "none",
    scanFilledPages: scanFilled.size,
    ocrFailedPages: failedPages,
  };
}

/** Scan-fill stops after this many OCR batches in a row failed deterministically; the remaining pages fail unread. */
export const OCR_MAX_CONSECUTIVE_FAILED_BATCHES = 3;
/** Bound on the OCR ledger's own `pdftotext` probe (the text layer is light work; a slow one is a hostile file). */
export const OCR_LEDGER_PROBE_TIMEOUT_MS = 20_000;

export { ocrLedgerPageText, ocrPageHasWords, scanFillPageNumbers } from "@docslurp/shared";

/**
 * Whether the winning candidate ran OCR, so empty-native pages holding words could only be OCR reads. Only these
 * candidates OCR without reporting pages: Dolphin (a page-reading model). Text-layer extractors (native-pdf,
 * poppler-text, pandoc, pptx, xlsx, json) never OCR, and none of them links an OCR engine. The OCR engine reports and
 * charges its own pages.
 */
export function candidateRanUnreportedOcr(candidate: Pick<ExtractedCandidate, "label">): boolean {
  return candidate.label === "dolphin";
}

export function assertSupportedDocumentTarget(target: string): void {
  if (target !== "document/markdown") {
    throw new Error(`unsupported document extraction target ${target}; supported target: document/markdown`);
  }
}

/** What candidate executors know about the document: graph-local and the OCR extractor read it. */
interface CandidateContext {
  sourceHash: string;
  pageCount: number;
  documentId: string;
  ocrLanguage?: string;
  /** The run, for the OCR extractor's ledger and escalation reads. */
  state?: import("../pipeline/pipeline.js").WorkflowState;
  mimeType?: string | null;
}

/** Run ledger slot holding a content hash's measured page count, so a deduplicated copy bills the same pages. */
const MEASURED_PAGES_KEY = "measured-pages";

function measuredPagesOf(value: string | undefined): PageCountResult | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PageCountResult>;
    return Number.isSafeInteger(parsed.pages) && parsed.pages! >= 0 && (parsed.method === "slides" || parsed.method === "sheet-rows" || parsed.method === "text-rule" || parsed.method === "empty")
      ? { pages: parsed.pages!, method: parsed.method }
      : null;
  } catch {
    return null;
  }
}

/** PDF extractors whose Markdown is Doppler's (local doppler-md, the sandboxed vm-pdf): their tables get repairMarkdownTables (repairDocumentTables). */
const DOPPLER_PDF_EXTRACTORS = new Set(["doppler-md", VM_PDF_EXTRACTOR_ID]);

export class ExtractMarkdownStage implements Stage {
  readonly name = "extract-markdown";
  private readonly rasters: PdfRasterCache;

  constructor(
    private readonly runner: CommandRunner,
    private readonly storage: ArtifactStore,
    private readonly cfg: Config,
    private readonly sources = new PdfSourceCache(storage),
    private readonly mediaJournal?: MediaJournal,
    private readonly capacityStore?: CapacityLeaseStore,
  ) {
    this.rasters = new PdfRasterCache(runner, storage, sources);
  }

  async run(
    state: import("../pipeline/pipeline.js").WorkflowState,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!state.run.pipeline.markdownExtraction) {
      return;
    }
    if (state.firstPassRun) {
      // Fail closed (council #340 H2): a PDF whose count format-detect left to the first pass and that nothing counted
      // since (a lost batch, an unplanned file) is measured and authorized here, before anything bills its pages.
      await countDeferredPdfPages({
        state, storage: this.storage, runner: this.runner, signal,
        documents: healthyDocuments(state).filter((document) => document.pageCountSource === "assumed"),
        reason: () => "extract-markdown",
      });
    }
    // A first-pass document extracted again the ordinary way is served from its persisted batch result (no second VM).
    const release = await primeFirstPassResults(state, this.storage, signal);
    try {
      await this.extractDocuments(state, signal);
    } finally {
      await release();
    }
  }

  private async extractDocuments(
    state: import("../pipeline/pipeline.js").WorkflowState,
    signal?: AbortSignal,
  ): Promise<void> {

    // Single images wait on remote compute, not on this worker: they may run on slots of their own.
    const imageLane = remoteImageLane(state, signal);
    await runDocuments(
      healthyDocuments(state),
      state.docConcurrency,
      async (document) => {
        const manifestKey = `${runArtifactRoot(state.run, document.userId)}/markdown/${document.id}.json`;
        const artifactSlot = `${document.id}:markdown`;
        // The Auto ladder (pipeline.ladder): a document none of whose pages may go above fast reads exactly as Fast; one
        // whose above-fast share is smaller than the document runs text-layer extractors only, and the OCR engine reads
        // at most its budget of scanned pages (ocrScannedPdfPages), so no extractor reads pages past the cap.
        const ladderPolicy = documentLadderPolicy(state.run.pipeline, document.pageCount);
        const pageQuality = ladderPolicy.quality;
        const ladderBinding = pageQuality === "auto" && ladderPolicy.aboveFastBinding;
        // Smartest uses the vision model to transcribe scans when vision may read this document.
        // Additive caption variants keep OCR as the transcript source and use vision for captions.
        const smartestVision = pageQuality === "auto" && ladderSkipsOcr(state.run.pipeline) && visionMayReadDocumentPages(state, document, true);
        const additiveCaptions = smartestVision && Boolean(additiveCaption(state));
        const skipOcr = smartestVision && (!additiveCaptions || resolveOcrMode() === "off");
        const playbook =
          (state.artifactLedger.readDocument(document.id, "parser-playbook") as
            | keyof typeof parserPlaybookCatalog
            | undefined) ??
          parserPlaybookForQuality(pageQuality);
        // Fast runs only text-layer extractors with OCR off, whatever the request or project asked for.
        const { config: extractionConfig, removed: fastRemoved } = documentExtractionForQuality(
          { ...defaultDocumentExtractionConfig, ...(state.run.pipeline.documentExtraction ?? {}) },
          ladderBinding || smartestVision ? "fast" : pageQuality,
        );
        if (fastRemoved.length > 0) {
          console.warn(
            `[extract-markdown] ${ladderBinding ? "ladder share cap" : "quality fast"} removed page-reading extraction settings run=${state.run.id} ` +
              `document=${document.id} removed=${fastRemoved.join(",")}`,
          );
        }
        assertSupportedDocumentTarget(extractionConfig.target);
        // Only the OCR engine reads the OCR language (ocr/read-document.ts); document extractors never OCR.
        const extractorOptions = extractionConfig.options;
        const hasTablePages =
          state.artifactLedger.readDocument(document.id, "hasTablePages") === "true";
        // The sniffed format (format-detect) alone says whether the bytes are a PDF; a file name or declared type never does.
        const format = state.artifactLedger.readDocument(document.id, "normalizedFormat") ?? "unknown";
        if (format === "audio" || format === "video") {
          await extractMedia({ state, document, runner: this.runner, storage: this.storage, journal: this.mediaJournal, capacityStore: this.capacityStore, signal });
          return;
        }
        const isPdf = format === "pdf";
        const requestedImages = resolveEmbeddedImageRequest(extractionConfig, format, this.tryResolveExtractorOrder(format, extractionConfig.order));

        console.log(
          `[extract-debug] stage=${this.name} document=${document.id} ` +
            `playbook=${playbook} isPdf=${isPdf} hasTablePages=${hasTablePages} ` +
            `extractorOrder=${this.describeExtractorOrder(format, extractionConfig.order)}`,
        );

        const attemptLedger = new ExtractorAttemptLedger();
        // native-pdf as an extraction candidate, kept across the stage's retry attempts.
        let nativeExtraction: NativePdfStageStats["extraction"] = { status: "not-planned", code: null, reason: null };
        let lastUsableResult: DocumentStageResult | null = null;

        // A PDF routed to the sandboxed provider is never parsed on this host for evidence: page facts, page-image
        // evidence and the OCR ledger's text-layer probe are skipped (stage stats say so).
        const sandboxReason = isPdf ? this.pdfSandboxReason(format, extractionConfig.order) : null;
        const sandboxedPdfRoute = sandboxReason !== null;
        // Under a sandboxed deployment no project setting may name a host PDF parser (pages, enrich, voting too).
        const hostPdf = isPdf ? hostPdfExtractorsUnderSandbox(extractionConfig) : [];
        // Page facts for the ingest report run beside extraction (poppler, no pixels) and never fail it.
        const pageFacts = this.recordSourcePageFacts(state, document, format, signal, sandboxedPdfRoute, sandboxReason);
        try {
          await runDocumentStage(
            state,
            document,
            this.name,
            artifactSlot,
            "markdown extraction ready",
            async (retryStrategy) => this.withImagesLevel(state, document, async () => {
              // Fails this document, never the run, and before anything reads the source.
              if (hostPdf.length > 0) {
                throw new Error(`extractor ${hostPdf.map((entry) => `${entry.id} (${entry.path.join(".")})`).join(", ")} refused for pdf: this deployment runs PDFs only in ${VM_PDF_EXTRACTOR_ID}`);
              }
              const extractionStartedAt = Date.now();
              const pageCount = Math.max(1, document.pageCount);

              await emitDocumentPageProgress(
                state,
                document,
                this.name,
                1,
                pageCount,
                "processing",
              );

              const allPages = Array.from({ length: pageCount }, (_, i) => i + 1);

              const completedPages = state.store
                ? await state.store.getCompletedPages(
                    state.run.id,
                    document.id,
                    this.name,
                  )
                : new Set<number>();

              const remaining = skipCompletedPages(completedPages, allPages);
              console.log(
                `[extract-debug] document=${document.id} retryStrategy=${retryStrategy ?? "default"} ` +
                  `pages=${pageCount} completed=${completedPages.size} remaining=${remaining.length}`,
              );

              const cachedSource = await this.sources.acquire(document);
              const tempFile = cachedSource.path;

              // Track partial artifacts so we can fall through with usable assets on failure
              let partialArtifactUri = "";
              let partialStats: Record<string, unknown> = {};
              // Private source copies of concurrent candidates (isolateConcurrentCandidates).
              const candidateDirs: string[] = [];

              try {
                const contentHash = cachedSource.sha256;
                const existingUri = checkDedup(state, contentHash, artifactSlot, document.id);
                if (existingUri) {
                  const inheritedFailures = state.artifactLedger.read(`${OCR_FAILED_PAGES_KEY}:${contentHash}`);
                  if (inheritedFailures) state.artifactLedger.recordDocument(document.id, OCR_FAILED_PAGES_KEY, inheritedFailures);
                  if (additiveCaptions) {
                    const sourceScans = state.artifactLedger.read(`${CAPTION_SOURCE_SCAN_PAGES}:${contentHash}`);
                    if (sourceScans) state.artifactLedger.recordDocument(document.id, CAPTION_SOURCE_SCAN_PAGES, sourceScans);
                  }
                  inheritExtractEscalatedPages(state.artifactLedger, document.id, contentHash);
                  // A copy of a measured Office, EPUB or spreadsheet file bills its original's count, never intake's one page.
                  const inheritedPages = measuredPagesOf(state.artifactLedger.read(`${MEASURED_PAGES_KEY}:${contentHash}`));
                  if (inheritedPages) await recordMeasuredPageCount(state, document, format, inheritedPages);
                  console.log(
                    `[extract-debug] document=${document.id} deduplicated=true existingUri=${existingUri}`,
                  );
                  reportExtractionDecision({
                    documentId: document.id,
                    format,
                    extractor: "dedup",
                    strategy: "deduplicated",
                    extractorOrder: this.tryResolveExtractorOrder(format, extractionConfig.order),
                    attempted: [],
                    unavailable: [],
                    nativePdf: null,
                  });
                  return {
                    artifactUri: existingUri,
                    stats: { deduplicated: true, extractor: "dedup" },
                  };
                }

                // Fast never OCRs: an image file keeps its page image (render-images) and has no extracted text.
                // The same image test billing and render-images use (MIME image/*), so an image MIME the format map
                // does not know is kept unread too instead of reaching an OCR-capable extractor.
                // Under an above-fast share the OCR engine (which reads every frame) does not read a multi-frame image or one
                // whose frames the share does not cover (ladderKeepsImageUnread): kept unread, as Fast keeps it.
                const ladderKeepsImage = ladderKeepsImageUnread(ladderPolicy, { filename: document.filename, mimeType: document.mimeType, sniffedMimeType: document.fileFacts?.sniffedMimeType ?? null });
                const isImageSource = format === "image" || (document.mimeType ?? "").startsWith("image/");
                const keepImageUnread = isImageSource && (!qualityAllowsPageReading(pageQuality) || ladderKeepsImage);
                // A vision-only image starts with empty Markdown for the vision stage.
                const imageToVision = isImageSource && !keepImageUnread && skipOcr;
                // An Office file no reader here can open fails now, loudly and for good, never through a weaker reader.
                const unsupported = keepImageUnread || imageToVision ? null : await unsupportedSourceReason(tempFile, {
                  format, mimeType: document.fileFacts?.sniffedMimeType ?? document.mimeType, filename: document.filename,
                });
                if (unsupported) {
                  console.error(`[extract-markdown] unsupported-format document=${document.id} format=${format} reason=${JSON.stringify(unsupported)}`);
                  throw new Error(unsupported);
                }
                let plannedExtractors = keepImageUnread || imageToVision ? null : await this.planExtractors({
                  mimeType: document.fileFacts?.sniffedMimeType ?? null,
                  pageCount: document.pageCount,
                  tempFile,
                  multiStrategyVoting: extractionConfig.voting.enabled,
                  secondaryId: extractionConfig.voting.secondary,
                  order: extractionConfig.order,
                  format,
                  options: extractorOptions,
                  attemptLedger,
                });
                // Why an image continues without extracted text (reported in the manifest and stats).
                let textlessFallback: string | null = null;
                if (keepImageUnread) {
                  textlessFallback = ladderKeepsImage ? "ladder share cap keeps images unread" : "quality fast keeps images unread";
                  plannedExtractors = {
                    primary: this.textlessImageExtractor(state, document, textlessFallback, true),
                    secondary: null,
                    tableAware: false,
                  };
                } else if (imageToVision) {
                  textlessFallback = "smartest reads images with vision";
                  plannedExtractors = {
                    primary: this.textlessImageExtractor(state, document, textlessFallback, false),
                    secondary: null,
                    tableAware: false,
                  };
                } else if (!plannedExtractors) {
                  if (lastUsableResult) return lastUsableResult;
                  const cause = `no untried extractor remains for ${format}: ${JSON.stringify(attemptLedger.snapshot())}`;
                  // An image with OCR off (or every OCR attempt spent) fails: hosted vision is never a stand-in for OCR
                  // (only DOCSLURP_OCR_MODE=hosted makes it the reader).
                  if (format === "image") console.error(`[ocr] image-unread document=${document.id} mode=${resolveOcrMode()} cause=${cause}`);
                  throw new Error(cause);
                }
                const tableAware = plannedExtractors.tableAware;
                console.log(
                  `[extract-debug] document=${document.id} primary=${plannedExtractors.primary.label} ` +
                    `secondary=${plannedExtractors.secondary?.label ?? "none"} tableAware=${tableAware}`,
                );

                const candidateAKey = `${runArtifactRoot(state.run, document.userId)}/markdown/${document.id}.${plannedExtractors.primary.label}.md`;
                const candidateBKey = plannedExtractors.secondary
                  ? `${runArtifactRoot(state.run, document.userId)}/markdown/${document.id}.${plannedExtractors.secondary.label}.md`
                  : null;

                attemptLedger.reserve(plannedExtractors.primary.label);
                if (plannedExtractors.secondary) attemptLedger.reserve(plannedExtractors.secondary.label);
                const isolated = await this.isolateConcurrentCandidates({
                  mimeType: document.fileFacts?.sniffedMimeType ?? null,
                  pageCount: document.pageCount,
                  primary: plannedExtractors.primary,
                  secondary: plannedExtractors.secondary,
                  sourcePath: tempFile,
                  format,
                  options: extractorOptions,
                  dirs: candidateDirs,
                });
                // Removed headers and footers are never asked for under a PII policy: the withheld pages' text would come back.
                if (state.run.pipeline.piiPolicy?.enabled) {
                  for (const prepared of [isolated.primary.extractor, isolated.secondary?.extractor]) {
                    if (prepared?.plan.sandboxedPdf) delete prepared.plan.sandboxedPdf.furniture;
                  }
                }
                if (requestedImages) {
                  for (const prepared of [isolated.primary.extractor, isolated.secondary?.extractor]) {
                    if (prepared && !prepared.plan.sandboxedPdf) throw new Error("Embedded image extraction refuses a non-VM candidate");
                    if (prepared?.plan.sandboxedPdf) prepared.plan.sandboxedPdf.embeddedImages = { minWidth: requestedImages.minWidth, minHeight: requestedImages.minHeight };
                  }
                }
                // Doppler figures (DOCSLURP_DOPPLER_IMAGE_EXTRACT): from the same VM job, into an empty host folder per candidate.
                // A first-pass document's figures come from its batch and are stored by the first pass itself.
                if (isPdf && figuresEnabled(state.run.pipeline as { figures?: boolean | null }, process.env) && sandboxedPdfProvider()?.figures && !firstPassServesDocument(state.run.id, document.id)) {
                  // One winning candidate per run: figures are stored early only when a single VM candidate can produce
                  // them; with two, the winner's are stored once it is known, so a loser never writes rows or objects.
                  const vmCandidates = [isolated.primary.extractor, isolated.secondary?.extractor].filter((prepared) => !!prepared?.plan.sandboxedPdf).length;
                  let early = vmCandidates === 1;
                  for (const prepared of [isolated.primary.extractor, isolated.secondary?.extractor]) {
                    if (!prepared?.plan.sandboxedPdf) continue;
                    const dir = await mkdtemp(path.join(path.dirname(prepared.plan.sandboxedPdf.output), ".doppler-figures-"));
                    candidateDirs.push(dir);
                    // Charts from the figure SVGs in the same VM (protocol 15), only when the run's chart tier asks for them.
                    const charts = figureChartsRequest(state.run.pipeline, sandboxedPdfProvider());
                    prepared.plan.sandboxedPdf.figures = { dir, limits: dopplerImageLimits(document.pageCount), ...(charts ? { charts } : {}) };
                    // The first VM candidate's figures are stored the moment its job returns (owner rule: kept whatever
                    // later fails: the Markdown, a later stage, the run); the winner path reuses that result.
                    if (early) this.earlyFigureContext.set(prepared.plan.sandboxedPdf, { document, state, signal });
                    early = false;
                  }
                }
                const [resultA, resultB] = await this.collectCandidateResults({
                  primary: isolated.primary.extractor,
                  primaryKey: candidateAKey,
                  secondary: isolated.secondary?.extractor ?? null,
                  secondaryKey: candidateBKey,
                  primarySource: isolated.primary.source,
                  secondarySource: isolated.secondary?.source ?? tempFile,
                  graphContext: { sourceHash: contentHash, pageCount, documentId: document.id, ocrLanguage: state.run.pipeline.documentExtraction?.ocr?.language, state, mimeType: document.mimeType },
                  signal,
                });
                // A candidate whose command could not be torn down ends the stage: never let the
                // other candidate (possibly the in-process engine) take over as a fallback.
                for (const result of [resultA, resultB]) {
                  if (result?.status === "rejected") rethrowIfTeardown(result.reason);
                  // A charge check that could not decide is retried, and a run-policy stop (cost cap, unfunded run) ends the stage:
                  // neither is a reason to try another extractor or fail the document.
                  if (result?.status === "rejected" && (result.reason instanceof SpendCheckUnavailableError || result.reason instanceof RunPolicyError)) throw result.reason;
                }
                // Neither may a candidate whose OCR boundary could not run: the activity retries instead of another
                // extractor (or a failed document) standing in for an OCR read that was never tried.
                for (const result of [resultA, resultB]) {
                  if (result?.status === "rejected" && findOcrInfrastructureError(result.reason)) throw findOcrInfrastructureError(result.reason);
                }

                // Every candidate that failed is a fallback the ingest report shows when another extractor serves the file.
                for (const [planned, result] of [
                  [plannedExtractors.primary, resultA],
                  [plannedExtractors.secondary, resultB],
                ] as const) {
                  if (planned && result?.status === "rejected") {
                    recordExtractorFallback(state.artifactLedger, document.id, planned.label, extractorFailureReason(result.reason));
                  }
                }
                for (const [planned, result] of [
                  [plannedExtractors.primary, resultA],
                  [plannedExtractors.secondary, resultB],
                ] as const) {
                  if (planned?.label !== "native-pdf" || !result) continue;
                  if (result.status === "fulfilled") {
                    nativeExtraction = { status: "lost-vote", code: null, reason: null };
                  } else {
                    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
                    const code = (result.reason as { code?: unknown } | null)?.code;
                    nativeExtraction = { status: "failed", code: typeof code === "string" ? code : null, reason: reason.slice(0, 4000) };
                  }
                }
                let candidateA =
                  resultA.status === "fulfilled" ? resultA.value : null;
                const candidateB =
                  resultB.status === "fulfilled" ? resultB.value : null;

                console.log(
                  `[extract-debug] document=${document.id} ` +
                    `primary=${plannedExtractors.primary.label} status=${resultA.status} ` +
                    `secondary=${plannedExtractors.secondary?.label ?? "none"} status=${resultB?.status ?? "n/a"}`,
                );

                if (
                  candidateA === null &&
                  (plannedExtractors.secondary ? candidateB === null : true)
                ) {
                  // Activity cancellation or worker shutdown aborted the extractors: that is an
                  // interruption, not "no extractor produced output". An extractor's own timeout
                  // aborts only its derived signal, so it still falls through to the next extractor.
                  if (signal?.aborted) throw interruptionCause(signal, resultA, resultB);
                  const errA =
                    resultA.status === "rejected"
                      ? resultA.reason
                      : "unavailable";
                  const secondaryLabel =
                    plannedExtractors.secondary?.label ?? "secondary";
                  const errB = plannedExtractors.secondary
                    ? resultB.status === "rejected"
                      ? resultB.reason
                      : "unavailable"
                    : "skipped";
                  const failure = `${plannedExtractors.primary.label}=${errA}, ${secondaryLabel}=${errB}`;
                  // A failed OCR read fails the image: no other reader stands in for it. The sole reader's own error
                  // goes along (never as `cause`, which retry classification walks), so the stored failure code can say
                  // why: an OCR input refusal is the source's.
                  throw new ExtractorsFailedError(`no extractor produced output: ${failure}`,
                    !plannedExtractors.secondary && errA instanceof Error ? errA : undefined);
                }

                try {
                  const availableCandidates = [candidateA, candidateB].filter(
                    (candidate): candidate is ExtractedCandidate => candidate !== null,
                  );
                  const candidateMarkdown = await Promise.all(
                    availableCandidates.map(async (candidate) => ({
                      candidate,
                      markdown: await this.sanitizeCandidateArtifact(candidate),
                    })),
                  );
                  const policyDecision = evaluateParserPolicy({
                    primaryExtractor: plannedExtractors.primary.label,
                    candidates: candidateMarkdown.map(({ candidate, markdown }) => ({
                      extractor: candidate.label,
                      markdown,
                      latencyMs: 0,
                      eligibleForSelection: true,
                    })),
                  });
                  const winningCandidate = availableCandidates.find(
                    (candidate) =>
                      candidate.label === policyDecision.selectedExtractor,
                  )!;
                  let strategy = `${winningCandidate.label}-${
                    availableCandidates.length === 1 && plannedExtractors.secondary
                      ? "only"
                      : policyDecision.strategy
                  }`;
                  const similarity = policyDecision.similarity;
                  const needsVision = policyDecision.needsEscalation || textlessFallback !== null;

                  // Winning text is our first usable partial artifact
                  partialArtifactUri = winningCandidate.textUri;
                  partialStats = {
                    strategy,
                    similarity,
                    needsVision,
                    primary: plannedExtractors.primary.label,
                    secondary: plannedExtractors.secondary?.label ?? null,
                    winningExtractor: winningCandidate.label,
                  };
                  console.log(
                    `[extract-debug] document=${document.id} strategy=${strategy} ` +
                      `similarity=${similarity.toFixed(3)} needsVision=${needsVision} ` +
                      `winner=${winningCandidate.label} partialArtifact=${partialArtifactUri}`,
                  );

                  let winningText = policyDecision.selectedMarkdown;
                  // The page tree's count (format-detect) against the pages extraction processed: bill and authorize the larger.
                  const pdfPageCheck = isPdf ? await reconcileProcessedPdfPages(state, document, processedPdfPages(winningText, winningCandidate.label)) : null;
                  // What each extracted page holds, by its characters: a page carrying many pages of text (tiny, invisible or
                  // off-page text included, which is indexed like any other) bills as that many (lib/page-equivalents.ts).
                  // No area here: a page's area bills only from the pixels a reader renders (pdf-asset-cache.ts), never
                  // from the page box, so a page no reader renders (Text, text-layer pages) bills no area.
                  const pageEquivalents = await recordExtractedPageEquivalents(state, document, format, winningText,
                    { extractor: winningCandidate.label });
                  // Office, EPUB and spreadsheet files arrive counted as one page. Count what the extractor read, from its own
                  // output (no other parser runs and the source is not read again), and record it as documents.billing_pages
                  // before features and the completion charge read it (page-base-fee.ts). The page basis (page_count) stays what
                  // the text splits into: these formats' text has no page breaks.
                  const measuredPages = await recordMeasuredPageCount(state, document, format, {
                    extractor: winningCandidate.label,
                    markdown: policyDecision.selectedMarkdown,
                  });
                  if (measuredPages.pages !== null && measuredPages.method !== null) {
                    state.artifactLedger.record(`${MEASURED_PAGES_KEY}:${contentHash}`, JSON.stringify({ pages: measuredPages.pages, method: measuredPages.method }));
                  }
                  // Scanned pages (no words in the winner's text) are read by the OCR engine in its boundary; the
                  // text-layer extractors never OCR. The engine charges each page it reads.
                  const sourceLexical = new Map((splitTextIntoPagesStrict(winningText, document.pageCount) ?? [])
                    .map((text, index) => [index + 1, winningCandidate.ocrPages?.includes(index + 1) ? null : ocrPageHasWords(text)] as const));
                  const ocrFillPages = isPdf && qualityAllowsPageReading(pageQuality) && (!skipOcr || additiveCaptions)
                    ? splitOcrFillPages(winningText, Math.max(1, Math.trunc(document.pageCount) || 1)) : null;
                  if (isPdf && additiveCaptions) {
                    // Keep the source routing facts even after OCR fills these slots with words.
                    const sourceScans = JSON.stringify([...new Set([
                      ...(scanFillPageNumbers(ocrFillPages) ?? []), ...(winningCandidate.ocrPages ?? []),
                    ])].sort((a, b) => a - b));
                    state.artifactLedger.recordDocument(document.id, CAPTION_SOURCE_SCAN_PAGES, sourceScans);
                    state.artifactLedger.record(`${CAPTION_SOURCE_SCAN_PAGES}:${contentHash}`, sourceScans);
                  }
                  const scanFill = isPdf && qualityAllowsPageReading(pageQuality) && !skipOcr
                    ? await this.ocrScannedPdfPages(state, document, { sourcePath: tempFile, split: ocrFillPages, textKey: winningCandidate.textKey, ocrLanguage: extractionConfig.ocr.language, contentHash,
                      ...(winningCandidate.pageFacts ? { pageFacts: winningCandidate.pageFacts } : {}),
                      ...(additiveCaptions && winningCandidate.ocrPages?.length ? { alreadyRead: new Set(winningCandidate.ocrPages) } : {}),
                      ...(ladderPolicy.ladder.active ? { ladderBudget: ladderPolicy.aboveFastBudget } : {}) }, signal)
                    : null;
                  // The one text this stage stored byte for byte (UTF-8 of this string): the page offset index describes stored
                  // bytes, so it is written only when the final text is still this string at this URI.
                  let exactlyStored: { uri: string; text: string } | null = null;
                  if (scanFill) {
                    winningText = scanFill.text;
                    exactlyStored = { uri: scanFill.textUri, text: scanFill.text };
                    strategy = `${strategy}+ocr`;
                    partialArtifactUri = scanFill.textUri;
                  }
                  let plausibilityScore = scoreExtractionPlausibility(
                    winningText,
                    document.pageCount,
                  ).plausibilityScore;
                  // Critique is opt-in: defer its input heatmap until its guards pass. Reuse it
                  // for publication only if neither critique nor normalization changes the text.
                  let heatmapPages: PageHeatmapEntry[] | undefined;
                  const getHeatmap = () => heatmapPages ??= buildPerPageHeatmap(
                    winningText, document.pageCount, strategy,
                  );
                  const heatmapKey = `${runArtifactRoot(state.run, document.userId)}/heatmap/${document.id}.json`;
                  const critique = await this.runSelfCritique({
                    state,
                    document,
                    sourceTempFile: tempFile,
                    strategy,
                    winningText,
                    winningTextUri: scanFill?.textUri ?? winningCandidate.textUri,
                    heatmapPages: getHeatmap,
                    signal,
                  });
                  if (critique && critique.acceptedPages.length > 0) {
                    winningText = critique.correctedText;
                    if (critique.correctedTextUri) exactlyStored = { uri: critique.correctedTextUri, text: critique.correctedText };
                    strategy = `${strategy}+critique`;
                    plausibilityScore = scoreExtractionPlausibility(
                      winningText,
                      document.pageCount,
                    ).plausibilityScore;
                    heatmapPages = undefined;
                    partialArtifactUri = critique.correctedTextUri ?? partialArtifactUri;
                    console.log(
                      `[extract-debug] document=${document.id} critiqueAccepted=${critique.acceptedPages.length} ` +
                        `reviewed=${critique.reviewedPages.length} correctedUri=${critique.correctedTextUri ?? "none"}`,
                    );
                  }
                  // Repair mechanical prose artifacts (split same-level headings, singleton mid-sentence bullets, long decorative rules).
                  if (isPdf) {
                    const repaired = repairExtractedMarkdownArtifacts(winningText);
                    if (repaired !== winningText) {
                      winningText = repaired;
                      exactlyStored = null;
                      heatmapPages = undefined;
                    }
                  }
                  // Page furniture (printed page numbers, running headers and footers, publisher lines) out of the body
                  // Markdown and into the document's furniture file beside it (lib/page-furniture-split.ts), so it does not
                  // repeat in every page, chunk and search hit while structured extraction, citations and the inspector
                  // still have it. Opt-in (DOCSLURP_PAGE_FURNITURE_SPLIT=on). Every reader's text, OCR included; Doppler's own
                  // removals are kept first. The file is written before the body changes: if it cannot be stored, would
                  // exceed its line or byte caps, or the body cannot be written, the body keeps its furniture. Under a PII
                  // policy nothing moves, since pii-detect scans the body and never the furniture file.
                  // The text the reader stages produced, before any furniture moved: the first pass's scan OCR recovery
                  // keys on it, not on the published body.
                  const preFurnitureUri = critique?.correctedTextUri ?? scanFill?.textUri ?? winningCandidate.textUri;
                  let furnitureSplit: { textUri: string; furniture: import("../lib/doppler-furniture.js").DopplerFurnitureDocument; stored: { uri: string } } | null = null;
                  if (isPdf && !state.run.pipeline.piiPolicy?.enabled && pageFurnitureSplitEnabled()) {
                    const base = winningCandidate.furniture;
                    const split = splitMarkdownPageFurniture(winningText, document.pageCount, {
                      ...(!base?.marginsTruncated && base?.margins ? { margins: base.margins } : {}),
                      maxLinesPerPage: furnitureBudgetByPage(base), maxLines: furnitureBudgetTotal(base),
                    });
                    const furniture = split ? mergeSplitFurniture(base, split.lines, document.pageCount) : null;
                    if (split && !furniture) {
                      console.log(`[extract-debug] document=${document.id} pageFurniture declined=over-budget lines=${split.lines.length}`);
                    }
                    const stored = split && furniture ? await this.storeDopplerFurnitureFile(document, state.run.id, furniture) : null;
                    if (split && furniture && stored) {
                      const textKey = `${runArtifactRoot(state.run, document.userId)}/markdown/${document.id}.body.md`;
                      try {
                        await this.storage.streamText(textKey, split.markdown, "text/markdown; charset=utf-8");
                        furnitureSplit = { textUri: this.storage.uri(textKey), furniture, stored };
                      } catch (error) {
                        rethrowIfTeardown(error);
                        console.warn(`[extract-markdown] furniture body not stored document=${document.id}: ${formatLogError(error)}`);
                        // The body keeps its furniture: put the furniture file back to what the reader alone returned.
                        await this.storeDopplerFurnitureFile(document, state.run.id, base ?? { lines: [], truncated: false, linesDropped: 0, complete: true });
                      }
                    }
                    if (split && furnitureSplit) {
                      winningText = split.markdown;
                      exactlyStored = { uri: furnitureSplit.textUri, text: split.markdown };
                      strategy = `${strategy}+furniture`;
                      plausibilityScore = scoreExtractionPlausibility(winningText, document.pageCount).plausibilityScore;
                      heatmapPages = undefined;
                      partialArtifactUri = furnitureSplit.textUri;
                      const kinds: Record<string, number> = {};
                      const pagesMoved = new Set<number>();
                      for (const line of split.lines) { kinds[line.kind] = (kinds[line.kind] ?? 0) + 1; pagesMoved.add(line.page); }
                      console.log(`[extract-debug] document=${document.id} pageFurniture moved=${split.lines.length} ` +
                        `pages=${pagesMoved.size} kinds=${JSON.stringify(kinds)}`);
                    }
                  }
                  const normalizedWinningText = normalizeExtractedMarkdown({
                    markdown: winningText,
                    preserveTables: state.run.pipeline.preserveTables,
                  });
                  if (normalizedWinningText !== winningText) {
                    winningText = normalizedWinningText;
                    strategy = `${strategy}+normalized`;
                    plausibilityScore = scoreExtractionPlausibility(
                      winningText,
                      document.pageCount,
                    ).plausibilityScore;
                    heatmapPages = undefined;
                    console.log(
                      `[extract-debug] document=${document.id} normalizedMarkdown=true preserveTables=${state.run.pipeline.preserveTables}`,
                    );
                  }
                  heatmapPages = getHeatmap();
                  const nativePdfMode = resolveNativePdfMode();
                  const nativeEngineState = isPdf && winningCandidate.label !== VM_PDF_EXTRACTOR_ID ? await nativePdfEngineState() : null;
                  const nativePdfStats: NativePdfStageStats | null = nativeEngineState
                    ? {
                        mode: nativePdfMode,
                        engine: nativeEngineState.status,
                        engineSource: nativeEngineState.status === "unavailable" ? null : nativeEngineState.source,
                        engineVersion: nativeEngineState.status === "unavailable" ? null : nativeEngineState.version,
                        engineUnavailableReason: nativeEngineState.status === "loaded" ? null : nativeEngineState.reason.slice(0, 4000),
                        extraction: winningCandidate.label === "native-pdf"
                          ? { status: "served", code: null, reason: null }
                          : nativeExtraction.status === "not-planned" && attemptLedger.snapshot().unavailable.includes("native-pdf")
                            ? { status: "unavailable", code: null, reason: "native-pdf planned but unavailable" }
                            : nativeExtraction,
                        shadow: {
                          status: "not-applicable",
                          reason: winningCandidate.label === "native-pdf"
                            ? "native-pdf served the document"
                            : nativePdfMode === "off"
                              ? "DOCSLURP_PDF_ENGINE=off (extraction role only; the parser payload can still use the engine)"
                              : null,
                          agreement: null,
                          nativeMs: null,
                        },
                        parserPayload: { status: "none", reason: null },
                      }
                    : null;
                  if (isPdf && winningCandidate.label !== "native-pdf" && winningCandidate.label !== VM_PDF_EXTRACTOR_ID && nativePdfMode === "shadow") {
                    // Shadow mode records agreement and timing only; the primary output is untouched.
                    const nativeEngine = await resolveNativePdfEngine(this.runner).catch(() => null);
                    if (!nativeEngine) {
                      nativePdfStats!.shadow = { status: "skipped", reason: nativePdfStats!.engineUnavailableReason ?? "engine unavailable", agreement: null, nativeMs: null };
                    } else {
                      const referencePages = winningText.split("\f");
                      const shadowRows = await runNativePdfShadow({
                          engine: nativeEngine,
                          sourcePath: tempFile,
                          documentId: document.id,
                          stageName: this.name,
                          referencePages: referencePages.length === pageCount ? referencePages : null,
                          referenceText: winningText,
                          referenceExtractor: winningCandidate.label,
                          signal: withTimeoutSignal(signal, Math.max(30_000, this.cfg.parserArtifactTimeoutMs)),
                          emphasis: nativePdfEmphasisEnabled(),
                        });
                      state.pendingPerformance.push(...shadowRows);
                      nativePdfStats!.shadow = summarizeNativePdfShadow(shadowRows);
                    }
                  }
                  const sourceArtifactUri =
                    furnitureSplit?.textUri ?? critique?.correctedTextUri ?? winningCandidate.textUri;
                  const canonicalDocument = buildCanonicalDocumentFromMarkdown({
                    documentId: document.id,
                    text: winningText,
                    pageCount: document.pageCount,
                    sourceArtifactUri,
                    extractor: winningCandidate.label,
                  });
                  // The VM extractor already reconstructs Markdown; do not silently parse it again on the host.
                  const parserArtifacts = winningCandidate.label === VM_PDF_EXTRACTOR_ID
                    ? []
                    : await this.buildParserArtifacts(
                        document,
                        format,
                        tempFile,
                        state,
                        { hasTablePages, nativePayloadOutcome: nativePdfStats?.parserPayload },
                        signal,
                      );
                  const parserEnrichedCanonicalDocument =
                    parserArtifacts.length > 0
                      ? enrichCanonicalDocumentWithBestParser(
                          canonicalDocument,
                          parserArtifacts.map((artifact) => ({
                            parser: artifact.parser,
                            payload: artifact.payload,
                            artifactUri: artifact.uri,
                          })),
                        )
                      : canonicalDocument;
                  const parserAwareCanonicalDocument = await this.enrichOfficeStructure({
                    format,
                    document: parserEnrichedCanonicalDocument,
                    documentId: document.id,
                    sourceTempFile: tempFile,
                    signal,
                  });
                  const parserScores =
                    parserArtifacts.length > 0
                      ? scoreParserEnrichments(
                          canonicalDocument,
                          parserArtifacts.map((artifact) => ({
                            parser: artifact.parser,
                            payload: artifact.payload,
                            artifactUri: artifact.uri,
                          })),
                        )
                      : [];
                  const imageCandidate = availableCandidates.find(candidate => candidate.plan.sandboxedPdf?.embeddedImages);
                  if (requestedImages && !imageCandidate) {
                    throw new Error("VM images unavailable; refusing local image enrichment fallback");
                  }
                  const graph = extractionConfig.enrich.length > 0
                    ? await this.enrichDocumentArtifacts({
                        document,
                        sourcePath: tempFile,
                        sourceHash: contentHash,
                        format,
                        targets: extractionConfig.enrich,
                        canContinue: () => !isCostCapExceeded(state),
                        reserveOrientation: () => reserveOrientationAttempt(state),
                        recordUsage: event => state.usageLedger.enqueue({ ...event,
                          metadata: { ...event.metadata, documentId: document.id, stage: "embedded-image-orientation" } }),
                        vmImages: imageCandidate ? { output: imageCandidate.tempTextPath, markdownPath: imageCandidate.tempTextPath } : undefined,
                        pageNumbers: allPages,
                        runId: state.run.id,
                        signal,
                      })
                    : null;
                  const canonicalKey = `${runArtifactRoot(state.run, document.userId)}/canonical/${document.id}.json`;
                  const parserEvalKey = `${runArtifactRoot(state.run, document.userId)}/parser-eval/${document.id}.json`;

                  await this.storage.putJson(manifestKey, {
                    documentId: document.id,
                    mode: "multi-strategy-voting",
                    tableAware,
                    strategy,
                    similarity,
                    needsVision,
                    textlessFallback,
                    textArtifactUri: winningCandidate.textUri,
                    candidates: [
                      candidateA
                        ? { label: candidateA.label, artifactUri: candidateA.textUri }
                        : null,
                      candidateB
                        ? { label: candidateB.label, artifactUri: candidateB.textUri }
                        : null,
                    ].filter(Boolean),
                    policyObservations: policyDecision.observations,
                    extractorAttempts: attemptLedger.snapshot(),
                    artifactGraphUri: graph?.manifestUri ?? null,
                    artifactGraphTargets: graph?.requestedTargets ?? [],
                    artifactGraphSteps: graph?.steps ?? [],
                    artifactGraphOutputCount: graph?.outputCount ?? 0,
                    artifactGraphLatencyMs: graph?.latencyMs ?? 0,
                    artifactGraphStats: graph?.stats ?? null,
                    preserve: {
                      tables: state.run.pipeline.preserveTables,
                      code: state.run.pipeline.preserveCode,
                    },
                    critique: critique
                      ? {
                          artifactUri: critique.critiqueArtifactUri,
                          reviewedPages: critique.reviewedPages,
                          acceptedPages: critique.acceptedPages,
                        }
                      : null,
                    plan: winningCandidate.plan,
                  });

                  await this.storage.putJson(heatmapKey, {
                    documentId: document.id,
                    pages: heatmapPages,
                  });
                  await this.storage.putJson(
                    canonicalKey,
                    parserAwareCanonicalDocument,
                  );
                  if (parserScores.length > 0) {
                    await this.storage.putJson(parserEvalKey, {
                      documentId: document.id,
                      selectedParser: parserAwareCanonicalDocument.source.parser,
                      totalBlocks: canonicalDocument.blocks.length,
                      candidates: parserScores.map((candidate) => ({
                        parser: candidate.parser,
                        matchedBlocks: candidate.matchedBlocks,
                        bboxBlocks: candidate.bboxBlocks,
                        pageBackedBlocks: candidate.pageBackedBlocks,
                        matchRatio: candidate.matchRatio,
                        bboxRatio: candidate.bboxRatio,
                        pageRatio: candidate.pageRatio,
                      })),
                    });
                  }

                  const contract = buildExtractionContract({
                    documentId: document.id,
                    markdown: winningText,
                    extractor: winningCandidate.label,
                    strategy,
                    extractionTimeMs: Date.now() - extractionStartedAt,
                    pageCount: document.pageCount,
                    canonicalDocument: parserAwareCanonicalDocument,
                  });
                  const contractKey = `${runArtifactRoot(state.run, document.userId)}/extraction/${document.id}.contract.json`;
                  await this.storage.putJson(contractKey, contract);

                  const artifactUri =
                    furnitureSplit?.textUri ?? critique?.correctedTextUri ?? scanFill?.textUri ?? winningCandidate.textUri;
                  if (state.run.pipeline.summarize) {
                    const evidenceKey = `${runArtifactRoot(state.run, document.userId)}/summary-evidence/${document.id}.json`;
                    await this.storage.putJson(evidenceKey, buildSummaryEvidence({
                      text: winningText, pageCount: document.pageCount,
                      documentId: document.id, sourceUri: artifactUri,
                    }));
                    state.artifactLedger.recordDocument(document.id, "summary-evidence", this.storage.uri(evidenceKey));
                    // The index holds byte offsets into the stored object, so it is written only when the stored bytes
                    // are known to be exactly this text. Nothing reads the object back to build it.
                    const exact = exactlyStored && exactlyStored.uri === artifactUri && exactlyStored.text === winningText;
                    const stored = exact ? winningText : null;
                    await syncPageOffsets(this.storage, {
                      evidenceKey, documentId: document.id, pageCount: document.pageCount, sourceUri: artifactUri, stored,
                    });
                  }
                  const manifestUri = this.storage.uri(manifestKey);
                  const canonicalUri = this.storage.uri(canonicalKey);
                  const contractUri = this.storage.uri(contractKey);
                  const parserEvalUri =
                    parserScores.length > 0
                      ? this.storage.uri(parserEvalKey)
                      : null;
                  const hostPdfProbes = isPdf && (sandboxedPdfRoute || winningCandidate.label === VM_PDF_EXTRACTOR_ID)
                    ? "skipped-sandboxed-route" as const : isPdf ? "ran" as const : "not-pdf" as const;
                  // The sandboxed route runs no host probe. With DOCSLURP_DOPPLER_PAGE_FACTS=use, the winning VM job's validated page
                  // facts stand in for them (page-image evidence, the ingest report's per-page rows) when they cover every page;
                  // otherwise the route goes without, as before. No command runs either way.
                  const factsEvidence = hostPdfProbes === "skipped-sandboxed-route"
                    ? await this.recordDopplerFactsEvidence(document, state, winningCandidate, winningText,
                      // Pages whose winning text a model read (the provider's OCR, host scan-fill, accepted critique): not the layer.
                      new Set([...(winningCandidate.ocrPages ?? []), ...(scanFill?.pages ?? []), ...(critique?.acceptedPages ?? [])]),
                      scanFill?.rulings)
                    : null;
                  const pageImageEvidenceUri = hostPdfProbes === "skipped-sandboxed-route"
                    ? factsEvidence?.pageImageEvidenceUri ?? this.skipHostPdfEvidence(document, "page-image-evidence", sandboxReason ?? "sandboxed-pdf-winner")
                    : await this.recordDocumentImageEvidence(document, tempFile, winningText, state, { isPdf, format }, signal);
                  // Every page OCR produced text for was read by the OCR route: record the read per page, which bills the
                  // page OCR (db/page-base-fee.ts charges no Fast for it). Vision reading it too upgrades the same page to Rich,
                  // charged once (the ledger keys a charge by run, document and page) and topped up for its output tokens.
                  const ocrReadPages = await this.recordOcrPageReads(state, document, {
                    format, isPdf, winningText, candidate: winningCandidate, sourcePath: tempFile,
                    sandboxedRoute: hostPdfProbes === "skipped-sandboxed-route",
                  }, signal);
                  // A body whose furniture moved is only whole with this document's own furniture file, which structured extraction
                  // reads at this document's key alone: a copy with the same bytes extracts again rather than reuse the Markdown.
                  if (!furnitureSplit) registerHash(state, contentHash, artifactUri, document.id);

                  for (const parserArtifact of parserArtifacts) {
                    state.artifactLedger.recordDocument(
                      document.id,
                      `${parserArtifact.parser}-json`,
                      parserArtifact.uri,
                    );
                  }
                  state.artifactLedger.recordDocument(document.id, "markdown-manifest", manifestUri);
                  if (pageImageEvidenceUri) {
                    state.artifactLedger.recordDocument(document.id, "page-image-evidence", pageImageEvidenceUri);
                  }
                  // Layout facts (image placement, tables) for evidence routing: collected in the parser sandbox for host-probed
                  // PDFs, or returned by the PDF VM from the same job that wrote the winning Markdown. Never host-probed otherwise.
                  const vmLayoutFacts = factsEvidence?.layoutFacts ?? winningCandidate.layoutFacts;
                  // An image has no PDF page facts. Its OCR text and VM ruling counts can still identify a table.
                  const imageLayoutFacts = format === "image" && winningCandidate.ocrCharged && resolveRunRoutingV2(state)
                    ? imageTableRegionLayout(state, document, winningText, winningCandidate.imageRulings, winningCandidate.imageReaderTables) : null;
                  const pageLayoutFactsUri = imageLayoutFacts ? await this.storePageLayoutFacts(document, state, imageLayoutFacts, "image-ocr")
                    : !isPdf || !resolveRunRoutingV2(state) ? null
                    : hostPdfProbes === "ran" ? await this.recordPageLayoutFacts(document, tempFile, winningText, state, signal)
                    : vmLayoutFacts ? await this.storePageLayoutFacts(document, state, vmLayoutFacts, winningCandidate.layoutFactsSource ?? "vm-pdf")
                    : null;
                  if (pageLayoutFactsUri) {
                    state.artifactLedger.recordDocument(document.id, "page-layout-facts", pageLayoutFactsUri);
                  }
                  // Per-page routing facts (text layer, scan class) from the winning VM job, whatever the figure setting: the
                  // walker's layout facts first, then Doppler's validated page facts (DOCSLURP_DOPPLER_PAGE_FACTS store or use;
                  // off never parses them). Closed enums only; never billing.
                  await recordPageFacts(state, buildRoutingPageFacts({
                    documentId: document.id, runId: state.run.id, pageCount: document.pageCount,
                    layoutFacts: routingFactsWithDopplerFacts(winningCandidate.layoutFacts, winningCandidate.pageFacts),
                  }));
                  // Doppler's page facts beside the figure manifest (`images/page-facts.jsonl`), as canonical lines re-serialized
                  // from what the strict reader kept: never the guest's bytes, so no producer, creator or lang. Recorded as a
                  // document artifact slot, so the file proxy's artifact and PII checks apply. Only in store and use modes (off
                  // never parses facts, so none arrive here).
                  const storedPageFacts = isPdf && winningCandidate.pageFacts
                    ? await this.storeDopplerPageFactsFile(document, state.run.id, winningCandidate.pageFacts)
                    : null;
                  if (storedPageFacts) {
                    state.artifactLedger.recordDocument(document.id, DOPPLER_PAGE_FACTS_SLOT, storedPageFacts.uri);
                  }
                  // The running headers and footers Doppler removed and the page furniture the host split out of the body
                  // (`furniture.jsonl` beside `document.md`), as canonical lines
                  // from what the strict reader kept, for structured extraction's hint context. Document text the PII stage never
                  // scans, so a run with a PII policy stores none.
                  const storedFurniture = furnitureSplit?.stored
                    ?? (isPdf && winningCandidate.furniture?.lines.length && !state.run.pipeline.piiPolicy?.enabled
                      ? await this.storeDopplerFurnitureFile(document, state.run.id, winningCandidate.furniture)
                      : null);
                  if (storedFurniture) {
                    state.artifactLedger.recordDocument(document.id, DOPPLER_FURNITURE_SLOT, storedFurniture.uri);
                  } else if (state.artifactLedger.readDocument(document.id, DOPPLER_FURNITURE_SLOT)) {
                    // An earlier extraction of this document stored lines this Markdown did not produce: replace them with an
                    // empty stream (the ledger has no delete), or fail the stage rather than serve them.
                    const cleared = await this.storeDopplerFurnitureFile(document, state.run.id, { lines: [], truncated: false, linesDropped: 0, complete: true });
                    if (!cleared) throw new Error("Earlier Doppler furniture could not be cleared");
                    state.artifactLedger.recordDocument(document.id, DOPPLER_FURNITURE_SLOT, cleared.uri);
                  }
                  // Doppler figures of the winning VM candidate: validated whole, stored under the document's artifact root, and
                  // recorded as document artifact slots so the artifact and PII guards (and the file proxy) apply to each file.
                  // A first-pass placeholder (a host-only mark on the job) stores nothing: the first pass stores those figures
                  // and writes their ledger.
                  const firstPassOwned = !!winningCandidate.figures && firstPassServedFigures(winningCandidate.plan.sandboxedPdf);
                  if (firstPassOwned) this.firstPassLedger.add(`${state.run.id}\u0000${document.id}`);
                  const dopplerFigures = winningCandidate.figures && !firstPassOwned
                    ? await this.storeWinningDopplerFigures({ document, runId: state.run.id, candidate: winningCandidate, markdown: winningText, markdownSlotUri: artifactUri, signal, state })
                    : null;
                  for (const { slot, uri } of dopplerFigures?.slots ?? []) state.artifactLedger.recordDocument(document.id, slot, uri);
                  if (graph) {
                    state.artifactLedger.recordDocument(document.id, "artifact-graph", graph.manifestUri);
                    // Exact child URIs are authorized and withheld by the existing artifact/PII guards.
                    for (const [index, uri] of (graph.artifactUris ?? []).entries()) {
                      state.artifactLedger.recordDocument(document.id, `embedded-image-artifact:${index}`, uri);
                    }
                  }
                  state.artifactLedger.recordDocument(document.id, "heatmap", this.storage.uri(heatmapKey));
                  state.artifactLedger.recordDocument(document.id, "canonical-document", canonicalUri);
                  state.artifactLedger.recordDocument(document.id, "extraction-contract", contractUri);
                  if (critique) {
                    state.artifactLedger.recordDocument(document.id, "markdown-critique", critique.critiqueArtifactUri);
                  }
                  if (parserEvalUri) {
                    state.artifactLedger.recordDocument(document.id, "parser-eval", parserEvalUri);
                  }
                  await this.recordDocumentTitle(state, document, format, tempFile, winningText);

                  // Page extract records: how each page's text was produced (labels only), written with this stage's
                  // checkpoint; the page's final row is set when the document completes.
                  recordPageExtracts(state, document, extractionPageRecords({
                    pageCount: document.pageCount,
                    finalPages: splitTextIntoPagesStrict(winningText, document.pageCount),
                    extractor: winningCandidate.label,
                    imageOcr: format === "image" && winningCandidate.label !== "image-textless",
                    winnerOcrPages: [...ocrReadPages, ...(winningCandidate.ocrPages ?? [])],
                    scanFill: scanFill?.reads ?? null,
                    ocrFailedPages: ocrFailedPages(state.artifactLedger, document.id),
                    critiquePages: critique?.acceptedPages ?? [],
                    ocrPageClass: runUsesOcrPageClass(state.artifactLedger),
                    plausibility: plausibilityScore,
                    extractMs: Date.now() - extractionStartedAt,
                    readsPages: qualityAllowsPageReading(state.run.pipeline.quality),
                  }));

                  state.pendingPerformance.push({
                    documentId: document.id,
                    scope: "document",
                    stageName: this.name,
                    metric: "extraction-strategy-similarity",
                    value: similarity,
                    unit: "ratio",
                    tags: ["document", "extraction", "voting"],
                    metadata: { strategy, needsVision },
                  });
                  state.pendingPerformance.push({
                    documentId: document.id,
                    scope: "document",
                    stageName: this.name,
                    metric: "extraction-plausibility",
                    value: plausibilityScore,
                    unit: "ratio",
                    tags: ["document", "extraction", "plausibility"],
                    metadata: {
                      strategy,
                      similarity,
                      charCount: winningText.length,
                      pageCount: document.pageCount,
                      critiqueAcceptedPages: critique?.acceptedPages.length ?? 0,
                    },
                  });
                  state.pendingPerformance.push({
                    documentId: document.id,
                    scope: "document",
                    stageName: this.name,
                    metric: "heatmap-generated",
                    value: heatmapPages.length,
                    unit: "pages",
                    tags: ["document", "extraction", "heatmap"],
                    metadata: { strategy },
                  });
                  state.pendingPerformance.push({
                    documentId: document.id,
                    scope: "document",
                    stageName: this.name,
                    metric: "canonical-block-count",
                    value: canonicalDocument.stats.blockCount,
                    unit: "block",
                    tags: ["document", "canonical", "structure"],
                    metadata: {
                      headings: canonicalDocument.stats.headingCount,
                      tables: canonicalDocument.stats.tableCount,
                      codeBlocks: canonicalDocument.stats.codeBlockCount,
                      artifactUri: canonicalUri,
                      parser: parserAwareCanonicalDocument.source.parser,
                      parserBackedBboxes:
                        parserAwareCanonicalDocument.blocks.filter(
                          (block) => block.bbox,
                        ).length,
                    },
                  });
                  for (const candidate of parserScores) {
                    state.pendingPerformance.push({
                      documentId: document.id,
                      scope: "document",
                      stageName: this.name,
                      metric: "parser-match-ratio",
                      value: candidate.matchRatio,
                      unit: "ratio",
                      tags: ["document", "parser", candidate.parser],
                      metadata: {
                        parser: candidate.parser,
                        matchedBlocks: candidate.matchedBlocks,
                        totalBlocks: canonicalDocument.blocks.length,
                        parserEvalUri,
                      },
                    });
                    state.pendingPerformance.push({
                      documentId: document.id,
                      scope: "document",
                      stageName: this.name,
                      metric: "parser-bbox-ratio",
                      value: candidate.bboxRatio,
                      unit: "ratio",
                      tags: ["document", "parser", candidate.parser, "bbox"],
                      metadata: {
                        parser: candidate.parser,
                        bboxBlocks: candidate.bboxBlocks,
                        totalBlocks: canonicalDocument.blocks.length,
                        parserEvalUri,
                      },
                    });
                  }
                  for (const candidate of parserScores) {
                    const parserArtifact = parserArtifacts.find(
                      (artifact) => artifact.parser === candidate.parser,
                    );
                    state.pendingParserEvaluations.push({
                      userId: document.userId,
                      runId: state.run.id,
                      documentId: document.id,
                      stageName: this.name,
                      parser: candidate.parser,
                      matchedBlocks: candidate.matchedBlocks,
                      bboxBlocks: candidate.bboxBlocks,
                      pageBackedBlocks: candidate.pageBackedBlocks,
                      matchRatio: candidate.matchRatio,
                      bboxRatio: candidate.bboxRatio,
                      pageRatio: candidate.pageRatio,
                      selected:
                        parserAwareCanonicalDocument.source.parser ===
                        candidate.parser,
                      artifactUri: parserEvalUri,
                      metadata: {
                        parserArtifactUri: parserArtifact?.uri ?? null,
                      },
                    });
                  }

                  // A multi-frame image's page basis grows once OCR counts its frames: progress and stats cover every frame.
                  const countedPages = Math.max(pageCount, document.pageCount);
                  const processedPages = countedPages > pageCount
                    ? [...remaining, ...Array.from({ length: countedPages - pageCount }, (_, index) => pageCount + index + 1)]
                    : remaining;
                  await completeDocumentPages(state, document, this.name, processedPages, countedPages);

                  console.log(
                    `[extract-debug] document=${document.id} completed ` +
                      `strategy=${strategy} plausibilityScore=${plausibilityScore.toFixed(3)} ` +
                      `artifactUri=${artifactUri}`,
                  );

                  const tableCells = await this.storeTableCellsForEmbed(state, document, {
                    markdown: winningText, canonicalDocument: parserAwareCanonicalDocument, needsVision,
                  }, signal);
                  const pdfJob = winningCandidate.plan.sandboxedPdf;
                  const extractorOutputs = pdfJob ? {
                    extractor: winningCandidate.label,
                    source: firstPassServesDocument(state.run.id, document.id) || firstPassOwned ? "first-pass" : "sandbox",
                    markdown: await this.describeExtractorMarkdown(winningCandidate, signal),
                    publishedMarkdownUri: artifactUri,
                    pageFacts: {
                      status: storedPageFacts ? "stored" : winningCandidate.pageFacts ? "store-failed" : pdfJob.pageFacts ? "unavailable" : "not-requested",
                      artifact: storedPageFacts,
                      summary: winningCandidate.pageFacts?.summary ?? null,
                    },
                    layoutFacts: pageLayoutFactsUri ? { uri: pageLayoutFactsUri, pages: vmLayoutFacts?.size ?? null } : null,
                    ocrPages: winningCandidate.ocrPages?.length ?? null,
                  } : null;
                  const completedResult: DocumentStageResult = {
                    artifactUri,
                    stats: {
                      tableCells,
                      ...(extractorOutputs ? { extractorOutputs } : {}),
                      // What later stages read: a first-pass checkpoint after this one runs again only if it changed (C1).
                      markdownSha256: createHash("sha256").update(winningText).digest("hex"),
                      ...(state.firstPassShard && state.firstPassExtractionDiffers && ladderSkipsOcr(state.run.pipeline)
                        && scanFill && preFurnitureUri === scanFill.textUri ? {
                          // The scan OCR text as stored (its own URI, pages and digest), whatever body the furniture split published.
                          firstPassScanFill: { textUri: scanFill.textUri, pages: scanFill.pages, sha256: createHash("sha256").update(scanFill.text).digest("hex") },
                        } : {}),
                      strategy,
                      similarity,
                      needsVision,
                      textlessFallback,
                      plausibilityScore,
                      // Fast kept the image unread on purpose: its empty text is not a low-quality extraction to retry.
                      // Smartest's empty extraction of an image is vision's to fill, not an image kept unread.
                      ...(winningCandidate.label === "image-textless" && !imageToVision ? { keptUnread: true } : {}),
                      manifestUri,
                      artifactGraphUri: graph?.manifestUri ?? null,
                      artifactGraphTargets: graph?.requestedTargets ?? [],
                      artifactGraphTargetIds: graph?.targetIds ?? [],
                      artifactGraphSteps: graph?.steps ?? [],
                      artifactGraphOutputCount: graph?.outputCount ?? 0,
                      artifactGraphLatencyMs: graph?.latencyMs ?? 0,
                      artifactGraphStats: graph?.stats ?? null,
                      ...(dopplerFigures ? { dopplerFigures: dopplerFigures.stats } : {}),
                      canonicalUri,
                      parserArtifactUri:
                        parserAwareCanonicalDocument.source.parserArtifactUri,
                      parserEvalUri,
                      critiqueArtifactUri: critique?.critiqueArtifactUri ?? null,
                      critiqueReviewedPages: critique?.reviewedPages ?? [],
                      critiqueAcceptedPages: critique?.acceptedPages ?? [],
                      preserveTables: state.run.pipeline.preserveTables,
                      preserveCode: state.run.pipeline.preserveCode,
                      skippedPages: completedPages.size,
                      processedPages: processedPages.length,
                      pageCount: countedPages,
                      // Office, EPUB and spreadsheet files: the pages they bill (counted from the extractor's output) and how.
                      billingPages: measuredPages.pages,
                      billingPagesMethod: measuredPages.method,
                      ...(pdfPageCheck ? { pdfPagesMeasured: pdfPageCheck.measured, pdfPagesProcessed: pdfPageCheck.processed, pdfPagesMismatch: pdfPageCheck.mismatch } : {}),
                      ...(pageEquivalents ? { pageEquivalents: pageEquivalents.equivalents, pageEquivalentsBilled: pageEquivalents.billed, densePages: pageEquivalents.densePages.slice(0, 50), densePageCount: pageEquivalents.densePages.length } : {}),
                      // Which extractor served the document, what else was planned or tried, and how the
                      // native PDF engine took part: queryable from stage stats without fetching the manifest.
                      extractor: winningCandidate.label,
                      secondaryExtractor: plannedExtractors.secondary?.label ?? null,
                      extractorOrder: this.tryResolveExtractorOrder(format, extractionConfig.order),
                      extractorAttempts: attemptLedger.snapshot(),
                      // Extractors tried before the served one that failed, timed out or were rejected (ingest report warning).
                      extractorFallback: extractorFallbackFor(state.artifactLedger, document.id, winningCandidate.label, this.tryResolveExtractorOrder(format, extractionConfig.order), attemptLedger.snapshot().unavailable),
                      retryStrategy: retryStrategy ?? "default",
                      extractionMs: Date.now() - extractionStartedAt,
                      nativePdf: nativePdfStats,
                      // Host poppler probes (page facts, page-image evidence, OCR-ledger text layer) for this PDF.
                      hostPdfProbes,
                      // Sandboxed route: whether Doppler page facts stood in for those probes, and why not.
                      ...(factsEvidence ? { dopplerFactsEvidence: factsEvidence.stats } : {}),
                      // The layout walker could not walk this file (a page tree that does not check out, say): reason and pages.
                      ...(winningCandidate.layoutWalkerUnknown ? { layoutWalkerUnknown: winningCandidate.layoutWalkerUnknown } : {}),
                      // Pages whose unknown walker grids the page facts settled, and pages neither knew (routed as tables).
                      ...(winningCandidate.layoutGrids ? { layoutGrids: winningCandidate.layoutGrids } : {}),
                      // What the document holds that a setting can change the cost of, counted from its page facts whatever this
                      // run's settings skipped (chart export, figures, walker, scan copy): what a quote for other settings reads.
                      ...(isPdf ? { costFacts: documentCostStats(winningCandidate.layoutFacts, document.pageCount, providerCostEvidence(winningCandidate.pageFacts, new Map((splitTextIntoPagesStrict(winningText, document.pageCount) ?? []).map((text, index) => [index + 1, text])), document.pageCount), sourceLexical) } : {}),
                      ...ocrReadStats(ocrReadPages, winningCandidate.ocrPages ? "extractor-reported" : "inferred", scanFill?.pages ?? [], ocrFailedPages(state.artifactLedger, document.id).size),
                    },
                  };
                  const attemptsSnapshot = attemptLedger.snapshot();
                  reportExtractionDecision({
                    documentId: document.id,
                    format,
                    extractor: winningCandidate.label,
                    strategy,
                    extractorOrder: this.tryResolveExtractorOrder(format, extractionConfig.order),
                    attempted: attemptsSnapshot.attempted,
                    unavailable: attemptsSnapshot.unavailable,
                    nativePdf: nativePdfStats,
                  });
                  lastUsableResult = completedResult;
                  return completedResult;
                } finally {
                  await Promise.all([
                    this.cleanupCandidate(candidateA),
                    this.cleanupCandidate(candidateB),
                  ]);
                }
              } catch (error) {
                rethrowIfTeardown(error);
                const message = error instanceof Error ? error.message : String(error);
                console.error(
                  `[extract-error] stage=${this.name} document=${document.id} ` +
                    `message=${message} partialArtifact=${partialArtifactUri || "none"} ` +
                    `partialStats=${JSON.stringify(partialStats)}`, formatLogError(error));
                // Rethrow interruptions untouched so they keep their AbortError/cancellation identity.
                // OCR could not run (VM creation, capacity, a deadline): the activity retries; the document is not at fault.
                const ocrInfrastructure = findOcrInfrastructureError(error);
                if (ocrInfrastructure) throw ocrInfrastructure;
                // A run-policy stop (cost cap, an unfunded run paused by a measured-page or OCR batch check), a charge check that
                // could not decide, and any infrastructure failure (a storage reset on the Markdown write, a database timeout) end
                // the stage as they are: wrapped as a partial-artifact failure they would lose their identity, be retried with
                // another extractor, then fail the document after its paid reads (real-Modal finding F7). The activity retries
                // instead; persisted OCR escalation reads are reused and page charges keep their ids, so nothing bills twice.
                if (error instanceof RunPolicyError || error instanceof SpendCheckUnavailableError || (!signal?.aborted && !isDocumentLevelFailure(error, signal))) throw error;
                if (!partialArtifactUri && !signal?.aborted && isDocumentLevelFailure(error, signal)) {
                  // Every extractor failed: keep what was planned and tried, and say so in telemetry.
                  const attempts = attemptLedger.snapshot();
                  reportExtractionDecision({
                    documentId: document.id,
                    format,
                    extractor: "none",
                    strategy: "failed",
                    extractorOrder: this.tryResolveExtractorOrder(format, extractionConfig.order),
                    attempted: attempts.attempted,
                    unavailable: attempts.unavailable,
                    nativePdf: null,
                  });
                  const stageError = new DocumentStageError(message, {
                    stats: {
                      failedAt: "extract-markdown",
                      error: message,
                      extractor: "none",
                      extractorOrder: this.tryResolveExtractorOrder(format, extractionConfig.order),
                      extractorAttempts: attempts,
                      nativePdfExtraction: format === "pdf" ? nativeExtraction : null,
                    },
                  });
                  (stageError as Error & { cause?: unknown }).cause = error;
                  throw stageError;
                }
                if (partialArtifactUri && !signal?.aborted) {
                  throw new DocumentStageError(message, {
                    artifactUri: partialArtifactUri,
                    stats: {
                      ...partialStats,
                      failedAt: "extract-markdown",
                      error: message,
                      extractorOrder: this.tryResolveExtractorOrder(format, extractionConfig.order),
                      extractorAttempts: attemptLedger.snapshot(),
                    },
                  });
                }
                throw error;
              } finally {
                await Promise.all([
                  cachedSource.release(),
                  ...candidateDirs.map((dir) => rm(dir, { recursive: true, force: true })),
                ]);
              }
            }),
            signal,
            {
              retryStrategies: this.tryResolveExtractorOrder(format, extractionConfig.order).slice(1),
            },
          );
        } finally {
          await pageFacts;
          this.imageListings.delete(this.imageListingKey(state, document));
          this.textLayerListings.delete(this.imageListingKey(state, document));
        }
      },
      imageLane,
    );
  }

  /**
   * Embed parses HTML tables into cells in a parser VM; this activity's VM lane is warm for the document, so parse them
   * here and store them for embed (DOCSLURP_TABLE_CELLS_CACHE). Called after the stage's other commands, not beside
   * them, so it takes the idle warm lane instead of growing a new one. Skipped when vision will re-read pages (the last
   * table-writing stage, vision-extract, stores them then) and on PII-policy runs. Best effort: never fails extraction,
   * except that the stage's own abort propagates. Documents without `<table` do no extra work.
   */
  async storeTableCellsForEmbed(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    extracted: { markdown: string; canonicalDocument: import("@docslurp/shared").CanonicalDocument; needsVision: boolean },
    signal?: AbortSignal,
  ): Promise<StoreEmbedTableCellsStats> {
    const inactive = tableCellsInactiveStatus(state.run.pipeline);
    if (inactive) return { status: inactive };
    if (!mayHaveHtmlTables(extracted.markdown, extracted.canonicalDocument.blocks)) return { status: "no-tables" };
    // vision-extract is then the last stage to write this document's tables before pii-detect; it stores them fresh.
    if (visionMayReadDocumentPages(state, document, extracted.needsVision)) return { status: "vision-pending" };
    return await storeEmbedTableCells({
      run: state.run, document, runner: this.runner, storage: this.storage, stage: this.name,
      markdown: extracted.markdown, canonicalDocument: extracted.canonicalDocument, signal,
    });
  }

  /**
   * Derives the display title from the extracted Markdown (plus the HTML <title>/og:title,
   * read from the local source without a subprocess) and stores it once per document.
   * The title is untrusted document content for display only; it is never fed to a model.
   * Best effort: a failure is logged and never fails extraction.
   */
  private async recordDocumentTitle(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    format: string,
    sourcePath: string,
    markdown: string,
  ): Promise<void> {
    if (!state.store) return;
    try {
      const metadataTitles = format === "html" ? [htmlDocumentTitle(await readFileHead(sourcePath, 256 * 1024))] : [];
      const derived = deriveDocumentTitle({
        metadataTitles,
        pages: (splitTextIntoPagesStrict(markdown, document.pageCount) ?? [markdown]).slice(0, 2),
        filename: document.filename,
      });
      if (!derived) return;
      const written = await state.store.records.setDocumentTitleIfAbsent({ orgId: state.run.orgId ?? null, runId: state.run.id, documentId: document.id }, derived);
      console.log(`[extract-debug] document=${document.id} title-source=${derived.source} title-written=${written}`);
    } catch (error) {
      console.warn(`[extract-markdown] title derivation failed document=${document.id}: ${formatLogError(error)}`);
    }
  }

  /** Pending `pdfimages -list` runs from page facts, per run and document, shared with page triage. */
  private readonly imageListings = new Map<string, { lastPage: number; stdout: Promise<string | null> }>();
  /** Pending `pdftotext` runs from page facts (the native text layer), shared with page triage. */
  private readonly textLayerListings = new Map<string, { lastPage: number; stdout: Promise<string | null> }>();

  private imageListingKey(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
  ): string {
    return `${state.run.id}:${document.id}`;
  }

  /**
   * The PDF's own text layer per page from page facts' pdftotext run, or null when page facts
   * did not run or failed. OCR text from the extractor is word-shaped, so page triage needs the
   * text layer to see that an OCR'd scan is still a raster page.
   */
  private async textLayerPages(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
  ): Promise<string[] | null> {
    const listing = this.textLayerListings.get(this.imageListingKey(state, document));
    if (!listing) return null;
    const stdout = await listing.stdout.catch(() => null);
    return stdout === null ? null : splitFormFeedPages(stdout, listing.lastPage);
  }

  /**
   * OCR the PDF pages whose extracted text has no words, in the configured OCR boundary (in `vm` mode the VM renders the
   * pages from the stored PDF; the host renders nothing for OCR), and splice the text into those page slots. Returns null
   * when no page needs it or OCR does not read PDFs here (`off`, or `hosted`, which never renders on the host); those
   * pages stay unread and are logged. A failed read throws: the document fails rather than going to another reader.
   */
  private async ocrScannedPdfPages(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    args: { sourcePath: string; split: string[] | null; textKey: string; ocrLanguage?: string; contentHash: string; pageFacts?: import("../lib/doppler-page-facts.js").DopplerPageFactsDocument; alreadyRead?: ReadonlySet<number>; ladderBudget?: number },
    signal?: AbortSignal,
  ): Promise<{ text: string; textUri: string; pages: number[]; reads: Map<number, ScanFillPageRead>; rulings: Map<number, OcrPageRulings> } | null> {
    const pageCount = Math.max(1, Math.trunc(document.pageCount) || 1);
    const { split } = args;
    if (!split) {
      console.error(`[ocr] scanned-pages-unread document=${document.id} reason=no-page-breaks: the extracted text has no reliable page breaks`);
      pushPerfMetric({ metric: "ocr-pages-refused", value: 1, unit: "count", tags: ["ocr", "no-page-breaks"], metadata: { documentId: document.id } });
      return null;
    }
    const hasWords = ocrPageHasWords;
    const scanned = scanFillPageNumbers(split)!.filter((page) => !args.alreadyRead?.has(page));
    // Auto ladder above-fast share: the OCR engine reads at most the document's budget of scanned pages, in document order
    // (every one lacks native text alike); the rest stay unread here and are kept as page images (render-images). Pages an
    // earlier attempt of this run already sent count first, so a retry that sees other scanned pages cannot pass the cap.
    const known = args.ladderBudget === undefined ? new Set<number>() : extractEscalatedPages(state.artifactLedger, document.id, state.run.id);
    const empty = args.ladderBudget === undefined
      ? scanned
      : [...scanned.filter((page) => known.has(page)),
        ...scanned.filter((page) => !known.has(page)).slice(0, Math.max(0, args.ladderBudget - known.size))].sort((a, b) => a - b);
    if (empty.length < scanned.length) {
      console.warn(`[ocr] ladder share cap document=${document.id} scanned=${scanned.length} read=${empty.length} budget=${args.ladderBudget}`);
      pushPerfMetric({ metric: "ladder-capped-pages", value: scanned.length - empty.length, unit: "count", tags: ["ocr", "ladder"], metadata: { documentId: document.id, stage: this.name } });
    }
    if (empty.length === 0) return null;
    const mode = resolveOcrMode();
    if (mode === "off" || mode === "hosted") {
      console.error(`[ocr] scanned-pages-unread document=${document.id} pages=${empty.length} mode=${mode}: ${mode === "hosted" ? "hosted OCR never renders PDF pages on the host" : "OCR is off"}`);
      pushPerfMetric({ metric: "ocr-pages-refused", value: empty.length, unit: "count", tags: ["ocr", mode], metadata: { documentId: document.id } });
      return null;
    }
    const pages = [...split];
    const read: number[] = [];
    const reads = new Map<number, ScanFillPageRead>();
    // Ruling strokes the OCR boundary counted on each page it read (table routing evidence, recordDopplerFactsEvidence).
    const rulings = new Map<number, OcrPageRulings>();
    const hostedReader = createHostedOcrReader({ state, cfg: this.cfg, runner: this.runner });
    const failed: number[] = [];
    let consecutiveFailedBatches = 0;
    // The outage behind pages failed on the last attempt: a document with no page read fails as retryable infrastructure.
    let outage: OcrInfrastructureError | null = null;
    // Batches run DOCSLURP_OCR_DOC_PARALLEL at a time (default 1: one after another). Dispatch stays in document order and
    // serial: each batch's ladder record and balance check happen before its VM starts, in that order, so billing is as
    // before. Pages a batch reads are charged once per page per run by the ledger, whatever order batches finish in.
    const width = ocrDocumentParallelism();
    const batches: number[][] = [];
    for (let start = 0; start < empty.length; start += OCR_PDF_BATCH_PAGES) batches.push(empty.slice(start, start + OCR_PDF_BATCH_PAGES));
    const inFlight = new Set<Promise<void>>();
    let inFlightPages = 0;
    let dispatched = 0;
    let stopped = false;
    // The first error that must fail the activity (infrastructure, a refusal for funds, teardown, a cancelled signal).
    // Raised only after every batch in flight has settled, so no VM read outlives the activity that charges it.
    let fatal: { error: unknown } | null = null;
    const runBatch = async (selected: number[], queuedAfter: number): Promise<void> => {
      let result: Awaited<ReturnType<typeof ocrDocument>>;
      const batchStarted = Date.now();
      const keep = (page: (typeof result.pages)[number]) => {
        if (!selected.includes(page.pageNumber) || !hasWords(page.text)) return;
        pages[page.pageNumber - 1] = page.text;
        read.push(page.pageNumber);
        reads.set(page.pageNumber, { reader: page.reader, confidence: page.confidence ?? null,
          durationMs: Math.round((Date.now() - batchStarted) / selected.length),
          ...(page.escalationHeld ? { escalationHeld: page.escalationHeld } : {}) });
        if (page.rulings) rulings.set(page.pageNumber, page.rulings);
      };
      const reader = mode === "vm"
        ? await readAutoPdfScanBatch({ state, document, pages: selected, rasters: this.rasters, storage: this.storage, runner: this.runner, ...(args.pageFacts ? { pageFacts: args.pageFacts } : {}), signal })
        : { pages: [], inkPages: new Set<number>() };
      // A short read is a cover page or a page the reader dropped: the OCR engine reads it too, and the fuller read stands.
      const { full, short } = splitShortReads(reader.pages.filter((page) => hasWords(page.text)));
      full.forEach(keep);
      const batch = selected.filter((page) => !reads.has(page));
      if (!batch.length) {
        consecutiveFailedBatches = 0;
        return;
      }
      try {
        result = await runWithOcrQueuedPages(queuedAfter, () => ocrDocument({ checkpointStorage: this.storage,
          runner: this.runner, state, documentId: document.id, source: args.sourcePath, kind: "pdf", pages: batch,
          // Measured: every walked page lacks words (scanned) or only some do (mixed); routing only.
          pdfShape: scanned.length >= pageCount ? "scanned" : "mixed",
          ...(args.ocrLanguage ? { languageSetting: args.ocrLanguage } : {}),
          hostedReader, stage: this.name, ...(signal ? { signal } : {}),
        }));
      } catch (error) {
        rethrowIfTeardown(error);
        if (signal?.aborted) throw error;
        // The check of a short read is optional: with the engine down, the reader's text stands.
        short.forEach(keep);
        const unread = batch.filter((page) => !short.has(page));
        if (!unread.length) {
          console.warn(`[ocr] short-read-check-skipped document=${document.id} pages=${batch.join(",")} reason=${formatLogError(error)}`);
          return;
        }
        // The boundary could not run (VM creation, capacity, a deadline): the activity fails retryably and Temporal backs
        // off, rather than failing pages that were never tried. Pages already read are charged once per page per run.
        // On the stage's last attempt no retry is coming: these pages fail like refused ones, so the document keeps its
        // text pages and the run's other documents finish, instead of the whole stage failing with them.
        const exhausted = ocrInfrastructureExhausted(error);
        if (error instanceof OcrInfrastructureError && !exhausted) {
          console.error(`[ocr] scanned-pages-infrastructure document=${document.id} pages=${unread.join(",")} cause=${errorCauseCode(error)} reason=${formatLogError(error)}`);
          throw error;
        }
        // A deterministic refusal (validation, model pin, hostile input, OCR refused by configuration): those pages fail,
        // loudly, without another read of the same bytes; the document's text pages stand. Nothing else reads them.
        failed.push(...unread);
        outage ??= exhausted;
        if (exhausted) noteOcrOutageDegraded(document.id);
        consecutiveFailedBatches += 1;
        console.error(`[ocr] scanned-pages-failed document=${document.id} pages=${unread.join(",")} ${exhausted ? `infrastructureExhausted=true cause=${errorCauseCode(error)} ` : ""}reason=${formatLogError(error)}`);
        pushPerfMetric({ metric: "ocr-pages-failed", value: unread.length, unit: "count", tags: exhausted ? ["ocr", "infrastructure-exhausted"] : ["ocr"], metadata: { documentId: document.id } });
        if (consecutiveFailedBatches >= OCR_MAX_CONSECUTIVE_FAILED_BATCHES && !stopped) {
          // The same refusal is coming back batch after batch (a refused document, a broken pin): stop spending VMs on it.
          // Counted in completion order; batches already in flight finish, the ones not yet sent fail unread.
          stopped = true;
          const rest = batches.slice(dispatched).flat();
          failed.push(...rest);
          console.error(`[ocr] scanned-pages-stopped document=${document.id} after=${consecutiveFailedBatches} failed batches; ${rest.length} remaining pages failed unread`, formatLogError(error));
          if (rest.length) pushPerfMetric({ metric: "ocr-pages-failed", value: rest.length, unit: "count", tags: ["ocr", "stopped"], metadata: { documentId: document.id } });
        }
        return;
      }
      consecutiveFailedBatches = 0;
      // Pages the boundary did not reach (past its frame cap) fail; none is left neither read nor failed.
      const unreached = result.unreadPages.filter((page) => !short.has(page));
      if (unreached.length) {
        failed.push(...unreached);
        console.error(`[ocr] scanned-pages-unreached document=${document.id} pages=${unreached.join(",")}`);
      }
      settleShortReads(short, result.pages.filter((page) => hasWords(page.text)), `[ocr] scanned-pages document=${document.id}`).forEach(keep);
      // A confirmed nonblank scan with no usable output from any reader is a failed read.
      for (const page of reader.inkPages) if (!reads.has(page) && !result.unreadPages.includes(page)) failed.push(page);
    };
    while (dispatched < batches.length && !stopped && !fatal) {
      if (inFlight.size >= width) {
        await Promise.race(inFlight);
        continue;
      }
      const selected = batches[dispatched]!;
      // Recorded as each batch is sent: a page sent to the OCR engine counts against the ladder's cap, text or not.
      if (args.ladderBudget !== undefined) recordExtractEscalatedPages(state.artifactLedger, document.id, state.run.id, selected, args.contentHash);
      // Each batch's OCR pages are authorized before its VM starts, as an image's read is: the cost cap, then the balance
      // for this batch plus what earlier batches read (still buffered) and the pages of batches still in flight (not yet
      // buffered). A refusal pauses the run here (RunPolicyError): no further batch starts, the ones in flight finish, and
      // pages already read stay ledgered and are charged once.
      try {
        await authorizeOcrRead(state, document.id, selected.length + inFlightPages, "pdf-batch");
      } catch (error) {
        fatal = { error };
        break;
      }
      dispatched += 1;
      inFlightPages += selected.length;
      const queuedAfter = batches.slice(dispatched).reduce((n, b) => n + b.length, 0);
      const task: Promise<void> = runBatch(selected, queuedAfter)
        .catch((error: unknown) => { fatal ??= { error }; })
        .finally(() => { inFlightPages -= selected.length; inFlight.delete(task); });
      inFlight.add(task);
    }
    await Promise.all(inFlight);
    if (fatal) throw (fatal as { error: unknown }).error;
    // Batches can finish out of order: report pages in document order, as one batch after another did.
    read.sort((a, b) => a - b);
    failed.sort((a, b) => a - b);
    if (failed.length > 0) {
      // Vision must not read these pages in OCR's place (vision-extract excludes them).
      const list = recordOcrFailedPages(state, document.id, failed);
      // A later document with the same bytes reuses this Markdown (checkDedup): it inherits the failed pages too.
      state.artifactLedger.record(`${OCR_FAILED_PAGES_KEY}:${args.contentHash}`, list);
    }
    // Every page is a scan and none could be read: the document has no text, so it fails rather than publishing nothing.
    if (failed.length > 0 && failed.length === pageCount) throw new Error(`OCR failed for every page (${pageCount}) of a scanned document`, outage ? { cause: outage } : undefined);
    if (read.length === 0) return null;
    // A form feed inside one page's OCR text would read as a page break and shift every later page's attribution (PII
    // page withholding, citations): each page's own form feeds become newlines before the pages are joined.
    const text = pages.map(withoutPageBreaks).join("\f");
    const key = `${args.textKey}.ocr.md`;
    await this.storage.putBytes(key, Buffer.from(text, "utf8"), "text/markdown; charset=utf-8");
    console.log(`[ocr] document=${document.id} scanned pages read=${read.length}/${empty.length}`);
    return { text, textUri: this.storage.uri(key), pages: read, reads, rulings };
  }

  /**
   * Records the OCR read of every page OCR produced text for, exactly once per page per run (the ledger keys a charge by run,
   * document and page; a retry re-records the same pages under the same ids). An unknown fact never raises a charge.
   *
   * - A winner the OCR engine produced (the `ocr` extractor: an image, every frame of a multi-frame TIFF): the engine already
   *   charged each page it read with words (ocr/ledger.ts); nothing more is recorded here.
   * - A PDF whose winning candidate reports the pages it OCR'd (graph-local's OCR adapter, the sandboxed PDF provider):
   *   exactly those pages, within the page count. Nothing is inferred on top.
   * - The sandboxed route with no report: nothing. The host never probes the PDF for that route.
   * - Otherwise, only when the winner ran OCR (candidateRanUnreportedOcr) and its text has reliable form-feed page breaks: a page
   *   whose native text layer (poppler's `pdftotext`, from page facts or run here) has no words while the extracted page does.
   * Words exclude image references and page markers. Fast never reads a page with a model, so it records nothing. Never throws:
   * a failed probe is logged loudly (`[ocr-ledger] probe-failed`) and bills nothing.
   */
  private async recordOcrPageReads(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    args: { format: string; isPdf: boolean; winningText: string; candidate: ExtractedCandidate; sourcePath: string; sandboxedRoute?: boolean },
    signal?: AbortSignal,
  ): Promise<number[]> {
    if (!qualityAllowsPageReading(state.run.pipeline.quality)) return [];
    if (args.candidate.ocrCharged) return [...(args.candidate.ocrPages ?? [])].sort((a, b) => a - b);
    const hasWords = (text: string | null | undefined) => /[\p{L}\p{N}]/u.test(ocrLedgerPageText(text));
    const pages = new Set<number>();
    let reported = false;
    if (args.format === "image") {
      // Images are read only by the OCR engine, which charges its own pages; any other winner read nothing.
    } else if (args.isPdf) {
      const pageCount = Math.max(1, Math.trunc(document.pageCount) || 1);
      const sandboxed = args.sandboxedRoute === true || args.candidate.label === VM_PDF_EXTRACTOR_ID;
      if (args.candidate.ocrPages) {
        reported = true;
        for (const page of args.candidate.ocrPages) if (Number.isSafeInteger(page) && page >= 1 && page <= pageCount) pages.add(page);
      } else if (sandboxed) {
        console.log(`[ocr-ledger] document=${document.id} extractor=${args.candidate.label} reported no OCR pages; none recorded`);
      } else if (candidateRanUnreportedOcr(args.candidate)) {
        const extracted = splitFormFeedPages(args.winningText, pageCount);
        if (!extracted) {
          console.log(`[ocr-ledger] document=${document.id} extractor=${args.candidate.label} text has no reliable page breaks; no OCR reads recorded`);
        } else if (extracted.some((page) => hasWords(page))) {
          try {
            const native = await this.nativeTextLayerPages(state, document, args.sourcePath, pageCount, signal);
            if (native) {
              for (let page = 1; page <= pageCount; page += 1) {
                if (!hasWords(native[page - 1]) && hasWords(extracted[page - 1])) pages.add(page);
              }
            } else {
              this.ocrLedgerProbeFailed(document, args.candidate.label, "native text layer unavailable");
            }
          } catch (error) {
            rethrowIfTeardown(error);
            if (signal?.aborted) throw error;
            this.ocrLedgerProbeFailed(document, args.candidate.label, error instanceof Error ? error.message : String(error));
          }
        }
      }
    }
    for (const pageNumber of [...pages].sort((a, b) => a - b)) {
      state.usageLedger.chargeOcrPage({ documentId: document.id, pageNumber, readBy: reported ? "page-ocr" : "pdf-ocr", model: args.candidate.label });
    }
    return [...pages].sort((a, b) => a - b);
  }

  /** A text-layer probe failed for an OCR-capable winner: its scanned-page reads go unbilled, so say so loudly. */
  private ocrLedgerProbeFailed(document: import("../models.js").Document, extractor: string, reason: string): void {
    console.warn(`[ocr-ledger] probe-failed document=${document.id} extractor=${extractor} reason=${reason.slice(0, 300)}; scanned-page OCR reads are not recorded`);
    pushPerfMetric({ metric: "ocr-ledger-probe-failed", value: 1, unit: "count", tags: ["ocr-ledger", extractor], metadata: { documentId: document.id } });
  }

  /** The PDF's own text layer per page (page facts' pdftotext run, else one run here), or null when neither is available. */
  private async nativeTextLayerPages(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    sourcePath: string,
    pageCount: number,
    signal?: AbortSignal,
  ): Promise<string[] | null> {
    const fromFacts = await this.textLayerPages(state, document);
    if (fromFacts && fromFacts.length >= pageCount) return fromFacts;
    const plan = await this.runner.pageText(sourcePath, pageCount);
    if (!plan.available) return null;
    const result = await this.runner.run({ ...plan, pages: pageCount, timeoutMs: OCR_LEDGER_PROBE_TIMEOUT_MS }, signal);
    return splitFormFeedPages(result.stdout, pageCount);
  }

  /**
   * Raster evidence for classify-route: PDFs get page triage (`pdfimages`), and with routing v2
   * an uploaded image gets one full-page raster page (`image-file`). Null when vision fallback is
   * off or the format has none.
   */
  async recordDocumentImageEvidence(
    document: import("../models.js").Document,
    sourcePath: string,
    winningText: string,
    state: import("../pipeline/pipeline.js").WorkflowState,
    source: { isPdf: boolean; format: string },
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!state.run.pipeline.visionFallback) return null;
    if (source.isPdf) return await this.recordPageImageEvidence(document, sourcePath, winningText, state, signal);
    if (source.format === "image" && resolveRunRoutingV2(state)) {
      return await this.storePageImageEvidence(document, state, imageFilePageEvidence(), "image-file");
    }
    return null;
  }

  /**
   * (File bytes - every embedded image's bytes) / pages, from page facts' whole-document
   * `pdfimages -list` run; null when that listing is missing, failed or stops short of the last
   * page (the drawn-content hint then stays off rather than counting unlisted images as drawing).
   */
  private async drawnBytesPerPage(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    sourcePath: string,
  ): Promise<number | null> {
    const pageCount = Math.max(1, document.pageCount);
    const listing = this.imageListings.get(this.imageListingKey(state, document));
    if (!listing || listing.lastPage < pageCount) return null;
    const stdout = await listing.stdout.catch(() => null);
    if (stdout === null) return null;
    const fileBytes = await stat(sourcePath).then((info) => info.size).catch(() => null);
    return drawnBytesPerPage(fileBytes, totalEmbeddedImageBytes(stdout), pageCount);
  }

  private async storePageImageEvidence(
    document: import("../models.js").Document,
    state: import("../pipeline/pipeline.js").WorkflowState,
    pages: PageImageEvidence[],
    source: PageImageEvidenceArtifact["source"],
    drawnBytesPerPage: number | null = null,
  ): Promise<string> {
    const artifact: PageImageEvidenceArtifact = {
      documentId: document.id,
      source,
      sparsePageWords: SPARSE_PAGE_WORDS,
      drawnBytesPerPage,
      pages,
    };
    const key = `${runArtifactRoot(state.run, document.userId)}/page-image-evidence/${document.id}.json`;
    await this.storage.putJson(key, artifact);
    console.log(
      `[extract-debug] document=${document.id} pageImageEvidence source=${source} sparsePages=${pages.length} ` +
        `withImages=${pages.filter((page) => page.imageCount > 0).length}`,
    );
    return this.storage.uri(key);
  }

  /**
   * Raster evidence for PDF pages with no or almost no native text (see
   * lib/page-image-evidence.ts), persisted for classify-route. Optional: any failure
   * leaves triage on text evidence alone.
   */
  private async recordPageImageEvidence(
    document: import("../models.js").Document,
    sourcePath: string,
    winningText: string,
    state: import("../pipeline/pipeline.js").WorkflowState,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const pageTexts = pageAlignedTexts(winningText, Math.max(1, document.pageCount));
    if (!pageTexts) return null;
    try {
      const pages = await collectPageImageEvidence({
        runner: this.runner,
        sourcePath,
        pageTexts,
        signal,
        sharedImagesList: this.imageListings.get(this.imageListingKey(state, document)),
        // Evidence routing counts native words from the PDF's own text layer, so an OCR'd scan stays sparse, and
        // judges the layer's quality (a suspect layer is cross-checked against an OCR of its page).
        ...(resolveRunRoutingV2(state)
          ? {
              textLayerPages: await this.textLayerPages(state, document),
              // No OCR cross-check of suspect text layers: it was tuned against the previous recogniser and stays off until re-tuned
              // for the PP-OCR recogniser (docs/page-text-layer-quality.md). Suspect layers stay unverified.
            }
          : {}),
      });
      if (!pages) return null;
      return await this.storePageImageEvidence(document, state, pages, "pdfimages",
        await this.drawnBytesPerPage(state, document, sourcePath));
    } catch (error) {
      rethrowIfTeardown(error);
      if (signal?.aborted) throw error;
      console.warn(
        `[extract-markdown] page image evidence unavailable document=${document.id}: ${formatLogError(error)}`,
      );
      return null;
    }
  }

  /**
   * Structural page layout (pdf-layout-facts@1: image placement and stream facts, words inside images, tables and ruled
   * grids) collected in the parser sandbox by the open layout walker, persisted for classify-route. Optional: any failure
   * leaves routing without layout facts, which never authorizes a read. `DOCSLURP_PDF_LAYOUT_FACTS=off` skips it.
   */
  private async recordPageLayoutFacts(
    document: import("../models.js").Document,
    sourcePath: string,
    winningText: string,
    state: import("../pipeline/pipeline.js").WorkflowState,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (process.env.DOCSLURP_PDF_LAYOUT_FACTS === "off") return null;
    const pageTexts = pageAlignedTexts(winningText, Math.max(1, document.pageCount));
    if (!pageTexts) return null;
    const startedAt = Date.now();
    const pages = await collectPageLayoutFacts({
      runner: this.runner, sourcePath, pageCount: document.pageCount, markdown: pageTexts.join("\f"), signal,
    });
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    if (!pages) return null;
    return await this.storePageLayoutFacts(document, state, pages, "parser-sandbox", Date.now() - startedAt);
  }

  private async storePageLayoutFacts(
    document: import("../models.js").Document,
    state: import("../pipeline/pipeline.js").WorkflowState,
    pages: Map<number, import("../lib/page-layout-facts.js").PageLayoutFacts>,
    source: "parser-sandbox" | "vm-pdf" | "vm-pdf-facts" | "image-ocr",
    ms: number | null = null,
  ): Promise<string> {
    const key = `${runArtifactRoot(state.run, document.userId)}/page-layout-facts/${document.id}.json`;
    await this.storage.putJson(key, {
      version: "pdf-layout-facts@1", documentId: document.id, source,
      pages: [...pages.entries()].map(([pageNumber, page]) => ({ pageNumber, known: true, ...page })),
    });
    console.log(`[extract-debug] document=${document.id} pageLayoutFacts source=${source} pages=${pages.size}${ms === null ? "" : ` ms=${ms}`}`);
    return this.storage.uri(key);
  }

  private async describeExtractorMarkdown(
    candidate: ExtractedCandidate,
    signal?: AbortSignal,
  ): Promise<{ uri: string; sha256: string | null; bytes: number | null }> {
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of createReadStream(candidate.tempTextPath, { signal })) {
        hash.update(chunk);
        bytes += chunk.byteLength;
      }
    } catch (error) {
      rethrowIfTeardown(error);
      if (signal?.aborted) throw signal.reason ?? error;
      console.warn("[extract-markdown] output fingerprint unavailable", formatLogError(error));
      return { uri: candidate.textUri, sha256: null, bytes: null };
    }
    return { uri: candidate.textUri, sha256: hash.digest("hex"), bytes };
  }

  /**
   * Write the validated page facts as `<artifact root>/doppler/<document>/images/page-facts.jsonl` (dopplerFolderKey, the
   * document's own tenant-scoped root). Best effort: a failed write leaves no slot, and routing keeps its database rows.
   */
  private async storeDopplerPageFactsFile(
    document: import("../models.js").Document,
    runId: string,
    facts: import("../lib/doppler-page-facts.js").DopplerPageFactsDocument,
  ): Promise<{ uri: string; sha256: string; bytes: number } | null> {
    const key = dopplerFolderKey(document, runId, "pageFacts");
    try {
      const body = Buffer.from(dopplerPageFactsJsonl(facts), "utf8");
      await this.storage.putBytes(key, body, "text/plain; charset=utf-8");
      console.log(`[extract-debug] document=${document.id} dopplerPageFacts pages=${facts.summary.pagesKnown} failed=${facts.summary.pagesFailed} dropped=${facts.summary.linesDropped} complete=${facts.summary.complete} bytes=${body.byteLength}`);
      return { uri: this.storage.uri(key), sha256: createHash("sha256").update(body).digest("hex"), bytes: body.byteLength };
    } catch (error) {
      rethrowIfTeardown(error);
      console.warn(`[extract-markdown] page facts not stored document=${document.id}: ${formatLogError(error)}`);
      return null;
    }
  }

  /**
   * Write the validated furniture as `<artifact root>/doppler/<document>/furniture.jsonl` (dopplerFolderKey, the document's
   * own tenant-scoped root). Best effort: a failed write leaves no slot, and structured extraction reads the Markdown alone.
   */
  private async storeDopplerFurnitureFile(
    document: import("../models.js").Document,
    runId: string,
    furniture: import("../lib/doppler-furniture.js").DopplerFurnitureDocument,
  ): Promise<{ uri: string } | null> {
    const key = dopplerFolderKey(document, runId, "furniture");
    try {
      const body = Buffer.from(dopplerFurnitureJsonl(furniture), "utf8");
      await this.storage.putBytes(key, body, "text/plain; charset=utf-8");
      console.log(`[extract-debug] document=${document.id} dopplerFurniture lines=${furniture.lines.length} truncated=${furniture.truncated} bytes=${body.byteLength}`);
      return { uri: this.storage.uri(key) };
    } catch (error) {
      rethrowIfTeardown(error);
      console.warn(`[extract-markdown] furniture not stored document=${document.id}: ${formatLogError(error)}`);
      return null;
    }
  }

  /**
   * Why this PDF is kept off the host, or null when it is not: `sandboxed-pdf-deployment` when the deployment is sandboxed
   * (registry.resolve then refuses any other extractor, so the PDF goes to vm-pdf or fails), `sandboxed-pdf-route` when the
   * project's order names vm-pdf on a deployment that would otherwise parse on the host. Host-side evidence probes are
   * skipped in both cases, even if a later fallback wins.
   */
  private pdfSandboxReason(format: string, configured: Partial<Record<string, string[]>>): "sandboxed-pdf-deployment" | "sandboxed-pdf-route" | null {
    if (format !== "pdf") return null;
    if (resolvePdfExtractorSetting() === VM_PDF_EXTRACTOR_ID || sandboxedPdfConfigured()) return "sandboxed-pdf-deployment";
    return this.tryResolveExtractorOrder(format, configured).includes(VM_PDF_EXTRACTOR_ID) ? "sandboxed-pdf-route" : null;
  }

  /**
   * Routing evidence from the winning sandboxed candidate's Doppler page facts (DOCSLURP_DOPPLER_PAGE_FACTS=use), in place of
   * the host probes this route never runs: page-image evidence for classify-route (vision fallback on) and the ingest report's
   * per-page source rows. Fails closed: another mode, another winner, or facts that do not cover every page of the host's own
   * count with the families needed (lib/doppler-page-facts-evidence.ts) build nothing, and the route goes without, as before.
   * No size or read is recorded, and no page charge reads the rows' scan facts (their text and area equivalents do raise
   * billing_pages, db/page-equivalents.ts); a run without a page billing pin gets no rows (runHasNoPageBillingPin). Never throws
   * on facts; a storage failure is logged and the evidence is skipped.
   */
  private async recordDopplerFactsEvidence(
    document: import("../models.js").Document,
    state: import("../pipeline/pipeline.js").WorkflowState,
    candidate: ExtractedCandidate,
    winningText: string,
    modelReadPages: ReadonlySet<number> = new Set(),
    ocrRulings: ReadonlyMap<number, OcrPageRulings> = new Map(),
  ): Promise<{ pageImageEvidenceUri: string | null; layoutFacts?: ExtractedCandidate["layoutFacts"]; stats: Record<string, unknown> }> {
    const skipped = (reason: string) => {
      console.log(`[doppler-page-facts] document=${document.id} evidence=skipped reason=${reason}`);
      return { pageImageEvidenceUri: null, stats: { status: "skipped", reason } };
    };
    const mode = dopplerPageFactsMode();
    const smartestRouting = mode === "store" && ladderSkipsOcr(state.run.pipeline)
      && state.run.pipeline.visionFallback && resolveRunRoutingV2(state)
      && process.env.DOCSLURP_SMARTEST_PDF_ROUTING === "on";
    if (mode !== "use" && !smartestRouting) return skipped(`mode-${mode}`);
    if (candidate.label !== VM_PDF_EXTRACTOR_ID || !candidate.pageFacts) return skipped("no-facts");
    // The host's own measured count; never coerced: without one, facts have nothing to be checked against.
    const pageCount = document.pageCount;
    if (!Number.isSafeInteger(pageCount) || pageCount < 1) return skipped("no-host-page-count");
    // One check (coverage, page alignment, agreement with the extracted text) for both the evidence and the rows.
    const ocrPages = new Set([...(candidate.ocrPages ?? []), ...modelReadPages]);
    const check = checkDopplerFactsEvidence({ facts: candidate.pageFacts, pageCount, pageTexts: () => pageAlignedTexts(winningText, pageCount), ocrPages });
    if (!check.ok) {
      if (check.reason === "words-disagree") console.warn(`[doppler-page-facts] document=${document.id} facts disagree with the extracted text page=${check.page}`);
      return skipped(check.reason);
    }
    let pageImageEvidenceUri: string | null = null;
    let evidencePages = 0;
    let evidenceReason: string | null = null;
    try {
      if (!state.run.pipeline.visionFallback) evidenceReason = "vision-fallback-off";
      else {
        const fastest = ladderForbidsVision(state.run.pipeline);
        // A share cap on Vision hands the pages above it to the OCR engine, which reads such a page worse than its layer.
        const unmappedGlyphs = ladderSkipsOcr(state.run.pipeline) && effectiveLadder(state.run.pipeline).aboveOcr === undefined;
        const pages = pageImageEvidenceFromCheckedFacts(check.checked, { unmappedGlyphs })
          ?.filter((page) => !fastest || !ocrPages.has(page.pageNumber));
        if (pages?.length) {
          pageImageEvidenceUri = await this.storePageImageEvidence(document, state, pages, DOPPLER_FACTS_EVIDENCE_SOURCE);
          evidencePages = pages.length;
        }
      }
    } catch (error) {
      rethrowIfTeardown(error);
      console.warn(`[doppler-page-facts] document=${document.id} page-image evidence not stored: ${formatLogError(error)}`);
      evidenceReason = "store-failed";
    }
    // A run without a page billing pin gets no facts rows for one more release: an earlier release's worker completing it would
    // bill pages without text bytes Rich from them (runHasNoPageBillingPin says when this goes).
    const unpinned = runHasNoPageBillingPin(state);
    const rows = unpinned || mode !== "use" ? [] : pageFactRowsFromCheckedFacts(check.checked, { documentId: document.id, runId: state.run.id });
    await recordPageFacts(state, rows);
    console.log(`[doppler-page-facts] document=${document.id} evidence=built pages=${pageCount} evidencePages=${evidencePages} rows=${rows.length}${unpinned ? " rows-skipped=legacy-billing" : ""}`);
    const mathRead = candidate.plan.sandboxedPdf ? sandboxedPdfPageFactsMathRead(candidate.plan.sandboxedPdf) : false;
    // Smartest routing also carries Doppler's count of untrusted text-layer tables (classify-route TEXT_LAYER_TABLES_TRUSTED_SIGNAL).
    let layoutFacts = smartestRouting
      ? withTableTrust(candidate.layoutFacts
        ? withEncodingRoutes(withScanLayerFacts(candidate.layoutFacts, check.checked.facts), check.checked.facts, { mathRead }).layout
        : pageLayoutFactsFromDopplerFacts(check.checked.facts, { mathRead }), check.checked.facts)
      : undefined;
    const mixedRegions = mixedRasterRegionsEnabled() && ladderSkipsOcr(state.run.pipeline) && state.run.pipeline.visionFallback;
    const tableRegions = tableRegionReadsAllowed(state.run.pipeline) && state.run.pipeline.visionFallback;
    // A page preview is a host render, independent of OCR and paid region reads. Only
    // request it for aligned text pages with a table missing from the native result.
    const previewTexts = state.run.pipeline.pageImages !== false && state.run.pipeline.preserveImages !== false
      ? pageAlignedTexts(winningText, pageCount) : null;
    if (mixedRegions || tableRegions || previewTexts) {
      const measured = pageLayoutFactsFromDopplerFacts(check.checked.facts);
      const base = layoutFacts ?? candidate.layoutFacts ?? measured;
      // A scanned page's table region is Fastest's: Smartest reads the scan whole, never as a region.
      const texts = tableRegions && ocrPages.size && ladderForbidsVision(state.run.pipeline) ? pageAlignedTexts(winningText, pageCount) : null;
      // Auto reads no page whole: a born-digital page whose text layer holds a table gets a read of its tables instead.
      const textTables = tableRegions && ladderForbidsVision(state.run.pipeline) && readAutoTextTableReads();
      const alignedTablePages = tableRegions ? (previewTexts ?? texts ?? pageAlignedTexts(winningText, pageCount)) : null;
      let enriched: typeof base | undefined;
      const counts: Record<string, number> = {};
      for (const [pageNumber, layout] of measured) {
        const facts = check.checked.facts.pages.get(pageNumber);
        if (previewTexts) {
          const text = previewTexts[pageNumber - 1] ?? "";
          const encoding = facts && pageEncodingRoute(facts);
          if (facts && !ocrPages.has(pageNumber) && text.trim() && encoding?.status === "known"
              && (encoding.route.rasterTableCandidate || encoding.route.tableFlags.includes("outlined-text-grid") || discoverTableRegion(facts) || uncroppableTableRegion(facts))
              && !pageHoldsAnyTable(text)) {
            enriched ??= new Map(base);
            enriched.set(pageNumber, { ...(base.get(pageNumber) ?? layout), tablePreview: true });
          }
          // A refused or skipped read must still leave the original visible. Keep
          // the preview independent of selection for a paid region read.
          if (!tableRegions && !mixedRegions) continue;
        }
        // A table region (facts-routed, lib/table-region.ts) comes first: it is the narrower read. A scanned page OCR read is
        // a table region when it holds no table already and its OCR text reads like a flattened table or the OCR boundary
        // counted table rulings on it.
        let region: NonNullable<typeof layout.mixedRasterRegion> | null = null;
        if (tableRegions && facts) {
          if (!ocrPages.has(pageNumber)) {
            const pageText = alignedTablePages?.[pageNumber - 1] ?? "";
            region = selectBornDigitalTableRegion(facts, pageText, { textTables, aligned: alignedTablePages !== null });
          } else if (texts) {
            const text = texts[pageNumber - 1] ?? "";
            region = pageHoldsAnyTable(text) ? null : scanTableRegion(facts, text, ocrRulings.get(pageNumber));
          }
        }
        if (!region && mixedRegions && !ocrPages.has(pageNumber)) region = discoverMixedRasterRegion(layout) || null;
        if (!region) continue;
        counts[region.source ?? "mixed"] = (counts[region.source ?? "mixed"] ?? 0) + 1;
        enriched ??= new Map(base);
        enriched.set(pageNumber, { ...(enriched.get(pageNumber) ?? base.get(pageNumber) ?? layout), mixedRasterRegion: region });
      }
      if (Object.keys(counts).length) console.log(`[table-region] document=${document.id} regions=${JSON.stringify(counts)}`);
      layoutFacts = enriched ?? layoutFacts;
    }
    return {
      pageImageEvidenceUri,
      layoutFacts,
      stats: {
        status: "built", pages: pageCount, evidencePages, rows: rows.length,
        ...(evidenceReason ? { evidenceSkipped: evidenceReason } : {}), ...(unpinned ? { rowsSkipped: "legacy-billing" } : {}),
      },
    };
  }

  /** Host PDF evidence the sandboxed route does without; logged with the reason so the gap is visible. */
  private skipHostPdfEvidence(document: import("../models.js").Document, what: "page-facts" | "page-image-evidence", reason: string | null): null {
    console.log(`[extract-debug] document=${document.id} ${what}=skipped reason=${reason ?? "sandboxed-pdf-route"}`);
    return null;
  }

  /** Text-layer bytes and image counts per page (PDF), or one image page (image files). */
  private async recordSourcePageFacts(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    format: string,
    signal?: AbortSignal,
    sandboxedPdfRoute = false,
    sandboxReason: string | null = null,
  ): Promise<void> {
    if (!pageFactsEnabled() || !state.store) return;
    if (format === "pdf" && sandboxedPdfRoute) {
      this.skipHostPdfEvidence(document, "page-facts", sandboxReason);
      return;
    }
    // A resumed run skips a completed extraction; its facts were recorded then.
    if (state.documentStage(document.id, this.name)?.status === "completed") return;
    try {
      if (format === "image") {
        await recordPageFacts(state, [{
          documentId: document.id, runId: state.run.id, pageNumber: 1,
          textBytes: 0, wordCount: 0, imageCount: 1, factsSource: "image-file",
        }]);
        return;
      }
      if (format !== "pdf") return;
      const source = await this.sources.get(document);
      const rows = await probePdfPageFacts({
        runner: this.runner,
        sourcePath: source.path,
        documentId: document.id,
        runId: state.run.id,
        pageCount: Math.max(1, document.pageCount),
        signal,
        // Page triage (recordPageImageEvidence) reuses this pdfimages run instead of a second one.
        onImagesList: (listing) => this.imageListings.set(this.imageListingKey(state, document), listing),
        onPageText: (listing) => this.textLayerListings.set(this.imageListingKey(state, document), listing),
      });
      await recordPageFacts(state, rows);
    } catch (error) {
      rethrowIfTeardown(error);
      console.warn(`[page-facts] skipped document=${document.id}: ${formatLogError(error)}`);
    }
  }

  private async extractCandidate(
    extractor: PreparedExtractor,
    textKey: string,
    sourceTempFile: string,
    signal?: AbortSignal,
    graphContext?: CandidateContext,
  ): Promise<ExtractedCandidate> {
    return extractor.execute(this.candidateExecutors(graphContext), textKey, sourceTempFile, signal);
  }

  private candidateExecutors(
    graphContext?: CandidateContext,
  ): CandidateExecutors {
    return {
      stream: (plan, label, key, abort) => this.extractStreamCandidate(plan, label, key, abort),
      file: (plan, label, key, outputPath, abort) => this.extractFileCandidate(plan, label, key, outputPath, abort, graphContext?.documentId),
      graph: (candidate, key, source, abort) => this.extractGraphCandidate(candidate, key, source, graphContext, abort),
      markdownFile: (candidate, key, outputPath) => this.uploadMarkdownFileCandidate(candidate, key, outputPath),
      ocr: (candidate, key, source, abort) => this.extractOcrCandidate(candidate, key, source, graphContext, abort),
    };
  }

  /**
   * An image's text from the OCR engine (every frame of a multi-frame TIFF, pages joined by form feeds), read in the
   * configured boundary and charged per page there. Escalation reads go through the guarded vision path. Any refusal or
   * failure throws: the stage fails the image rather than handing it to another reader.
   */
  private async extractOcrCandidate(
    extractor: PreparedExtractor,
    textKey: string,
    sourcePath: string,
    context: CandidateContext | undefined,
    signal?: AbortSignal,
  ): Promise<ExtractedCandidate> {
    if (!context?.state) throw new Error("ocr extraction requires the run state");
    const state = context.state;
    // The read starts a VM: authorized before it (cost cap, balance for its OCR page), not only after the frames are counted.
    await authorizeImageRead(state, context.documentId);
    const result = await ocrDocument({ checkpointStorage: this.storage,
      runner: this.runner,
      state,
      documentId: context.documentId,
      source: sourcePath,
      kind: "image",
      mimeType: context.mimeType ?? null,
      ...(context.ocrLanguage ? { languageSetting: context.ocrLanguage } : {}),
      hostedReader: createHostedOcrReader({ state, cfg: this.cfg, runner: this.runner }),
      stage: this.name,
      // Each frame read is a page of the document (intake counted the image as one): recorded, and its extra OCR frames checked
      // against the balance, before anything is charged.
      beforeCharging: (frames) => authorizeImageFrames(state, context.documentId, this.name, frames),
      // The VM reads no more frames than the run can pay for.
      frameBudget: (max) => affordableImageFrames(state, context.documentId, max),
      refuseUnfundedFrames: (budget) => refuseUnfundedImageFrames(state, context.documentId, this.name, budget),
      // Its bounded rendition of each frame is the only pixels of this upload the worker ever decodes (page-image embedding).
      rendition: PAGE_RENDITION,
      ...(signal ? { signal } : {}),
    });
    const owner = state.documents.find((candidate) => candidate.id === context.documentId);
    let renditions = 0;
    for (const page of result.pages) {
      if (!owner || !page.rendition) continue;
      await this.storage.putBytes(pageRenditionKey(owner, page.pageNumber), page.rendition.bytes, "application/octet-stream");
      renditions += 1;
    }
    if (owner && renditions < result.pages.length) {
      console.warn(`[ocr] document=${context.documentId} renditions=${renditions}/${result.pages.length}: pages without one get no page-image vectors`);
    }
    const markdown = result.pages.map((page) => withoutPageBreaks(page.text)).join("\f");
    // An uploaded image bills one page a frame on every option (owner decision 2026-12-07): its OCR text and decoded area
    // are not measured for billing.
    const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-extract-ocr-"));
    const outputPath = path.join(scratchDir, "ocr.md");
    try {
      await writeFile(outputPath, markdown, "utf8");
      const candidate = await this.uploadMarkdownFileCandidate(extractor, textKey, outputPath);
      const frame = result.pages.length === 1 ? result.pages[0] : undefined;
      const imageRulings = frame?.rulings;
      const trustTables = frame?.reader.startsWith("page-reader:") && autoScanPageReaderTableMode() === "reader";
      return { ...candidate, ocrPages: result.chargedPages, ocrCharged: true, ...(trustTables ? { imageReaderTables: true as const } : {}), ...(imageRulings ? { imageRulings } : {}) };
    } catch (error) {
      await rm(scratchDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Fast keeps an image unread (no OCR on Fast): a stand-in extractor whose empty Markdown keeps the image as its page
   * image. It is never a stand-in for OCR that failed or is off; those fail the document. When the project cannot use
   * vision either, the image is unreadable: fail naming that cause. The raw diagnostic stays in the stored error and
   * logs; `publicDocumentError` never shows it to users.
   */
  private textlessImageExtractor(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document,
    cause: string,
    keptOnPurpose = false,
  ): PreparedExtractor {
    const pipeline = state.run.pipeline;
    // Fast (or an Auto ladder cap) keeps the image as its page image on purpose; nothing has to read it.
    const keptAsImage = keptOnPurpose || !qualityAllowsPageReading(pipeline.quality);
    const visionAllowed =
      pipeline.visionFallback &&
      isProviderCallAllowed(pipeline.privacyMode, visionCall(resolveVisionRoute(pipeline.vision)));
    if (!visionAllowed && !keptAsImage) {
      console.error(
        `[extract-error] stage=${this.name} document=${document.id} image-unreadable ` +
          `visionFallback=${pipeline.visionFallback} privacyMode=${pipeline.privacyMode} cause=${cause}`,
      );
      throw new Error(`${DOCUMENT_FAILURE_MARKERS.imageNeedsVision} (${cause})`);
    }
    console.warn(
      `[extract-debug] stage=${this.name} document=${document.id} textless-image-to-vision cause=${cause}`,
    );
    const plan: CommandPlan = { binary: "in-process:image-textless", args: [], available: true };
    return {
      label: "image-textless",
      plan,
      tableAware: false,
      execute: async (_executors, textKey) => {
        const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-extract-"));
        const tempTextPath = path.join(scratchDir, "image-textless.md");
        try {
          await writeFile(tempTextPath, "", "utf8");
          await this.storage.putBytes(textKey, new Uint8Array(0), "text/markdown; charset=utf-8");
        } catch (error) {
          await rm(scratchDir, { recursive: true, force: true });
          throw error;
        }
        return { label: "image-textless", plan, textKey, textUri: this.storage.uri(textKey), tempTextPath };
      },
    };
  }

  /** Upload Markdown an in-process extractor (e.g. JSON/JSONL) already wrote locally. */
  private async uploadMarkdownFileCandidate(
    extractor: PreparedExtractor,
    textKey: string,
    outputPath: string,
  ): Promise<ExtractedCandidate> {
    const upload = this.storage.createMultipartUploadStream(textKey, "text/markdown; charset=utf-8");
    await pipeline(createReadStream(outputPath), upload.writable);
    await upload.done;
    return {
      label: extractor.label,
      plan: extractor.plan,
      textKey,
      textUri: this.storage.uri(textKey),
      tempTextPath: outputPath,
    };
  }

  private async extractGraphCandidate(
    extractor: PreparedExtractor,
    textKey: string,
    sourcePath: string,
    context?: CandidateContext,
    signal?: AbortSignal,
  ): Promise<ExtractedCandidate> {
    if (!context) throw new Error("graph-local requires source hash and page count");
    const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-extract-graph-"));
    try {
      const graph = await runLocalPdfArtifactGraph({
        sourcePath,
        sourceDocumentId: context.documentId,
        sha256: context.sourceHash,
        pageCount: context.pageCount,
        targetKinds: ["document/markdown"],
        scratchDir,
        ocrLanguage: context.ocrLanguage,
        signal,
      });
      const markdown = graph.targets.find((artifact) => artifact.kind === "document/markdown");
      if (!markdown) throw new Error("graph-local produced no document/markdown artifact");
      const upload = this.storage.createMultipartUploadStream(textKey, "text/markdown; charset=utf-8");
      await pipeline(createReadStream(markdown.uri), upload.writable);
      await upload.done;
      return {
        label: extractor.label,
        plan: extractor.plan,
        textKey,
        textUri: this.storage.uri(textKey),
        tempTextPath: markdown.uri,
        ...(graph.ocrPages?.length ? { ocrPages: [...graph.ocrPages] } : {}),
      };
    } catch (error) {
      await rm(scratchDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async extractStreamCandidate(
    plan: CommandPlan,
    label: string,
    textKey: string,
    signal?: AbortSignal,
  ): Promise<ExtractedCandidate> {
    const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-extract-"));
    const tempTextPath = path.join(scratchDir, `${label}.txt`);
    const fileWriter = createWriteStream(tempTextPath);
    const upload = this.storage.createMultipartUploadStream(
      textKey,
      "text/markdown; charset=utf-8",
    );
    const fanout = new FanoutWritable([fileWriter, upload.writable]);

    try {
      await this.runner.runToWritable(plan, fanout, signal);
      if (!fanout.writableFinished) {
        await once(fanout, "finish");
      }
      await upload.done;
      return {
        label: label,
        plan: plan,
        textKey,
        textUri: this.storage.uri(textKey),
        tempTextPath,
      };
    } catch (error) {
      await upload.done.catch(() => undefined);
      await rm(scratchDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async extractFileCandidate(
    plan: CommandPlan,
    label: string,
    textKey: string,
    outputPath: string,
    signal?: AbortSignal,
    documentId?: string,
  ): Promise<ExtractedCandidate> {
    try {
      await this.runner.run(plan, signal);
    } catch (error) {
      // The job failed, but the provider may have salvaged the shards that finished (`error.figures`, #464): stored now,
      // idempotently (conditional creates, pending → stored), so a retry or a resume restarts from them. Then rethrown.
      await this.storeSalvagedFigures(plan, label, textKey, outputPath, signal);
      throw error;
    }
    // Provider output is untrusted: a regular file of bounded size, checked before anything reads it.
    if (plan.sandboxedPdf) await assertSandboxedPdfMarkdownBounded(outputPath);
    // Figures first: stored (pending, then stored, per step) and recorded in the ledger before anything else can fail.
    const earlyContext = plan.sandboxedPdf ? this.earlyFigureContext.get(plan.sandboxedPdf) : undefined;
    if (plan.sandboxedPdf?.figures && earlyContext) {
      this.earlyFigureContext.delete(plan.sandboxedPdf);
      const outcome = sandboxedPdfFigures(plan.sandboxedPdf);
      if (outcome) {
        const early = await this.storeWinningDopplerFiguresOnly({
          document: earlyContext.document, runId: earlyContext.state.run.id,
          candidate: { label, plan, textKey, textUri: this.storage.uri(textKey), tempTextPath: outputPath, figures: { dir: plan.sandboxedPdf.figures.dir, outcome } } as ExtractedCandidate,
          markdown: await readFile(outputPath, "utf8"), signal: earlyContext.signal,
          ledger: figureLedgerHooks(earlyContext.state, earlyContext.document.id),
          committedUris: committedDocumentUris(earlyContext.state, earlyContext.document.id),
        });
        this.earlyFigures.set(plan.sandboxedPdf, early);
      }
    }
    // VM image output: put each routed-in image's reference at its reading-order position before the Markdown is stored.
    if (plan.sandboxedPdf?.embeddedImages) {
      if (!documentId) throw new Error("VM image references need the document id");
      const images = await requireSandboxedPdfProvider().embeddedImages!.read(outputPath, signal);
      await anchorImageMarkdownFile({ markdownPath: outputPath, images, sourceDocumentId: documentId });
    }

    const upload = this.storage.createMultipartUploadStream(
      textKey,
      "text/markdown; charset=utf-8",
    );
    await pipeline(createReadStream(outputPath), upload.writable);
    await upload.done;
    const ocrPages = plan.sandboxedPdf ? sandboxedPdfOcrPages(plan.sandboxedPdf) : undefined;
    const layoutFacts = plan.sandboxedPdf ? sandboxedPdfLayoutFacts(plan.sandboxedPdf) : undefined;
    const layoutFactsSource = plan.sandboxedPdf ? sandboxedPdfLayoutFactsSource(plan.sandboxedPdf) : undefined;
    const layoutWalkerUnknown = plan.sandboxedPdf ? sandboxedPdfLayoutWalkerUnknown(plan.sandboxedPdf) : undefined;
    const layoutGrids = plan.sandboxedPdf ? sandboxedPdfGridSettlement(plan.sandboxedPdf) : undefined;
    if (layoutGrids && layoutGrids.unknown > 0) console.log(`[extract-tables] grids unknown pages=${layoutGrids.unknown} fromFacts=${layoutGrids.fromFacts} filled=${layoutGrids.filled}`);
    const pageFacts = plan.sandboxedPdf ? sandboxedPdfPageFacts(plan.sandboxedPdf) : undefined;
    const furniture = plan.sandboxedPdf ? sandboxedPdfFurniture(plan.sandboxedPdf) : undefined;
    const figureOutcome = plan.sandboxedPdf?.figures ? sandboxedPdfFigures(plan.sandboxedPdf) : undefined;

    return {
      label,
      plan,
      textKey,
      textUri: this.storage.uri(textKey),
      tempTextPath: outputPath,
      ...(ocrPages ? { ocrPages: [...ocrPages] } : {}),
      ...(layoutFacts ? { layoutFacts, ...(layoutFactsSource ? { layoutFactsSource } : {}) } : {}),
      ...(layoutWalkerUnknown ? { layoutWalkerUnknown } : {}),
      ...(layoutGrids ? { layoutGrids } : {}),
      ...(pageFacts ? { pageFacts } : {}),
      ...(furniture ? { furniture } : {}),
      ...(plan.sandboxedPdf?.figures && figureOutcome ? { figures: { dir: plan.sandboxedPdf.figures.dir, outcome: figureOutcome, ...(plan.sandboxedPdf.figures.charts ? { charts: true } : {}) } } : {}),
    };
  }

  private async sanitizeCandidateArtifact(
    candidate: ExtractedCandidate,
  ): Promise<string> {
    const original = await readFile(candidate.tempTextPath, "utf8");
    const sanitized = sanitizeExtractedMarkdown(original);
    // Doppler's tables: a two-line header it split becomes one header row, a list it laid out in columns a list again.
    // Its HTML tables are scanned in the parser VM in the service profile (table-routing-vm.ts), never on this host.
    const tables = DOPPLER_PDF_EXTRACTORS.has(candidate.label) ? await repairDocumentTables(sanitized.markdown, this.runner) : null;
    if (tables && tables.stats.pages > 0) {
      console.log(`[extract-tables] extractor=${candidate.label} htmlPages=${tables.stats.pages} unscanned=${tables.stats.unscanned} vmCalls=${tables.stats.vmCalls} vmMs=${tables.stats.vmMs}`);
    }
    if (tables && tables.markdown !== sanitized.markdown) {
      sanitized.markdown = tables.markdown;
      console.log(`[extract-tables] extractor=${candidate.label} mergedHeaders=${tables.repairs.mergedHeaders} listsRestored=${tables.repairs.listsRestored} expandedGroupedColumns=${tables.repairs.expandedGroupedColumns ?? 0} joinedRows=${tables.repairs.joinedRows ?? 0} restoredProse=${tables.repairs.restoredProse ?? 0}`);
    } else if (sanitized.strippedDataUriCount === 0 && sanitized.strippedFrontmatterLines === 0) {
      return original;
    }

    await writeFile(candidate.tempTextPath, sanitized.markdown, "utf8");
    await this.storage.streamText(
      candidate.textKey,
      sanitized.markdown,
      "text/markdown; charset=utf-8",
    );
    console.log(
      `[extract-sanitize] extractor=${candidate.label} ` +
        `dataUris=${sanitized.strippedDataUriCount} bytes=${sanitized.strippedDataUriBytes} ` +
        `frontmatterLines=${sanitized.strippedFrontmatterLines}`,
    );
    return sanitized.markdown;
  }

  private async cleanupCandidate(
    candidate: ExtractedCandidate | null,
  ): Promise<void> {
    if (!candidate) {
      return;
    }

    const directory = path.dirname(candidate.tempTextPath);
    if (path.basename(directory).startsWith("docslurp-extract-")) {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /**
   * Two candidates that run at once each get a private copy of the source, prepared against it, in
   * a directory of its own: a candidate's command can write only its own directory, never the cached
   * source's directory that the other candidate (and every other command of the document) uses. Two
   * commands sharing a writable directory could meet on a UNIX socket there and pass descriptors,
   * one holding the other's stdout to defeat its teardown. A single or serialized candidate keeps
   * the cached source. The copy is a reflink where the filesystem supports it. `dirs` collects the
   * directories for the caller to remove.
   */
  private async isolateConcurrentCandidates(args: {
    mimeType?: string | null;
    /** The billed page count: every page-range utility a candidate runs stops at it. */
    pageCount: number;
    primary: PreparedExtractor;
    secondary: PreparedExtractor | null;
    sourcePath: string;
    format: string;
    options: Record<string, unknown>;
    dirs: string[];
  }): Promise<{
    primary: { extractor: PreparedExtractor; source: string };
    secondary: { extractor: PreparedExtractor; source: string } | null;
  }> {
    // Every candidate, single, serialized or concurrent, gets its own copy: the cached source is
    // shared by every activity on this worker that processes the same key (a reprocess, a new
    // version) and stays read-only (sandbox/paths.ts), while extractors write beside their input.
    const registered = new Set(documentExtractorRegistry.list().map((descriptor) => descriptor.id));
    const isolate = async (extractor: PreparedExtractor) => {
      // In-process stand-ins (image-textless) run no command and are not in the registry.
      if (!registered.has(extractor.label)) return { extractor, source: args.sourcePath };
      const dir = await mkdtemp(path.join(tmpdir(), "docslurp-candidate-"));
      args.dirs.push(dir);
      const source = path.join(dir, path.basename(args.sourcePath));
      await copyFile(args.sourcePath, source, fsConstants.COPYFILE_FICLONE);
      const prepared = await documentExtractorRegistry.prepare(
        extractor.label,
        this.runner,
        source,
        serializeExtractorOptions(args.options, extractor.label),
        { format: args.format, mimeType: args.mimeType ?? null, pageCount: args.pageCount },
      );
      return { extractor: prepared, source };
    };
    // Settle both before failing: the caller removes `dirs` as soon as this throws, and a sibling
    // still copying would otherwise recreate its directory (or copy into a removed one) afterwards.
    const [primary, secondary] = await Promise.allSettled([
      isolate(args.primary),
      args.secondary ? isolate(args.secondary) : Promise.resolve(null),
    ]);
    if (primary.status === "rejected") throw primary.reason;
    if (secondary.status === "rejected") throw secondary.reason;
    return { primary: primary.value, secondary: secondary.value };
  }

  private async collectCandidateResults(args: {
    primary: PreparedExtractor;
    primaryKey: string;
    secondary: PreparedExtractor | null;
    secondaryKey: string | null;
    primarySource: string;
    secondarySource: string;
    graphContext: CandidateContext;
    signal?: AbortSignal;
  }): Promise<
    [
      PromiseSettledResult<ExtractedCandidate | null>,
      PromiseSettledResult<ExtractedCandidate | null>,
    ]
  > {
    const runPrimary = async () =>
      await this.extractCandidate(
        args.primary,
        args.primaryKey,
        args.primarySource,
        args.signal,
        args.graphContext,
      );
    const runSecondary = async () => {
      if (!args.secondary || !args.secondaryKey) {
        return null;
      }
      return await this.extractCandidate(
        args.secondary,
        args.secondaryKey,
        args.secondarySource,
        args.signal,
        args.graphContext,
      );
    };

    if (!args.secondary || !args.secondaryKey) {
      return [await settle(runPrimary()), { status: "fulfilled", value: null }];
    }

    if (!this.cfg.serializePdfCandidateExtraction) {
      return (await Promise.allSettled([runPrimary(), runSecondary()])) as [
        PromiseSettledResult<ExtractedCandidate | null>,
        PromiseSettledResult<ExtractedCandidate | null>,
      ];
    }

    const primary = await settle(runPrimary());
    const secondary = await settle(runSecondary());
    return [primary, secondary];
  }

  private async runSelfCritique(args: {
    state: import("../pipeline/pipeline.js").WorkflowState;
    document: import("../models.js").Document;
    sourceTempFile: string;
    strategy: string;
    winningText: string;
    winningTextUri: string;
    heatmapPages: () => PageHeatmapEntry[];
    signal?: AbortSignal;
  }): Promise<SelfCritiqueResult | null> {
    const maxCostCents = Number.parseFloat(
      process.env.DOCSLURP_CRITIQUE_MAX_COST_CENTS ?? "0",
    );
    if (!critiqueEnabled() || !Number.isFinite(maxCostCents) || maxCostCents <= 0) {
      return null;
    }
    // DOCSLURP_DISABLE=ai (or ai-rescue): no critique re-reads.
    if (switchDisabled(process.env, "ai-rescue")) return null;
    // Self-critique re-reads page rasters with a vision model; fast never reads a page, and an Auto ladder limit
    // (pipeline.ladder) plans every model read of a page, which an extra critique read would escape.
    if (!qualityAllowsPageReading(args.state.run.pipeline.quality) || effectiveLadder(args.state.run.pipeline).active) {
      return null;
    }
    const maxCostPerPageCents = Number.parseFloat(
      process.env.DOCSLURP_CRITIQUE_MAX_COST_PER_PAGE_CENTS ??
        String(maxCostCents),
    );
    // Critique rewrites single pages and joins them with form feeds, which later stages trust as page breaks. Text
    // without reliable page breaks (the form feeds do not describe exactly `pageCount` pages) has no pages to
    // rewrite: skip the critique rather than invent boundaries.
    const pageTexts = splitTextIntoPagesStrict(args.winningText, Math.max(1, args.document.pageCount));
    if (pageTexts === null || pageTexts.length === 0) {
      console.warn(`[extract-markdown] self-critique skipped document=${args.document.id}: text has no reliable page breaks pageCount=${args.document.pageCount}`);
      return null;
    }
    // Pages whose OCR failed in its boundary stay failed: critique never re-reads them with a hosted model.
    const ocrFailed = ocrFailedPages(args.state.artifactLedger, args.document.id);
    const critiquePages = budgetCritiquePages(
      selectCritiquePages(args.heatmapPages()).filter((page) => !ocrFailed.has(page)),
      maxCostCents,
      maxCostPerPageCents,
    );
    if (critiquePages.length === 0) {
      return null;
    }
    // Vision already stopped for the run (rejection breaker, org attempt limit): no renders, no calls.
    if (visionGuardFor(args.state).stop) {
      return null;
    }
    // Self-critique is optional; skip it when the vision route is hosted and
    // the project privacy mode forbids hosted calls.
    if (!(await allowHostedCall(args.state, visionCall(resolveVisionRoute(args.state.run.pipeline.vision)), [args.document.id]))) {
      return null;
    }

    const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-critique-"));
    const critiqueArtifactKey = `${runArtifactRoot(args.state.run, args.document.userId)}/critique/${args.document.id}.json`;
    const correctedTextKey = `${runArtifactRoot(args.state.run, args.document.userId)}/markdown/${args.document.id}.critique.md`;
    const renderManifestUri =
      args.state.artifactLedger.readDocument(args.document.id, "images") ?? null;

    try {
      const rasterPages = await this.rasters.renderSelectedPages({
        document: args.document,
        runId: args.state.run.id,
        pageNumbers: critiquePages,
        dpi: 150,
        signal: args.signal,
      });
      await Promise.all(
        rasterPages.map(async (raster) => {
          const bytes = await this.storage.getBytes(raster.artifactKey);
          await writeFile(
            path.join(scratchDir, `critique-page-${raster.pageNumber}.png`),
            bytes,
          );
        }),
      );

      // The route each page's critique was served on (a fallback's when it served), for the usage records below.
      const critiqueRoutes = new Map<number, VisionServedRoute>();
      const corrections = await Promise.all(
        critiquePages.map(async (pageNumber): Promise<SelfCritiqueCorrection> => {
        const imagePath = path.join(
          scratchDir,
          `critique-page-${pageNumber}.png`,
        );
        try {
          const originalText = pageTexts[pageNumber - 1] ?? "";
          const critiqueRequest = selfCritiqueVisionRequest(
            args.state.run.pipeline.vision,
            originalText,
            args.state.run.pipeline.preserveTables,
            args.state.run.pipeline.preserveCode,
          );
          // The run's vision attempt guard admits every critique request like every other vision
          // request; critique never creates a customer charge, so its requests stay uncharged. A
          // rejected or failed call records its spend there.
          const guarded = await guardedVisionCall({
            host: args.state,
            vision: critiqueRequest.vision,
            cfg: this.cfg,
            target: { documentId: args.document.id, pageNumber, purpose: "critique" },
            record: (input) => args.state.usageLedger.record(input),
            metadata: { critique: true },
            call: (gate) => executeVisionRuntime({
              imagePath,
              outputPath: `${imagePath}.json`,
              privacyMode: args.state.run.pipeline.privacyMode,
              ...critiqueRequest,
              cfg: this.cfg,
              runner: this.runner,
              signal: args.signal,
              gate,
            }),
          });
          if (!guarded.admitted) throw new Error(`vision-stopped: ${guarded.stop.reason}`);
          const result = guarded.result;
          critiqueRoutes.set(pageNumber, result.route);
          const normalizedText = normalizeCritiqueText(result.text);
          const originalPlausibilityScore = scoreExtractionPlausibility(
            originalText,
            1,
          ).plausibilityScore;
          const correctedPlausibilityScore = scoreExtractionPlausibility(
            normalizedText,
            1,
          ).plausibilityScore;
          const accepted = shouldAcceptCritique({
            originalText,
            correctedText: normalizedText,
            originalPlausibilityScore,
            correctedPlausibilityScore,
          });
          return {
            pageNumber,
            accepted,
            originalPlausibilityScore,
            correctedPlausibilityScore,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            latencyMs: result.latencyMs,
            // Priced on the route that served it (a fallback's, the configured OpenAI base URL).
            costCents: priceVisionResult(result, this.cfg),
            text: normalizedText,
            reason: accepted ? "plausibility-gain" : "requires-review",
          };
        } catch (error) {
          const originalText = pageTexts[pageNumber - 1] ?? "";
          return {
            pageNumber,
            accepted: false,
            originalPlausibilityScore: scoreExtractionPlausibility(
              originalText,
              1,
            ).plausibilityScore,
            correctedPlausibilityScore: 0,
            inputTokens: 0,
            outputTokens: 0,
            latencyMs: 0,
            costCents: 0,
            text: "",
            reason: error instanceof Error ? error.message : "critique-failed",
          };
        }
        }),
      );

      const inputTokens = corrections.reduce(
        (sum, correction) => sum + correction.inputTokens,
        0,
      );
      const outputTokens = corrections.reduce(
        (sum, correction) => sum + correction.outputTokens,
        0,
      );
      const latencyMs = Math.max(
        0,
        ...corrections.map((correction) => correction.latencyMs),
      );
      const costCents = corrections.reduce(
        (sum, correction) => sum + correction.costCents,
        0,
      );

      const acceptedCorrections = corrections.filter(
        (correction) => correction.accepted,
      );
      recordCritiqueUsage({
        ledger: args.state.usageLedger,
        corrections,
        routes: critiqueRoutes,
        configuredRoute: configuredVisionServedRoute(args.state.run.pipeline.vision, this.cfg),
        metadata: { documentId: args.document.id, artifact: this.storage.uri(critiqueArtifactKey), maxCostCents, budgetExceeded: costCents > maxCostCents },
      });

      for (const correction of corrections) {
        args.state.pendingPerformance.push({
          documentId: args.document.id,
          scope: "page",
          stageName: this.name,
          metric: "critique-latency",
          pageNumber: correction.pageNumber,
          value: correction.latencyMs,
          unit: "ms",
          tags: [
            "page",
            "critique",
            correction.accepted ? "accepted" : "rejected",
          ],
          metadata: {
            accepted: correction.accepted,
            originalPlausibilityScore: correction.originalPlausibilityScore,
            correctedPlausibilityScore: correction.correctedPlausibilityScore,
          },
        });
      }
      if (acceptedCorrections.length === 0) {
        await this.storage.putJson(critiqueArtifactKey, {
          documentId: args.document.id,
          strategy: args.strategy,
          renderManifestUri,
          reviewedPages: critiquePages,
          acceptedPages: [],
          corrections,
        });
        return {
          correctedText: args.winningText,
          correctedTextUri: null,
          critiqueArtifactUri: this.storage.uri(critiqueArtifactKey),
          reviewedPages: critiquePages,
          acceptedPages: [],
          corrections,
          inputTokens,
          outputTokens,
          latencyMs,
          costCents,
        };
      }

      const correctedText = mergeCritiquedPages(
        args.winningText,
        Math.max(1, args.document.pageCount),
        acceptedCorrections.map((correction) => ({
          pageNumber: correction.pageNumber,
          text: correction.text,
        })),
      );
      await this.storage.streamText(
        correctedTextKey,
        correctedText,
        "text/markdown; charset=utf-8",
      );
      await this.storage.putJson(critiqueArtifactKey, {
        documentId: args.document.id,
        strategy: args.strategy,
        renderManifestUri,
        reviewedPages: critiquePages,
        acceptedPages: acceptedCorrections.map(
          (correction) => correction.pageNumber,
        ),
        correctedTextArtifactUri: this.storage.uri(correctedTextKey),
        corrections,
      });

      return {
        correctedText,
        correctedTextUri: this.storage.uri(correctedTextKey),
        critiqueArtifactUri: this.storage.uri(critiqueArtifactKey),
        reviewedPages: critiquePages,
        acceptedPages: acceptedCorrections.map(
          (correction) => correction.pageNumber,
        ),
        corrections,
        inputTokens,
        outputTokens,
        latencyMs,
        costCents,
      };
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }

  /**
   * Slides and spreadsheets: add where each block came from (slide number + shape box, sheet + A1 range)
   * from the python-pptx / openpyxl sidecars. Optional and non-fatal; the Markdown text is unchanged.
   */
  private async enrichOfficeStructure(args: {
    format: string;
    document: CanonicalDocument;
    documentId: string;
    sourceTempFile: string;
    signal?: AbortSignal;
  }): Promise<CanonicalDocument> {
    const kind = args.format === "office-pptx" ? "pptx" : args.format === "office-excel" ? "xlsx" : null;
    if (!kind) return args.document;
    const outputPath = `${args.sourceTempFile}.${kind}-structure.json`;
    try {
      const plan = kind === "pptx"
        ? await this.runner.pptxExtract(args.sourceTempFile, outputPath)
        : await this.runner.xlsxExtractPy(args.sourceTempFile, outputPath, { structureOnly: true });
      if (!plan.available) return args.document;
      await this.runner.run(plan, withTimeoutSignal(args.signal, Math.min(this.cfg.parserArtifactTimeoutMs, 30_000)));
      const payload = await readJsonFile(outputPath);
      return kind === "pptx"
        ? enrichCanonicalDocumentWithPptx(args.document, payload)
        : enrichCanonicalDocumentWithXlsx(args.document, payload);
    } catch (error) {
      rethrowIfTeardown(error);
      console.warn(`[extract-markdown] skipped office structure sidecar kind=${kind} document=${args.documentId} reason=${formatLogError(error)}`);
      return args.document;
    }
  }

  private async buildParserArtifacts(
    document: import("../models.js").Document,
    /** The sniffed format (format-detect's normalizedFormat). */
    format: string,
    sourceTempFile: string,
    state: import("../pipeline/pipeline.js").WorkflowState,
    options: {
      hasTablePages?: boolean;
      /** Filled with whether the native engine supplied the block payload, and why not. */
      nativePayloadOutcome?: { status: "native" | "none"; reason: string | null };
    } = {},
    signal?: AbortSignal,
  ): Promise<
    Array<{ parser: "native-pdf" | "unstructured"; uri: string; payload: unknown }>
  > {
    // PDF parsers (the in-process native engine, region extraction, the Unstructured sidecar) read only bytes sniffed as a
    // PDF: a polyglot named x.pdf, or declared application/pdf, that sniffed as HTML must never reach a PDF parser.
    if (format !== "pdf") {
      if (options.nativePayloadOutcome) options.nativePayloadOutcome.reason = `sniffed format is ${format}, not pdf`;
      return [];
    }

    const artifacts: Array<{
      parser: "native-pdf" | "unstructured";
      uri: string;
      payload: unknown;
    }> = [];
    const jobs: Array<{
      parser: "native-pdf" | "unstructured";
      outputPath: string;
      planFactory: () => Promise<CommandPlan>;
      timeoutMs: number;
    }> = [];

    // Block payload (bbox, font size) from the in-process engine, whichever extractor won; absent when the private
    // engine is not installed, in which case the canonical document keeps its Markdown-derived blocks.
    const nativeOutcome = await this.buildNativeParserPayloadOrNull(
      sourceTempFile,
      withTimeoutSignal(signal, Math.min(this.cfg.parserArtifactTimeoutMs, 15_000)),
    );
    const nativePayload = nativeOutcome.payload;
    if (options.nativePayloadOutcome) {
      options.nativePayloadOutcome.status = nativePayload ? "native" : "none";
      options.nativePayloadOutcome.reason = nativeOutcome.reason;
    }
    if (nativePayload) {
      const key = `${documentArtifactRoot(document)}/parser/${document.id}.native-pdf.json`;
      await this.storage.putJson(key, nativePayload);
      artifacts.push({ parser: "native-pdf", uri: this.storage.uri(key), payload: nativePayload });
    }

    if (this.shouldBuildUnstructuredParserArtifact(state, options)) {
      jobs.push({
        parser: "unstructured" as const,
        outputPath: `${sourceTempFile}.unstructured.json`,
        planFactory: () =>
          this.runner.unstructuredPartition(
            sourceTempFile,
            `${sourceTempFile}.unstructured.json`,
            // Text layer only: unstructured's OCR strategies would OCR inside this process.
            "fast",
        ),
        timeoutMs: this.cfg.parserArtifactTimeoutMs,
      });
    }

    for (const job of jobs) {
      try {
        const payload =
          job.parser === "unstructured"
            ? await this.buildChunkedUnstructuredParserPayload({
                sourceTempFile,
                outputPath: job.outputPath,
                pageCount:
                  Number.isFinite(document.pageCount) && document.pageCount > 0
                    ? Math.floor(document.pageCount)
                    : 1,
                timeoutMs: job.timeoutMs,
                adaptiveSettings: this.unstructuredAdaptiveSettings(state),
                signal,
              })
            : await this.buildSingleParserPayload(job, signal);
        if (!payload) {
          continue;
        }
        const key = `${documentArtifactRoot(document)}/parser/${document.id}.${job.parser}.json`;
        await this.storage.putJson(key, payload);
        artifacts.push({
          parser: job.parser,
          uri: this.storage.uri(key),
          payload,
        });
      } catch (error) {
        rethrowIfTeardown(error);
        console.warn(
          `[extract-markdown] skipped optional parser artifact parser=${job.parser} document=${document.id} reason=${formatLogError(error)}`);
      }
    }

    // Optional region extraction: bounding-box classified text regions per page.
    if (
      (state.run.pipeline as { pdfRegionExtraction?: boolean })
        .pdfRegionExtraction
    ) {
      try {
        const regionsPayload = await this.buildNativeRegionsOrNull(
          sourceTempFile,
          withTimeoutSignal(signal, Math.min(this.cfg.parserArtifactTimeoutMs, 20_000)),
        );
        if (regionsPayload) {
          const regionsKey = `${documentArtifactRoot(document)}/parser/${document.id}.regions.json`;
          await this.storage.putJson(regionsKey, regionsPayload);
          state.artifactLedger.recordDocument(document.id, "pdf-regions", this.storage.uri(regionsKey));
          const totalRegions = regionsPayload.pages.reduce((sum, p) => sum + p.regionCount, 0);
          pushPerfMetric({
            metric: "pdf-region-count",
            value: totalRegions,
            unit: "regions",
            metadata: {
              documentId: document.id,
              pageCount: regionsPayload.pageCount,
              artifactUri: this.storage.uri(regionsKey),
            },
          });
        }
      } catch (error) {
        rethrowIfTeardown(error);
        console.warn(
          `[extract-markdown] skipped pdf region extraction document=${document.id} reason=${formatLogError(error)}`);
      }
    }

    return artifacts;
  }

  private shouldBuildUnstructuredParserArtifact(
    state: import("../pipeline/pipeline.js").WorkflowState,
    options: {
      hasTablePages?: boolean;
    },
  ): boolean {
    return (
      options.hasTablePages === true ||
      (state.run.pipeline as { pdfRegionExtraction?: boolean }).pdfRegionExtraction === true
    );
  }

  /** Page regions (header/sidebar/body/footer blocks) from the in-process native engine; null when it cannot serve them. */
  private async buildNativeRegionsOrNull(sourceTempFile: string, signal?: AbortSignal) {
    const engine = await resolveNativePdfEngine(this.runner);
    if (!engine) return null;
    const doc = await engine.openPath(sourceTempFile, { signal });
    try {
      const regions = await buildNativePdfRegions(doc, {}, signal);
      return regions.pages.length > 0 ? regions : null;
    } finally {
      await doc.close().catch(() => undefined);
    }
  }

  /** Block payload from the in-process native engine; null (not an error) when it cannot serve it. */
  private async buildNativeParserPayloadOrNull(
    sourceTempFile: string,
    signal?: AbortSignal,
  ): Promise<{ payload: unknown | null; reason: string | null }> {
    try {
      const engine = await resolveNativePdfEngine(this.runner);
      if (!engine) return { payload: null, reason: "engine unavailable" };
      const doc = await engine.openPath(sourceTempFile, { signal });
      try {
        const payload = await buildNativeParserPayload(doc, signal);
        return payload.pages.length > 0 ? { payload, reason: null } : { payload: null, reason: "engine returned no pages" };
      } finally {
        await doc.close().catch(() => undefined);
      }
    } catch (error) {
      const failure = logNativePdfFallback("parser-payload", error, "markdown-derived blocks");
      return { payload: null, reason: `${failure.code}: ${failure.message}`.slice(0, 4000) };
    }
  }

  private async buildSingleParserPayload(
    job: {
      planFactory: () => Promise<CommandPlan>;
      outputPath: string;
      timeoutMs: number;
    },
    signal?: AbortSignal,
  ): Promise<unknown | null> {
    const plan = await job.planFactory();
    if (!plan.available) {
      return null;
    }

    await this.runner.run(plan, withTimeoutSignal(signal, job.timeoutMs));
    return await readJsonFile(job.outputPath);
  }

  private async buildChunkedUnstructuredParserPayload(args: {
    sourceTempFile: string;
    outputPath: string;
    pageCount: number;
    timeoutMs: number;
    adaptiveSettings: {
      initialChunkPages: number;
      maxChunkPages: number;
      maxConcurrency: number;
    };
    signal?: AbortSignal;
  }): Promise<unknown | null> {
    const sliceTimeoutMs = this.unstructuredSliceTimeoutMs(args.timeoutMs);
    const adaptive = args.adaptiveSettings;

    if (args.pageCount <= adaptive.initialChunkPages) {
      const plan = await this.runner.unstructuredPartition(
        args.sourceTempFile,
        args.outputPath,
        "fast",
      );
      if (!plan.available) {
        return null;
      }
      await this.runner.run(plan, withTimeoutSignal(args.signal, sliceTimeoutMs));
      return await readJsonFile(args.outputPath);
    }

    const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-unstructured-pages-"));
    const completed: Array<{ startPage: number; elements: unknown[] }> = [];
    const pendingRanges: Array<{ startPage: number; endPage: number }> = [];
    let nextPage = 1;
    let active = 0;
    let currentChunkPages = adaptive.initialChunkPages;
    let currentConcurrency = 1;

    try {
      await new Promise<void>((resolve, reject) => {
        const launchMore = () => {
          if (args.signal?.aborted) {
            reject(args.signal.reason instanceof Error ? args.signal.reason : new Error("aborted"));
            return;
          }

          while (
            active < currentConcurrency &&
            (pendingRanges.length > 0 || nextPage <= args.pageCount)
          ) {
            const pendingRange = pendingRanges.shift();
            const startPage = pendingRange?.startPage ?? nextPage;
            const endPage = pendingRange?.endPage ?? Math.min(
              args.pageCount,
              startPage + currentChunkPages - 1,
            );
            if (!pendingRange) {
              nextPage = endPage + 1;
            }
            active += 1;

            void this.extractUnstructuredPageRange({
              sourceTempFile: args.sourceTempFile,
              scratchDir,
              startPage,
              endPage,
              signal: args.signal,
              timeoutMs: sliceTimeoutMs,
            })
              .then((elements) => {
                completed.push({ startPage, elements });
                active -= 1;
                currentChunkPages = Math.min(
                  adaptive.maxChunkPages,
                  currentChunkPages + 1,
                );
                currentConcurrency = Math.min(
                  adaptive.maxConcurrency,
                  currentConcurrency + 1,
                );
                launchMore();
              })
              .catch((error) => {
                active -= 1;
                currentChunkPages = Math.max(1, currentChunkPages - 1);
                currentConcurrency = Math.max(1, currentConcurrency - 1);
                if (endPage > startPage) {
                  pendingRanges.unshift(
                    ...Array.from(
                      { length: endPage - startPage + 1 },
                      (_, index) => {
                        const pageNumber = startPage + index;
                        return { startPage: pageNumber, endPage: pageNumber };
                      },
                    ),
                  );
                  launchMore();
                  return;
                }
                reject(error);
              });
          }

          if (
            active === 0 &&
            pendingRanges.length === 0 &&
            nextPage > args.pageCount
          ) {
            resolve();
          }
        };

        launchMore();
      });

      return completed
        .sort((left, right) => left.startPage - right.startPage)
        .flatMap((entry) => entry.elements);
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }

  private async extractUnstructuredPageRange(args: {
    sourceTempFile: string;
    scratchDir: string;
    startPage: number;
    endPage: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<unknown[]> {
    const range = `${args.startPage}-${args.endPage}`;
    const slicePath = path.join(args.scratchDir, `pages-${range}.pdf`);
    const outputPath = path.join(args.scratchDir, `pages-${range}.unstructured.json`);
    const split = await this.extractPdfPageRangeToFile({
      sourceTempFile: args.sourceTempFile,
      scratchDir: args.scratchDir,
      outputPath: slicePath,
      startPage: args.startPage,
      endPage: args.endPage,
      signal: args.signal,
      timeoutMs: args.timeoutMs,
    });
    if (!split) {
      throw new Error("no PDF page range splitter is available for unstructured parsing");
    }
    const unstructuredPlan = await this.runner.unstructuredPartition(
      slicePath,
      outputPath,
      "fast",
    );
    if (!unstructuredPlan.available) {
      throw new Error("unstructured parser is unavailable");
    }

    await this.runner.run(
      unstructuredPlan,
      withTimeoutSignal(args.signal, args.timeoutMs),
    );
    const payload = await readJsonFile(outputPath);
    if (!Array.isArray(payload)) {
      throw new Error(
        `unstructured chunk ${range} did not produce a JSON array`,
      );
    }
    return payload
      .map((element) =>
        offsetUnstructuredElementPageNumber(
          element,
          args.startPage - 1,
          args.endPage,
        ),
      )
      .filter((element) => element !== null);
  }

  private unstructuredAdaptiveSettings(
    state?: import("../pipeline/pipeline.js").WorkflowState,
  ): {
    initialChunkPages: number;
    maxChunkPages: number;
    maxConcurrency: number;
  } {
    const initialChunkPages = Math.max(
      1,
      Math.min(
        100,
        this.cfg.unstructuredParserInitialChunkPages ?? 1,
      ),
    );
    const maxChunkPages = Math.max(
      initialChunkPages,
      Math.min(100, this.cfg.unstructuredParserMaxChunkPages ?? 2),
    );
    const maxConcurrency = Math.max(
      1,
      this.cfg.unstructuredParserMaxConcurrency ?? 3,
    );
    const fallback = {
      initialChunkPages,
      maxChunkPages,
      maxConcurrency,
    };
    return state
      ? adaptiveUnstructuredSettingsForStage(state, this.name, fallback)
      : fallback;
  }

  private unstructuredSliceTimeoutMs(fallbackMs: number): number {
    const configured = this.cfg.unstructuredParserChunkTimeoutMs;
    return Number.isFinite(configured) && configured > 0
      ? configured
      : fallbackMs;
  }

  private async extractPdfPageRangeToFile(args: {
    sourceTempFile: string;
    scratchDir: string;
    outputPath: string;
    startPage: number;
    endPage: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<boolean> {
    const range = `${args.startPage}-${args.endPage}`;
    const qpdfPlan = await this.runner.extractPdfPageRange(
      args.sourceTempFile,
      args.outputPath,
      range,
    );
    if (qpdfPlan.available) {
      await this.runner.run(
        qpdfPlan,
        withTimeoutSignal(args.signal, args.timeoutMs),
      );
      return true;
    }

    const pagePattern = path.join(
      args.scratchDir,
      `pages-${args.startPage}-${args.endPage}-%d.pdf`,
    );
    const splitPlan = await this.runner.splitPdfPageRange(
      args.sourceTempFile,
      pagePattern,
      args.startPage,
      args.endPage,
    );
    if (!splitPlan.available) {
      return false;
    }
    await this.runner.run(
      splitPlan,
      withTimeoutSignal(args.signal, args.timeoutMs),
    );

    const pagePaths = Array.from(
      { length: args.endPage - args.startPage + 1 },
      (_, index) => pagePattern.replace("%d", String(args.startPage + index)),
    );
    if (pagePaths.length === 1) {
      await pipeline(createReadStream(pagePaths[0]!), createWriteStream(args.outputPath));
      return true;
    }

    const unitePlan = await this.runner.unitePdfs(pagePaths, args.outputPath);
    if (!unitePlan.available) {
      return false;
    }
    await this.runner.run(
      unitePlan,
      withTimeoutSignal(args.signal, args.timeoutMs),
    );
    return true;
  }

  private async buildSingleUnstructuredParserPayload(args: {
    sourceTempFile: string;
    outputPath: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<unknown | null> {
    const plan = await this.runner.unstructuredPartition(
      args.sourceTempFile,
      args.outputPath,
      "fast",
    );
    if (!plan.available) {
      return null;
    }
    await this.runner.run(plan, withTimeoutSignal(args.signal, args.timeoutMs));
    return await readJsonFile(args.outputPath);
  }

  /**
   * Whenever this stage commits a document's Markdown and no figure step queued the document's asset ledger (figures off,
   * another extractor won, not a PDF, no VM, a deduplicated copy), queue the level with no assets: `disabled` when figures
   * are off for the run, else `none`. Older rows and a stale resumable state leave the queue with this checkpoint. A
   * document the first pass converts with figures on only needs to mark its committed Markdown here.
   */
  /** Documents whose figures (and ledger) the first pass owns in this attempt: a served placeholder. */
  private readonly firstPassLedger = new Set<string>();

  private async withImagesLevel<T>(state: import("../pipeline/pipeline.js").WorkflowState, document: import("../models.js").Document, attempt: () => Promise<T>): Promise<T> {
    // The mark is per attempt: one left by an attempt that threw must not make a later attempt skip its own level.
    const key = `${state.run.id}\u0000${document.id}`;
    this.firstPassLedger.delete(key);
    let result: T;
    try {
      result = await attempt();
    } catch (error) {
      this.firstPassLedger.delete(key);
      throw error;
    }
    const firstPassOwnsFigures = this.firstPassLedger.delete(key);
    if (state.pendingAssetLedger.has(document.id)) return result;
    // Figures for this run: the deploy flag, the provider, and the project not opted out (`figures: false`). A project
    // that opted out gets `disabled` for every document, first-pass ones included (the batch asked for no figures), so
    // an earlier resumable level leaves the resume queue and no new figure storage accrues.
    const figuresOn = figuresEnabled(state.run.pipeline as { figures?: boolean | null }, process.env) && !!sandboxedPdfProvider()?.figures;
    if (firstPassOwnsFigures || (figuresOn && firstPassServesDocument(state.run.id, document.id))) {
      queueAssetLedger(state, document.id, ledgerWriteForMarkdownCommitted());
      return result;
    }
    queueAssetLedger(state, document.id, ledgerWriteForNoFigures(figuresOn ? "none" : "disabled"));
    return result;
  }

  /**
   * Validate and store the winning candidate's Doppler figures. Never fails the document: a provider that could not
   * extract images (Doppler exit 5), a folder that fails validation or cannot be read, and a failed object or index
   * upload each leave the Markdown as it is and record no figure. The raw exit-5 reason goes to telemetry (this log
   * line) only; stage stats carry a fixed status. Cancellation still aborts the document.
   */
  private async storeWinningDopplerFigures(args: {
    document: import("../models.js").Document; runId: string; candidate: ExtractedCandidate; markdown: string; signal?: AbortSignal;
    /** The document's Markdown slot (what the PII stage scans): `document.md` is exactly its bytes. */
    markdownSlotUri?: string;
    state?: import("../pipeline/pipeline.js").WorkflowState;
  }): Promise<{ slots: Array<{ slot: string; uri: string }>; stats: Record<string, unknown> }> {
    // Stored as soon as the VM job returned (extractFileCandidate), else now.
    const job = args.candidate.plan.sandboxedPdf;
    const early = job ? this.earlyFigures.get(job) : undefined;
    if (job) this.earlyFigures.delete(job);
    const result = early ?? await this.storeWinningDopplerFiguresOnly({
      ...args, ...(args.state ? { ledger: figureLedgerHooks(args.state, args.document.id), committedUris: committedDocumentUris(args.state, args.document.id) } : {}),
    });
    // The early store ran before the Markdown slot existed: `document.md` (exactly the slot's bytes) is added now.
    if (early?.stored && args.markdownSlotUri && !early.figures.slots.some(({ slot }) => slot === DOPPLER_MARKDOWN_SLOT)) {
      const bytes = await readMarkdownSlotBytes(this.storage, args.markdownSlotUri).catch(() => null);
      if (bytes) {
        const key = dopplerFolderKey(args.document, args.runId, "markdown");
        await this.storage.putBytes(key, bytes, "text/markdown; charset=utf-8");
        result.figures.slots.push({ slot: DOPPLER_MARKDOWN_SLOT, uri: this.storage.uri(key) });
      }
    }
    const outcome = args.candidate.figures!.outcome;
    if (!args.state) return result.figures;
    // The asset ledger: every image Doppler reported and the document's extraction level, queued for this stage's
    // checkpoint (written after it commits the Markdown and the figure slots).
    const ledger = queueAssetLedger(args.state, args.document.id, result.stored
      ? ledgerWriteForStoredFigures({ ...result.stored, outcome })
      // (the ledger write takes over the reader's spill and removes it once written)
      : ledgerWriteForFailedFigures({ outcome }));
    return { slots: result.figures.slots, stats: { ...result.figures.stats, ledger } };
  }

  /** The first VM candidate's job, until it returns: its figures are stored right then. */
  /** A failed VM job's salvaged figures (sandboxedPdfSalvagedFigures), stored like an early store; never throws. */
  private async storeSalvagedFigures(plan: CommandPlan, label: string, textKey: string, outputPath: string, signal?: AbortSignal): Promise<void> {
    const job = plan.sandboxedPdf;
    if (!job?.figures) return;
    const outcome = sandboxedPdfSalvagedFigures(job);
    const context = this.earlyFigureContext.get(job);
    // Only where the figures would have been stored early (one VM candidate): a losing candidate never writes rows.
    if (!outcome || !context || signal?.aborted) return;
    this.earlyFigureContext.delete(job);
    try {
      const salvaged = await this.storeWinningDopplerFiguresOnly({
        document: context.document, runId: context.state.run.id,
        candidate: { label, plan, textKey, textUri: this.storage.uri(textKey), tempTextPath: outputPath, figures: { dir: job.figures.dir, outcome } } as ExtractedCandidate,
        markdown: "", signal: context.signal,
        ledger: figureLedgerHooks(context.state, context.document.id),
        committedUris: committedDocumentUris(context.state, context.document.id),
      });
      console.log(`[doppler-figures] salvaged doc=${context.document.id} files=${String(salvaged.figures.stats.files ?? 0)}`);
    } catch (error) {
      console.warn(`[doppler-figures] salvage-not-stored doc=${context.document.id} error=${formatLogError(error)}`);
    }
  }

  private readonly earlyFigureContext = new WeakMap<object, { document: import("../models.js").Document; state: import("../pipeline/pipeline.js").WorkflowState; signal?: AbortSignal }>();
  private readonly earlyFigures = new WeakMap<object, Awaited<ReturnType<ExtractMarkdownStage["storeWinningDopplerFiguresOnly"]>>>();

  private async storeWinningDopplerFiguresOnly(args: {
    document: import("../models.js").Document; runId: string; candidate: ExtractedCandidate; markdown: string; signal?: AbortSignal;
    ledger?: import("../extractors/doppler-figures.js").DopplerFigureLedgerHooks;
    committedUris?: ReadonlySet<string>; markdownSlotUri?: string;
  }): Promise<{
    figures: { slots: Array<{ slot: string; uri: string }>; stats: Record<string, unknown> };
    stored?: { set: import("../extractors/doppler-figures.js").DopplerFigureSet; stored: Pick<import("../extractors/doppler-figures.js").StoredDopplerFigures, "manifest" | "manifests"> };
  }> {
    const figures = args.candidate.figures!;
    const started = Date.now();
    // Whether Doppler's renderer confined itself (pdfregions Landlock + seccomp inside the VM): telemetry until it is required.
    const imagesConfined = figures.outcome.confined ?? null;
    if (figures.outcome.status === "failed") {
      console.warn(`[doppler-figures] document=${args.document.id} status=extraction-failed confined=${imagesConfined} reason=${JSON.stringify(figures.outcome.reason)}`);
      pushPerfMetric({ metric: "doppler-figures-failed", value: 1, unit: "count", tags: ["doppler-figures", "extraction-failed"], metadata: { documentId: args.document.id } });
      return { figures: { slots: [], stats: { status: "extraction-failed", imagesConfined } } };
    }
    // charts.json leaves the folder first, so the folder's strict validation sees exactly what it did before charts. Taken
    // whatever path built this candidate (council r2 M-a: the early store and salvage paths of #357 carry no `charts` flag):
    // the provider publishes charts.json only for a job that asked for it (the plugin refuses an unrequested answer).
    const takenCharts = await takeFigureCharts(figures.dir);
    let validated;
    try {
      validated = await readDopplerFigureDir(figures.dir, {
        pageCount: args.document.pageCount, signal: args.signal, expect: figures.outcome.status === "partial" ? "partial" : "complete",
        sourceSha256: args.document.sourceSha256 ?? null, gaps: figures.outcome.gaps ?? null,
      });
    } catch (error) {
      if (args.signal?.aborted) throw error;
      if (!(error instanceof DopplerFigureRejection)) return { figures: this.dopplerFiguresFailed(args.document.id, "read-failed", imagesConfined, error) };
      console.warn(`[doppler-figures] document=${args.document.id} status=rejected rule=${error.rule} confined=${imagesConfined}`, formatLogError(error));
      pushPerfMetric({ metric: "doppler-figures-failed", value: 1, unit: "count", tags: ["doppler-figures", "rejected"], metadata: { documentId: args.document.id, rule: error.rule } });
      return { figures: { slots: [], stats: { status: "rejected", rule: error.rule, imagesConfined } } };
    }
    let stored;
    try {
      // `document.md` is exactly the bytes of the document's Markdown slot, the text the PII stage scans (sanitized, after
      // any OCR fill or critique), never the candidate's earlier file. Its image links (`images/page-NNNN/...`) survive
      // sanitizing, so it resolves inside the folder. It is recorded before the PII stage runs, which withholds it when it
      // redacts or blocks.
      const documentMarkdown = await readMarkdownSlotBytes(this.storage, args.markdownSlotUri).catch(() => null);
      stored = await storeDopplerFigures({
        storage: this.storage, document: args.document, runId: args.runId, figures: validated, markdown: args.markdown,
        documentMarkdown, source: dopplerSourcePointer(args.document), signal: args.signal,
        ...(args.ledger ? { ledger: args.ledger } : {}),
        ...(args.committedUris ? { committedUris: args.committedUris } : {}),
      });
    } catch (error) {
      await disposeDopplerFigureSet(validated);
      if (args.signal?.aborted) throw error;
      if (error instanceof DopplerFigureRejection) {
        console.warn(`[doppler-figures] document=${args.document.id} status=rejected rule=${error.rule} confined=${imagesConfined}`, formatLogError(error));
        pushPerfMetric({ metric: "doppler-figures-failed", value: 1, unit: "count", tags: ["doppler-figures", "rejected"], metadata: { documentId: args.document.id, rule: error.rule } });
        return { figures: { slots: [], stats: { status: "rejected", rule: error.rule, imagesConfined } } };
      }
      if (!(error instanceof DopplerFigureStoreError)) throw error;
      return { figures: this.dopplerFiguresFailed(args.document.id, error.reason, imagesConfined, error.cause, error.cleanup) };
    }
    const charts = figures.charts || takenCharts !== null ? await this.storeFigureCharts(args.document.id, stored, takenCharts) : null;
    const stats = { ...stored.stats, imagesConfined, manifestVersion: validated.version, validateMs: Date.now() - started - stored.stats.storeMs, ...(charts ? { charts } : {}) };
    console.log(`[doppler-figures] document=${args.document.id} status=stored version=${validated.version} entries=${stats.entries} files=${stats.files} bytes=${stats.bytes} markers=${stats.markers} resolved=${stats.markersResolved} confined=${imagesConfined} ms=${Date.now() - started}`);
    return { figures: { slots: stored.slots, stats }, stored: { set: validated, stored } };
  }

  /**
   * Validate the guest's figure charts against the figure index just stored and store them beside it, adding their slot.
   * Never fails the figures: a refusal or a store failure is a stat, and the free pass simply finds no figure charts.
   */
  private async storeFigureCharts(
    documentId: string, stored: import("../extractors/doppler-figures.js").StoredDopplerFigures, taken: TakenFigureCharts,
  ): Promise<Record<string, unknown>> {
    try {
      const indexKey = keyFromStorageUri(stored.indexUri, this.storage.bucket);
      if (!indexKey) return { status: "failed", reason: "index-key" };
      const index = await this.storage.getJson<{ figures?: unknown }>(indexKey);
      const figureIndex = Array.isArray(index?.figures) ? index.figures : [];
      // Asked and absent (an older guest): refused as `missing`, with every own SVG figure counted as left without a result.
      const charts = validateFigureCharts(taken ?? { refused: "missing" }, figureIndex)!;
      const work = figureChartsHaveWork(charts);
      const key = path.posix.join(path.posix.dirname(indexKey), figureChartsObjectName(documentId, work));
      await this.storage.putJson(key, charts);
      const uri = this.storage.uri(key);
      stored.slots.push({ slot: FIGURE_CHARTS_SLOT, uri });
      stored.objectKeys.push(key);
      const visuals = charts.status === "ok" ? charts.figures.reduce((n, f) => n + f.result.visuals.length, 0) : 0;
      const shards = charts.status === "ok" ? charts.refusedShards ?? [] : [];
      console.log(`[doppler-figures] document=${documentId} charts=${charts.status}${charts.status === "ok" ? ` figures=${charts.figures.length} visuals=${visuals}` : ` reason=${charts.reason}`} missing=${charts.missing}${shards.length ? ` refused_shards=${shards.length} shard_reasons=${[...new Set(shards.map((r) => r.reason))].join(",")}` : ""}`);
      return charts.status === "ok"
        ? { status: "ok", figures: charts.figures.length, visuals, ms: charts.ms, missing: charts.missing, ...(shards.length ? { refusedShards: shards.length } : {}) }
        : { status: "refused", reason: charts.reason, missing: charts.missing };
    } catch (error) {
      console.warn(`[doppler-figures] document=${documentId} charts=failed error=${formatLogError(error)}`);
      return { status: "failed", reason: "store" };
    }
  }

  /**
   * A figure-only failure after the Markdown is final (reading the validated folder, storing objects or the index):
   * no slot is recorded, so the document has no figures rather than some. Stage stats and the metric carry a fixed
   * reason slug; the log line adds only the error's class and code, never its message (which could echo content).
   */
  private dopplerFiguresFailed(
    documentId: string, reason: "read-failed" | "store-object-failed" | "store-index-failed" | "store-file-changed", imagesConfined: boolean | null,
    cause: unknown, cleanup?: string,
  ): { slots: Array<{ slot: string; uri: string }>; stats: Record<string, unknown> } {
    const name = cause instanceof Error ? cause.name : typeof cause;
    const code = (cause as { code?: unknown } | null)?.code;
    console.warn(`[doppler-figures] document=${documentId} status=failed reason=${reason} error=${name}${typeof code === "string" ? ` code=${code}` : ""}${cleanup ? ` cleanup=${cleanup}` : ""} confined=${imagesConfined}`);
    pushPerfMetric({ metric: "doppler-figures-failed", value: 1, unit: "count", tags: ["doppler-figures", reason], metadata: { documentId, reason } });
    return { slots: [], stats: { status: "failed", reason, ...(cleanup ? { cleanup } : {}), imagesConfined } };
  }

  private async enrichDocumentArtifacts(args: {
    document: import("../models.js").Document;
    sourcePath: string;
    sourceHash: string;
    format: string;
    targets: string[];
    pageNumbers: number[];
    runId: string;
    signal?: AbortSignal;
    graphRunner?: typeof runLocalPdfArtifactGraph;
    /** Images the VM extractor returned beside its Markdown output; read through the provider, never re-parsed here. */
    vmImages?: { output: string; markdownPath?: string };
    canContinue?: () => boolean;
    reserveOrientation?: () => boolean;
    recordUsage?: (event: import("../models.js").UsageEvent) => void;
  }): Promise<{ manifestUri: string; targetIds: string[]; requestedTargets: string[]; steps: string[]; outputCount: number; latencyMs: number; artifactUris: string[]; stats?: Readonly<Record<string, unknown>> }> {
    const startedAt = Date.now();
    const scratchDir = await mkdtemp(path.join(tmpdir(), "docslurp-artifact-graph-"));
    try {
      if (args.format !== "pdf") {
        throw new Error(`artifact enrichment is unavailable for ${args.format}`);
      }
      const vmImages = args.vmImages ? requireSandboxedPdfProvider().embeddedImages : undefined;
      if (args.vmImages && !vmImages) throw new Error("The sandboxed PDF provider does not return embedded images");
      const result = args.vmImages && vmImages
        ? await embeddedImageGraph({ images: await vmImages.read(args.vmImages.output, args.signal),
            producer: { id: vmImages.producerId, optionsDigest: vmImages.optionsDigest }, sourcePath: args.sourcePath,
            sourceDocumentId: args.document.id, sourceHash: args.sourceHash, pageCount: args.pageNumbers.length,
            targets: args.targets, scratchDir, signal: args.signal, markdownPath: args.vmImages.markdownPath,
            recordUsage: args.recordUsage, canContinue: args.canContinue, reserveOrientation: args.reserveOrientation })
        : await (args.graphRunner ?? runLocalPdfArtifactGraph)({
        sourcePath: args.sourcePath,
        sourceDocumentId: args.document.id,
        sha256: args.sourceHash,
        pageCount: args.pageNumbers.length,
        targetKinds: args.targets,
        scratchDir,
        signal: args.signal,
      });
      const source = result.artifacts[0];
      if (!source || source.kind !== "source/pdf") {
        throw new Error("local PDF graph returned no source artifact");
      }
      const baseKey = `${documentArtifactRoot(args.document, args.runId)}/artifact-graph/${args.document.id}`;
      const persisted: ExtractionArtifactRef[] = [
        { ...source, uri: this.storage.uri(args.document.sourceKey) },
      ];
      for (const [index, artifact] of result.artifacts.slice(1).entries()) {
        const key = `${baseKey}/${index}`;
        await this.storage.streamToStorage(key, createReadStream(artifact.uri), artifact.mediaType);
        persisted.push({ ...artifact, uri: this.storage.uri(key) });
      }
      const manifestKey = `${baseKey}/manifest.json`;
      const targetIds = result.targets.map((artifact) => artifact.id);
      await this.storage.putJson(manifestKey, {
        documentId: args.document.id,
        requestedTargets: args.targets,
        targetIds,
        steps: result.steps,
        outputCount: persisted.length - 1,
        latencyMs: Date.now() - startedAt,
        artifacts: persisted,
      });
      return {
        manifestUri: this.storage.uri(manifestKey),
        targetIds,
        requestedTargets: args.targets,
        steps: [...result.steps],
        outputCount: persisted.length - 1,
        latencyMs: Date.now() - startedAt,
        // Image children and the media map are recorded as document artifact slots, so the artifact and PII guards
        // (and exports) see them, whichever producer made them.
        artifactUris: persisted.slice(1).filter(ref => EMBEDDED_IMAGE_TARGETS.has(ref.kind) || ref.kind === "page/embedded-image-mask").map(ref => ref.uri),
        ...(result.stats ? { stats: result.stats } : {}),
      };
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }

  /**
   * Resolution throws for formats without extractors (e.g. a dedup copy whose
   * normalizedFormat artifact lives on its source document). These lookups run
   * before runDocumentStage, which skips already-completed documents and turns
   * a real extraction failure into a failed document, so they must not throw
   * and fail the whole run first.
   */
  private tryResolveExtractorOrder(format: string, configured: Partial<Record<string, string[]>>): string[] {
    try {
      return this.resolveDocumentExtractorOrder(format, configured);
    } catch {
      return [];
    }
  }

  private describeExtractorOrder(format: string, configured: Partial<Record<string, string[]>>): string {
    const order = this.tryResolveExtractorOrder(format, configured);
    return order.length ? order.join(",") : `none-for-${format}`;
  }

  private resolveDocumentExtractorOrder(
    format: string,
    order: Partial<Record<string, string[]>>,
  ): string[] {
    return documentExtractorRegistry.resolve(format, order[format]);
  }

  private async planExtractors(args: {
    tempFile: string;
    /** The billed page count: every page-range utility a candidate runs stops at it. */
    pageCount: number;
    /** The bytes' sniffed MIME type (quarantine's file facts), handed to extractors that take one. */
    mimeType?: string | null;
    multiStrategyVoting: boolean;
    secondaryId: string;
    order: Partial<Record<string, string[]>>;
    format: string;
    options: Record<string, unknown>;
    attemptLedger: ExtractorAttemptLedger;
  }): Promise<{
    primary: PreparedExtractor;
    secondary: PreparedExtractor | null;
    tableAware: boolean;
  } | null> {
    const labels = this.resolveDocumentExtractorOrder(args.format, args.order)
      .filter((id) => args.attemptLedger.canAttempt(id));
    if (labels.length === 0) return null;
    const probes = await Promise.all(
      labels.map((id) =>
        documentExtractorRegistry.prepare(
          id,
          this.runner,
          args.tempFile,
          serializeExtractorOptions(args.options, id),
          { format: args.format, mimeType: args.mimeType ?? null, pageCount: args.pageCount },
        ),
      ),
    );
    for (const probe of probes) {
      if (!probe.plan.available) args.attemptLedger.markUnavailable(probe.label);
    }
    const planned = probes.filter((probe) => probe.plan.available);
    const primary = this.pickAvailableExtractor(planned, true);
    if (!primary) return null;
    let secondary: PreparedExtractor | null = null;
    if (args.multiStrategyVoting) {
      if (args.secondaryId === "next-in-order") {
        secondary = this.pickAvailableExtractor(
          planned.filter((candidate) => candidate.label !== primary.label),
          true,
        );
      } else if (args.secondaryId !== primary.label && args.attemptLedger.canAttempt(args.secondaryId)) {
        documentExtractorRegistry.resolve(args.format, [args.secondaryId]);
        const explicit = await documentExtractorRegistry.prepare(
          args.secondaryId,
          this.runner,
          args.tempFile,
          serializeExtractorOptions(args.options, args.secondaryId),
          { format: args.format, mimeType: args.mimeType ?? null, pageCount: args.pageCount },
        );
        if (!explicit.plan.available) args.attemptLedger.markUnavailable(explicit.label);
        secondary = explicit.plan.available ? explicit : null;
      }
    }
    return { primary, secondary, tableAware: primary.tableAware };
  }

  private pickAvailableExtractor(
    extractors: PreparedExtractor[],
    allowMissing = false,
  ): PreparedExtractor | null {
    const available =
      extractors.find((extractor) => extractor.plan.available) ?? null;
    if (available) {
      return available;
    }

    if (allowMissing) {
      return null;
    }

    return extractors[0] ?? null;
  }


}

export function selectCritiquePages(
  pages: PageHeatmapEntry[],
  threshold = 0.42,
  maxPages = 3,
): number[] {
  return [...pages]
    .filter((page) => page.plausibilityScore < threshold)
    .sort(
      (left, right) =>
        left.plausibilityScore - right.plausibilityScore ||
        left.charCount - right.charCount,
    )
    .slice(0, Math.max(1, maxPages))
    .map((page) => page.pageNumber);
}

export function budgetCritiquePages(
  pages: number[],
  maxCostCents: number,
  maxCostPerPageCents: number,
): number[] {
  if (
    !Number.isFinite(maxCostCents) ||
    !Number.isFinite(maxCostPerPageCents) ||
    maxCostCents <= 0 ||
    maxCostPerPageCents <= 0
  ) {
    return [];
  }
  return pages.slice(
    0,
    Math.floor(maxCostCents / maxCostPerPageCents),
  );
}

export function mergeCritiquedPages(
  originalText: string,
  pageCount: number,
  corrections: Array<{ pageNumber: number; text: string }>,
): string {
  // Strict: a text whose page breaks do not match the page count has no pages to replace, and joining slices with
  // form feeds would write boundaries the text never had.
  const pages = splitTextIntoPagesStrict(originalText, pageCount);
  if (pages === null || pages.length === 0) {
    return originalText;
  }

  for (const correction of corrections) {
    if (correction.pageNumber < 1 || correction.pageNumber > pages.length) {
      continue;
    }
    pages[correction.pageNumber - 1] = correction.text.trim();
  }

  return pages.join("\f");
}

function offsetUnstructuredElementPageNumber(
  element: unknown,
  pageOffset: number,
  maxPageNumber: number,
): unknown | null {
  if (!element || typeof element !== "object") {
    return element;
  }

  const candidate = element as {
    metadata?: { page_number?: unknown; [key: string]: unknown };
    [key: string]: unknown;
  };
  const pageNumber = candidate.metadata?.page_number;
  if (typeof pageNumber !== "number" || !Number.isFinite(pageNumber)) {
    return element;
  }
  const adjustedPageNumber = pageNumber + pageOffset;
  if (adjustedPageNumber > maxPageNumber) {
    return null;
  }

  return {
    ...candidate,
    metadata: {
      ...candidate.metadata,
      page_number: adjustedPageNumber,
    },
  };
}

function shouldAcceptCritique(args: {
  originalText: string;
  correctedText: string;
  originalPlausibilityScore: number;
  correctedPlausibilityScore: number;
}): boolean {
  // Plausibility and length are not grounded correctness signals. Keep the
  // proposed correction as review evidence, but never mutate canonical text
  // until a page-image-grounded scorer is calibrated by the eval harness.
  void args;
  return false;
}

/**
 * Records a document's self-critique usage: one `page-critique` event per route that served critiques (a fallback's
 * when it served), each with its own pages, tokens and cost, so no route's spend is labelled as another's. Pages
 * whose critique failed (zero usage; their billed spend was recorded by the guarded call) are counted under the
 * configured route.
 */
export function recordCritiqueUsage(args: {
  ledger: Pick<import("../pipeline/usage-ledger.js").PipelineUsageEventLedger, "record">;
  corrections: Array<Pick<SelfCritiqueCorrection, "pageNumber" | "accepted" | "inputTokens" | "outputTokens" | "costCents">>;
  routes: ReadonlyMap<number, VisionServedRoute>;
  configuredRoute: VisionServedRoute;
  metadata: Record<string, unknown>;
}): void {
  const byRoute = new Map<string, { route: VisionServedRoute; corrections: typeof args.corrections }>();
  for (const correction of args.corrections) {
    const route = args.routes.get(correction.pageNumber) ?? args.configuredRoute;
    const key = `${route.provider}\u0000${route.model}\u0000${route.runtime}\u0000${route.baseUrl ?? ""}`;
    const group = byRoute.get(key) ?? { route, corrections: [] };
    group.corrections.push(correction);
    byRoute.set(key, group);
  }
  for (const { route, corrections } of byRoute.values()) {
    args.ledger.record({
      provider: route.provider,
      model: route.model,
      metric: "page-critique",
      amount: corrections.length,
      unit: "page",
      costCents: corrections.reduce((sum, correction) => sum + correction.costCents, 0),
      inputTokens: corrections.reduce((sum, correction) => sum + correction.inputTokens, 0),
      outputTokens: corrections.reduce((sum, correction) => sum + correction.outputTokens, 0),
      metadata: {
        ...args.metadata,
        reviewedPages: corrections.map((correction) => correction.pageNumber),
        acceptedPages: corrections.filter((correction) => correction.accepted).map((correction) => correction.pageNumber),
        runtime: route.runtime,
        billing: route.billing,
      },
    });
  }
}

function critiqueEnabled(): boolean {
  return ["1", "true", "yes", "on"].includes(
    (process.env.DOCSLURP_CRITIQUE_ENABLED ?? "").trim().toLowerCase(),
  );
}

function normalizeCritiqueText(text: string): string {
  return text
    .replace(/^```(?:markdown)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

/** A critique is task text, never a transcription template key. */
export function selfCritiqueVisionRequest(
  vision: Parameters<typeof executeVisionRuntime>[0]["vision"],
  originalText: string,
  preserveTables: boolean,
  preserveCode: boolean,
): Pick<Parameters<typeof executeVisionRuntime>[0], "vision" | "promptText"> {
  return { vision, promptText: buildCritiquePrompt(originalText, preserveTables, preserveCode) };
}

function buildCritiquePrompt(
  pageMarkdown: string,
  preserveTables: boolean,
  preserveCode: boolean,
): string {
  const constraints = [
    "You are correcting OCR markdown for a single document page.",
    "Use the page image as the source of truth.",
    "Return only corrected markdown for this page.",
    preserveTables
      ? "Preserve table structure in markdown when possible."
      : null,
    preserveCode
      ? "Preserve code blocks and syntax exactly when they appear."
      : null,
    "Fix missing text, broken reading order, and damaged table rows.",
    "Do not add commentary or explanations.",
    "",
    "First-pass markdown:",
    // Bound UTF-8 bytes (not UTF-16 units), leaving room for instructions under the runtime prompt cap.
    Buffer.from(pageMarkdown.slice(0, 12_000), "utf8").subarray(0, 12_000).toString("utf8"),
  ].filter(Boolean);
  return constraints.join("\n");
}

class FanoutWritable extends Writable {
  constructor(private readonly destinations: Writable[]) {
    super();
  }

  override _write(
    chunk: string | Buffer,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    void Promise.all(
      this.destinations.map((destination) =>
        writeChunk(destination, chunk, encoding),
      ),
    ).then(
      () => callback(),
      (error) => callback(toError(error)),
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    void Promise.all(
      this.destinations.map((destination) => endWritable(destination)),
    ).then(
      () => callback(),
      (error) => callback(toError(error)),
    );
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    for (const destination of this.destinations) {
      destination.destroy(error ?? undefined);
    }
    callback(error);
  }
}

/** The first `maxBytes` of a file as UTF-8 (a split trailing character is dropped). */
async function readFileHead(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function writeChunk(
  destination: Writable,
  chunk: string | Buffer,
  encoding: BufferEncoding,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      destination.off("error", onError);
      destination.off("drain", onDrain);
    };

    destination.once("error", onError);
    if (destination.write(chunk, encoding)) {
      cleanup();
      resolve();
      return;
    }
    destination.once("drain", onDrain);
  });
}

async function endWritable(destination: Writable): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      destination.off("error", onError);
      destination.off("finish", onFinish);
    };

    destination.once("error", onError);
    destination.once("finish", onFinish);
    destination.end();
  });
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function withTimeoutSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal | undefined {
  if (timeoutMs <= 0) {
    return signal;
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/** What to rethrow when the stage's own signal aborted every extractor: its reason, else an extractor's abort. */
function interruptionCause(signal: AbortSignal, ...results: PromiseSettledResult<unknown>[]): unknown {
  if (signal.reason instanceof Error) return signal.reason;
  const rejected = results.find((result) => result.status === "rejected");
  return rejected ? rejected.reason : Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}

async function settle<T>(
  promise: Promise<T>,
): Promise<PromiseSettledResult<T>> {
  try {
    return {
      status: "fulfilled",
      value: await promise,
    };
  } catch (reason) {
    return {
      status: "rejected",
      reason,
    };
  }
}

/** One page's text with any form feed (the page-break character) replaced, so joining pages keeps the page count. */
export function withoutPageBreaks(text: string): string {
  return text.includes("\f") ? text.replace(/\f/g, "\n") : text;
}

/**
 * The layout facts of an uploaded single-frame image the OCR engine read, when its text or ruling counts suggest a table:
 * one whole-frame table region (lib/table-region.ts imageScanTableRegion), under the gates a scanned PDF page's region has
 * (table region reads allowed, vision fallback on, a run that reads no page with a vision model). Null otherwise.
 */
export function imageTableRegionLayout(
  state: Pick<import("../pipeline/pipeline.js").WorkflowState, "run">,
  document: Pick<import("../models.js").Document, "id" | "pageCount">,
  ocrText: string,
  rulings?: OcrPageRulings,
  readerTables = false,
): Map<number, import("../lib/page-layout-facts.js").PageLayoutFacts> | null {
  const pipeline = state.run.pipeline;
  if (!tableRegionReadsAllowed(pipeline) || !pipeline.visionFallback || !ladderForbidsVision(pipeline)) return null;
  // A multi-frame image (TIFF) has no single frame to read whole.
  if (Math.max(1, document.pageCount) !== 1 || ocrText.includes("\f")) return null;
  const region = imageScanTableRegion(ocrText, rulings, readerTables);
  if (!region) return null;
  console.log(`[table-region] document=${document.id} regions={"image-scan":1}`);
  return new Map([[1, { images: null, tables: null, words: null, grids: null, tableCoverage: null, mixedRasterRegion: region }]]);
}
