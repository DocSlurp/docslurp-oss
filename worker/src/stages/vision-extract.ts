import { formatLogError } from "@docslurp/shared/error-details";
import { captionTableReads, isCaptionTableRegion, additiveCaption, captionSourcePages, CAPTION_SOURCE_SCAN_PAGES, CAPTION_TABLE_REGION_ORG_SHARE } from "./caption-policy.js";
import { createCaptionExecution, captionVisionRoutes } from "./caption-execution.js";
import { prepareCaptionImage, type CaptionVisualKind } from "./caption-image.js";
import { loadChartFacts } from "../chart-export/facts-candidates.js";
import { parsePageLayoutFacts } from "../lib/page-layout-facts.js";
import { FULL_PAGE_SCAN_SIGNAL, scanVisionModel } from "../lib/scan-vision-model.js";
import { recordPipelineTelemetry, withObservation } from "@docslurp/shared/observability";
import { isDocumentLevelFailure, RunPolicyError } from "../lib/document-failure.js";
import { MAX_MIXED_RASTER_REGIONS, mixedRasterPixelCrop, mixedRasterRegionsEnabled } from "../lib/mixed-raster-region.js";
import { cascadePages, ESCALATION_MIN_TOKEN_F1, escalationTrigger, readTableEscalation, recordShapeCheckOutcome, shapeCheckPaused, TABLE_ESCALATION_ORG_SHARE, tableEscalationPageCap, type CascadeReason } from "../lib/table-escalation.js";
import { AUTO_OCR_LAYER_RESCAN_SIGNAL, autoOcrLayerScanReaderEnabled, OCR_LAYER_PAGE_READ_REASON, smartestOcrLayerPageReads, smartestOcrLayerVisionAllowed } from "../lib/ocr-layer-page-reader.js";
import { MATH_PAGE_READ_REASON, smartestMathPageReads, smartestMathVisionAllowed } from "../lib/math-page-vision.js";
import { isTablePage, isTableReaderPage, recordTablePageReadOutcome, smartestTablePageReads, smartestTableVisionAllowed, TABLE_PAGE_READ_REASON, tablePageRead, tablePageReaderPaused, TABLE_PAGE_READ_REASONING, type TablePageRead } from "../lib/table-page-reader.js";
import { autoImageTableReadsEnabled, autoTableReadLongEdge, htmlTables, imageScanTableRegion, isWholeFrameRegion, maxTableRegions, MAX_REGION_READ_TABLES, nativeTableCandidates, ocrSupportsTable, ocrTextHasTableRun, pageHoldsAnyTable, tableRegionRetryEnabled, pageHoldsTable, placeFlattenedTables, reconcileTextLayerTables, regionReadTables, replaceFlattenedRows, replaceTextLayerTables, tableRegionDocument, tableRegionReadsAllowed, tokenF1, wholePageTableRegion, WHOLE_FRAME_IMAGE_MAX_BYTES, WHOLE_FRAME_IMAGE_TYPES } from "../lib/table-region.js";
import { readAutoPdfScanBatch } from "../ocr/auto-pdf-scan.js";
import { DOPPLER_FURNITURE_SLOT, DOPPLER_PAGE_FACTS_SLOT, dopplerFolderKey } from "../extractors/doppler-figures.js";
import { dopplerFurnitureByteBudget, dopplerFurnitureJsonl, parseDopplerFurniture } from "../lib/doppler-furniture.js";
import { dopplerPageFactsByteBudget, parseDopplerPageFacts, type DopplerPageFactsDocument } from "../lib/doppler-page-facts.js";
import { legibleRenderEnabled, legibleRenderPlan, selectLegibleTargets } from "../lib/legible-render.js";
import { furnitureKey, MAX_FURNITURE_CONTEXT_LINES_PER_PAGE } from "../lib/page-furniture-context.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { furnitureBudgetByPage, furnitureBudgetTotal, mergeSplitFurniture, pageFurnitureSplitEnabled, splitPageFurniture } from "../lib/page-furniture-split.js";
import { SpendCheckUnavailableError } from "../db/spend-check.js";
import { UnfundedPagesError } from "../pipeline/page-basis.js";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";
import { sha256File } from "../sandbox/source-integrity.js";
import type { AdaptivePageRoutingEntry } from "@docslurp/shared";
import { createHostedOcrReader } from "../ocr/hosted-reader.js";
import { mayHaveHtmlTables, storeEmbedTableCells, type StoreEmbedTableCellsStats } from "./embed-table-cells.js";
import { visionRunMayReadPages, visionSkipsTextNativeSource } from "../lib/vision-reads-pages.js";
import { dropsMostOfPage, transcriptionDropsPage } from "../lib/near-empty-read.js";
import { settleShortReads, splitShortReads } from "../ocr/short-reads.js";
import { disagreesWithScanOcr, MAX_SCAN_OCR_COMPARE_CHARS, MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES } from "../lib/scan-ocr-agreement.js";
import { FIRST_PASS_RESULT_ARTIFACT, readFirstPassScanFill } from "../pipeline/first-pass.js";
import { pageExtractFinishReason, recordPageExtracts, visionPageRecords } from "../pipeline/page-extracts.js";
import { runUsesOcrPageClass } from "../pipeline/ocr-page-class.js";
import { recordPageEscalation } from "../pipeline/run-milestones.js";
import { recordOcrReads } from "../ocr/ledger.js";
import { errorCauseCode, noteOcrOutageDegraded, ocrInfrastructureExhausted } from "../ocr/infrastructure-error.js";
import { OcrBoundaryFailure, OcrDeterministicFailure, OcrInfrastructureError, OcrRefusedError, ocrFailedPages, recordOcrFailedPages, resolveOcrMode } from "../ocr/mode.js";
import { affordableImageFrames, authorizeImageFrames, authorizeImageRead, authorizeOcrRead, refuseUnfundedImageFrames } from "../ocr/image-frames.js";
import { isRasterFitRefusal, RasterFitUnavailableError, rasterUploadLongEdge, visionImageMaxBytes } from "../lib/raster-fit.js";
import { sniffedPdf } from "../lib/sniffed-pdf.js";
import { ocrDocument, type OcrDocumentPage } from "../ocr/read-document.js";
import { OCR_PDF_BATCH_PAGES } from "./extract-markdown.js";
import { OCR_BOUNDARY_FAILED } from "../routing/executors/run.js";
import { imageOrientationEnabled, normalizeImageOrientation, normalizeImageOrientationOrKeep, chooseOrientedVisionImage, withOrientationAdmission, reserveOrientationAttempt } from "../lib/image-orientation.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  privacyModeAllowsHosted,
  orgScopedCacheKey,
  adaptiveRoutingDecisionSurfaceSchema,
  canonicalDocumentSchema,
  documentLadderPolicy,
  effectiveLadder,
  ladderPlanSummary,
  parserPlaybookCatalog,
  parserPlaybookForQuality,
  ladderForbidsVision,
  ladderSkipsOcr,
  ocrPageHasWords,
  qualityAllowsPageReading,
  resolveVisionRoute,
  visionListPriceCents,
  visionModelTokenPricing,
  type LadderPlan,
  type ParserPlaybookKey,
  type VisionConfig,
  type VisionRuntime,
  AutomaticCallRefusedError,
  ModelCallRefusedError,
  extractionContractSchema,
} from "@docslurp/shared";

import { findProviderRetryableError } from "../lib/provider-retry.js";
import type { Config } from "../config.js";
import type { UsageEvent } from "../models.js";
import { renderReaderRasters } from "../ocr/reader-rasters.js";
import type { PdfRasterCache, RasterPageArtifact } from "../pipeline/pdf-asset-cache.js";
import type { Stage, WorkflowState } from "../pipeline/pipeline.js";
import {
  DocumentStageError,
  emitDocumentPageProgress,
  isCostCapExceeded,
  runSpentCents,
  runDocumentStage,
  runDocuments,
} from "../pipeline/checkpoints.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import type { CommandRunner } from "../tools/runner.js";
import { type ArtifactStore, cleanupTempFile, keyFromStorageUri } from "../tools/storage.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { ladderKeepsImageUnread, planDocumentLadder, pinLadderPlan, readLadderPin } from "../routing/auto-ladder.js";
import { compactTableReadEnabled, configuredVisionServedRoute, executeVisionRuntime, isPageTranscription, isVisionModelRefusal, visionCall, visionFallbackReasonCode, visionRefusalCause, visionRenderLongEdge, VisionImageOverBudgetError } from "../tools/vision-runtime.js";
import { findVisionBilledUsage, findVisionOutputRejected } from "../tools/vision-stream.js";
import { primaryFailureUsages, priceVisionResult, visionFailureUsages, type VisionFailureUsage } from "../lib/guarded-vision-call.js";
import { allowHostedCall } from "../lib/privacy-guard.js";
import { trustedTempDownloadPattern } from "../lib/temp-file-names.js";
import { maxInt } from "./utils.js";
import { refreshSummaryEvidence } from "./summary-evidence-refresh.js";
import {
  reconcileCanonicalArtifacts,
  type CanonicalPageReplacement,
  type CanonicalReconciliationDecision,
} from "../lib/canonical-reconciliation.js";
import { loadActiveRoutePlan } from "../routing/active-plan.js";
import { queuedMathReader, rasterMathReader, recoveredFormulas } from "./ocr-raster-math.js";
import { latexMathSpans } from "../lib/scan-equation-layout.js";
import { autoScanReaderAllows, OCR_PAGE_READER_METRIC } from "../ocr/page-reader-mode.js";
import { OCR_EQUATION_SIGNAL, RASTER_MATH_SIGNAL, SCAN_EQUATION_LAYOUT_SIGNAL, DRAWN_CONTENT_SIGNAL, FRAGMENTARY_OCR_LAYER_SIGNAL, encodingReadPageCap, readBudgetOf, selectLegacyVisionPages, stricterReadBudget } from "./classify-route.js";
import { inkCheckVerdict, readPngFileFacts } from "../lib/page-image-evidence.js";
import {
  defaultVisionRequestWeightCents,
  findVisionGuardStop,
  recordVisionRead,
  visionGuardFor,
  withVisionCall,
  type VisionAttemptPurpose,
  type VisionAttemptTarget,
  type VisionCallGate,
  type VisionGuardStop,
} from "../lib/vision-attempt-guard.js";
import { findVisionServedRoute, isBilledVisionRoute, type VisionServedRoute } from "../lib/vision-pricing.js";
import { VISION_ROUTING_VERSION_SLOT, resolveRunRoutingV2, routingVersion } from "../lib/vision-routing-v2.js";
import { visionAllowedForDocument } from "../lib/vision-page-budget.js";
import { createProductionExecutorDeps } from "../routing/executors/deps.js";
import { PLAN_QUALITY_METHOD } from "../routing/quality.js";
import { runRoutedVision, visionConfigForModel, type RoutedVisionArgs, type RoutedVisionResult } from "../routing/routed-vision.js";
import { createDecisionVerifier, escalationThreshold } from "../routing/verifier.js";
import {
  buildRoutedValidation,
  buildRuntimeCatalog,
  groupAssignmentsByTarget,
  loadRuntimePolicyPack,
  type RoutedExecution,
} from "../routing/runtime.js";
import type { CanonicalDocument, PlanValidation, RoutePlan } from "@docslurp/shared";
import { MIXED_SCAN_IMAGE_SIGNAL, tableLeakPageCap, visionPagePublicReason, visionReconciliationPublicReason, type VisionRefusalCause } from "@docslurp/shared";
import { buildVisionPageFacts, recordPageFacts, type VisionPageOutcome } from "../pipeline/page-facts.js";
import { VISUAL_CANDIDATE_STATS_KEY, type BBox } from "@docslurp/shared";
import { chargeChartExports, chartExportCanSpend } from "../chart-export/billing.js";
import { chartCallRuntimeOptions, chartExportActive, chartExportConfigOf, chartExportModelsActive } from "../chart-export/config.js";
import { chartExportReasoning, chartExportVisionConfig } from "../chart-export/model-selection.js";
import { ChartExportSession, type ChartExportRunBudget } from "../chart-export/session.js";
import {
  clearChartExport,
  finishChartExport,
  prepareChartExport,
  type ChartExportPassInput,
  type PageImage,
  type PreparedChartExport,
} from "../chart-export/stage.js";
import { quarantineChartFacts, storedRoutePlan } from "../chart-export/free-stats.js";
import { CHART_INLINE_SLOT, chartInlineSlotHasWork, freeInlineMode } from "../chart-export/inline.js";
import { FIGURE_CHARTS_SLOT, figureChartsSlotHasWork } from "../chart-export/figure-charts.js";
import type { ChartModelClient } from "../chart-export/types.js";
import { chartExportFreeVmCap } from "../db/chart-export-free-vm-cap.js";
import { deterministicSourceKind } from "../chart-export/vm-extractor.js";
import chartSharp from "../tools/isolated-image.js";
import type { DocumentStageResult } from "../pipeline/checkpoints.js";
import { recoverNativeRuns, applyNativeLabels, escapeMarkdownText, isStandaloneVisionTable, normalizedNativeTables, readVisionRegionTable, readVisionTableShape, regionTableParts, sanitizeVisionPageTables, preserveTableRegionIdentifiers, type VisionRegionTable } from "../pipeline/vision-tables-vm.js";
import { autoScanPageImageReaderProvider, imageDownscaleProvider, type PageImageReaderProvider } from "../extractors/plugins.js";
import { ocrPageReaderMaxPages, ocrPageReaderOrgDailyMaxCostCents, PAGE_READER_STOP_REASONS, pageReaderCostCapPagesRemaining, pageReaderImageBounds, pageReaderOrgHasHeadroom, pageReaderPagesRemaining, readPageImagesWithProvider, type PageImageInput } from "../ocr/page-reader.js";
import { VISION_PAGE_READER_METRIC, VISION_READER_WARMING_HOSTED_CHUNK, VISION_READER_WARMING_LANES, visionPageReaderFor } from "./vision-page-reader.js";
import { MATH_PAGE_READER_METRIC, isMathEncodingRead, mathPageReaderFor, mathPageReaderWarmOnly } from "./math-page-reader.js";
import {
  logPageReaderWarmSummary, pageReaderReadyNow, pageReaderWarmGate, pageReaderWarmPolicy, pageReaderWarmState, recordPageReaderWarmRouting,
  releasePageReaderWarmReservation,
} from "../ocr/page-reader-warm.js";

export interface VisionPageOutput {
  caption?: {
    kinds: readonly CaptionVisualKind[];
    cropped: boolean;
    resized: boolean;
    cacheHit: boolean;
    escalated: boolean;
    prepareMs: number;
    renderBatchMs: number;
    renderBatchPages: number;
    renderCacheHit: boolean;
    readMs: number;
  };
  pageNumber: number;
  ocrRulings?: import("../lib/table-region.js").OcrPageRulings;
  rasterMathAgreement?: number;
  mixedRasterRegion?: NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>;
  /** A table region's text is markup the VM table reader already rebuilt from validated rows. */
  regionTableRebuilt?: true;
  atomicTableRun?: true;
  tableDescription?: string;
  runtime: string;
  model: string;
  prompt: string;
  baseUrl: string | null;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  usageSource: string;
  fallbackUsed: boolean;
  /**
   * Why a fallback produced this page: a vision runtime's `VisionFallbackReason` code, or a page-route executor's own
   * fallback label (for example `canonical-page-slice`). Never error text.
   */
  fallbackReason: string | null;
  text: string;
  costCents: number;
  /** Provider finish reason (`stop`, `length`, ...) when the runtime reported one. */
  finishReason?: string | null;
  /** Model id the provider reports having served, when it differs in form from `model` or is the only report. */
  servedModel?: string;
  /** The upstream host that served the read, as the response names it (OpenRouter `provider`), when it reported one. */
  servedProvider?: string;
  /** The provider on this read's usage row, so the page record names the same model as the usage event. */
  provider?: string;
  /** The OCR engine's reader label for the page (a recogniser, or `hosted:`/`escalated:`/`page-reader:` + id). */
  reader?: string;
  orientation?: import("../lib/image-orientation.js").OrientationResult | { status: "skipped-limit" };
  /** Present when the served model differs from the requested one (see `VISION_MODEL_SWAP_POLICY`). */
  modelSwap?: { requested: string; served: string; provider: string | null };
  /** A table page's reader (lib/table-page-reader.ts): `luna-low`, or `fallback:<reason>` for the run's own read after it. */
  tablePageReader?: string;
  /**
   * Set when an uploaded image's vision read failed, was refused or came back empty and the OCR engine read the page instead:
   * the vision outcome it degraded from. The page is searchable but recorded as a failed read (ingest report warning).
   */
  degradedFrom?: VisionPageSkip["outcome"];
}

/**
 * A selected page that produced no vision output, and why. Page tasks store it as their result
 * (instead of null), so the stage pass that assembles the document knows each page's outcome.
 */
export interface VisionPageSkip extends VisionPageOutcome {
  pageNumber: number;
}

/** Per-page hints from page triage for the legacy path. */
export interface LegacyPageHints {
  /** Pages nominated only by drawn-content bytes: call vision only if the render is not blank. */
  inkCheckPages: ReadonlySet<number>;
  /** Pages with usable native or OCR text to keep when vision gives nothing. */
  fallbackTextPages: ReadonlySet<number>;
  /**
   * Scans beside native text (MIXED_SCAN_IMAGE_SIGNAL): in `vm` OCR mode these are read by the OCR engine in its VM, as
   * scanned pages are, never rasterized on the host for a hosted vision model.
   */
  vmOcrPages?: ReadonlySet<number>;
  /**
   * Of `vmOcrPages`, scans whose invisible OCR layer reads as fragments (FRAGMENTARY_OCR_LAYER_SIGNAL): read as scanned
   * pages, so the OCR VM checks the frame's orientation as it does for a scanned PDF. Such a layer is what an OCR engine
   * writes from a page turned on its side or upside down.
   */
  scannedOcrPages?: ReadonlySet<number>;
  /**
   * Of `vmOcrPages`, pages whose existing text layer is readable prose (e.g. targeted OCR-layer rescans) that should
   * only be replaced via the GPU page reader and never fall back to CPU OCR on reader unavailability.
   */
  readerOnlyOcrPages?: ReadonlySet<number>;
  /**
   * Pages authorized by table-leak signals alone (TABLE_LEAK_ONLY_SIGNAL): read under the guard's durable `table-rescue`
   * budget of tableLeakPageCap(pages) distinct pages per document, so retries and restarts cannot widen the cap.
   */
  tableRescuePages?: ReadonlySet<number>;
  /**
   * Pages authorized by extractor encoding facts alone (ENCODING_READ_ONLY_SIGNAL): read under the guard's durable
   * `encoding-read` budget of encodingReadPageCap(pages) distinct pages per document. classify-route's cap holds for one
   * routing decision; this one holds across activity retries, worker restarts and re-routed facts that nominate other pages.
   */
  encodingReadPages?: ReadonlySet<number>;
  /**
   * The encoding reads authorized for math only a read recovers (classify-route.ts ENCODING_MATH_READ_SIGNAL): the math
   * page reader's pages when it is on (math-page-reader.ts). A subset of `encodingReadPages` in practice; absent: none.
   */
  mathReadPages?: ReadonlySet<number>;
  /**
   * Pages page triage routed as figure- or chart-bearing (`chart-or-figure`, `image-heavy`): the vision page reader, an
   * OCR specialist that skips image insets, leaves them to the hosted route (vision-page-reader.ts). Those routes come only from
   * triage an earlier release stored (no classifier writes them since DocSlurp/app issue 601); delete with v1 routing.
   */
  figurePages?: ReadonlySet<number>;
  /** Built from page triage (legacyPageHints): without it no page is known not to be a figure, so none goes to the reader. */
  triaged?: boolean;
  /** Page triage proved an ordinary whole-page raster scan. */
  fullPageScanPages?: ReadonlySet<number>;
  /** Pages page routing marks table-bearing (lib/table-page-reader.ts isTablePage). */
  tablePages?: ReadonlySet<number>;
  /**
   * The table pages the table page reader reads when it is on (isTableReaderPage: ruled grids by default). Absent: every
   * table page (hints built before the reader's page setting).
   */
  tableReaderPages?: ReadonlySet<number>;
  /** Pages whose read may escalate to the table page reader (lib/table-escalation.ts cascadePages), and why. */
  cascadePages?: ReadonlyMap<number, CascadeReason>;
  /** Pages of the document vision reads (sizes the per-document escalation cap); absent: the document's page count. */
  visionPages?: number;
  /** Smartest math page reads (lib/math-page-vision.ts): read with the math variant of the page prompt. */
  mathPages?: ReadonlySet<number>;
}

export { VisionGuardStopError } from "../lib/vision-attempt-guard.js";

export function isVisionPageSkip(value: unknown): value is VisionPageSkip {
  return typeof value === "object" && value !== null && typeof (value as { outcome?: unknown }).outcome === "string" &&
    typeof (value as { pageNumber?: unknown }).pageNumber === "number";
}

/** Text a page keeps when vision gives nothing is usable when it has some words and is not garbled. */
const USABLE_FALLBACK_DENSITY = 0.02;

export function legacyPageHints(pages: Array<{ pageNumber: number; textDensityScore: number; signals: string[];
  route?: string; ocrDecision?: { authorized?: boolean; signals: string[] }; mixedRasterRegion?: { kind?: string } | null }>): LegacyPageHints {
  const inkCheckPages = new Set<number>();
  const fallbackTextPages = new Set<number>();
  const vmOcrPages = new Set<number>();
  const scannedOcrPages = new Set<number>();
  const tableRescuePages = new Set<number>();
  const encodingReadPages = new Set<number>();
  const mathReadPages = new Set<number>();
  const figurePages = new Set<number>();
  const fullPageScanPages = new Set<number>();
  const tablePages = new Set<number>();
  const tableReaderPages = new Set<number>();
  for (const page of pages) {
    if (isTablePage(page)) tablePages.add(page.pageNumber);
    else if (page.signals.includes(FULL_PAGE_SCAN_SIGNAL)) fullPageScanPages.add(page.pageNumber);
    if (isTableReaderPage(page)) tableReaderPages.add(page.pageNumber);
    // Stored triage of an earlier release only (figurePages).
    if (page.route === "chart-or-figure" || page.route === "image-heavy") figurePages.add(page.pageNumber);
    // A read the encodings alone authorized takes their budget, even where a table-leak signal also rides on it.
    const budget = readBudgetOf(page);
    if (budget === "encoding-read") encodingReadPages.add(page.pageNumber);
    else if (budget === "table-rescue") tableRescuePages.add(page.pageNumber);
    if (isMathEncodingRead(page)) mathReadPages.add(page.pageNumber);
    if (page.ocrDecision?.signals.includes(DRAWN_CONTENT_SIGNAL)) inkCheckPages.add(page.pageNumber);
    if (page.ocrDecision?.signals.includes(MIXED_SCAN_IMAGE_SIGNAL)) vmOcrPages.add(page.pageNumber);
    if (page.signals.includes(FRAGMENTARY_OCR_LAYER_SIGNAL)) scannedOcrPages.add(page.pageNumber);
    if (page.textDensityScore >= USABLE_FALLBACK_DENSITY && !page.signals.includes("garbled-text")) {
      fallbackTextPages.add(page.pageNumber);
    }
  }
  return { inkCheckPages, fallbackTextPages, vmOcrPages, scannedOcrPages, tableRescuePages, encodingReadPages, mathReadPages, figurePages, tablePages, tableReaderPages,
    cascadePages: cascadePages(pages, tablePages), fullPageScanPages, triaged: true };
}

/**
 * The guard purpose and durable per-document page budget a page read is admitted under: `encoding-read`
 * (encodingReadPageCap) for a read extractor encoding facts alone authorized, `table-rescue` (tableLeakPageCap) for one
 * table-leak signals alone authorized, else an ordinary `page` read.
 */
export function budgetedReadPurpose(hints: Pick<LegacyPageHints, "tableRescuePages" | "encodingReadPages">, pageNumber: number, pageCount: number):
  [VisionAttemptPurpose, Pick<VisionAttemptTarget, "documentPageLimit">] {
  if (hints.encodingReadPages?.has(pageNumber)) return ["encoding-read", { documentPageLimit: encodingReadPageCap(pageCount) }];
  if (hints.tableRescuePages?.has(pageNumber)) return ["table-rescue", { documentPageLimit: tableLeakPageCap(pageCount) }];
  return ["page", {}];
}

/**
 * A routed region request of a page: its own `region` bound, or, for a budgeted page, the page's budget purpose with the
 * region scope, so region reads of an encoding-only page count toward the same distinct-page budget as whole-page reads.
 */
export function budgetedRegionTarget(hints: Pick<LegacyPageHints, "tableRescuePages" | "encodingReadPages">, pageNumber: number, pageCount: number):
  [VisionAttemptPurpose, Pick<VisionAttemptTarget, "documentPageLimit" | "scope">] {
  const [purpose, limits] = budgetedReadPurpose(hints, pageNumber, pageCount);
  return purpose === "page" ? ["region", {}] : [purpose, { ...limits, scope: "region" }];
}

/** Budget hints from a page -> budget map (route plan assignments, a resolved page task). */
export function budgetHints(budgets: ReadonlyMap<number, "encoding-read" | "table-rescue">): Pick<LegacyPageHints, "tableRescuePages" | "encodingReadPages"> {
  const pagesOf = (budget: string) => new Set([...budgets].filter(([, value]) => value === budget).map(([page]) => page));
  return { encodingReadPages: pagesOf("encoding-read"), tableRescuePages: pagesOf("table-rescue") };
}

/** The budget of each page: the stricter of what triage hints and the route plan's stamped assignments say. */
export function mergedReadBudgets(
  hints: Pick<LegacyPageHints, "tableRescuePages" | "encodingReadPages"> | null,
  assignments: ReadonlyArray<{ pageNumber: number; readBudget?: "encoding-read" | "table-rescue" }> = [],
): Map<number, "encoding-read" | "table-rescue"> {
  const budgets = new Map<number, "encoding-read" | "table-rescue">();
  const add = (page: number, budget: "encoding-read" | "table-rescue" | null | undefined) => {
    const merged = stricterReadBudget(budgets.get(page), budget);
    if (merged) budgets.set(page, merged);
  };
  for (const page of hints?.encodingReadPages ?? []) add(page, "encoding-read");
  for (const page of hints?.tableRescuePages ?? []) add(page, "table-rescue");
  for (const assignment of assignments) add(assignment.pageNumber, assignment.readBudget);
  return budgets;
}

/** The budgeted purpose a fanned-out page task carries (absent for an ordinary page read). */
export function taskReadPurpose(hints: Pick<LegacyPageHints, "tableRescuePages" | "encodingReadPages">, pageNumber: number):
  Pick<import("../temporal/shared.js").VisionPageTask, "readPurpose"> {
  if (hints.encodingReadPages?.has(pageNumber)) return { readPurpose: "encoding-read" };
  if (hints.tableRescuePages?.has(pageNumber)) return { readPurpose: "table-rescue" };
  return {};
}

/**
 * A fanned-out page task's hints: what planPageTasks recorded on the task (VisionPageTask), including the budgeted purpose,
 * so the page is admitted as the document's own run would admit it (budgetedReadPurpose).
 */
export function pageTaskHints(
  task: Pick<import("../temporal/shared.js").VisionPageTask, "pageNumber" | "inkCheck" | "fallbackText" | "vmOcr" | "readPurpose" | "payloadVersion" | "tablePage" | "tableReader" | "tableCascade" | "fullPageScan" | "mathPage"> &
    Partial<Pick<import("../temporal/shared.js").VisionPageTask, "pageCount" | "visionPages">>,
  trusted: "encoding-read" | "table-rescue" | null = null,
): LegacyPageHints {
  const page = (flag: boolean | undefined) => new Set(flag ? [task.pageNumber] : []);
  // A payload before version 2 carries no purpose: only the trusted plan data decides. A v2 payload's purpose is kept
  // only to make the read stricter, never to make it an ordinary read.
  const purpose = stricterReadBudget(trusted, (task.payloadVersion ?? 1) >= VISION_PAGE_TASK_PAYLOAD_VERSION ? task.readPurpose : null);
  return {
    inkCheckPages: page(task.inkCheck),
    fullPageScanPages: page(task.fullPageScan),
    fallbackTextPages: page(task.fallbackText),
    vmOcrPages: page(task.vmOcr),
    tableRescuePages: page(purpose === "table-rescue"),
    encodingReadPages: page(purpose === "encoding-read"),
    tablePages: page(task.tablePage),
    // A payload from before the reader's page setting carries no `tableReader`: its table page keeps the reader.
    tableReaderPages: page(task.tablePage && task.tableReader !== false),
    ...(task.mathPage === true ? { mathPages: page(true) } : {}),
    // A table page is read by the table page reader directly; it never also escalates.
    cascadePages: new Map(task.tableCascade && !task.tablePage && CASCADE_REASONS.has(task.tableCascade) ? [[task.pageNumber, task.tableCascade]] : []),
    ...(typeof task.visionPages === "number" && Number.isInteger(task.visionPages) && task.visionPages > 0 ? { visionPages: Math.min(task.visionPages, MAX_TASK_VISION_PAGES) }
      : typeof task.pageCount === "number" && task.pageCount > 0 ? { visionPages: task.pageCount } : {}),
  };
}

/** Upper bound on a page task's `visionPages` (defense in depth against a corrupted stored payload). */
const MAX_TASK_VISION_PAGES = 100_000;

const CASCADE_REASONS: ReadonlySet<string> = new Set<CascadeReason>(["scan", "neighbour"]);

/**
 * Why a page's read may escalate to the table page reader (lib/table-escalation.ts), or null: the page's routing (a scan, a
 * table page's neighbour), or an uploaded image, which vision reads whole with no text layer to route on. A table page is
 * read by the table page reader directly and never escalates.
 */
/** Whether the table page reader reads this table page (hints without `tableReaderPages`: every table page). */
export function tableReaderOf(hints: Pick<LegacyPageHints, "tablePages" | "tableReaderPages">, pageNumber: number): boolean {
  if (!hints.tablePages?.has(pageNumber)) return false;
  return hints.tableReaderPages ? hints.tableReaderPages.has(pageNumber) : true;
}

export function cascadeReasonFor(hints: Pick<LegacyPageHints, "cascadePages" | "tablePages">, pageNumber: number): CascadeReason | null {
  if (hints.tablePages?.has(pageNumber)) return null;
  return hints.cascadePages?.get(pageNumber) ?? null;
}

/**
 * An image upload has no text layer: every frame not already a table page is a scan candidate for table escalation.
 * Other documents' hints are returned unchanged.
 */
export function withImageScanCandidates(hints: LegacyPageHints, document: Pick<import("../models.js").Document, "mimeType">, pageCount: number): LegacyPageHints {
  if (!(document.mimeType ?? "").startsWith("image/")) return hints;
  const cascade = new Map(hints.cascadePages ?? []);
  for (let page = 1; page <= pageCount; page += 1) if (!hints.tablePages?.has(page)) cascade.set(page, "scan");
  return { ...hints, cascadePages: cascade };
}

/** The page task payload version that carries `readPurpose` (VisionPageTask.payloadVersion). */
export const VISION_PAGE_TASK_PAYLOAD_VERSION = 2;

/** Per worker process: each document's page budgets from its trusted plan data (page tasks, runPageTask), by run and document. */
const TASK_READ_BUDGETS = new Map<string, Promise<Map<number, "encoding-read" | "table-rescue">>>();

/** Errors whose vision attempt `recordFailedVisionAttempt` already recorded (once per call). */
const recordedVisionErrors = new WeakSet<object>();

const NO_HINTS: LegacyPageHints = { inkCheckPages: new Set(), fallbackTextPages: new Set() };
/** Documents whose legibility plan one process remembers (each plan is at most a few thousand numbers). */
const LEGIBLE_PLAN_MEMO_MAX = 64;

/** Fits an uploaded image for its compact table read inside the read (after admission); the caller removes the file. */
type BoundImage = (gate: import("../lib/vision-attempt-guard.js").VisionCallGate) => Promise<{ imagePath: string; mimeType: string; release: () => Promise<void> }>;

/** Output cap of an uploaded image's compact table read: room for its tables, not for a runaway answer. */
const IMAGE_TABLE_READ_MAX_OUTPUT_TOKENS = 3_072;

/**
 * An uploaded image's VM fit for its compact table read did not produce a bounded image (VM capacity or creation, a refusal,
 * a timeout, an invalid output). The read is not sent; the page keeps its OCR text. It carries no cause, so nothing upstream
 * reads it as a retryable outage: a missing optional table read never retries the stage.
 */
export class ImageTableFitError extends Error {
  override readonly name = "ImageTableFitError";
  constructor(readonly causeName: string) {
    super(`image table read fit unavailable (${causeName.slice(0, 80)})`);
  }
}

function findImageTableFitError(error: unknown): ImageTableFitError | null {
  for (let current = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    if (current instanceof ImageTableFitError) return current;
  }
  return null;
}

/** The table page reader's label on a page's records (DOCSLURP_TABLE_PAGE_READER value). */
const TABLE_PAGE_READER_LABEL = "luna-low";

/**
 * The reader choice of a whole-page read on the run's route: an automatic scan route, and a Smartest math page
 * (`hints.mathPages`) read with the math variant of the page prompt unless the table page reader reads it.
 */
export function pageReadChoice(hints: Pick<LegacyPageHints, "mathPages">, pageNumber: number, options: { automaticScan: boolean; tableRead: boolean }):
  Pick<VisionReaderChoice, "automaticScanPage" | "mathPage"> {
  return {
    ...(options.automaticScan ? { automaticScanPage: true as const } : {}),
    ...(!options.tableRead && hints.mathPages?.has(pageNumber) ? { mathPage: true as const } : {}),
  };
}

/** The executeVisionRuntime options a page read's reader choice carries for its route and prompt. */
export function pageReadRuntimeOptions(reader: Pick<VisionReaderChoice, "automaticScanPage" | "mathPage">): { automaticScanPage?: true; mathPage?: true } {
  return { ...(reader.automaticScanPage ? { automaticScanPage: true } : {}), ...(reader.mathPage ? { mathPage: true } : {}) };
}

/** Which reader a page read is (lib/table-page-reader.ts): the table page reader, or the run's own read after it failed. */
type VisionReaderChoice = {
  boundedTableRead?: true;
  wholePageTextTables?: true;
  /**
   * An uploaded image's compact table read (DOCSLURP_AUTO_IMAGE_TABLE_READS): the image the read sends, fitted to the Auto
   * edge in a VM only once the read is admitted (the margin gate, then the run's attempt guard and cost cap). The read is one
   * request with a 3,072-token cap: no resend on an empty or cut-off answer.
   */
  boundImage?: BoundImage;
  tablePage?: TablePageRead; tableFallback?: string; escalation?: string;
  /** An upstream host the read must not go to (executeVisionRuntime `avoidProvider`): a table region's second read. */
  avoidProvider?: string;
  caption?: true;
  optimizeCaption?: boolean;
  automaticScanPage?: true;
  /** A Smartest math page read: the math variant of the page prompt (executeVisionRuntime `mathPage`). */
  mathPage?: true;
};

/**
 * The reader choice on a read's usage and failure records (`tablePageReader`): `luna-low` for a table page read,
 * `fallback:<reason>` for the run's own read after one failed. Absent on every other read.
 */
function visionReaderMetadata(reader: VisionReaderChoice): Record<string, string> {
  if (reader.caption) return { purpose: "image-caption" };
  if (reader.tablePage && reader.escalation) return { tablePageReader: `${TABLE_PAGE_READER_LABEL}:escalation:${reader.escalation}` };
  if (reader.tablePage) return { tablePageReader: TABLE_PAGE_READER_LABEL };
  if (reader.tableFallback) return { tablePageReader: `fallback:${reader.tableFallback}` };
  if (reader.automaticScanPage) return { scanPageReader: "gemini-3.1-flash-lite" };
  return {};
}

/** How many of `pages` are in `selected`. */
function countSelected(pages: readonly number[], selected: readonly number[]): number {
  const kept = new Set(selected);
  return pages.filter((page) => kept.has(page)).length;
}

/** Per worker process: the pages a document's ladder plan allows, by run, document and limits (page tasks, ladderAllowsPageTask). */
const LADDER_TASK_PLANS = new Map<string, Promise<Set<number>>>();

/** A page reader route's usage metric, log tag and warm-summary route name (readPagesWithPageReader). */
interface ReaderRouteUse { metric: string; logTag: string; route: string; requireReady?: boolean; acceptsText?: (text: string, page: PageImageInput) => boolean }
const VISION_READER_USE: ReaderRouteUse = { metric: VISION_PAGE_READER_METRIC, logTag: "[vision-extract] page-reader", route: "vision" };
const MATH_READER_USE: ReaderRouteUse = { metric: MATH_PAGE_READER_METRIC, logTag: "[vision-extract] math-page-reader", route: "math" };
/**
 * Weight of a math reader page's `encoding-read` admission on the organization's uncharged vision budget: the smallest the
 * ledger stores. The admission counts the page against the document's encoding-read budget; the reader's own spend is
 * bounded by the organization's daily reader cost cap and its page is charged Rich.
 */
const MATH_READER_ADMISSION_WEIGHT_CENTS = 0.0001;

/**
 * Hand back the math reader's encoding-read admissions of `pages` (admitMathReaderPages): pages the reader did not return
 * and that now take the hosted route, where their own read admits them. The admission leaves the page's attempt count and
 * the organization's uncharged count (the reader's spend is bounded by its own daily cap), so the hosted read keeps its
 * whole page bound across activity retries. Each gate is settled and removed from `gates`; never throws.
 */
async function handBackMathReaderAdmissions(gates: Map<number, VisionCallGate>, pages: Iterable<number>): Promise<void> {
  for (const page of pages) {
    const gate = gates.get(page);
    if (!gate) continue;
    gates.delete(page);
    await gate.unbilled("cancelled").catch(() => false);
    await gate.finish();
  }
}

export class VisionExtractStage implements Stage {
  readonly name = "vision-extract";

  constructor(
    private readonly runner: CommandRunner,
    private readonly storage: ArtifactStore,
    private readonly cfg: Config,
    private readonly rasters: PdfRasterCache,
  ) {}

  // No cross-run storage. During an activity identical model inputs can
  // share one admitted read, even across documents belonging to the run.
  private readonly captionRuns = new WeakMap<WorkflowState, ReturnType<typeof createCaptionExecution>>();

  private async captionEvidence(state: WorkflowState, document: import("../models.js").Document) {
    const uri = state.artifactLedger.readDocument(document.id, "page-layout-facts");
    const key = uri && keyFromStorageUri(uri, this.storage.bucket);
    const [facts, layout] = await Promise.all([
      loadChartFacts(this.storage, state.artifactLedger, document),
      key ? this.storage.getJson(key).then((data) => parsePageLayoutFacts(data, document.pageCount)).catch(() => null) : null,
    ]);
    return { facts, layout };
  }

  async planPageTasks(state: WorkflowState, signal?: AbortSignal, progress?: (phase: string, completed?: number) => void) {
    const checkpoint = () => { signal?.throwIfAborted(); progress?.("planning-pages", tasks.length); };
    const tasks: import("../temporal/shared.js").VisionPageTask[] = [];
    checkpoint();
    if (!state.run.pipeline.visionFallback || isSequentialCappedVision(state)) return tasks;
    // Single-page activities cannot share input digests, regional geometry or a raster batch.
    // Document shards still run concurrently. Capped runs keep their normal spend admission.
    if (additiveCaption(state)) return tasks;
    // Fast never reads a page; pages without a text layer were kept as page images (render-images).
    if (!qualityAllowsPageReading(state.run.pipeline.quality)) return tasks;
    if (!(await this.visionAllowed(state))) return tasks;
    for (const document of healthyDocuments(state)) {
      checkpoint();
      if (document.mimeType.startsWith("text/") || state.documentStages.get(document.id)?.get(this.name)?.status === "completed") continue;
      const vision = state.run.pipeline.vision;
      // Active page router: one task per page served by exactly one VLM group, on that group's model
      // (a task's output is cached by page, so a page two groups both serve stays sequential, as do
      // executor-only pages, which are local and cheap). Orchestration is unchanged for the workflow:
      // activities only return a different task list, which replayed histories never re-evaluate.
      const routed = await this.loadRoutedExecution(state, document);
      checkpoint();
      if (routed) {
        // Non-standard privacy modes gate every group's model per call; keep that on the sequential path.
        if (!privacyModeAllowsHosted(state.run.pipeline.privacyMode)) continue;
        const groupsByPage = new Map<number, typeof routed.execution.groups>();
        for (const group of routed.execution.groups) {
          for (const page of group.pages) groupsByPage.set(page, [...(groupsByPage.get(page) ?? []), group]);
        }
        // The budget each routed page's read is admitted under: the plan's stamped assignments and page triage, stricter wins.
        // Page triage also says which pages are table pages, read by the table page reader as on the triage path.
        const { budgets, complete, tablePages, tableReaderPages } = await this.loadDocumentReadBudgets(state, document, routed.plan);
        if (!complete) throw new Error("Could not read the persisted vision budgets");
        const fanOut = [...groupsByPage.entries()]
          .filter(([page, groups]) => groups.length === 1 && !routed.execution.fallbackPages.includes(page))
          .sort(([a], [b]) => a - b);
        for (const [pageNumber, [group]] of fanOut) {
          if (tasks.length % 100 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            checkpoint();
          }
          tasks.push({
            runId: state.run.id,
            documentId: document.id,
            pageNumber,
            pageCount: fanOut.length,
            vision: visionConfigForModel(vision, group!.modelUri),
            payloadVersion: VISION_PAGE_TASK_PAYLOAD_VERSION,
            ...(budgets.get(pageNumber) ? { readPurpose: budgets.get(pageNumber)! } : {}),
            ...(tablePages.has(pageNumber) ? { tablePage: true, tableReader: tableReaderPages.has(pageNumber) } : {}),
          });
        }
        continue;
      }
      const routing = await this.checkNeedsVision(document, maxInt(1, document.pageCount), state, signal);
      checkpoint();
      if (!routing.needed) continue;
      // Pages the vision page reader will read are not fanned out: run() reads them in batched reader jobs (one job per
      // page would pay the reader's admission and reservation per page). The document's other pages still fan out.
      const wholePages = routing.selectedPages.filter((page) => !routing.regions?.has(page) && !routing.rasterMath?.has(page));
      const readerPages = new Set(await this.plannedReaderPages(state, document, vision, wholePages, routing.hints));
      // The document pass batches mixed-scan OCR into VM jobs. Single-page tasks cannot share that dispatch.
      const batchOcr = resolveOcrMode() === "vm" || (resolveOcrMode() === "local" && ladderForbidsVision(state.run.pipeline));
      const pages = wholePages.filter((page) =>
        !readerPages.has(page) && !(batchOcr && routing.hints.vmOcrPages?.has(page)),
      ).sort((a, b) => a - b);
      for (const pageNumber of pages) {
        if (tasks.length % 100 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          checkpoint();
        }
        tasks.push({
          runId: state.run.id, documentId: document.id, pageNumber, pageCount: pages.length, vision,
          ...(routing.hints.inkCheckPages.has(pageNumber) ? { inkCheck: true } : {}),
          ...(routing.hints.fullPageScanPages?.has(pageNumber) ? { fullPageScan: true } : {}),
          ...(routing.hints.fallbackTextPages.has(pageNumber) ? { fallbackText: true } : {}),
          ...(routing.hints.vmOcrPages?.has(pageNumber) ? { vmOcr: true } : {}),
          ...(routing.hints.tablePages?.has(pageNumber)
            ? { tablePage: true, tableReader: tableReaderOf(routing.hints, pageNumber) } : {}),
          ...(routing.hints.mathPages?.has(pageNumber) ? { mathPage: true } : {}),
          ...(cascadeReasonFor(routing.hints, pageNumber)
            ? { tableCascade: cascadeReasonFor(routing.hints, pageNumber)!, visionPages: routing.selectedPages.length } : {}),
          // The budgeted purpose travels with the task (payload version 2); runPageTask checks it against the plan data.
          payloadVersion: VISION_PAGE_TASK_PAYLOAD_VERSION,
          ...taskReadPurpose(routing.hints, pageNumber),
        });
      }
    }
    checkpoint();
    if (tasks.length <= 1) return [];
    if (state.visionStageSpendAdmitted) {
      return tasks.map(task => ({ ...task, spendAdmissionGeneration: state.executionGeneration ?? null }));
    }
    return tasks;
  }

  async runPageTask(state: WorkflowState, task: import("../temporal/shared.js").VisionPageTask & { finalProviderAttempt?: boolean }, signal?: AbortSignal) {
    const document = state.documents.find((doc) => doc.id === task.documentId);
    if (!document) throw new Error("Page task document is not part of run");
    const skips = new Map<number, VisionPageSkip>();
    // The purpose comes from the run's own plan data (page triage and the route plan), never from the payload alone: a task
    // persisted before payload version 2, or one whose payload says less, is admitted as the plan says (fail closed).
    const trusted = (await this.taskReadBudgets(state, document)).get(task.pageNumber) ?? null;
    const hints = pageTaskHints(task, trusted);
    if (task.readPurpose && task.readPurpose !== trusted && (task.payloadVersion ?? 1) >= VISION_PAGE_TASK_PAYLOAD_VERSION) {
      console.warn(`[vision-extract] page task purpose differs from the plan document=${document.id} page=${task.pageNumber} ` +
        `payload=${task.readPurpose} plan=${trusted ?? "page"}; admitting the stricter`);
    }
    // Defense in depth: page tasks come from the ladder plan (planPageTasks); a page outside this run's plan for the
    // document is not read. Without a pin yet (planning does not persist the ledger) the plan is made again here, from the
    // same stored inputs, once per document and worker process (fail closed: never "no pin, so allowed").
    if (effectiveLadder(state.run.pipeline).active && !(await this.ladderAllowsPageTask(state, document, task.pageNumber))) {
      console.warn(`[ladder] page task outside the document's plan document=${document.id} page=${task.pageNumber}: not read`);
      return { pageNumber: task.pageNumber, outcome: "ladder-capped", fallbackText: task.fallbackText === true } satisfies VisionPageSkip;
    }
    const outputs = await this.extractVisionPagesFromCache(state, document, task.vision, [task.pageNumber], signal,
      undefined, undefined, false, { hints, skips, finalAttempt: task.finalProviderAttempt === true });
    // An optional fail-open result is also a checkpoint; do not repeatedly call the provider. A
    // skipped page stores why, never model text.
    return outputs[0] ?? skips.get(task.pageNumber) ?? null;
  }

  /** The document's page budgets from its trusted plan data, once per run, document and worker process. */
  private taskReadBudgets(state: WorkflowState, document: import("../models.js").Document): Promise<Map<number, "encoding-read" | "table-rescue">> {
    const key = `${state.run.id}\u0000${document.id}`;
    let budgets = TASK_READ_BUDGETS.get(key);
    if (!budgets) {
      budgets = (async () => {
        const plan = await loadActiveRoutePlan(state, this.storage, document.id, this.cfg, { strict: true });
        const { budgets: loaded, complete } = await this.loadDocumentReadBudgets(state, document, plan);
        // Reading without its persisted budget could charge the wrong allowance. Let the activity retry the load.
        if (!complete) throw new Error("Could not read the persisted vision budgets");
        return loaded;
      })();
      TASK_READ_BUDGETS.set(key, budgets);
      // A failed load is not cached: the next task tries again.
      budgets.catch(() => TASK_READ_BUDGETS.delete(key));
      if (TASK_READ_BUDGETS.size > 1_000) TASK_READ_BUDGETS.delete(TASK_READ_BUDGETS.keys().next().value!);
    }
    return budgets;
  }

  /**
   * Each page's read budget for this document (page triage, the persisted classification, readBudgetOf, and, when the run
   * executes a route plan, the plan's stamped assignments; the stricter wins), the table pages triage marks, and whether
   * the triage it read was complete (no classification, or one that parsed).
   */
  private async loadDocumentReadBudgets(state: WorkflowState, document: import("../models.js").Document, plan: RoutePlan | null):
    Promise<{ budgets: Map<number, "encoding-read" | "table-rescue">; complete: boolean; tablePages: ReadonlySet<number>; tableReaderPages: ReadonlySet<number> }> {
    try {
      const adaptive = await this.loadAdaptiveRouting(state, document.id, { strict: true });
      const triage = adaptive ? legacyPageHints(adaptive.pages) : null;
      return { budgets: mergedReadBudgets(triage, plan?.assignments ?? []), complete: true, tablePages: triage?.tablePages ?? new Set(),
        tableReaderPages: triage?.tableReaderPages ?? new Set() };
    } catch {
      return { budgets: new Map(), complete: false, tablePages: new Set(), tableReaderPages: new Set() };
    }
  }

  /** Pages this run's ladder plan lets vision read in the document: the pinned plan, else a fresh plan (cached). */
  private async ladderAllowsPageTask(state: WorkflowState, document: import("../models.js").Document, pageNumber: number): Promise<boolean> {
    const pin = readLadderPin(state.artifactLedger, document.id, state.run.id);
    if (pin) return (additiveCaption(state) ? pin.intelligent : pin.escalated).has(pageNumber);
    const key = `${state.run.id}:${document.id}:${JSON.stringify(state.run.pipeline.ladder ?? null)}`;
    let allowed = LADDER_TASK_PLANS.get(key);
    if (!allowed) {
      allowed = this.checkNeedsVision(document, maxInt(1, document.pageCount), state).then((needs) => {
        // A plan made without page triage (a transient storage failure) is used once and not cached.
        if (!needs.routing) LADDER_TASK_PLANS.delete(key);
        return new Set(needs.needed ? needs.selectedPages.filter((page) => !needs.rasterMath?.has(page)) : []);
      });
      LADDER_TASK_PLANS.set(key, allowed);
      allowed.catch(() => LADDER_TASK_PLANS.delete(key));
      while (LADDER_TASK_PLANS.size > 64) LADDER_TASK_PLANS.delete(LADDER_TASK_PLANS.keys().next().value!);
    }
    return (await allowed).has(pageNumber);
  }

  /**
   * Vision fallback is optional page rescue: when the configured route is hosted
   * and privacyMode forbids it, the stage is skipped (and audited) rather than failed.
   */
  private async visionAllowed(state: WorkflowState): Promise<boolean> {
    return await allowHostedCall(
      state,
      visionCall(resolveVisionRoute(state.run.pipeline.vision)),
      state.documents.filter((document) => !document.mimeType.startsWith("text/")).map((document) => document.id),
    );
  }

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    // Fast never reads a page; pages without a text layer were kept as page images (render-images).
    const readsPages = visionRunMayReadPages(state.run.pipeline) && (await this.visionAllowed(state));
    const exportCharts = chartExportActive(state.run.pipeline);
    if (!readsPages) {
      // Chart export runs without general vision: the free tier (the default) exports only charts that carry their own
      // data and never renders a page or calls a model; the billed `models` tier also reads crops (each call gated by
      // privacy mode and the cost cap on its own). With export off the stage stays as inert as before (render-images
      // records the free candidate stats); only a reprocess of a document an earlier run exported charts for removes
      // those blocks.
      if (exportCharts) await this.runChartExportOnly(state, signal);
      else await this.clearStaleChartExports(state);
      return;
    }

    await runDocuments(
      healthyDocuments(state),
      isSequentialCappedVision(state) ? 1 : state.docConcurrency,
      async (document) => {
        const key = `${runArtifactRoot(state.run, document.userId)}/vision/${document.id}.json`;
        const pages = maxInt(1, document.pageCount);
        const artifactSlot = `${document.id}:vision`;
        const selection: VisionConfig = state.run.pipeline.vision;
        const hasScanFallback = state.artifactLedger.readDocument(document.id, FIRST_PASS_RESULT_ARTIFACT);
        if (isCostCapExceeded(state)) {
          console.log(
            `[extract-debug] stage=${this.name} document=${document.id} skipped=cost-cap`,
          );
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            metric: "cost-cap-skip",
            value: 1,
            unit: "document",
            tags: ["cost", "cap"],
            metadata: {
              cap: state.run.pipeline.maxCostCents,
              totalCost: runSpentCents(state),
            },
          });
          await recordPageFacts(state, buildVisionPageFacts({
            documentId: document.id, runId: state.run.id, pageCount: maxInt(1, document.pageCount),
            selected: [], processed: [], costCapped: true,
          }));
          if (hasScanFallback) {
            await runDocumentStage(state, document, this.name, artifactSlot, "scan OCR fallback", async () => {
              await this.reconcileExtractionArtifacts(state, document, selection, [], this.storage.uri(key));
              return { stats: { pages: 0, skipped: true, reason: "cost-cap" } };
            }, signal);
          }
          return;
        }

        const playbook = this.resolveParserPlaybook(state, document.id);
        const route = resolveVisionRoute(selection);
        const routingV2 = resolveRunRoutingV2(state);
        const chartExport = exportCharts ? this.chartExportSession(state, document) : null;

        console.log(
          `[extract-debug] stage=${this.name} document=${document.id} ` +
            `playbook=${playbook} pages=${pages} visionAllowed=${this.visionAllowed_(state, document.id)} ` +
            `model=${route.model} runtime=${route.runtime}`,
        );

        await runDocumentStage(
          state,
          document,
          this.name,
          artifactSlot,
          "vision fallback manifest ready",
          async () => this.withChartExport(state, document, chartExport, signal, async () => {
            if (visionSkipsTextNativeSource(document)) {
              await this.storage.putJson(key, {
                documentId: document.id,
                selection,
                skipped: true,
                reason: "text-native-source",
                pages,
                selectedPages: [],
                routing: null,
              });

              return {
                artifactUri: this.storage.uri(key),
                stats: {
                  pages: 0,
                  skipped: true,
                  reason: "text-native-source",
                  selectedPages: [],
                },
              };
            }

            // Active page router: the stored plan replaces page selection and the single global
            // model. Off/shadow, project force-all-pages, or no plan: unchanged legacy path.
            const routed = await this.loadRoutedExecution(state, document);
            const needsVision = routed
              ? this.routedSelection(routed)
              : await this.checkNeedsVision(document, pages, state, signal);
            console.log(
              `[extract-debug] document=${document.id} needsVision=${needsVision.needed} ` +
                `reason=${needsVision.reason} score=${needsVision.score.toFixed(3)} ` +
                `selectedPages=${needsVision.selectedPages.length} ` +
                `routingPolicy=${needsVision.routing?.visionPolicy ?? "none"}`,
            );

            if (!needsVision.needed) {
              if (routed) await this.recordRoutedValidation(state, document, routed.plan, routed.execution, null, key);
              await this.storage.putJson(key, {
                documentId: document.id,
                selection,
                skipped: true,
                reason: needsVision.reason,
                score: needsVision.score,
                pages,
                selectedPages: needsVision.selectedPages,
                routing: needsVision.routing,
                routingVersion: routingVersion(routingV2),
                ...(needsVision.ladder ? { ladder: needsVision.ladder } : {}),
              });

              await recordPageFacts(state, buildVisionPageFacts({
                documentId: document.id, runId: state.run.id, pageCount: pages,
                selected: [], processed: [],
              }));
              if (hasScanFallback) {
                await this.reconcileExtractionArtifacts(state, document, selection, [], this.storage.uri(key));
              }
              return {
                artifactUri: this.storage.uri(key),
                stats: {
                  pages,
                  skipped: true,
                  score: needsVision.score,
                  selectedPages: needsVision.selectedPages,
                  reason: needsVision.reason,
                  routingVersion: routingVersion(routingV2),
                  ...(needsVision.ladder ? { ladder: needsVision.ladder.summary } : {}),
                },
              };
            }

            let outputs: VisionPageOutput[] = [];
            let routedResult: RoutedVisionResult | null = null;
            const skips = new Map<number, VisionPageSkip>();
            const deferredRescans = new Set<number>();

            try {
              if (routed) {
                routedResult = await this.extractRoutedPages(state, document, selection, routed, signal, key, skips, chartExport ?? undefined);
                outputs = routedResult.outputs;
              } else {
                outputs = await this.extractVisionPagesFromCache(
                  state,
                  document,
                  selection,
                  needsVision.selectedPages.filter((page) => !needsVision.regions?.has(page) && !needsVision.rasterMath?.has(page)),
                  signal,
                  key,
                  undefined,
                  false,
                  // Only this legacy, whole-document read may use the vision page reader: routed groups, cascade legs and
                  // page tasks always keep the hosted route they were planned on.
                  { hints: needsVision.hints, skips, deferredRescans, pageReader: true, finalAttempt: true },
                );
                const deferredTableRegions = new Map(needsVision.regions ?? []);
                if (needsVision.rasterMath?.size) {
                  const mathOutputs = await this.readRasterMath(state, document, [...needsVision.rasterMath], skips, signal);
                  outputs.push(...mathOutputs);
                  outputs.sort((left, right) => left.pageNumber - right.pageNumber);
                }
                if (deferredTableRegions.size) {
                  for (const pageNumber of deferredTableRegions.keys()) {
                    if (skips.get(pageNumber)?.outcome === "rejected") skips.delete(pageNumber);
                  }
                  outputs.push(...await this.readMixedRasterRegions(state, document, selection, deferredTableRegions, skips, signal));
                  outputs.sort((left, right) => left.pageNumber - right.pageNumber);
                }
                // Any page that produced at least one accepted output (e.g. raster math succeeded while a deferred
                // table region was skipped or failed) must not be reported as a page-level skip/failure.
                for (const output of outputs) skips.delete(output.pageNumber);
              }
            } catch (error) {
              if (!shouldFailOpenVisionError(error)) {
                // extractVisionPages now handles partial saving internally for fatal errors
                throw error;
              }

              const reason = toError(error).message;
              console.warn(
                `[vision-extract] skipped optional vision fallback document=${document.id} reason=${reason}`, formatLogError(error));
              // The raw reason stays operator-only; each selected page (excluding cleanly deferred rescans) gets the same public code.
              const activeSelected = deferredRescans.size
                ? needsVision.selectedPages.filter((page) => !deferredRescans.has(page))
                : needsVision.selectedPages;
              const failOpenPages = failOpenVisionSkips(error, activeSelected, needsVision.hints?.fallbackTextPages);
              const [failOpenProbe] = failOpenVisionSkips(error, [0]);
              const failOpenReasonCode = visionPagePublicReason(failOpenProbe!.outcome, failOpenProbe!.cause);

              await this.storage.putJson(key, {
                documentId: document.id,
                selection,
                skipped: true,
                failOpen: true,
                reason,
                score: needsVision.score,
                pages,
                selectedPages: needsVision.selectedPages,
                routing: needsVision.routing,
                routingVersion: routingVersion(routingV2),
                visionGuard: findVisionGuardStop(error),
              });

              state.pendingPerformance.push({
                documentId: document.id,
                scope: "document",
                stageName: this.name,
                metric: "vision-fail-open",
                value: 1,
                unit: "document",
                tags: ["document", "vision", "fallback"],
                metadata: {
                  runtime: route.runtime,
                  model: route.model,
                  reason,
                  routingVersion: routingVersion(routingV2),
                },
              });

              await recordPageFacts(state, buildVisionPageFacts({
                documentId: document.id, runId: state.run.id, pageCount: pages,
                selected: activeSelected, processed: [],
              }));
              const failOpenOcrPages = new Set<number>();
              if (hasScanFallback) {
                const reconciliation = await this.reconcileExtractionArtifacts(state, document, selection, [], this.storage.uri(key));
                for (const decision of reconciliation.decisions) {
                  if (decision.outcome === "accepted" && decision.source.adapter === "scan-ocr-fallback") failOpenOcrPages.add(decision.pageNumber);
                }
              }
              return {
                artifactUri: this.storage.uri(key),
                stats: {
                  pages: 0,
                  skipped: true,
                  failOpen: true,
                  score: needsVision.score,
                  selectedPages: needsVision.selectedPages,
                  reason,
                  reasonCode: failOpenReasonCode,
                  failedPageCount: failOpenPages.length,
                  failedPages: publicVisionFailedPages(failOpenPages, failOpenOcrPages),
                  routingVersion: routingVersion(routingV2),
                },
              };
            }

            // The parser VM validates standalone crop tables individually and ordinary tables in batches. The host
            // rebuilds their markup from the typed results.
            outputs = await this.rebuildModelTables(state, document, outputs, signal);
            if (routedResult) routedResult = { ...routedResult, outputs };

            const routedValidation = routed && routedResult
              ? await this.recordRoutedValidation(state, document, routed.plan, routed.execution, routedResult, key)
              : null;

            const pageSummaries = collapseOutputsByPage(outputs);
            const skippedDecorations = [...skips.values()].filter((page) => page.outcome === "caption-decoration").length;
            // A table check that found nothing the page lacks leaves the page complete: not a failed page.
            const checkedTablePages = [...skips.values()]
              .filter((page) => page.outcome === "no-new-table")
              .map((page) => page.pageNumber)
              .sort((left, right) => left - right);
            const failedPages = [...skips.values()].filter((page) => page.outcome !== "caption-decoration" && page.outcome !== "no-new-table").sort((left, right) => left.pageNumber - right.pageNumber);
            const guardStop = visionGuardFor(state).stop;
            this.recordVisionOutcomeTelemetry(state, document, pageSummaries.length + checkedTablePages.length, failedPages, guardStop, routingV2);
            recordPageEscalation("vision", "no-new-table", checkedTablePages.length);

            const inputTokens = outputs.reduce(
              (sum, page) => sum + page.inputTokens,
              0,
            );
            const outputTokens = outputs.reduce(
              (sum, page) => sum + page.outputTokens,
              0,
            );
            const totalLatencyMs = outputs.reduce(
              (sum, page) => sum + page.latencyMs,
              0,
            );
            const costCents = outputs.reduce(
              (sum, page) => sum + page.costCents,
              0,
            );

            const variant = additiveCaption(state);
            const descriptions = outputs.filter((page) => page.caption);
            const caption = variant && {
              variant, cacheHits: outputs.filter((p) => p.caption?.cacheHit).length,
              cropped: outputs.filter((p) => p.caption?.cropped).length, resized: outputs.filter((p) => p.caption?.resized).length,
              skipped: skippedDecorations, escalations: outputs.filter((p) => p.caption?.escalated).length,
              tableDescriptions: outputs.filter((page) => page.tableDescription).length,
              inputTokens: descriptions.reduce((sum, page) => sum + page.inputTokens, 0),
              outputTokens: descriptions.reduce((sum, page) => sum + page.outputTokens, 0),
              costCents: descriptions.reduce((sum, page) => sum + page.costCents, 0),
            };
            await this.storage.putJson(key, {
              documentId: document.id,
              selection,
              ...(caption ? { caption } : {}),
              reason:
                "fallback for scans, ligatures, tables, and image-heavy pages",
              skipped: false,
              score: needsVision.score,
              pages,
              selectedPages: needsVision.selectedPages,
              routing: needsVision.routing,
              ...(needsVision.regions?.size ? { mixedRasterRegions: [...needsVision.regions].map(([pageNumber, region]) => ({ pageNumber, ...region })) } : {}),
              ...(routed ? { pageRouter: this.routedSummary(routed, routedResult, routedValidation) } : {}),
              routingVersion: routingVersion(routingV2),
              ...(needsVision.ladder ? { ladder: needsVision.ladder } : {}),
              processedPages: pageSummaries.length,
              ...(checkedTablePages.length ? { checkedTablePages } : {}),
              // Selected pages without vision output and why; their model text (if any) is never kept.
              failedPages: failedPages,
              visionGuard: guardStop,
              totals: {
                inputTokens,
                outputTokens,
                latencyMs: totalLatencyMs,
                costCents,
              },
              pagesDetail: outputs.map((page) => ({
                pageNumber: page.pageNumber,
                runtime: page.runtime,
                model: page.model,
                baseUrl: page.baseUrl,
                prompt: page.prompt,
                ...(page.caption ? { caption: page.caption } : {}),
                ...(page.tableDescription ? { tableDescription: page.tableDescription } : {}),
                latencyMs: page.latencyMs,
                inputTokens: page.inputTokens,
                outputTokens: page.outputTokens,
                usageSource: page.usageSource,
                fallbackUsed: page.fallbackUsed,
                fallbackReason: page.fallbackReason,
                costCents: page.costCents,
                ...(page.servedModel ? { servedModel: page.servedModel } : {}),
                ...(page.modelSwap ? { modelSwap: page.modelSwap } : {}),
                ...(page.orientation ? { orientation: page.orientation } : {}),
                text: page.text,
              })),
            });

            for (const page of outputs) {
              state.pendingPerformance.push({
                documentId: document.id,
                scope: "page",
                stageName: this.name,
                metric: "vision-latency",
                pageNumber: page.pageNumber,
                value: page.latencyMs,
                unit: "ms",
                tags: ["page", "vision", "latency"],
                metadata: {
                  runtime: page.runtime,
                  model: page.model,
                  fallbackUsed: page.fallbackUsed,
                  ...(page.caption ? { caption: page.caption } : {}),
                  ...(page.modelSwap ? { modelSwap: page.modelSwap } : {}),
                ...(page.orientation ? { orientation: page.orientation } : {}),
                },
              });
            }

            state.pendingPerformance.push({
              documentId: document.id,
              scope: "document",
              stageName: this.name,
              metric: "vision-total-latency",
              value: totalLatencyMs,
              unit: "ms",
              tags: ["document", "vision", "latency"],
              metadata: {
                pages: pageSummaries.length,
                runtime: route.runtime,
                model: route.model,
              },
            });

            await recordPageFacts(state, buildVisionPageFacts({
              documentId: document.id, runId: state.run.id, pageCount: pages,
              selected: deferredRescans.size
                ? needsVision.selectedPages.filter((page) => !deferredRescans.has(page))
                : needsVision.selectedPages,
              processed: pageSummaries,
              costCapped: isCostCapExceeded(state),
              outcomes: skips,
            }));

            const reconciliation = await this.reconcileExtractionArtifacts(
              state,
              document,
              selection,
              outputs,
              this.storage.uri(key),
            );

            const ocrFallbackPages = new Set(reconciliation.decisions
              .filter((decision) => decision.outcome === "accepted" && decision.source.adapter === "scan-ocr-fallback")
              .map((decision) => decision.pageNumber));
            recordPageExtracts(state, document, visionPageRecords({
              outputs: pageSummaries, skips: failedPages,
              reconciliation: { ...reconciliation, changedPages: reconciliation.changedPages.filter((page) => !ocrFallbackPages.has(page)) },
              ocrPageClass: runUsesOcrPageClass(state.artifactLedger),
            }));

            const tableCells = await this.storeTableCellsForEmbed(state, document, reconciliation, signal);

            console.log(
              `[extract-debug] document=${document.id} visionCompleted ` +
                `documentPages=${pages} selectedPages=${needsVision.selectedPages.length} failedPages=${failedPages.length} ` +
                `routingVersion=${routingVersion(routingV2)} ` +
                `processedPages=${pageSummaries.length} inputTokens=${inputTokens} ` +
                `outputTokens=${outputTokens} costCents=${costCents}`,
            );

            return {
              artifactUri: this.storage.uri(key),
              stats: {
                ...(tableCells ? { tableCells } : {}),
                ...(caption ? { caption } : {}),
                pages: pageSummaries.length,
                inputTokens,
                outputTokens,
                costCents,
                skipped: false,
                score: needsVision.score,
                latencyMs: totalLatencyMs,
                selectedPages: needsVision.selectedPages,
                // Counts beside the page lists, so dashboards read selected vs read vs failed without unpacking arrays.
                documentPages: pages,
                selectedPageCount: needsVision.selectedPages.length,
                failedPageCount: failedPages.length,
                routingPolicy: needsVision.routing?.visionPolicy ?? null,
                routingVersion: routingVersion(routingV2),
                // Each page's Auto ladder rung and why (counts, limits and the first pages; the manifest keeps every page).
                ...(needsVision.ladder ? { ladder: needsVision.ladder.summary } : {}),
                // `reason` is the internal outcome (operators); `reasonCode` the stable public code shown in its place.
                failedPages: publicVisionFailedPages(failedPages, ocrFallbackPages),
                ...(ocrFallbackPages.size ? { ocrFallbackPages: [...ocrFallbackPages] } : {}),
                visionGuard: guardStop?.reason ?? null,
                reconciledPages: reconciliation.changedPages,
                reconciliationDecisions: publicVisionReconciliationDecisions(reconciliation.decisions),
              },
            };
          }),
          signal,
        );
      },
    );
  }

  private async readMixedRasterRegions(
    state: WorkflowState,
    document: import("../models.js").Document,
    selection: VisionConfig,
    regions: ReadonlyMap<number, NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>>,
    skips: Map<number, VisionPageSkip>,
    signal?: AbortSignal,
  ): Promise<VisionPageOutput[]> {
    const outputs: VisionPageOutput[] = [];
    let pageTexts: Promise<Map<number, string> | null> | undefined;
    // One document pass, with one immutable vision selection and policy. Only references to outputs already
    // retained by this pass are indexed, bounded by the document's table region limit.
    const tableReads = new Map<string, VisionPageOutput>();
    // Legacy per-read pricing depends on the tokens each provider call actually produced.
    // A reused answer has no such call, so only runs pinned to flat per-page units may reuse it.
    const pageClass = state.usageLedger.optionPageClass();
    const scope = pageClass && regions.size > 1 && state.run.orgId?.trim() && state.run.id && document.runId === state.run.id
      ? orgScopedCacheKey(state.run.orgId, "table-region", state.run.id, document.id, pageClass, selection,
        state.run.pipeline.privacyMode, state.run.pipeline.visionModelFromProfile) : null;
    // Auto's whole-page table reads render the page smaller (autoTableReadLongEdge): fewer image tokens per read.
    const autoLongEdge = ladderForbidsVision(state.run.pipeline) ? autoTableReadLongEdge() : undefined;
    // Sequential within the document so each read observes the latest spend and attempt state.
    for (const [pageNumber, region] of regions) {
      signal?.throwIfAborted();
      const skip = (outcome: VisionPageSkip["outcome"], error?: unknown) => skips.set(pageNumber, { pageNumber, outcome, fallbackText: true, ...refusalCause(error) });
      if (isCostCapExceeded(state) || visionGuardFor(state).stop) {
        skip(visionGuardFor(state).stop?.reason ?? "cost-cap");
        continue;
      }
      try {
        // Render the same bounded page as a compact text table, but send only the
        // mapped inset. The prompt asks for one table and another may be nearby.
        const compactInset = autoLongEdge !== undefined && autoLongEdge <= 1_200 && region.kind === "table"
          && (region.source === "raster" || region.source === "outlined" || region.source === "grid")
          && sniffedPdf(document) && compactTableReadEnabled(true, pageClass)
          && isPageTranscription({ vision: selection, outputSchema: state.run.pipeline.outputSchema });
        const longEdge = compactInset || wholePageTableRegion(region) ? autoLongEdge : undefined;
        // A compact upload read needs only the VM fit. Do not materialize or download the
        // original first. The runtime needs a private output path before admission, but only
        // prepareImage can supply input bytes, after both the margin and VM gates admit it.
        if (longEdge !== undefined && longEdge <= 1_200 && region.kind === "table" && isWholeFrameRegion(region)
            && !sniffedPdf(document) && pageNumber === 1 && WHOLE_FRAME_IMAGE_TYPES.has(document.mimeType)
            && autoImageTableReadsEnabled() && compactTableReadEnabled(true, visionGuardFor(state).pageClass)
            && imageDownscaleProvider() !== null) {
          const scratch = await mkdtemp(join(tmpdir(), "docslurp-table-read-"));
          try {
            const output = await this.readTableRegion(state, document, selection, region,
              { imagePath: join(scratch, "pending.jpg"), mimeType: "image/jpeg", pageNumber },
              () => (pageTexts ??= this.canonicalPageTexts(state, document)), signal,
              { placement: "required", boundedTableRead: true,
                boundImage: (gate) => this.fitImageForTableRead(state, document, pageNumber, longEdge, gate, signal) });
            if (typeof output !== "string") outputs.push(output);
            else skip(output);
          } finally {
            await rm(scratch, { recursive: true, force: true });
          }
          continue;
        }
        const [raster] = await this.rasters.renderSelectedPages({ document, runId: state.run.id, pageNumbers: [pageNumber], signal,
          ...(longEdge !== undefined ? { maxLongEdgePx: longEdge } : {}) });
        // Noncompact hosted reads use the runtime's VM image guard. Keep the legacy
        // staging limit when there is no fitter capable of handling larger uploads.
        if (raster?.customerOriginal && region.kind === "table" && isWholeFrameRegion(region) && raster.mimeType && WHOLE_FRAME_IMAGE_TYPES.has(raster.mimeType)) {
          const sourceLimit = Math.max(WHOLE_FRAME_IMAGE_MAX_BYTES, imageDownscaleProvider()?.maxSourceBytes ?? 0);
          if (raster.sizeBytes > sourceLimit) {
            skip("unverified-render");
            continue;
          }
          const image = await this.storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-region-", document), { maxBytes: sourceLimit });
          try {
            if ((await stat(image)).size > sourceLimit) {
              skip("unverified-render");
              continue;
            }
            const output = await this.readTableRegion(state, document, selection, region,
              { imagePath: image, mimeType: raster.mimeType, pageNumber }, () => (pageTexts ??= this.canonicalPageTexts(state, document)), signal,
              { placement: "required" });
            if (typeof output !== "string") outputs.push(output);
            else skip(output);
          } finally {
            await cleanupTempFile(image);
          }
          continue;
        }
        if (!raster || raster.customerOriginal || raster.mimeType !== "image/png") {
          skip("unverified-render");
          continue;
        }
        const isFullPdfTable = wholePageTableRegion(region) && sniffedPdf(document) && isWholeFrameRegion(region);
        const pageSize = isFullPdfTable ? null : await this.rasters.pageSizeForCrop(document, state.run.id, pageNumber, signal);
        if (!isFullPdfTable && !pageSize) {
          skip("unverified-render");
          continue;
        }
        const image = await this.storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-region-", document));
        const crop = `${image}.region.png`;
        let retryImage: string | null = null;
        try {
          const facts = await readPngFileFacts(image);
          const pixels = isFullPdfTable
            ? (facts?.widthPx && facts.heightPx ? { left: 0, top: 0, width: facts.widthPx, height: facts.heightPx } : null)
            : (pageSize && facts?.widthPx && facts.heightPx ? mixedRasterPixelCrop(region, pageSize, facts.widthPx, facts.heightPx) : null);
          if (!pixels) {
            skip("unverified-render");
            continue;
          }
          // A small crop alone cannot establish the compact render bound.
          const boundedInset = compactInset && !!facts.widthPx && !!facts.heightPx && Math.max(facts.widthPx, facts.heightPx) <= 1_200;
          // A whole-frame crop of the VM-rendered PDF is the same image. For an oversized whole-page PNG,
          // re-render smaller in the VM rather than re-encoding the same pixel dimensions.
          const wholePdf = wholePageTableRegion(region) && sniffedPdf(document) && isWholeFrameRegion(region)
            && pixels.left === 0 && pixels.top === 0 && pixels.width === facts.widthPx && pixels.height === facts.heightPx;
          let sendPath = image;
          let sendWidth = pixels.width;
          let sendHeight = pixels.height;
          let direct = wholePdf && facts.sizeBytes <= visionImageMaxBytes();
          if (wholePdf && !direct) {
            const maxBytes = visionImageMaxBytes();
            const currentLong = Math.max(facts.widthPx!, facts.heightPx!);
            const smallerEdge = Math.max(256, Math.min(Math.floor(currentLong * 0.8), Math.floor(Math.sqrt(maxBytes / 3.1))));
            if (smallerEdge < currentLong) {
              const [smaller] = await this.rasters.renderSelectedPages({
                document, runId: state.run.id, pageNumbers: [pageNumber], signal, maxLongEdgePx: smallerEdge,
              });
              if (smaller && !smaller.customerOriginal && smaller.mimeType === "image/png" && smaller.sizeBytes > 0 && smaller.sizeBytes <= maxBytes) {
                retryImage = await this.storage.downloadToTempFile(smaller.artifactKey, trustedTempDownloadPattern("docslurp-region-retry-", document), { maxBytes });
                const retryFacts = await readPngFileFacts(retryImage);
                if (retryFacts?.widthPx && retryFacts.heightPx && retryFacts.sizeBytes <= maxBytes) {
                  sendPath = retryImage;
                  sendWidth = retryFacts.widthPx;
                  sendHeight = retryFacts.heightPx;
                  direct = true;
                }
              }
            }
            if (!direct) {
              skip("unverified-render");
              continue;
            }
          } else if (!direct) {
            await chartSharp(image).extract(pixels).png().toFile(crop);
            sendPath = crop;
          }
          const cropImage = { imagePath: sendPath, mimeType: "image/png", pageNumber, widthPx: sendWidth, heightPx: sendHeight };
          if (region.kind === "table") {
            const boundedTableRead = (boundedInset || wholePdf) && longEdge !== undefined && longEdge <= 1_200 && Math.max(sendWidth, sendHeight) <= 1_200;
            const texts = () => (pageTexts ??= this.canonicalPageTexts(state, document));
            // Source selects the prompt and padding rule. Never reuse across different placement evidence,
            // even for byte-identical renders. The accepted markup has already passed the VM table reader.
            const key = direct && scope
              ? orgScopedCacheKey(state.run.orgId, "table-region-input", scope, region.source, boundedTableRead, await sha256File(sendPath))
              : null;
            signal?.throwIfAborted();
            const previous = key ? tableReads.get(key) : undefined;
            if (previous) {
              const pages = await texts();
              if (pages && pages.get(previous.pageNumber) === pages.get(pageNumber) && state.usageLedger.optionPageClass() === pageClass) {
                state.usageLedger.chargeRichPage({ documentId: document.id, pageNumber, readBy: "page-analysis",
                  model: previous.model, outputTokens: 0 });
                outputs.push({ ...previous, pageNumber, mixedRasterRegion: region, latencyMs: 0, inputTokens: 0, outputTokens: 0,
                  costCents: 0, usageSource: "table-region-cache" });
                recordPipelineTelemetry("vision.table_region.read", 1, { source: region.source ?? "unknown", outcome: "reused" });
                continue;
              }
            }
            const output = await this.readTableRegion(state, document, selection, region, cropImage, texts, signal, { boundedTableRead });
            if (key && typeof output !== "string" && output.regionTableRebuilt && output.finishReason === "stop" && !output.fallbackUsed && !output.modelSwap
                && (!imageOrientationEnabled() || output.orientation?.status === "upright")) tableReads.set(key, output);
            // Mixed raster regions are read only outside the Auto ladder (checkNeedsVision), table regions only inside it: a
            // read that keeps no table has no mixed read to fall back to.
            if (typeof output !== "string") outputs.push(output);
            else skip(output);
            continue;
          }
          const output = await this.callVisionOnImage(state, document, { ...selection, prompt: "mixed-raster-region" }, cropImage, signal, undefined, "region");
          if (output.text.trim()) outputs.push({ ...output, mixedRasterRegion: region });
          else skip("rejected");
        } finally {
          await cleanupTempFile(image);
          if (retryImage) await cleanupTempFile(retryImage);
        }
      } catch (error) {
        rethrowIfTeardown(error);
        // An image's compact read whose VM fit failed (logged once where it failed): the page keeps its OCR text.
        const fitError = findImageTableFitError(error);
        if (fitError && !signal?.aborted) {
          skip(fitError.causeName === "cost-cap" ? "cost-cap" : "failed");
          continue;
        }
        if (!isDocumentLevelFailure(error, signal)) throw error;
        const stop = findVisionGuardStop(error);
        skip(stop?.reason ?? (isVisionModelRefusal(error) ? "model-refused" : findVisionOutputRejected(error) ? "rejected" : "failed"), error);
        console.warn(`[vision-extract] mixed raster region unavailable document=${document.id} page=${pageNumber} error=${toError(error).name}`, formatLogError(error));
      }
    }
    return outputs;
  }

  /**
   * One table region read (the `table-region` prompt): the output with the tables the page keeps, or why it keeps none.
   * `no-new-table`: a complete answer found no table, or only ones the page already holds, so nothing is missing from the
   * page. `rejected`: a table may be missing (refused, unplaceable or cut off, or no page text to weigh it against).
   * What the page keeps is decided before the read is recorded, so a read it does not keep charges nothing (callVisionOnImage).
   */
  /**
   * The image an uploaded PNG or JPEG's compact table read sends: the upload fitted to `edge` in the image downscale VM
   * (rasterFit.boundToEdge, whatever its header says; never decoded here). Runs inside the read, after its margin gate; the
   * run's cost cap and attempt guard admit the VM job first, as for the orientation job. Any failure of the fit (VM capacity
   * or creation, a refusal, a timeout, an unbounded output) is an ImageTableFitError, logged once here at warn.
   */
  private async fitImageForTableRead(
    state: WorkflowState,
    document: import("../models.js").Document,
    pageNumber: number,
    edge: number,
    gate: import("../lib/vision-attempt-guard.js").VisionCallGate,
    signal?: AbortSignal,
  ): Promise<{ imagePath: string; mimeType: string; release: () => Promise<void> }> {
    const fail = (why: string) => {
      console.warn(`[table-region] document=${document.id} page=${pageNumber} image fit unavailable error=${why.slice(0, 80)}; keeping the OCR text`);
      return new ImageTableFitError(why);
    };
    if (isCostCapExceeded(state)) throw fail("cost-cap");
    const provider = imageDownscaleProvider();
    if (!provider) throw fail("no-provider");
    await gate.admit({ weightCents: defaultVisionRequestWeightCents() + provider.maxCostCents });
    try {
      const [raster] = await this.rasters.renderSelectedPages({ document, runId: state.run.id, pageNumbers: [pageNumber], signal,
        maxLongEdgePx: edge, rasterFit: { boundToEdge: true } });
      if (!raster || raster.mimeType !== "image/jpeg" || raster.longEdgeBoundPx === undefined || raster.longEdgeBoundPx > edge) throw fail("unbounded");
      const imagePath = await this.storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-region-fit-", document), { maxBytes: visionImageMaxBytes() });
      if ((await stat(imagePath)).size > visionImageMaxBytes()) {
        await cleanupTempFile(imagePath);
        throw fail("bytes");
      }
      return { imagePath, mimeType: "image/jpeg", release: () => cleanupTempFile(imagePath) };
    } catch (error) {
      rethrowIfTeardown(error);
      if (signal?.aborted || error instanceof ImageTableFitError) throw error;
      throw fail(toError(error).name);
    } finally {
      await gate.unbilled("cancelled");
    }
  }

  private async readTableRegion(
    state: WorkflowState,
    document: import("../models.js").Document,
    selection: VisionConfig,
    region: NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>,
    image: { imagePath: string; mimeType: string; pageNumber: number; widthPx?: number | null; heightPx?: number | null },
    pageTexts: () => Promise<Map<number, string> | null>,
    signal?: AbortSignal,
    options: { placement?: "required" | "ocr-supported"; documentAttemptLimit?: number; boundedTableRead?: boolean; boundImage?: BoundImage } = {},
  ): Promise<VisionPageOutput | "no-new-table" | "rejected"> {
    const pageNumber = image.pageNumber;
    let outcome: "no-new-table" | "rejected" = "rejected";
    // Why the last read kept nothing, and the page's text it was weighed against (for the second read below).
    let missed: { reason: "no-table" | "refused"; existing: string } | null = null;
    let tableDescription: string | undefined;
    let atomicTableRun: true | undefined;
    const accept = async (text: string, finishReason?: string | null): Promise<string | null> => {
      missed = null;
      atomicTableRun = undefined;
      outcome = "rejected";
      tableDescription = undefined;
      // An empty response (the figure guard) or prose holds no table, and the page keeps its text.
      const texts = await pageTexts();
      // Without the page's text nothing can be placed (reconciliation needs it too): keep nothing, charge nothing.
      if (!texts) return null;
      const existing = texts.get(pageNumber) ?? "";
      const rebuiltTables: VisionRegionTable[] = [];
      const trimmed = text.trim();
      // Accept one outer Markdown fence when it wraps the entire response.
      const firstBreak = trimmed.indexOf("\n");
      const lastBreak = trimmed.lastIndexOf("\n");
      const fence = firstBreak >= 0 ? /^(`{3,}|~{3,})(?:html)?$/i.exec(trimmed.slice(0, firstBreak).trimEnd())?.[1] : null;
      const body = fence && lastBreak > firstBreak && trimmed.slice(lastBreak + 1) === fence
        ? trimmed.slice(firstBreak + 1, lastBreak) : trimmed;
      const tables = regionReadTables(body);
      const finish = pageExtractFinishReason(finishReason);
      let openings = 0;
      // The bounded table reader omits an unfinished final table and any tables beyond its cap.
      for (const _opening of body.matchAll(/<table(?=[\s/>])/gi)) {
        if (++openings > tables.length) break;
      }
      let cursor = 0;
      const onlyTables = openings === tables.length && tables.every((table) => {
        const start = body.indexOf(table, cursor);
        if (start < 0 || body.slice(cursor, start).trim()) return false;
        cursor = start + table.length;
        return true;
      }) && !body.slice(cursor).trim();
      let held = 0;
      for (const table of tables) {
        // The page already holds this table (its own read found it). A text-layer table region is read because the page's
        // own tables may be wrong: its read replaces them (replaceTextLayerTables) and is never dropped here.
        if (region.source !== "text" && pageHoldsTable(existing, table)) {
          console.log(`[table-region] document=${document.id} page=${pageNumber} kept=existing-table`);
          held += 1;
          continue;
        }
        // Only a table the VM table reader rebuilds from validated rows is kept; anything else would be inert markup. Header
        // slips are repaired on every page. A read still short of cells is kept closed with empty cells at the end of its
        // rows, except on a born-digital page (source `text`), whose own text-layer table it would replace: a scan's or an
        // image's alternative is its rows flattened into lines.
        const rebuilt = await readVisionRegionTable(table, this.runner, signal, {
          padShortRows: region.source !== "text" || !pageHoldsAnyTable(existing),
          ...(region.source === "text" ? { sourceTables: () => htmlTables(existing), structureRepairs: false } : {}),
          // Content-free: the reason and the table's row shape (cell kinds and spans, never its text).
          onRefused: ({ reason, shape }) => console.log(`[table-region] document=${document.id} page=${pageNumber} ` +
            `source=${region.source ?? "none"} refused=${reason}${shape ? ` shape=${shape.slice(0, 1500)}` : ""}`),
        });
        if (!rebuilt) continue;
        // Two tables read side by side as one wide table: the page's own read may already hold them as separate tables.
        const parts = region.source !== "text" ? regionTableParts(rebuilt.rows) : null;
        if (parts?.every((part) => pageHoldsTable(existing, part.markup))) {
          console.log(`[table-region] document=${document.id} page=${pageNumber} kept=existing-table`);
          held += 1;
          continue;
        }
        if (rebuilt.repaired) console.log(`[table-region] document=${document.id} page=${pageNumber} source=${region.source ?? "none"} repaired=geometry`);
        rebuiltTables.push(rebuilt);
      }
      if (!rebuiltTables.length) {
        // A cut-off, refused or failed answer, or table markup that never closed, says nothing about the page's tables.
        // Whole-frame uploaded images may answer the explicit empty-state instruction in words.
        const imageNoTable = !tables.length && options.placement === "required" && document.mimeType.startsWith("image/") &&
          /^(?:there (?:is|are) )?no (?:data )?tables?(?: (?:found|visible|present|detected))?[.!]?$/i.test(text.trim());
        const complete = (finish === null || finish === "stop" || finish === "empty") && (onlyTables || imageNoTable);
        if (complete && held === tables.length) outcome = "no-new-table";
        // Why the read kept nothing, for the rejection rate: no table in the answer (the figure guard's empty response), or
        // tables the VM table reader refused.
        if (held < tables.length || !tables.length) {
          const reason = tables.length ? "refused" : "no-table";
          missed = { reason, existing };
          console.log(`[table-region] document=${document.id} page=${pageNumber} source=${region.source ?? "none"} kept=none reason=${reason}`);
        }
        return null;
      }
      const correctedTables = region.source === "text" ? preserveTableRegionIdentifiers(existing, rebuiltTables) : rebuiltTables;
      let kept = correctedTables.map((table) => table.markup);
      if (region.source === "text") {
        const native = htmlTables(existing);
        const pending: VisionRegionTable[] = [];
        const indexes: number[] = [];
        for (const [i, table] of correctedTables.entries()) {
          const index = native.indexOf(table.markup);
          if (index < 0) { pending.push(table); indexes.push(i); }
          else native.splice(index, 1);
        }
        const unmatched: string[] = [];
        if (pending.length) {
          const validated = new Map<string, VisionRegionTable["rows"]>();
          const likely = native.length <= MAX_REGION_READ_TABLES && pending.some(table => table.rows[0]?.head)
            ? native : nativeTableCandidates(native, pending.map(table => table.markup));
          const normalized = await normalizedNativeTables(likely, this.runner, signal, validated);
          const labelled = applyNativeLabels(existing, native, pending, validated);
          const revised = recoverNativeRuns(native, labelled, validated, pending.length !== correctedTables.length);
          if (!revised.length) return null;
          if (revised !== labelled) {
            atomicTableRun = true;
            correctedTables.splice(0, correctedTables.length, ...revised);
            indexes.splice(0, indexes.length, ...revised.map((_, i) => i));
          }
          for (const [i, table] of revised.entries()) {
            correctedTables[indexes[i]!] = table;
            const index = normalized.indexOf(table.markup);
            if (index >= 0) normalized.splice(index, 1);
            else unmatched.push(table.markup);
          }
          kept = correctedTables.map(table => table.markup);
        }
        if (!unmatched.length) {
          // Only a complete answer settles the check.
          if ((finish === "stop" || finish === "empty") && onlyTables && rebuiltTables.length === tables.length) {
            outcome = "no-new-table";
          }
          return null;
        }
        const reconciled = reconcileTextLayerTables(existing, atomicTableRun ? [kept.join("\n\n")] : kept);
        if (reconciled.text.trim() === existing.trim()) return null;
        // A rejected repair alongside an unchanged table must not make reserialization billable.
        const identical = [...kept];
        for (const table of unmatched) identical.splice(identical.indexOf(table), 1);
        kept = reconciled.kept;
        if (kept.every((table) => {
          const index = identical.indexOf(table);
          if (index === -1) return false;
          identical.splice(index, 1);
          return true;
        })) return null;
      }
      // Describe only validated cells, without a second model call or a free-form interpretation of the numbers.
      if (captionTableReads(state, document.mimeType) && isCaptionTableRegion(region)) {
        const { rows } = correctedTables[0]!;
        const headers = rows.find((row) => row.head)?.cells.slice(0, 6)
          .map((cell) => cell.t.replace(/\s+/gu, " ").trim().slice(0, 64)).filter(Boolean);
        tableDescription = kept.length > 1 ? "The image contains " + kept.length + " tables."
          : "Table with " + rows.length + " rows." + (headers?.length ? " Headings include " + headers.join(", ") + "." : "");
      }
      // An uploaded image's OCR text already holds every line of the frame: a table that cannot take the place of its own
      // rows would only repeat them after the text, so the read is discarded (and not charged).
      if (options.placement && existing.trim() && !placeFlattenedTables(existing, kept).placed) {
        // OCR can split or misread a number. Keep its text alongside a corroborated PDF table using Auto's normal
        // placement fallback. Unrelated tables and unplaceable regions of an uploaded image are still discarded.
        if (options.placement === "ocr-supported" && kept.every(table => ocrSupportsTable(existing, table))) {
          return kept.join("\n\n");
        }
        console.log(`[table-region] document=${document.id} page=${pageNumber} kept=none reason=unplaced`);
        return null;
      }
      return kept.join("\n\n");
    };
    const prompt = region.source === "scan" && isWholeFrameRegion(region) ? "scan-tables" : "table-region";
    const wholePageTextTables = region.source === "text" && sniffedPdf(document) && isWholeFrameRegion(region);
    const captionTable = prompt === "table-region" && captionTableReads(state, document.mimeType) && isCaptionTableRegion(region);
    const limits: Pick<VisionAttemptTarget, "documentAttemptLimit" | "orgShare"> = {
      ...(options.documentAttemptLimit === undefined ? {} : { documentAttemptLimit: options.documentAttemptLimit }),
      // Cap optional additive caption table crops at a share of the org's rolling uncharged budget so requested
      // captions keep reserved headroom even when rejected crops accumulate uncharged weight.
      ...(captionTable ? { orgShare: CAPTION_TABLE_REGION_ORG_SHARE } : {}),
    };
    const read = (reader: VisionReaderChoice = {}) => {
      const labels = { source: region.source ?? "unknown", prompt, attempt: reader.avoidProvider ? "retry" : "first" };
      return withObservation({
        name: "vision.table-region",
        metadata: labels,
        result: (result: { output: VisionPageOutput; outcome: string; tablesKept: number }) => ({
          metadata: { outcome: result.outcome, tablesKept: result.tablesKept },
        }),
      }, async () => {
        try {
          const output = await this.callVisionOnImage(state, document, { ...selection, prompt }, image, signal, undefined, "region", limits, accept,
            {
              ...reader,
              ...(wholePageTextTables ? { wholePageTextTables: true } : {}),
              ...(options.boundedTableRead ? { boundedTableRead: true } : {}),
              ...(options.boundImage ? { boundImage: options.boundImage } : {}),
            });
          const tablesKept = htmlTables(output.text).length;
          const outcome = tablesKept ? "kept" : missed?.reason ?? "discarded";
          recordPipelineTelemetry("vision.table_region.read", 1, { ...labels, outcome });
          if (tablesKept) recordPipelineTelemetry("vision.table_region.tables_kept", tablesKept, labels);
          return { output, outcome, tablesKept };
        } catch (error) {
          const outcome = signal?.aborted ? "cancelled" : findVisionGuardStop(error)?.reason ?? "failed";
          recordPipelineTelemetry("vision.table_region.read", 1, { ...labels, outcome });
          throw error;
        }
      }).then(({ output }) => output);
    };
    // A compact read budgets one attempt. Even a discarded response can have been billed by the host.
    const compact = compactTableReadEnabled(options.boundedTableRead, visionGuardFor(state).pageClass);
    let output = await read();
    // One more read on another host when a scanned page's read kept no table although its OCR text reads like one: the
    // table-or-nothing answer flips between hosts on the same image (an exhibit list read as "not a table" on one host
    // and as its table on the next, 2026-12-09), and a read that keeps nothing charges the customer nothing.
    const first = missed as { reason: "no-table" | "refused"; existing: string } | null;
    if (!compact && !output.text.trim() && first && output.servedProvider && region.source === "scan" &&
        tableRegionRetryEnabled() && ocrTextHasTableRun(first.existing) && !isCostCapExceeded(state) && !visionGuardFor(state).stop) {
      console.log(`[table-region] document=${document.id} page=${pageNumber} second-read after=${first.reason}`);
      output = await read({ avoidProvider: output.servedProvider });
      // One host saw a table that could not be rebuilt: the other's "no table" does not settle that none is missing.
      if (first.reason === "refused") outcome = "rejected";
      console.log(`[table-region] document=${document.id} page=${pageNumber} second-read kept=${output.text.trim() ? "table" : "none"}`);
    }
    return output.text.trim() ? { ...output, mixedRasterRegion: region, regionTableRebuilt: true, atomicTableRun, tableDescription } : outcome;
  }

  /** Legibility plans (lib/legible-render.ts) by the stored page facts they were computed from; a few entries per document. */
  private readonly legiblePlans = new Map<string, Promise<Map<number, number> | null>>();

  /**
   * The pages of `pages` whose text needs a larger render than the default to be legible, with the long edge to render each
   * at (lib/legible-render.ts). The plan covers the whole document and is computed once per process from its stored page
   * facts: a page task that renders one page does not read the facts again. The facts' key names the run and the document,
   * so a plan is never shared across organizations. No facts, or facts that cannot be read: every page keeps its default.
   */
  private async legibleRenderTargetsFor(
    state: WorkflowState,
    document: import("../models.js").Document,
    pages: readonly number[],
    maxLongEdgePx: number | undefined,
  ): Promise<Map<number, number> | undefined> {
    if (!legibleRenderEnabled() || pages.length === 0) return undefined;
    const uri = state.artifactLedger.readDocument(document.id, DOPPLER_PAGE_FACTS_SLOT);
    if (!uri) return undefined;
    const memoKey = `${state.run.id}\0${document.id}\0${uri}\0${maxLongEdgePx ?? ""}`;
    let plan = this.legiblePlans.get(memoKey);
    if (!plan) {
      plan = this.loadDopplerPageFacts(state, document).then((facts) => facts ? legibleRenderPlan(facts, { ...(maxLongEdgePx !== undefined ? { maxLongEdgePx } : {}) }) : null);
      this.legiblePlans.set(memoKey, plan);
      while (this.legiblePlans.size > LEGIBLE_PLAN_MEMO_MAX) this.legiblePlans.delete(this.legiblePlans.keys().next().value!);
      // Unreadable facts are not remembered: the next call tries again.
      const forget = () => { if (this.legiblePlans.get(memoKey) === plan) this.legiblePlans.delete(memoKey); };
      void plan.then((value) => { if (value === null) forget(); }, forget);
    }
    const targets = selectLegibleTargets(await plan ?? new Map(), pages);
    if (targets) {
      console.log(`[vision-extract] document=${document.id} legible-render pages=${targets.size} ` +
        `edges=${[...targets].slice(0, 8).map(([page, edge]) => `${page}:${edge}`).join(",")}${targets.size > 8 ? ",..." : ""}`);
    }
    return targets;
  }

  /** Validated Doppler page facts persisted by extract-markdown, strictly scoped to this document's Doppler folder. */
  private async loadDopplerPageFacts(
    state: WorkflowState,
    document: import("../models.js").Document,
  ): Promise<DopplerPageFactsDocument | undefined> {
    const uri = state.artifactLedger.readDocument(document.id, DOPPLER_PAGE_FACTS_SLOT);
    if (!uri) return undefined;
    const expectedKey = dopplerFolderKey(document, state.run.id, "pageFacts");
    const key = keyFromStorageUri(uri, this.storage.bucket);
    if (key !== expectedKey) return undefined;
    const pageCount = Math.max(1, document.pageCount);
    try {
      const bytes = await this.storage.getBytes(key, { maxBytes: dopplerPageFactsByteBudget(pageCount) });
      const parsed = parseDopplerPageFacts(bytes, { pageCount });
      return parsed.ok ? parsed.facts : undefined;
    } catch (error) {
      rethrowIfTeardown(error);
      return undefined;
    }
  }

  /** Each page's text in the document's canonical document, or null when it is unavailable (placement then decides alone). */
  private async canonicalPageTexts(state: WorkflowState, document: import("../models.js").Document): Promise<Map<number, string> | null> {
    try {
      const uri = state.artifactLedger.readDocument(document.id, "canonical-document");
      const key = uri ? keyFromStorageUri(uri, this.storage.bucket) : null;
      if (!key) return null;
      const canonical = canonicalDocumentSchema.parse(await this.storage.getJson(key));
      const texts = new Map<number, string[]>();
      for (const block of canonical.blocks) {
        if (block.pageNumber === null) continue;
        const list = texts.get(block.pageNumber) ?? [];
        list.push(block.text);
        texts.set(block.pageNumber, list);
      }
      return new Map([...texts].map(([page, list]) => [page, list.join("\n\n")]));
    } catch (error) {
      rethrowIfTeardown(error);
      console.warn(`[table-region] document=${document.id} canonical page text unavailable error=${toError(error).name}`, formatLogError(error));
      return null;
    }
  }

  private async rebuildModelTables(
    state: WorkflowState, document: import("../models.js").Document, outputs: VisionPageOutput[], signal?: AbortSignal,
  ): Promise<VisionPageOutput[]> {
    const ordinary = outputs.map((page) => page.text);
    const regionTables = new Map<number, string>();
    const regionStats = { attempted: 0, rebuilt: 0, inert: 0, errors: 0, latencyMs: 0 };
    for (const [index, page] of outputs.entries()) {
      // A table region's table was rebuilt by the VM table reader when its read was accepted.
      if (page.regionTableRebuilt) {
        regionTables.set(index, page.text);
        ordinary[index] = "";
        continue;
      }
      if (!page.mixedRasterRegion || !isStandaloneVisionTable(page.text)) continue;
      // Only markup rendered from validated region rows skips the legacy table pass, which drops fully spanned rows.
      // Unsupported or unavailable tables stay visible as inert text. Ordinary output uses the normal batched sanitizer.
      let markup: string | undefined;
      regionStats.attempted += 1;
      const started = performance.now();
      try {
        markup = (await readVisionRegionTable(page.text, this.runner, signal))?.markup;
      } catch (error) {
        rethrowIfTeardown(error);
        if (!isDocumentLevelFailure(error, signal)) throw error;
        regionStats.errors += 1;
        console.warn(`[vision-tables] region table unavailable document=${document.id} page=${page.pageNumber} error=${toError(error).name}`, formatLogError(error));
      } finally {
        regionStats.latencyMs += performance.now() - started;
      }
      if (markup === undefined) regionStats.inert += 1;
      else regionStats.rebuilt += 1;
      const text = markup ?? escapeMarkdownText(page.text.replace(/\f/g, "\n"));
      regionTables.set(index, text);
      ordinary[index] = "";
    }
    if (regionStats.attempted > 0) {
      state.pendingPerformance.push({
        documentId: document.id, scope: "document", stageName: this.name, metric: "vision-region-table-rebuild-latency",
        value: regionStats.latencyMs, unit: "ms", tags: ["document", "vision", "tables"],
        metadata: regionStats,
      });
    }
    // The page's text layer beside each read that holds a table: a cell the image showed empty (a value under a drawn box)
    // takes the value the layer holds for it (fillCoveredCells). Content under a cosmetic cover is shown.
    const layers = ordinary.some((text) => /<table\b/i.test(text)) ? await this.canonicalPageTexts(state, document) : null;
    // A region read holds only its crop: the whole page's text layer around it would match lines outside the region.
    const textLayers = layers
      ? outputs.map((page, index) => (ordinary[index] && !page.mixedRasterRegion ? layers.get(page.pageNumber) ?? null : null))
      : undefined;
    const { texts, stats } = await sanitizeVisionPageTables(ordinary, this.runner, { signal, documentId: document.id, ...(textLayers ? { textLayers } : {}) });
    if (stats.pages > 0) {
      console.log(
        `[vision-tables] document=${document.id} pages=${stats.pages} tables=${stats.tables} spansDropped=${stats.spansDropped} ` +
          `gfm=${stats.gfm} textFallback=${stats.textFallback} escapedPages=${stats.escapedPages} coveredCellsFilled=${stats.coveredCellsFilled ?? 0} rawRegions=${stats.rawRegions}${stats.rawRegions ? ` rawReasons=${JSON.stringify(stats.rawReasons)}` : ""} vmCalls=${stats.vmCalls} vmMs=${stats.vmMs}`,
      );
      state.pendingPerformance.push({
        documentId: document.id, scope: "document", stageName: this.name, metric: "vision-table-rebuild-latency",
        value: stats.vmMs, unit: "ms", tags: ["document", "vision", "tables"],
        metadata: { ...stats },
      });
    }
    return outputs.map((page, index) => {
      const text = regionTables.get(index) ?? (stats.pages > 0 ? texts[index]! : page.text);
      return text === page.text ? page : { ...page, text };
    });
  }

  private async checkNeedsVision(
    document: import("../models.js").Document,
    pageCount: number,
    state: WorkflowState,
    _signal?: AbortSignal,
  ): Promise<{
    needed: boolean;
    score: number;
    selectedPages: number[];
    reason: string;
    routing: {
      documentComplexity: string;
      visionPolicy: string;
      dominantRoutes: string[];
    } | null;
    hints: LegacyPageHints;
    rasterMath?: ReadonlySet<number>;
    regions?: ReadonlyMap<number, NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>>;
    /** The document's Auto ladder plan (auto quality on the triage path): each page's rung and why. */
    ladder?: { summary: Record<string, unknown>; decisions: LadderPlan["decisions"] };
  }> {
    const routing = await this.loadAdaptiveRouting(state, document.id, { strict: true });
    const routingV2 = resolveRunRoutingV2(state);
    let selectedPages = selectLegacyVisionPages(routing?.pages ?? [], { routingV2 });
    let score = 0;
    let needed = false;
    let reason = "persisted-text-density-sufficient";

    if (routing) {
      score =
        routing.pages.reduce((sum, page) => sum + page.textDensityScore, 0) /
        Math.max(1, routing.pages.length);
      needed = selectedPages.length > 0;
      reason = needed ? "page-triage-selected" : "page-triage-skip";
      if (needed && routing.visionPolicy === "aggressive") {
        reason = "adaptive-routing-aggressive";
      } else if (needed && routing.visionPolicy === "selective") {
        reason = "adaptive-routing-selective";
      } else if (
        routing.pages.some((page) => page.ocrDecision !== undefined) &&
        selectedPages.length === 0
      ) {
        reason = "calibrated-routing-skip";
      }
    } else {
      const text = await this.loadPersistedExtractionText(state, document.id);
      const playbook = this.resolveParserPlaybook(state, document.id);
      const threshold =
        parserPlaybookCatalog[playbook]?.guidance?.visionDensityThreshold ??
        this.cfg.visionDensityThreshold;
      score = this.scoreTextDensity(text ?? "", pageCount);
      // Without routing evidence, a document that has text keeps it under evidence routing: characters per page say
      // nothing about whether a page's content is pixels. Only a document with no text at all has no other reader.
      needed = !text || (!routingV2 && this.needsVision(text, pageCount, threshold));
      reason = !text
        ? "routing-and-extraction-evidence-unavailable"
        : needed
          ? "persisted-text-density-low"
          : "persisted-text-density-sufficient";
      if (needed) {
        selectedPages = Array.from({ length: pageCount }, (_, index) => index + 1);
      }
    }

    if (additiveCaption(state) && !ladderForbidsVision(state.run.pipeline)) {
      const scans = captionSourcePages(state.artifactLedger.readDocument(document.id, CAPTION_SOURCE_SCAN_PAGES), pageCount);
      const images = document.mimeType.startsWith("image/") ? [1] : [];
      const mixed = (routing?.pages ?? []).filter((page) => page.mixedRasterRegion && page.mixedRasterRegion.kind !== "table" && page.pageNumber <= pageCount)
        .map((page) => page.pageNumber);
      selectedPages = [...new Set([...selectedPages, ...scans, ...images, ...mixed])];
      if (selectedPages.length && !needed) reason = "caption-source-image";
      needed = selectedPages.length > 0;
    }

    const regions = new Map<number, NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>>();
    const transcription = isPageTranscription({ vision: state.run.pipeline.vision, outputSchema: state.run.pipeline.outputSchema });
    const pdf = document.mimeType === "application/pdf";
    // Smartest reads every table page whole (lib/table-page-reader.ts smartestTablePageReads), born-digital ones included:
    // the table page reader reads them, and a failed read keeps the page's text layer. Selected before table regions, so a
    // page read whole is never also read as a region.
    let tablePageReads: number[] = [];
    if (routingV2 && routing !== null && pdf && transcription && smartestTableVisionAllowed(state.run.pipeline)) {
      tablePageReads = smartestTablePageReads(routing.pages, { exclude: new Set(selectedPages), pageCount });
      if (tablePageReads.length) {
        selectedPages = [...selectedPages, ...tablePageReads];
        if (!needed) reason = TABLE_PAGE_READ_REASON;
        needed = true;
      }
    }
    // Smartest reads an invisible OCR layer's scan whole as it reads a scan without one (lib/ocr-layer-page-reader.ts): the
    // run's own vision read, and a failed read keeps the layer. After the table pages, before regions.
    let ocrLayerPageReads: number[] = [];
    if (routingV2 && routing !== null && pdf && transcription && smartestOcrLayerVisionAllowed(state.run.pipeline)) {
      ocrLayerPageReads = smartestOcrLayerPageReads(routing.pages, { exclude: new Set(selectedPages), pageCount });
      if (ocrLayerPageReads.length) {
        selectedPages = [...selectedPages, ...ocrLayerPageReads];
        if (!needed) reason = OCR_LAYER_PAGE_READ_REASON;
        needed = true;
      }
    }
    // Smartest reads every page with math evidence whole (lib/math-page-vision.ts), so a text layer's flattened equations
    // come back as LaTeX: the run's own vision read, and a failed read keeps the text layer. After the OCR-layer pages.
    let mathPageReads: number[] = [];
    if (routingV2 && routing !== null && pdf && transcription && smartestMathVisionAllowed(state.run.pipeline)) {
      mathPageReads = smartestMathPageReads(routing.pages, { exclude: new Set(selectedPages), pageCount });
      if (mathPageReads.length) {
        selectedPages = [...selectedPages, ...mathPageReads];
        if (!needed) reason = MATH_PAGE_READ_REASON;
        needed = true;
      }
    }
    const mixedRegions = routingV2 && mixedRasterRegionsEnabled() && routing !== null && pdf &&
      ladderSkipsOcr(state.run.pipeline) && !effectiveLadder(state.run.pipeline).active && transcription;
    // Facts-routed table regions (lib/table-region.ts) are read in Smartest and, with DOCSLURP_TABLE_REGION_READS on, in
    // Fastest, where they are the one model read the ladder allows besides OCR escalation: never planned as page reads.
    const tableRegions = routingV2 && routing !== null && tableRegionDocument(document.mimeType) &&
      (transcription || captionTableReads(state, document.mimeType)) && tableRegionReadsAllowed(state.run.pipeline);
    if (mixedRegions || tableRegions) {
      const wholePages = new Set(selectedPages);
      let mixed = 0;
      let tables = 0;
      const tableLimit = maxTableRegions();
      for (const page of routing!.pages) {
        const region = page.mixedRasterRegion;
        if (!region || page.pageNumber > pageCount || wholePages.has(page.pageNumber)) continue;
        if (!transcription && !isCaptionTableRegion(region)) continue;
        if (region.kind === "table" ? tableRegions && tables < tableLimit : mixedRegions && mixed < MAX_MIXED_RASTER_REGIONS) {
          regions.set(page.pageNumber, region);
          if (region.kind === "table") tables += 1;
          else mixed += 1;
        }
      }
      if (regions.size && !needed) reason = [...regions.values()].some((region) => region.kind === "table") ? "table-region" : "mixed-raster-region";
      needed ||= regions.size > 0;
    }

    if (needed && !this.visionAllowed_(state, document.id)) {
      needed = false;
      reason = "playbook-disallows-vision";
    }

    // Pages whose OCR read failed in its boundary stay failed: vision never reads them in OCR's place.
    const ocrFailed = ocrFailedPages(state.artifactLedger, document.id);
    if (ocrFailed.size > 0) {
      selectedPages = selectedPages.filter((page) => !ocrFailed.has(page));
      for (const page of ocrFailed) regions.delete(page);
      needed = needed && (selectedPages.length > 0 || regions.size > 0);
      console.warn(`[ocr] vision skips pages whose OCR failed document=${document.id} pages=${[...ocrFailed].join(",")}`);
    }

    // The Auto ladder: every selected page gets a rung from page triage; the project's limits (pipeline.ladder) cap it.
    // Without limits the plan keeps every selected page on the rung it asked for, so the reads are unchanged.
    let hints: LegacyPageHints = routing ? legacyPageHints(routing.pages) : NO_HINTS;
    // Set before the ladder below, so a frame it lowers to the OCR rung never escalates.
    hints = withImageScanCandidates(hints, document, pageCount);
    if (mathPageReads.length) hints = { ...hints, mathPages: new Set(mathPageReads) };
    // Smartest has no OCR step: a mixed scan triage would send to the OCR engine is read by the vision model. A page an
    // above-ocr share cap lowers gets the OCR hint back from the ladder plan below.
    if (ladderSkipsOcr(state.run.pipeline) && hints.vmOcrPages?.size) hints = { ...hints, vmOcrPages: new Set<number>() };
    let ladder: { summary: Record<string, unknown>; decisions: LadderPlan["decisions"] } | undefined;
    // An image the ladder kept unread in extraction (a format that can hold several frames, under an above-fast share) is
    // not read here either: it stays its page image, as quoted.
    if (state.run.pipeline.quality === "auto" && (document.mimeType ?? "").startsWith("image/") && needed
      && ladderKeepsImageUnread(documentLadderPolicy(state.run.pipeline, pageCount), { filename: document.filename, mimeType: document.mimeType, sniffedMimeType: document.fileFacts?.sniffedMimeType ?? null })) {
      needed = false;
      reason = "ladder-kept-image";
    }
    // Targeted Auto rescan of invisible OCR-layer scan pages carrying math, table, or OCR noise evidence.
    // Submitted BEFORE planLadder so project share caps (aboveFast) govern admission and pinning;
    // requires a registered Auto scan reader in VM OCR mode and stays disjoint from table regions.
    if (routingV2 && routing && pdf && transcription && ladderForbidsVision(state.run.pipeline)
        && autoScanReaderAllows(state.run.pipeline, state.run.orgId) && autoOcrLayerScanReaderEnabled()
        && Boolean(autoScanPageImageReaderProvider()) && vmOnlyParsing() && resolveOcrMode() === "vm"
        && this.visionAllowed_(state, document.id)) {
      const selected = new Set(selectedPages);
      const cap = ocrPageReaderMaxPages();
      const rescanPages: number[] = [];
      for (const page of routing.pages) {
        if (rescanPages.length >= cap) break;
        const n = page.pageNumber;
        if (n > pageCount || selected.has(n) || regions.has(n) || ocrFailed.has(n) || !page.signals.includes(AUTO_OCR_LAYER_RESCAN_SIGNAL)) continue;
        rescanPages.push(n);
      }
      if (rescanPages.length) {
        selectedPages = [...selectedPages, ...rescanPages];
        hints = {
          ...hints,
          vmOcrPages: new Set([...(hints.vmOcrPages ?? []), ...rescanPages]),
          fallbackTextPages: new Set([...hints.fallbackTextPages, ...rescanPages]),
          readerOnlyOcrPages: new Set([...(hints.readerOnlyOcrPages ?? []), ...rescanPages]),
        };
        if (!needed) reason = "auto-ocr-layer-rescan";
        needed = true;
      }
    }
    if (state.run.pipeline.quality === "auto") {
      // Region pages are read by their region read, never planned as page reads (Fastest would hand them to OCR).
      const planned = this.planLadder(state, document, pageCount, routing?.pages ?? [], needed ? selectedPages : [], hints);
      // Recorded only under a limit: without one, stats and manifests keep their shape and the reads are unchanged.
      if (planned.active) {
        ladder = { summary: planned.summary, decisions: planned.decisions };
        selectedPages = planned.selectedPages;
        const admitted = new Set(selectedPages);
        hints = {
          ...planned.hints,
          ...(planned.hints.readerOnlyOcrPages
            ? { readerOnlyOcrPages: new Set([...planned.hints.readerOnlyOcrPages].filter((page) => admitted.has(page))) }
            : {}),
        };
        if (needed && selectedPages.length === 0 && !regions.size) reason = "ladder-capped";
        needed = needed && (selectedPages.length > 0 || regions.size > 0);
      }
    }
    // Never put OCR-only math in a hosted page task or a Vision fallback. A dedicated read coexists
    // cleanly with table regions (composed into a single replacement during reconciliation).
    const rasterMath = new Set<number>();
    if (routingV2 && routing && pdf && transcription && rasterMathReader(state) && this.visionAllowed_(state, document.id)) {
      const selected = new Set(selectedPages);
      const limit = encodingReadPageCap(pageCount);
      // Preserve the existing priority of strip and dense-math evidence even
      // when a weaker equation candidate appears earlier in the document.
      const signals = queuedMathReader() ? [RASTER_MATH_SIGNAL, OCR_EQUATION_SIGNAL] : [RASTER_MATH_SIGNAL];
      for (const signal of signals) {
        for (const page of routing.pages) {
          if (rasterMath.size >= limit) break;
          const n = page.pageNumber;
          if (n > pageCount || selected.has(n) || ocrFailed.has(n) || !page.signals.includes(signal)) continue;
          rasterMath.add(n);
        }
      }
      if (rasterMath.size) {
        selectedPages.push(...[...rasterMath].filter((page) => !selectedPages.includes(page)));
        reason = "ocr-raster-math";
        needed = true;
      }
    }
    // Detection and dispatch are counted apart (and whether a reader was eligible at all), so a run shows where
    // equations were lost: never detected, detected but not sent, or sent and not kept (readRasterMath counts those).
    const autoMath = routingV2 && routing && pdf && effectiveLadder(state.run.pipeline).maxRung === "ocr"
      ? autoMathDetection(routing.pages, pageCount, rasterMath, Boolean(rasterMathReader(state)))
      : null;
    if (autoMath && autoMath.detected > 0) {
      recordPageEscalation("ocr-raster-math", "detected", autoMath.detected);
      recordPageEscalation("ocr-raster-math", "dispatched", autoMath.dispatched);
      console.log(`[auto-math] detect run=${state.run.id} document=${document.id} pages=${pageCount} detected=${autoMath.detected} ` +
        `strips=${autoMath.strips} equations=${autoMath.equations} scanLayout=${autoMath.scanLayout} ` +
        `dispatched=${autoMath.dispatched} notDispatched=${autoMath.detected - autoMath.dispatched} reader=${autoMath.reader}`);
    }
    if (needed && regions.size) selectedPages.push(...[...regions.keys()].filter((page) => !selectedPages.includes(page)));

    if (!needed) {
      selectedPages = [];
    }

    state.pendingPerformance.push({
      documentId: document.id,
      scope: "document",
      stageName: this.name,
      metric: "vision-text-density-score",
      value: score,
      unit: "ratio",
      tags: ["document", "vision", "cost-gate"],
      metadata: {
        needsVision: needed,
        pageCount,
        reason,
        selectedPages,
        evidenceSource: routing ? "page-triage" : "persisted-extraction",
        routingPolicy: routing?.visionPolicy ?? null,
        documentComplexity: routing?.documentComplexity ?? null,
        routingVersion: routingVersion(routingV2),
        ...(tablePageReads.length ? { tablePageReads: countSelected(tablePageReads, selectedPages) } : {}),
        ...(ocrLayerPageReads.length ? { ocrLayerPageReads: countSelected(ocrLayerPageReads, selectedPages) } : {}),
        ...(mathPageReads.length ? { mathPageReads: countSelected(mathPageReads, selectedPages) } : {}),
        ...(autoMath && autoMath.detected > 0 ? { autoMath } : {}),
      },
    });

    return {
      needed,
      score,
      selectedPages,
      reason,
      hints: { ...hints, visionPages: selectedPages.length },
      ...(rasterMath.size ? { rasterMath } : {}),
      ...(needed && regions.size ? { regions } : {}),
      ...(ladder ? { ladder } : {}),
      routing: routing
        ? {
            documentComplexity: routing.documentComplexity,
            visionPolicy: routing.visionPolicy,
            dominantRoutes: routing.dominantRoutes,
          }
        : null,
    };
  }

  /**
   * The document's ladder plan over the pages vision selected (routing/auto-ladder.ts), and, under a limit, the pages and
   * hints vision reads with: pages a limit kept at `fast` are dropped, and pages lowered from `intelligent` to `ocr` are
   * read by an OCR-rung reader: the OCR engine in its VM (as mixed scans are), else the vision page reader, else the run's
   * vision route when it is plain page transcription. With none of those the page is not read and keeps its text layer.
   * The first plan of the run is pinned (pinLadderPlan): page tasks, retries and the whole-document pass read within it.
   */
  private planLadder(
    state: WorkflowState,
    document: import("../models.js").Document,
    pageCount: number,
    triage: readonly import("@docslurp/shared").AdaptivePageRoutingEntry[],
    selectedPages: readonly number[],
    hints: LegacyPageHints,
  ): { active: boolean; selectedPages: number[]; hints: LegacyPageHints; summary: Record<string, unknown>; decisions: LadderPlan["decisions"] } {
    const { policy, plan } = planDocumentLadder({
      pipeline: state.run.pipeline, runId: state.run.id, documentId: document.id, pageCount, selectedPages, triage, ledger: state.artifactLedger,
      caption: Boolean(additiveCaption(state)),
    });
    const active = policy.ladder.active;
    if (!active) {
      return { active, selectedPages: [...selectedPages], hints, summary: ladderPlanSummary(plan, policy.ladder), decisions: plan.decisions };
    }
    const pinned = pinLadderPlan(state.artifactLedger, document.id, state.run.id, plan);
    const decisions = plan.decisions.map((decision) => {
      if (decision.rung === "fast") return decision;
      if (!pinned.escalated.has(decision.pageNumber)) {
        return { ...decision, rung: "fast" as const, cappedBy: decision.cappedBy ?? "share-above-fast" as const, reason: `${decision.reason};pinned-plan` };
      }
      if (decision.rung === "intelligent" && !pinned.intelligent.has(decision.pageNumber)) {
        return { ...decision, rung: "ocr" as const, cappedBy: decision.cappedBy ?? "share-above-ocr" as const, reason: `${decision.reason};pinned-plan` };
      }
      return decision;
    });
    // Fastest (a highest rung below intelligent) never calls a vision model: every page it reads here is read by the OCR
    // engine in its VM, or not at all (its scans were already read by OCR during extraction). Under Smartest only pages
    // a share cap lowered from intelligent are read on the OCR rung, by the OCR engine, the page reader or transcription.
    if (additiveCaption(state)) {
      const admitted = new Set(decisions.filter((d) => d.rung === "intelligent").map((d) => d.pageNumber));
      return { active, selectedPages: selectedPages.filter((n) => admitted.has(n)), hints,
        summary: ladderPlanSummary({ ...plan, decisions }, policy.ladder), decisions };
    }
    const forbidsVision = ladderForbidsVision(state.run.pipeline);
    const lowered = decisions.filter((decision) => decision.rung === "ocr" && (forbidsVision || decision.need === "intelligent")).map((decision) => decision.pageNumber);
    // Fastest has no other reader, so its pages also go to the local OCR sandbox when no VM provider is configured.
    const ocrMode = resolveOcrMode();
    const vmOcr = (ocrMode === "vm" || (forbidsVision && ocrMode === "local")) && document.mimeType === "application/pdf";
    const vision = state.run.pipeline.vision;
    const reader = !forbidsVision && !vmOcr && document.mimeType === "application/pdf" && hints.triaged ? visionPageReaderFor(state, vision) : null;
    const transcription = !forbidsVision && isPageTranscription({ vision, outputSchema: state.run.pipeline.outputSchema ?? null });
    const unread = new Set<number>();
    if (!vmOcr && !reader && !transcription) for (const page of lowered) unread.add(page);
    const finalDecisions = decisions.map((decision) => unread.has(decision.pageNumber)
      ? { ...decision, rung: "fast" as const, reason: `${decision.reason};no-ocr-reader` }
      : decision);
    const allowed = new Set(finalDecisions.filter((decision) => decision.rung !== "fast").map((decision) => decision.pageNumber));
    const loweredRead = new Set(lowered.filter((page) => !unread.has(page)));
    const nextHints: LegacyPageHints = {
      ...hints,
      ...(vmOcr ? { vmOcrPages: new Set([...(hints.vmOcrPages ?? []), ...loweredRead]) } : {}),
      ...(hints.figurePages ? { figurePages: new Set([...hints.figurePages].filter((page) => !loweredRead.has(page))) } : {}),
      // A page a share cap lowered to the OCR rung is read on that rung: it never escalates to the table page reader.
      ...(hints.cascadePages ? { cascadePages: new Map([...hints.cascadePages].filter(([page]) => !loweredRead.has(page))) } : {}),
    };
    const finalPlan = { ...plan, decisions: finalDecisions };
    const summary = { ...ladderPlanSummary(finalPlan, policy.ladder), loweredReader: vmOcr ? "ocr-vm" : reader ? "page-reader" : transcription ? "vision-transcription" : "none" };
    console.log(`[ladder] document=${document.id} pages=${pageCount} selected=${selectedPages.length} read=${allowed.size} ` +
      `intelligent=${finalDecisions.filter((decision) => decision.rung === "intelligent").length} capped=${finalDecisions.filter((decision) => decision.cappedBy).length} ` +
      `maxRung=${policy.ladder.maxRung} aboveFast=${policy.ladder.aboveFast ?? "none"} aboveOcr=${policy.ladder.aboveOcr ?? "none"}`);
    return { active, selectedPages: selectedPages.filter((page) => allowed.has(page)), hints: nextHints, summary, decisions: finalDecisions };
  }

  private async loadPersistedExtractionText(
    state: WorkflowState,
    documentId: string,
  ): Promise<string | null> {
    const canonicalUri = state.artifactLedger.readDocument(
      documentId,
      "canonical-document",
    );
    if (canonicalUri) {
      const key = keyFromStorageUri(canonicalUri, this.storage.bucket);
      if (key) {
        try {
          const canonicalDocument = canonicalDocumentSchema.parse(
            await this.storage.getJson(key),
          );
          const text = canonicalDocument.blocks
            .map((block) => block.text.trim())
            .filter(Boolean)
            .join("\n\n");
          if (text) return text;
        } catch {
          // Fall through to the extraction contract.
        }
      }
    }

    const contractUri = state.artifactLedger.readDocument(
      documentId,
      "extraction-contract",
    );
    if (!contractUri) return null;
    const key = keyFromStorageUri(contractUri, this.storage.bucket);
    if (!key) return null;
    try {
      const contract = extractionContractSchema.parse(
        await this.storage.getJson(key),
      );
      return contract.markdown.trim() || contract.rawText.trim() || null;
    } catch {
      return null;
    }
  }

  private visionAllowed_(state: WorkflowState, documentId: string): boolean {
    return visionAllowedForDocument(
      state.run.pipeline,
      state.artifactLedger.readDocument(documentId, "parser-playbook"),
      { evidenceRouting: resolveRunRoutingV2(state) },
    );
  }

  private resolveParserPlaybook(
    state: WorkflowState,
    documentId: string,
  ): ParserPlaybookKey {
    const artifactPlaybook = state.artifactLedger.readDocument(documentId, "parser-playbook");
    if (
      typeof artifactPlaybook === "string" &&
      artifactPlaybook in parserPlaybookCatalog
    ) {
      return artifactPlaybook as ParserPlaybookKey;
    }

    return parserPlaybookForQuality(state.run.pipeline.quality);
  }

  private scoreTextDensity(text: string, pageCount: number): number {
    if (!text || pageCount === 0) {
      return 0;
    }

    const charsPerPage = text.length / pageCount;
    const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
    const wordsPerPage = wordCount / pageCount;
    const score = (charsPerPage / 500) * 0.5 + (wordsPerPage / 100) * 0.5;
    return Math.min(1, score);
  }

  private needsVision(
    text: string,
    pageCount: number,
    threshold = this.cfg.visionDensityThreshold,
  ): boolean {
    return this.scoreTextDensity(text, pageCount) < threshold;
  }

  /** The document's active route plan grouped by target, or null on every non-routed path. */
  private async loadRoutedExecution(
    state: WorkflowState,
    document: import("../models.js").Document,
    options = { strict: true },
  ): Promise<{ plan: RoutePlan; execution: RoutedExecution; catalog: ReturnType<typeof buildRuntimeCatalog>["allTargets"] } | null> {
    // Fast reads no page at all; Fastest never runs routed targets (some are vision models): its pages take the ladder path.
    if (ladderForbidsVision(state.run.pipeline) || !qualityAllowsPageReading(state.run.pipeline.quality)) return null;
    const plan = await loadActiveRoutePlan(state, this.storage, document.id, this.cfg, options);
    if (!plan) return null;
    const catalog = buildRuntimeCatalog({ privacyMode: state.run.pipeline.privacyMode }).allTargets;
    const execution = groupAssignmentsByTarget(plan, catalog);
    // Pages whose OCR read failed in its boundary are read by no routed target either.
    const failed = ocrFailedPages(state.artifactLedger, document.id);
    if (failed.size > 0) {
      for (const group of execution.groups) group.pages = group.pages.filter((page) => !failed.has(page));
      execution.groups = execution.groups.filter((group) => group.pages.length > 0);
      execution.requests = execution.requests.filter((request) => !failed.has(request.assignment.pageNumber));
      execution.fallbackPages = execution.fallbackPages.filter((page) => !failed.has(page));
      console.warn(`[ocr] routed vision skips pages whose OCR failed document=${document.id} pages=${[...failed].join(",")}`);
    }
    return { plan, execution, catalog };
  }

  private routedSelection(routed: { execution: RoutedExecution }): Awaited<ReturnType<VisionExtractStage["checkNeedsVision"]>> {
    const selectedPages = [...new Set([
      ...routed.execution.groups.flatMap((group) => group.pages),
      ...routed.execution.fallbackPages,
      // Executor pages that produce a replacement: everything except accept-text-only pages.
      ...routed.execution.requests
        .filter((request) => request.assignment.role !== "accept-text")
        .map((request) => request.assignment.pageNumber),
    ])].sort((a, b) => a - b);
    const needed = selectedPages.length > 0;
    return { needed, score: 0, selectedPages, reason: needed ? "page-router-plan" : "page-router-no-pixels", routing: null, hints: NO_HINTS };
  }

  private async extractRoutedPages(
    state: WorkflowState,
    document: import("../models.js").Document,
    selection: VisionConfig,
    routed: NonNullable<Awaited<ReturnType<VisionExtractStage["loadRoutedExecution"]>>>,
    signal: AbortSignal | undefined,
    key: string,
    skips: Map<number, VisionPageSkip> = new Map(),
    chartExport?: ChartExportSession,
  ): Promise<RoutedVisionResult> {
    const allow = (vision: VisionConfig) => allowHostedCall(state, visionCall(resolveVisionRoute(vision)), [document.id]);
    // Routed plans choose pixels themselves (no ink check); triage still says which pages keep usable text.
    const adaptive = await this.loadAdaptiveRouting(state, document.id, { strict: true });
    const triage = adaptive ? legacyPageHints(adaptive.pages) : null;
    const pageCount = maxInt(1, document.pageCount);
    const hints: LegacyPageHints = {
      inkCheckPages: new Set(),
      fallbackTextPages: triage ? triage.fallbackTextPages : new Set(),
      // Table pages take the table page reader on their whole-page reads, as fanned-out page tasks do (planPageTasks).
      ...(triage?.tablePages ? { tablePages: triage.tablePages } : {}),
      ...(triage?.tableReaderPages ? { tableReaderPages: triage.tableReaderPages } : {}),
      // Budgeted pages keep their durable budget on every routed read: groups, fallbacks and executor regions.
      ...budgetHints(mergedReadBudgets(triage, routed.plan.assignments)),
    };
    /** Why a page's executor call gave nothing; kept only if the page ends with no output at all. */
    const executorOutcomes = new Map<number, VisionPageSkip>();
    const noteExecutorFailure = (pageNumber: number, error: unknown) => {
      const stop = findVisionGuardStop(error);
      const outcome: VisionPageSkip["outcome"] = stop
        ? stop.reason
        : findVisionOutputRejected(error) ? "rejected" : isVisionModelRefusal(error) ? "model-refused" : "failed";
      executorOutcomes.set(pageNumber, preferExecutorOutcome(executorOutcomes.get(pageNumber), {
        pageNumber, outcome, fallbackText: hints.fallbackTextPages.has(pageNumber), ...(stop ? {} : refusalCause(error)),
      }));
    };
    const deps = routed.execution.requests.length > 0
      ? createProductionExecutorDeps({
          runId: state.run.id,
          document,
          storage: this.storage,
          rasters: this.rasters,
          runner: this.runner,
          ocrLanguage: state.run.pipeline.documentExtraction?.ocr?.language,
          canonicalUri: () => state.artifactLedger.readDocument(document.id, "canonical-document") ?? null,
          selection,
          allow,
          callVision: async (vision, image, abort) => {
            try {
              // Routed regions have their own per-page request bound; a budgeted page's regions also count toward its budget.
              return await this.callVisionOnImage(state, document, vision, image, abort, undefined, ...budgetedRegionTarget(hints, image.pageNumber, pageCount));
            } catch (error) {
              noteExecutorFailure(image.pageNumber, error);
              throw error;
            }
          },
          // Router OCR is billed like every OCR read (ocr/ledger.ts: an uploaded image per read, a PDF page with words), not
          // as a local model.
          recordOcrRead: (outcome) => {
            recordOcrReads(state.usageLedger, document.id, outcome, { stage: this.name, kind: document.mimeType.startsWith("image/") ? "image" : "pdf" });
          },
          hostedReader: createHostedOcrReader({ state, cfg: this.cfg, runner: this.runner }),
          // Chart export on: chart/diagram crops go through the generator instead of the role's vision prompt.
          ...(chartExport?.runs ? {
            exportVisual: async ({ role, scope, assignmentIndex, raster, pageNumber, signal: abort }) => {
              const out = await chartExport.exportRouted({
                assignment: { role, scope, pageNumber }, assignmentIndex, image: { path: raster.path, mimeType: raster.mimeType }, ...(abort ? { signal: abort } : {}),
              });
              const reading = (text: string, model: string): VisionPageOutput => ({
                pageNumber, runtime: "chart-export", model, prompt: "chart-export", baseUrl: null,
                latencyMs: out.usage.latencyMs, inputTokens: out.usage.inputTokens, outputTokens: out.usage.outputTokens, usageSource: "provider",
                fallbackUsed: false, fallbackReason: null, text, costCents: out.usage.costCents,
              });
              if (out.result) return { output: reading(out.result.text, out.result.model), modelCalled: out.modelCalled };
              return out.modelCalled
                ? { output: null, modelCalled: true as const, spent: reading("", "chart-export") }
                : { output: null, modelCalled: false as const };
            },
          } : {}),
          recordLocalUsage: (event) => {
            state.usageLedger.record({
                provider: "vision-runtime",
                model: event.model,
                metric: event.metric,
                amount: 1,
                unit: "image",
                costCents: 0,
                inputTokens: 0,
                outputTokens: 0,
                metadata: { documentId: document.id, pageNumber: event.pageNumber, runtime: "local-cli", latencyMs: event.latencyMs, outputChars: event.outputChars },
              },
            );
          },
        })
      : null;
    const verification = await this.routedVerification(state, document, signal);
    try {
      const result = await runRoutedVision({
        ...verification,
        plan: routed.plan,
        execution: routed.execution,
        catalog: routed.catalog,
        selection,
        allow,
        canContinue: () => !isCostCapExceeded(state),
        pack: (() => { try { return loadRuntimePolicyPack("decision-model"); } catch { return null; } })(),
        ...(deps ? { executorDeps: deps, pageHeightPt: (page: number) => deps.pageHeightPt(page) } : {}),
        signal,
        extract: async (vision, pages, options) => {
          const costCentsByPage = new Map<number, number>();
          const outputs = await this.extractVisionPagesFromCache(
            state, document, vision, pages, signal, key,
            (event, pageNumber) => { if (event) costCentsByPage.set(pageNumber, (costCentsByPage.get(pageNumber) ?? 0) + event.costCents); },
            options?.bypassCache ?? false,
            { hints, skips, routed: true },
          );
          return { outputs, costCentsByPage };
        },
      });
      for (const warning of result.executorWarnings) console.warn(`[page-router] document=${document.id} ${warning}`);
      // Pages whose router OCR failed in its boundary are OCR-failed pages, like scan fill's: no reader serves them.
      const ocrFailed = result.executorFailures.filter((failure) => failure.reason === OCR_BOUNDARY_FAILED).map((failure) => failure.pageNumber);
      if (ocrFailed.length) recordOcrFailedPages(state, document.id, ocrFailed);
      // Executor pages that failed for a reason other than a vision call (no raster, crop, local tool).
      for (const failure of result.executorFailures) {
        if (!executorOutcomes.has(failure.pageNumber)) {
          executorOutcomes.set(failure.pageNumber, { pageNumber: failure.pageNumber, outcome: "failed", fallbackText: hints.fallbackTextPages.has(failure.pageNumber) });
        }
      }
      for (const [pageNumber, outcome] of executorOutcomes) if (!skips.has(pageNumber)) skips.set(pageNumber, outcome);
      // A page with output in the end (a fallback or another region served it) has no failure.
      for (const output of result.outputs) skips.delete(output.pageNumber);
      return result;
    } finally {
      await deps?.dispose();
    }
  }

  /**
   * The decision-model verifier (TL3: clef-omni + clef-flash on page image + cheap output), wired into the
   * cascade only when the project puts a value on quality at or above the fitted minimum (0.5 USD per
   * quality unit). Off by default: below that the free cascade checks capture the gain and no call is made.
   */
  private async routedVerification(
    state: WorkflowState,
    document: import("../models.js").Document,
    signal: AbortSignal | undefined,
  ): Promise<Pick<RoutedVisionArgs, "verifier" | "pageImage">> {
    const value = state.run.pipeline.pageRouter?.valueUsdPerQualityUnit ?? null;
    const gate = { valueUsdPerQualityUnit: value };
    if (escalationThreshold(gate) === null) return {};
    const allowed = await allowHostedCall(
      state,
      { provider: "openrouter-systemone", model: "cloudflare/clef-omni", operation: "worker.routing.verifier", target: "hosted" },
      [document.id],
    );
    if (!allowed) return {};
    const inner = createDecisionVerifier({
      ledger: state.usageLedger,
      privacyMode: state.run.pipeline.privacyMode ?? "standard",
      gate,
      documentId: document.id,
      ...(signal ? { signal } : {}),
    });
    return {
      verifier: { verify: async (request) => (isCostCapExceeded(state) ? null : inner.verify(request)) },
      pageImage: async (pageNumber) => {
        const [raster] = await this.rasters.renderSelectedPages({ document, runId: state.run.id, pageNumbers: [pageNumber], signal });
        if (!raster) return undefined;
        const imagePath = await this.storage.downloadToTempFile(
          raster.artifactKey,
          trustedTempDownloadPattern("docslurp-verifier-raster-", document),
        );
        return { path: imagePath, release: () => cleanupTempFile(imagePath) };
      },
    };
  }

  /** Builds and logs the plan's PlanValidation from the usage events recorded during this run. */
  private async recordRoutedValidation(
    state: WorkflowState,
    document: import("../models.js").Document,
    plan: RoutePlan,
    execution: RoutedExecution,
    result: RoutedVisionResult | null,
    key: string,
  ): Promise<PlanValidation> {
    const validation = buildRoutedValidation(plan, result?.actuals ?? [], result?.qualities ?? []);
    const validationKey = key.replace(/\/vision\/([^/]+)\.json$/, "/page-route/$1.validation.json");
    await this.storage.putJson(validationKey, validation);
    state.pendingPerformance.push({
      documentId: document.id,
      scope: "document",
      stageName: this.name,
      metric: "page-route-validation",
      value: validation.chunk.actual.costUsd,
      unit: "usd",
      tags: ["document", "page-router", "validation"],
      metadata: {
        routerId: plan.routerId,
        policyVersion: plan.policyVersion,
        estimate: validation.chunk.estimate,
        actual: validation.chunk.actual,
        error: validation.chunk.error,
        withinBudget: validation.chunk.withinBudget,
        assignments: validation.assignments.slice(0, 200).map((a) => ({
          pageNumber: a.pageNumber,
          targetId: a.targetId,
          estimateCostUsd: a.estimate.costUsd,
          actualCostUsd: a.actual.costUsd,
          costErrorUsd: a.error.costErrorUsd,
          costAbsPctError: a.error.costAbsPctError,
          latencyErrorMs: a.error.latencyErrorMs,
        })),
        fallbackPages: execution.fallbackPages,
        skipped: result?.skipped ?? [],
        escalations: result?.escalations ?? [],
        executorFailures: result?.executorFailures ?? [],
        executorWarnings: result?.executorWarnings ?? [],
        verifier: result?.verifier ?? { calls: 0, costUsd: 0 },
        qualityMethod: PLAN_QUALITY_METHOD,
      },
    });
    return validation;
  }

  private routedSummary(
    routed: { plan: RoutePlan; execution: RoutedExecution },
    result: RoutedVisionResult | null,
    validation: PlanValidation | null,
  ) {
    return {
      routerId: routed.plan.routerId,
      policyVersion: routed.plan.policyVersion,
      groups: routed.execution.groups.map((group) => ({ targetId: group.targetId, pages: group.pages })),
      fallbackPages: routed.execution.fallbackPages,
      skipped: result?.skipped ?? [],
      escalations: result?.escalations ?? [],
      executorRequests: routed.execution.requests.length,
      executorFailures: result?.executorFailures ?? [],
      executorWarnings: result?.executorWarnings ?? [],
      estimatedCostUsd: routed.plan.chunkEstimate.totalCostUsd,
      actualCostUsd: validation?.chunk.actual.costUsd ?? null,
    };
  }

  /**
   * Read `pages` of a PDF with the OCR engine in its VM boundary (the VM renders them from the stored PDF; the host renders
   * nothing): each batch's Rich pages authorized before its VM starts, every page read charged once by the OCR ledger.
   * A boundary that cannot run is retried (OcrInfrastructureError); a refused or unread page is skipped with the reason,
   * never handed to a hosted model instead. `scanned` pages (LegacyPageHints.scannedOcrPages) are read in their own jobs
   * as scanned pages, which turns their frames upright first; the rest as pages of a mixed PDF.
   */
  private async readPagesWithVmOcr(
    state: WorkflowState,
    document: import("../models.js").Document,
    pages: number[],
    skip: (pageNumber: number, outcome: VisionPageSkip["outcome"]) => VisionPageSkip,
    signal?: AbortSignal,
    recogniserOnly = false,
    scanned: ReadonlySet<number> = new Set(),
    readerOnly: ReadonlySet<number> = new Set(),
    deferredRescans?: Set<number>,
  ): Promise<VisionPageOutput[]> {
    const outputs: VisionPageOutput[] = [];
    let remaining = pages;
    // For upright Auto PDF OCR rescues, try the GPU Auto scan reader in bounded batches (matching extract-markdown's
    // scan path) and fall back to VM `ocrDocument` only for unread pages that are not reader-only.
    // Funding/spend-check/policy authorization stays outside the recoverable fallback catch so unfunded runs fail closed.
    const uprightPages = pages.filter((page) => !scanned.has(page));
    const readerFailedPages = new Set<number>();
    // Short reads of pages without readable text of their own: the OCR engine reads them too, and the fuller read stands.
    // A reader-only page has its embedded layer to weigh the read against (the near-empty check at reconciliation).
    const shortReads = new Map<number, { page: OcrDocumentPage; output: VisionPageOutput }>();
    if (!recogniserOnly && uprightPages.length > 0 && autoScanReaderAllows(state.run.pipeline, state.run.orgId) && Boolean(autoScanPageImageReaderProvider())) {
      const pageFacts = await this.loadDopplerPageFacts(state, document);
      const readByReader = new Set<number>();
      for (let start = 0; start < uprightPages.length; start += OCR_PDF_BATCH_PAGES) {
        const batchPages = uprightPages.slice(start, start + OCR_PDF_BATCH_PAGES);
        await authorizeOcrRead(state, document.id, batchPages.length, "pdf-batch");
        const started = Date.now();
        let batch: Awaited<ReturnType<typeof readAutoPdfScanBatch>> | null = null;
        try {
          batch = await readAutoPdfScanBatch({
            state, document, pages: batchPages, rasters: this.rasters, storage: this.storage, runner: this.runner,
            ...(pageFacts ? { pageFacts } : {}), signal,
          });
        } catch (error) {
          rethrowIfTeardown(error);
          if (signal?.aborted || error instanceof SpendCheckUnavailableError || error instanceof UnfundedPagesError
              || error instanceof RunPolicyError || error instanceof OcrRefusedError) throw error;
          for (const page of batchPages) readerFailedPages.add(page);
          const sample = batchPages.length > 20 ? `${batchPages.slice(0, 20).join(",")},...(${batchPages.length})` : batchPages.join(",");
          console.warn(`[ocr] mixed-scan-reader-fallback document=${document.id} pages=${sample}: ${formatLogError(error)}`);
        }
        if (batch?.failedPages?.size) {
          for (const page of batch.failedPages) readerFailedPages.add(page);
        }
        if (batch?.pages.length) {
          const latencyMs = Date.now() - started;
          for (const page of batch.pages) {
            if (!batchPages.includes(page.pageNumber) || !ocrPageHasWords(page.text)) continue;
            const output: VisionPageOutput = {
              pageNumber: page.pageNumber, runtime: "ocr-vm", model: "page-ocr", prompt: "", baseUrl: null,
              reader: page.reader,
              latencyMs: Math.round(latencyMs / Math.max(1, batch.pages.length)),
              inputTokens: 0, outputTokens: 0, usageSource: "ocr-ledger",
              fallbackUsed: false, fallbackReason: null, text: page.text, costCents: 0,
            };
            if (!readerOnly.has(page.pageNumber) && splitShortReads([page]).short.size) {
              shortReads.set(page.pageNumber, { page, output });
              continue;
            }
            readByReader.add(page.pageNumber);
            outputs.push(output);
          }
        }
      }
      if (readByReader.size > 0) {
        remaining = pages.filter((page) => !readByReader.has(page));
      }
    }
    if (readerOnly.size > 0) {
      // Only mark reader-only pages as failed if the reader batch actually errored; clean deferrals (warm gate,
      // set-aside, below-threshold) preserve the already-readable embedded OCR layer without false failure alerts or failed page-facts.
      for (const page of remaining) {
        if (!readerOnly.has(page)) continue;
        if (readerFailedPages.has(page)) skip(page, "failed");
        else deferredRescans?.add(page);
      }
      remaining = remaining.filter((page) => !readerOnly.has(page));
    }
    if (!remaining.length) {
      console.log(`[ocr] mixed-scan-pages document=${document.id} read=${outputs.length}/${pages.length} boundary=page-reader`);
      return outputs;
    }
    const source = await this.rasters.sourcePath(document);
    const hostedReader = recogniserOnly ? null : createHostedOcrReader({ state, cfg: this.cfg, runner: this.runner });
    const jobs: Array<{ pdfShape: "mixed" | "scanned"; batch: number[] }> = [];
    for (const pdfShape of ["mixed", "scanned"] as const) {
      const group = remaining.filter((page) => scanned.has(page) === (pdfShape === "scanned"));
      for (let start = 0; start < group.length; start += OCR_PDF_BATCH_PAGES) jobs.push({ pdfShape, batch: group.slice(start, start + OCR_PDF_BATCH_PAGES) });
    }
    for (const { pdfShape, batch } of jobs) {
      // A short read's page is already authorized and charged (one OCR page per run): its second read asks for nothing more.
      const unread = batch.filter((page) => !shortReads.has(page));
      const short = new Map(batch.flatMap((page) => {
        const held = shortReads.get(page);
        return held ? [[page, held.page] as const] : [];
      }));
      if (unread.length) await authorizeOcrRead(state, document.id, unread.length, "pdf-batch");
      const started = Date.now();
      let result: Awaited<ReturnType<typeof ocrDocument>>;
      try {
        result = await ocrDocument({ checkpointStorage: this.storage, runner: this.runner, state, documentId: document.id, source, kind: "pdf", pages: batch, pdfShape, hostedReader, recogniserOnly,
          stage: this.name, ...(signal ? { signal } : {}) });
      } catch (error) {
        if (recogniserOnly) rethrowIfTeardown(error);
        if (!unread.length) {
          // Only short reads were being checked: the reader's text stands when the engine is down.
          rethrowIfTeardown(error);
          if (signal?.aborted) throw error;
          console.warn(`[ocr] short-read-check-skipped document=${document.id} pages=${batch.join(",")} reason=${formatLogError(error)}`);
          for (const page of batch) outputs.push(shortReads.get(page)!.output);
          continue;
        }
        // An OCR boundary that could not run is retried; on the stage's last attempt its pages are skipped as failed
        // (the document keeps its other pages) instead of failing the stage.
        const exhausted = !recogniserOnly && ocrInfrastructureExhausted(error);
        if (signal?.aborted || (error instanceof OcrInfrastructureError && !exhausted) || (recogniserOnly && !isDocumentLevelFailure(error, signal))) throw error;
        console.error(`[ocr] mixed-scan-pages-failed document=${document.id} pages=${unread.join(",")} ${exhausted ? `infrastructureExhausted=true cause=${errorCauseCode(error)} ` : ""}reason=${formatLogError(error)}`);
        if (exhausted) noteOcrOutageDegraded(document.id);
        for (const page of unread) skip(page, "failed");
        for (const page of short.keys()) outputs.push(shortReads.get(page)!.output);
        continue;
      }
      const latencyMs = Date.now() - started;
      const read = new Set<number>();
      for (const page of settleShortReads(short, result.pages, `[ocr] mixed-scan-pages document=${document.id}`)) {
        if (!batch.includes(page.pageNumber)) continue;
        read.add(page.pageNumber);
        if (short.get(page.pageNumber) === page) {
          outputs.push(shortReads.get(page.pageNumber)!.output);
          continue;
        }
        outputs.push({
          pageNumber: page.pageNumber, runtime: "ocr-vm", model: "page-ocr", prompt: "", baseUrl: null,
          ...(typeof (page as { reader?: unknown }).reader === "string" ? { reader: (page as { reader: string }).reader } : {}),
          latencyMs: Math.round(latencyMs / batch.length), inputTokens: 0, outputTokens: 0, usageSource: "ocr-ledger",
          ...(recogniserOnly && page.rulings ? { ocrRulings: page.rulings } : {}),
          fallbackUsed: false, fallbackReason: null, text: page.text, costCents: 0,
        });
      }
      for (const page of batch) if (!read.has(page)) skip(page, "failed");
    }
    const scannedJobPages = jobs.filter((job) => job.pdfShape === "scanned").reduce((sum, job) => sum + job.batch.length, 0);
    console.log(`[ocr] mixed-scan-pages document=${document.id} read=${outputs.length}/${pages.length} boundary=vm${scannedJobPages ? ` scannedShapePages=${scannedJobPages}` : ""}`);
    return outputs;
  }

  /** One Auto read for a terminal Smartest transcription failure. Auto never calls this recovery recursively. */
  private async recoverFailedScan(
    state: WorkflowState, document: import("../models.js").Document, vision: VisionConfig, hints: LegacyPageHints,
    page: { pageNumber: number; mimeType: string }, imagePath: string, error: unknown, finalAttempt: boolean,
    skip: (pageNumber: number, outcome: VisionPageSkip["outcome"]) => VisionPageSkip, signal?: AbortSignal,
  ): Promise<VisionPageOutput | null> {
    const attempts = findVisionOutputRejected(error)?.attempts;
    const rejected = attempts?.length && attempts.every(({ outcome }) => outcome === "length" || outcome === "degenerate");
    const outage = findProviderRetryableError(error);
    const terminalOutage = finalAttempt && outage && ["network-error", "server-error", "timeout", "overloaded", "rate-limited"].includes(outage.code);
    if (!rejected && !terminalOutage) return null;
    const reason = rejected ? "smartest-rejected" : "smartest-provider-exhausted";
    if (page.pageNumber !== 1 || document.pageCount !== 1 || document.mimeType !== "application/pdf"
        || !ladderSkipsOcr(state.run.pipeline) || effectiveLadder(state.run.pipeline).active
        || !isPageTranscription({ vision, outputSchema: state.run.pipeline.outputSchema ?? null })
        || hints.fallbackTextPages.has(1) || hints.encodingReadPages?.has(1) || hints.tableRescuePages?.has(1)
        || ocrFailedPages(state.artifactLedger, document.id).has(1) || resolveOcrMode() !== "vm"
        || signal?.aborted || isVisionModelRefusal(error, { includePolicyDenials: true })) return null;
    const atLimit = () => {
      const cap = state.run.pipeline.maxCostCents;
      return Boolean(visionGuardFor(state).stop || (cap && cap > 0 && runSpentCents(state) >= cap));
    };
    if (atLimit()) return null;
    const routing = await this.loadAdaptiveRouting(state, document.id, { strict: true });
    const decision = routing?.pages.find((entry) => entry.pageNumber === 1)?.ocrDecision;
    if (!decision?.authorized || !decision.signals.includes("ocr-authorized:no-native-text")) return null;
    const [ocr] = await this.readPagesWithVmOcr(state, document, [1], skip, signal, true);
    if (!ocr?.text.trim()) return null;
    const output = { ...ocr, fallbackUsed: true, fallbackReason: reason + "-auto-ocr" };
    const region = imageScanTableRegion(ocr.text, ocr.ocrRulings);
    if (!region || !tableRegionReadsAllowed({ quality: "auto", ladder: { maxRung: "ocr" } }) || atLimit()) return output;
    let regionPath: string | undefined;
    try {
      const edge = autoTableReadLongEdge();
      // An image upload has no render: its page image is the upload itself (read below, bounded at the send).
      if (edge !== undefined && sniffedPdf(document)) {
        const [raster] = await this.rasters.renderSelectedPages({ document, runId: state.run.id, pageNumbers: [1], maxLongEdgePx: edge, signal });
        if (!raster || raster.customerOriginal || raster.mimeType !== "image/png") return output;
        regionPath = await this.storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-region-", document));
      }
      const table = await this.readTableRegion(state, document, vision, region, { imagePath: regionPath ?? imagePath, mimeType: regionPath ? "image/png" : page.mimeType, pageNumber: 1 },
        async () => new Map([[1, ocr.text]]), signal, { placement: "ocr-supported", documentAttemptLimit: 1 });
      if (typeof table !== "string") {
        return { ...output, model: table.model, runtime: table.runtime, usageSource: table.usageSource,
          prompt: table.prompt, baseUrl: table.baseUrl, provider: table.provider, text: replaceFlattenedRows(ocr.text, htmlTables(table.text)),
          costCents: table.costCents, latencyMs: ocr.latencyMs + table.latencyMs, inputTokens: table.inputTokens,
          outputTokens: table.outputTokens, fallbackReason: reason + "-auto-table" };
      }
    } catch (regionError) {
      rethrowIfTeardown(regionError);
      if (signal?.aborted || (!shouldFailOpenVisionError(regionError) && !findProviderRetryableError(regionError))) throw regionError;
    } finally {
      if (regionPath) await cleanupTempFile(regionPath);
    }
    return output;
  }

  /**
   * The OCR engine's read of an uploaded image whose vision read failed, was refused or came back empty, in its configured
   * boundary (the VM in production; it decodes and bounds the image itself). Charged by the OCR ledger as the page's one read.
   * Returns the pages it read with text; an OCR refusal or failure leaves the page failed (logged), an OCR infrastructure
   * error is retried. OCR off or hosted (the hosted reader would get the same oversized upload) reads nothing.
   */
  private async readRasterWithOcrFallback(
    state: WorkflowState,
    document: import("../models.js").Document,
    pages: number[],
    signal?: AbortSignal,
  ): Promise<Map<number, VisionPageOutput>> {
    const read = new Map<number, VisionPageOutput>();
    const mode = resolveOcrMode();
    if (mode !== "vm" && mode !== "local") {
      console.error(`[vision-ocr-fallback] document=${document.id} pages=${pages.join(",")} unavailable mode=${mode}: the image page stays a failed read`);
      return read;
    }
    const started = Date.now();
    try {
      const source = await this.rasters.sourcePath(document);
      await authorizeImageRead(state, document.id);
      const result = await ocrDocument({ checkpointStorage: this.storage, runner: this.runner, state, documentId: document.id, source,
        kind: "image", mimeType: document.mimeType, pages, hostedReader: createHostedOcrReader({ state, cfg: this.cfg, runner: this.runner }),
        stage: this.name,
        beforeCharging: (frames) => authorizeImageFrames(state, document.id, this.name, frames),
        frameBudget: (max) => affordableImageFrames(state, document.id, max),
        refuseUnfundedFrames: (budget) => refuseUnfundedImageFrames(state, document.id, this.name, budget),
        ...(signal ? { signal } : {}) });
      const latencyMs = Date.now() - started;
      for (const page of result.pages) {
        if (!pages.includes(page.pageNumber) || !page.text.trim()) continue;
        read.set(page.pageNumber, {
          pageNumber: page.pageNumber, runtime: "ocr-vm", model: "page-ocr", prompt: "", baseUrl: null, reader: page.reader,
          latencyMs, inputTokens: 0, outputTokens: 0, usageSource: "ocr-ledger",
          fallbackUsed: true, fallbackReason: "ocr-fallback", text: page.text, costCents: 0,
        });
      }
    } catch (error) {
      // Only the input's own refusal leaves the page failed; infrastructure (retried), spend and policy stops go on as themselves.
      const refused = error instanceof OcrDeterministicFailure || error instanceof OcrBoundaryFailure ||
        (error instanceof OcrRefusedError && error.reason !== "spend-paused" && error.reason !== "spend-blocked");
      if (signal?.aborted || !refused) throw error;
      console.error(`[vision-ocr-fallback] document=${document.id} pages=${pages.join(",")} failed reason=${formatLogError(error)}`);
    }
    console.warn(`[vision-ocr-fallback] document=${document.id} pages=${pages.join(",")} read=${read.size}/${pages.length} mode=${mode} ` +
      `ms=${Date.now() - started}`);
    return read;
  }

  private async extractVisionPagesFromCache(
    state: WorkflowState,
    document: import("../models.js").Document,
    vision: VisionConfig,
    selectedPageNumbers: number[],
    signal?: AbortSignal,
    storageKey?: string,
    usageSink?: (event: UsageEvent | null, pageNumber: number) => void,
    bypassCache = false,
    pageOptions: { routed?: boolean; evidence?: ReturnType<VisionExtractStage["captionEvidence"]>; finalAttempt?: boolean; hints?: LegacyPageHints; skips?: Map<number, VisionPageSkip>; deferredRescans?: Set<number>; pageReader?: boolean } = {},
  ): Promise<VisionPageOutput[]> {
    const hints = pageOptions.hints ?? NO_HINTS;
    const skip = (pageNumber: number, outcome: VisionPageSkip["outcome"], error?: unknown): VisionPageSkip => {
      const entry: VisionPageSkip = { pageNumber, outcome, fallbackText: hints.fallbackTextPages.has(pageNumber), ...refusalCause(error) };
      pageOptions.skips?.set(pageNumber, entry);
      return entry;
    };
    const variant = !pageOptions.routed && vision.prompt === "image-label" && additiveCaption(state);
    const requestedPages = [...new Set(selectedPageNumbers)].sort((a, b) => a - b);
    if (requestedPages.length === 0) {
      return [];
    }

    const isCached = (page: number) => !bypassCache && state.distributedVisionPages.has(`${document.id}:${page}`);
    const cached = requestedPages.filter(isCached);
    const missing = requestedPages.filter((page) => !isCached(page));
    const completed = cached.flatMap((page) => {
      const result = state.distributedVisionPages.get(`${document.id}:${page}`);
      if (isVisionPageSkip(result)) {
        pageOptions.skips?.set(page, { ...result, pageNumber: page });
        return [];
      }
      const output = result as VisionPageOutput | null;
      return output ? [output] : [];
    });
    if (!missing.length) return completed.sort((a, b) => a.pageNumber - b.pageNumber);
    // The run's vision guard already stopped: no render, no call.
    const stopped = visionGuardFor(state).stop;
    if (stopped) {
      for (const page of missing) skip(page, stopped.reason);
      return completed.sort((a, b) => a.pageNumber - b.pageNumber);
    }
    // Capped runs admit one page at a time, including raster work. The ledger
    // records the completed page's charge before the next admission. A single
    // admitted page can cross the cap; the rest of a long scan cannot follow it.
    // run() also serializes documents, and planPageTasks disables page fanout.
    if (isSequentialCappedVision(state)) {
      if (isCostCapExceeded(state)) return completed.sort((a, b) => a.pageNumber - b.pageNumber);
      if (missing.length > 1) {
        const evidence = variant && variant !== "additive" && sniffedPdf(document) ? this.captionEvidence(state, document) : undefined;
        for (const pageNumber of missing) {
          if (isCostCapExceeded(state)) break;
          try {
            // Capped runs read one page per admission on the hosted route: a reader job of many pages could pass the cap by
            // its whole batch, and a one-page job pays the reader's per-job reservation for every page.
            completed.push(...await this.extractVisionPagesFromCache(
              state, document, vision, [pageNumber], signal, storageKey, usageSink, bypassCache, { ...pageOptions, pageReader: false, evidence },
            ));
          } catch (error) {
            // Infrastructure, cancellation and quarantine errors retain their
            // identity so checkpoint retry/isolation handling remains intact.
            if (!(error instanceof DocumentStageError)) throw error;
            // The inner single-page attempt cannot see earlier successes. Keep
            // those results in the partial manifest when a later page fails.
            if (storageKey) await this.storage.putJson(storageKey, {
              documentId: document.id, partial: completed.length > 0,
              reason: toError(error).message, processedPages: completed.length,
              pagesDetail: completed,
            });
            throw new DocumentStageError(toError(error).message, {
              artifactUri: storageKey ? this.storage.uri(storageKey) : undefined,
              stats: { partial: completed.length > 0, processedPages: completed.length, error: toError(error).message },
            });
          }
        }
        return completed.sort((a, b) => a.pageNumber - b.pageNumber);
      }
    }
    // Scans beside native text go to the OCR engine in its VM (as scanned pages do in extract-markdown), not to the host
    // raster and a hosted vision model. Escalation follows the OCR boundary's own rules.
    const engineMode = resolveOcrMode();
    const engineReads = engineMode === "vm" || (engineMode === "local" && ladderForbidsVision(state.run.pipeline));
    const vmOcr = engineReads && document.mimeType === "application/pdf" ? missing.filter((page) => hints.vmOcrPages?.has(page)) : [];
    if (vmOcr.length > 0) {
      completed.push(...await this.readPagesWithVmOcr(state, document, vmOcr, skip, signal, false, hints.scannedOcrPages, hints.readerOnlyOcrPages, pageOptions.deferredRescans));
      const rest = missing.filter((page) => !vmOcr.includes(page));
      if (rest.length === 0) return completed.sort((a, b) => a.pageNumber - b.pageNumber);
      missing.splice(0, missing.length, ...rest);
    } else if (hints.readerOnlyOcrPages?.size) {
      // Reader-only OCR rescans must never fall through to hosted Vision when VM OCR is unavailable.
      const dropped = missing.filter((page) => hints.readerOnlyOcrPages!.has(page));
      for (const page of dropped) skip(page, "failed");
      if (dropped.length) {
        const rest = missing.filter((page) => !hints.readerOnlyOcrPages!.has(page));
        if (rest.length === 0) return completed.sort((a, b) => a.pageNumber - b.pageNumber);
        missing.splice(0, missing.length, ...rest);
      }
    }
    // Math encoding reads go to the math page reader first (math-page-reader.ts); the pages it does not return continue to
    // the hosted route below under their encoding-read budget, unchanged.
    const mathReader = pageOptions.pageReader && !bypassCache ? mathPageReaderFor(state, vision) : null;
    if (mathReader) {
      const candidates = this.mathReaderCandidates(state, document, vision, missing, hints);
      if (candidates.length > 0) {
        // Admitted first against the document's durable encoding-read budget, the one its hosted reads draw on.
        const gates = new Map<number, VisionCallGate>();
        // Pages the reader returned, recorded as each is kept (onRead): a later batch's render or download error leaves
        // `read` unset, and these pages must still keep their admissions.
        const readerKept = new Set<number>();
        let read: { outputs: VisionPageOutput[]; handled: Set<number> } | undefined;
        try {
          const mathPages = await this.admitMathReaderPages(state, document, candidates, gates);
          const hostedOptions = { ...pageOptions, pageReader: false };
          read = mathPages.length === 0 ? { outputs: [], handled: new Set() } : await this.readPagesWithPageReader(state, document, mathReader, mathPages, signal,
            // A page read hosted while the reader warms gives the reader's admission back first: its hosted read admits it.
            async (chunk, chunkSignal) => {
              await handBackMathReaderAdmissions(gates, chunk);
              return await this.extractVisionPagesFromCache(state, document, vision, chunk, chunkSignal, undefined, usageSink, bypassCache, hostedOptions);
            },
            { ...MATH_READER_USE, requireReady: mathPageReaderWarmOnly() }, readerKept);
        } finally {
          // Only a page whose reader output this call kept stays admitted (it counts toward the document's distinct-page
          // cap); every other admission goes back before the page takes the hosted route, so the reader never holds one of
          // the page's hosted requests, in this call or across activity retries. Kept even when a later batch threw.
          await handBackMathReaderAdmissions(gates, [...gates.keys()].filter((page) => !readerKept.has(page)));
          for (const gate of gates.values()) await gate.finish();
        }
        completed.push(...read.outputs);
        const rest = missing.filter((page) => !read.handled.has(page));
        if (rest.length === 0) return completed.sort((a, b) => a.pageNumber - b.pageNumber);
        missing.splice(0, missing.length, ...rest);
      }
    }
    // Plain page transcription goes to the vision page reader first (vision-page-reader.ts); the pages it does not return
    // continue to the hosted route below, unchanged.
    const pageReader = pageOptions.pageReader && !bypassCache ? visionPageReaderFor(state, vision) : null;
    if (pageReader) {
      const readerPages = this.pageReaderCandidates(state, document, vision, missing, hints);
      if (readerPages.length > 0) {
        // While a warm-started reader boots, its pages are read here on the hosted route, a few at a time (warm start).
        // The chunk's own call writes no partial manifest (it would hold only that chunk); this call's caller does.
        const read = await this.readPagesWithPageReader(state, document, pageReader, readerPages, signal, (chunk, chunkSignal) => this.extractVisionPagesFromCache(
          state, document, vision, chunk, chunkSignal, undefined, usageSink, bypassCache, { ...pageOptions, pageReader: false },
        ));
        completed.push(...read.outputs);
        const done = read.handled;
        const rest = missing.filter((page) => !done.has(page));
        if (rest.length === 0) return completed.sort((a, b) => a.pageNumber - b.pageNumber);
        missing.splice(0, missing.length, ...rest);
      }
    }
    // A vision model trained on a set page size gets PDF pages rendered no larger (the renderer lowers each page's DPI
    // from its point size). A large raster upload is fitted to the model's edge (or the default raster edge) in the image
    // downscale provider's VM: the worker never decodes it (lib/raster-fit.ts).
    const rasterUpload = !sniffedPdf(document);
    const maxLongEdgePx = rasterUpload ? rasterUploadLongEdge(visionRenderLongEdge(vision)) : visionRenderLongEdge(vision);
    // Dense fine print and small-format scans are rendered larger so the reader can resolve their text (lib/legible-render.ts).
    // Only page transcription: a caption read sizes its own image, and an ink-checked page keeps the render its blank check
    // was calibrated on.
    const targetLongEdgeByPage = rasterUpload || variant ? undefined
      : await this.legibleRenderTargetsFor(state, document, missing.filter((page) => !hints.inkCheckPages.has(page)), maxLongEdgePx);
    // A run whose vision requests are already refused (cached state: the run's sticky stop) buys no eager
    // fit: the upload is stored as it is, and the send refuses it before any fit (tools/vision-runtime.ts).
    const fitAllowed = rasterUpload && !visionGuardFor(state).knownDenial();
    const optimized = variant === "optimized";
    let execution = this.captionRuns.get(state);
    if (optimized && !execution) {
      execution = createCaptionExecution({ orgId: state.run.orgId, concurrency: isSequentialCappedVision(state) ? 1 : 2, signal });
      this.captionRuns.set(state, execution);
    }
    const renderStarted = performance.now();
    let rasterPages: RasterPageArtifact[];
    try {
      rasterPages = await this.rasters.renderSelectedPages({
        document,
        runId: state.run.id,
        pageNumbers: missing,
        ...(maxLongEdgePx !== undefined ? { maxLongEdgePx } : {}),
        ...(targetLongEdgeByPage ? { targetLongEdgeByPage } : {}),
        ...(fitAllowed ? { rasterFit: { recordUsage: (event: UsageEvent) => state.usageLedger.enqueue({
          ...event, metadata: { ...event.metadata, documentId: document.id, stage: this.name, operation: "image-downscale", pageNumber: 1 } }) } } : {}),
        signal,
      });
    } catch (error) {
      // The VM refused the upload (malformed, too many pixels, a decompression bomb), or no downscale provider is registered
      // where only VMs parse: the page degrades to the OCR engine below, logged (the missing provider as an alert). Other
      // infrastructure (a VM deadline, capacity) stays an error and is retried: never a host decode.
      const unavailable = error instanceof RasterFitUnavailableError;
      if (!rasterUpload || signal?.aborted || !(unavailable || isRasterFitRefusal(error))) throw error;
      if (unavailable) {
        console.error(`[raster-fit] ALERT document=${document.id} refused reason=no-provider: no image downscale provider; reading with OCR`, formatLogError(error));
      } else {
        console.warn(`[raster-fit] document=${document.id} refused reason=${(error as { reason?: string }).reason ?? "refused"}: ` +
          `${formatLogError(error)}; reading with OCR`);
      }
      for (const page of missing) skip(page, "failed");
      rasterPages = [];
    }
    for (const page of rasterPages) {
      // Additive captions keep the Markdown and its published preview. A model input
      // can have a different format or resolution, so only fill an empty page slot.
      const slot = `page-${page.pageNumber}` as const;
      if (variant && state.artifactLedger.readDocument(document.id, slot)) continue;
      state.artifactLedger.recordDocument(document.id, slot, page.artifactUri);
    }
    const renderBatchMs = Math.round(performance.now() - renderStarted);
    const evidence = variant && variant !== "additive" && !rasterUpload && rasterPages.length
      ? await (pageOptions.evidence ?? this.captionEvidence(state, document)) : null;
    const processPage = async (page: RasterPageArtifact) => {
      const prepareStarted = performance.now();
      const imagePath = await this.storage.downloadToTempFile(
        page.artifactKey,
        trustedTempDownloadPattern("docslurp-vision-raster-", document),
      );
      let readingPage = false;
      try {
        // The render as vision would receive it: a cached render carries no dimensions, so read
        // them (and its size) from the file itself.
        const facts = page.mimeType === "image/png" ? await readPngFileFacts(imagePath).catch(() => null) : null;
        const image = {
          sizeBytes: facts?.sizeBytes ?? page.sizeBytes,
          // A fitted upload's size is the downscale provider's validated record (the JPEG itself is never parsed here).
          widthPx: facts?.widthPx ?? page.widthPx ?? null,
          heightPx: facts?.heightPx ?? page.heightPx ?? null,
          mimeType: page.mimeType,
        };
        // Nominated only by byte counts (drawn content): a blank render has nothing to read, and
        // one that cannot be confirmed to hold ink is not sent either.
        if (hints.inkCheckPages.has(page.pageNumber)) {
          const verdict = inkCheckVerdict(image);
          if (verdict !== "ink") {
            const outcome = verdict === "blank" ? "blank-render" : "unverified-render";
            console.log(`[vision-extract] document=${document.id} page=${page.pageNumber} skipped=${outcome} bytes=${image.sizeBytes} ` +
              `width=${image.widthPx ?? "unknown"} height=${image.heightPx ?? "unknown"}`);
            return { output: null, error: null, skip: skip(page.pageNumber, outcome) };
          }
        }
        await emitDocumentPageProgress(
          state,
          document,
          this.name,
          page.pageNumber,
          rasterPages.length,
          "processing",
        );
        const pageImage = { imagePath, mimeType: page.mimeType, pageNumber: page.pageNumber, artifactUri: page.artifactUri,
          widthPx: image.widthPx, heightPx: image.heightPx };
        const [purpose, limits] = budgetedReadPurpose(hints, page.pageNumber, maxInt(1, document.pageCount));
        let output: VisionPageOutput;
        if (variant) {
          const original = { path: imagePath, mimeType: page.mimeType, customerOriginal: page.customerOriginal || rasterUpload,
            release: async () => {} };
          const prepared = variant === "additive"
            ? { image: original, kinds: ["unknown"] as const, cropped: false, resized: false, skip: false }
            : await prepareCaptionImage(original, {
              facts: evidence?.facts?.pages.get(page.pageNumber), layout: evidence?.layout?.get(page.pageNumber),
              widthPx: image.widthPx, heightPx: image.heightPx, maxLongEdge: maxLongEdgePx, signal,
            });
          try {
            if (prepared.skip) return { output: null, error: null, skip: skip(page.pageNumber, "caption-decoration") };
            const { path, mimeType } = prepared.image;
            const input = { ...pageImage, imagePath: path, mimeType };
            const routes = optimized ? captionVisionRoutes(vision, state.run.pipeline.privacyMode) : { primary: vision, escalation: null };
            const readStarted = performance.now();
            let escalated = false;
            const read = async () => {
              const call = (model: VisionConfig) => this.callVisionOnImage(state, document, model, input, signal, usageSink,
                purpose, limits, undefined, { caption: true, optimizeCaption: optimized });
              const primary = await call(routes.primary);
              if (!routes.escalation || (primary.text.trim() && primary.finishReason !== "length") ||
                  isCostCapExceeded(state) || !(await allowHostedCall(state, visionCall(resolveVisionRoute(routes.escalation)), [document.id]))) return primary;
              signal?.throwIfAborted();
              escalated = true;
              const retry = await call(routes.escalation);
              return { ...retry, latencyMs: primary.latencyMs + retry.latencyMs, costCents: primary.costCents + retry.costCents,
                inputTokens: primary.inputTokens + retry.inputTokens, outputTokens: primary.outputTokens + retry.outputTokens };
            };
            // The cache carries no locator, usage, page number or timing across reads.
            const result = optimized && execution
              ? await execution.caption({ imagePath: path, mimeType,
                policyIdentity: JSON.stringify([state.run.id, routes, state.run.pipeline.privacyMode, state.run.pipeline.visionModelFromProfile, purpose]) },
                read, (value) => value.finishReason !== "length" && !value.modelSwap && !escalated)
              : { hit: false as const, output: await read() };
            if (result.hit) {
              const { hit: _, describedTokens, ...provenance } = result;
              // The same per-page unit as a retained live answer, with no new
              // provider receipt, token consumption or attempt ticket.
              state.usageLedger.chargeRichPage({ documentId: document.id, pageNumber: page.pageNumber,
                model: provenance.model, readBy: "page-analysis", outputTokens: describedTokens });
              output = { ...provenance, pageNumber: page.pageNumber, prompt: vision.prompt, baseUrl: null,
                latencyMs: 0, inputTokens: 0, outputTokens: 0, usageSource: "caption-cache", fallbackUsed: false, fallbackReason: null, costCents: 0 };
            } else {
              if (!result.output?.text.trim() || result.output.finishReason === "length") {
                return { output: null, error: null, skip: skip(page.pageNumber, "rejected") };
              }
              output = result.output;
            }
            output.caption = { kinds: prepared.kinds, cropped: prepared.cropped, resized: prepared.resized, cacheHit: result.hit, escalated,
              prepareMs: Math.round(readStarted - prepareStarted), renderBatchMs, renderBatchPages: rasterPages.length,
              renderCacheHit: page.cacheHit, readMs: Math.round(performance.now() - readStarted) };
          } finally {
            if (prepared.image !== original) await prepared.image.release();
          }
        } else {
          const tableRead = tableReaderOf(hints, page.pageNumber) ? tablePageRead(vision, state.run.pipeline.outputSchema) : null;
          const cascade = !tableRead && purpose === "page" ? cascadeReasonFor(hints, page.pageNumber) : null;
          const escalation = cascade && readTableEscalation() !== "off" ? tablePageRead(vision, state.run.pipeline.outputSchema) : null;
          let selected = scanVisionModel(vision, state.run.pipeline,
            sniffedPdf(document) && purpose === "page" && !tableRead && cascade !== "neighbour" &&
            !hints.tablePages?.has(page.pageNumber) && hints.fullPageScanPages?.has(page.pageNumber) === true);
          if (selected !== vision && !(await allowHostedCall(state, visionCall(resolveVisionRoute(selected)), [document.id]))) {
            selected = vision;
          }
          const reader = pageReadChoice(hints, page.pageNumber, { automaticScan: selected !== vision, tableRead: tableRead !== null });
          readingPage = true;
          output = tableRead
            ? await this.readTablePage(state, document, vision, tableRead, pageImage, signal, usageSink, purpose, limits)
            : escalation
              ? await this.readCascadePage(state, document, selected, escalation, cascade!, pageImage, signal, usageSink, limits,
                tableEscalationPageCap(hints.visionPages ?? maxInt(1, document.pageCount)), reader)
              : await this.callVisionOnImage(state, document, selected, pageImage, signal, usageSink, purpose, limits, undefined, reader);
        }
        readingPage = false;
        const result = { inputTokens: output.inputTokens, outputTokens: output.outputTokens, latencyMs: output.latencyMs };
        await emitDocumentPageProgress(
          state,
          document,
          this.name,
          page.pageNumber,
          rasterPages.length,
          "completed",
          {
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            latencyMs: result.latencyMs,
          },
        );
        return { output, error: null, skip: null };
      } catch (error) {
        // Refused by the guard: no further request was sent (earlier ones were recorded by callVisionOnImage).
        const stop = findVisionGuardStop(error);
        if (stop) {
          return { output: null, error: null, skip: skip(page.pageNumber, stop.reason) };
        }
        if (isVisionModelRefusal(error)) {
          return { output: null, error: null, skip: skip(page.pageNumber, "model-refused", error) };
        }
        // A failed provider call was recorded by callVisionOnImage; anything else (download,
        // progress) is recorded here as a zero-cost attempt.
        if (!(error instanceof Object && recordedVisionErrors.has(error))) {
          this.recordFailedVisionAttempt(state, document, vision, page, toError(error).message, error);
        }
        if (variant && !signal?.aborted && findProviderRetryableError(error)) {
          return { output: null, error: null, skip: skip(page.pageNumber, "failed") };
        }
        const recovered = readingPage && await this.recoverFailedScan(state, document, vision, hints, page, imagePath, error, pageOptions.finalAttempt === true, skip, signal);
        if (recovered) return { output: recovered, error: null, skip: null };
        if (!shouldFailOpenVisionError(error)) return { output: null, error, skip: null };
        // Fail open: the page keeps its native or OCR text, never the rejected model text.
        return { output: null, error, skip: skip(page.pageNumber, findVisionOutputRejected(error) ? "rejected" : "failed", error) };
      } finally {
        await cleanupTempFile(imagePath);
      }
    };
    const attempts = optimized && execution
      ? await execution.map(rasterPages, processPage)
      : await mapWithConcurrency(rasterPages, 2, processPage);

    const outputs = attempts
      .map((attempt) => attempt.output)
      .filter((output): output is VisionPageOutput => output !== null)
      .concat(completed)
      .sort((left, right) => left.pageNumber - right.pageNumber);
    const fatal = attempts.find(
      (attempt) => attempt.error && !shouldFailOpenVisionError(attempt.error),
    );
    const alreadyTranscribed = variant && Number(state.documentStages.get(document.id)?.get("extract-markdown")?.stats?.ocrReadPages) > 0;
    if (rasterUpload && !fatal && !alreadyTranscribed) {
      // An uploaded image never completes silently empty: a read every vision route failed, refused or answered with nothing
      // degrades to the OCR engine (vision degrades gradually: other hosts and the fallback model were tried first).
      const degraded = missing.filter((page) => {
        const output = outputs.find((candidate) => candidate.pageNumber === page);
        if (output) return !output.text.trim();
        const outcome = pageOptions.skips?.get(page)?.outcome;
        return outcome === "failed" || outcome === "rejected";
      });
      if (degraded.length > 0) {
        const ocr = await this.readRasterWithOcrFallback(state, document, degraded, signal);
        for (const page of degraded) {
          const read = ocr.get(page);
          const index = outputs.findIndex((candidate) => candidate.pageNumber === page);
          if (!read) {
            // Nothing readable: the page is a failed read (the ingest report says so), never an empty success.
            if (index >= 0) outputs.splice(index, 1);
            if (!pageOptions.skips?.has(page)) skip(page, "rejected");
            continue;
          }
          const degradedFrom = pageOptions.skips?.get(page)?.outcome ?? "rejected";
          pageOptions.skips?.delete(page);
          if (index >= 0) outputs.splice(index, 1);
          outputs.push({ ...read, degradedFrom });
        }
        outputs.sort((left, right) => left.pageNumber - right.pageNumber);
      }
    }
    if (!fatal?.error) {
      return outputs;
    }

    const message = toError(fatal.error).message;
    if (storageKey) {
      await this.storage.putJson(storageKey, {
        documentId: document.id,
        partial: outputs.length > 0,
        reason: `vision extraction failed: ${message}`,
        processedPages: outputs.length,
        pagesDetail: outputs,
      });
    }
    throw new DocumentStageError(`vision extraction failed: ${message}`, {
      artifactUri: storageKey ? this.storage.uri(storageKey) : undefined,
      stats: {
        partial: outputs.length > 0,
        processedPages: outputs.length,
        error: message,
      },
    });
  }

  /**
   * The pages of `pages` the vision page reader may read for this run and document (vision-page-reader.ts): a PDF with page
   * triage, pages not routed as figures or charts, not drawn-content (ink-checked), not table rescue and not an encoding
   * read (both keep their durable budget on the hosted route). Empty when the run's reads stay hosted.
   */
  private pageReaderCandidates(state: WorkflowState, document: import("../models.js").Document, vision: VisionConfig, pages: readonly number[], hints: LegacyPageHints): number[] {
    if (document.mimeType !== "application/pdf" || !hints.triaged || !visionPageReaderFor(state, vision)) return [];
    // Table pages go to the table page reader when it is on (lib/table-page-reader.ts).
    const tables = tablePageRead(vision, state.run.pipeline.outputSchema) ? hints.tablePages : undefined;
    return pages.filter((page) => !hints.inkCheckPages.has(page) && !hints.tableRescuePages?.has(page) && !hints.encodingReadPages?.has(page) &&
      !hints.figurePages?.has(page) && !tables?.has(page));
  }

  private async readRasterMath(
    state: WorkflowState, document: import("../models.js").Document, pages: number[],
    skips: Map<number, VisionPageSkip>, signal?: AbortSignal,
  ): Promise<VisionPageOutput[]> {
    // A reader can become unavailable between selection and dispatch. Every selected page has an outcome.
    for (const pageNumber of pages) skips.set(pageNumber, { pageNumber, outcome: "failed", fallbackText: true });
    // Dispatch, admission, acceptance and the formulas kept are logged apart, whatever way the read ends.
    const counts = { admitted: 0, accepted: 0, rejected: 0, formulas: 0, costCapped: 0, stop: "" };
    const report = () => {
      const failed = Math.max(0, counts.admitted - counts.accepted - counts.rejected);
      recordPageEscalation("ocr-raster-math", "accepted", counts.accepted);
      recordPageEscalation("ocr-raster-math", "rejected", counts.rejected);
      recordPageEscalation("ocr-raster-math", "failed", failed);
      recordPageEscalation("ocr-raster-math", "cost-cap", counts.costCapped);
      recordPageEscalation("ocr-raster-math", "not-admitted", pages.length - counts.admitted - counts.costCapped);
      console.log(`[auto-math] read run=${state.run.id} document=${document.id} dispatched=${pages.length} admitted=${counts.admitted} ` +
        `accepted=${counts.accepted} rejected=${counts.rejected} failed=${failed} costCapped=${counts.costCapped} formulas=${counts.formulas}` +
        (counts.stop ? ` stop=${counts.stop}` : ""));
    };
    const provider = rasterMathReader(state);
    if (!provider || document.mimeType !== "application/pdf") { counts.stop = "no-reader"; report(); return []; }
    const native = await this.canonicalPageTexts(state, document);
    if (!native) { counts.stop = "no-page-text"; report(); return []; }
    const gates = new Map<number, VisionCallGate>();
    try {
      // A cost-capped run admits only the pages its remaining spend pays for, so a page the reader's cost cap clamp would
      // not send takes none of the document's durable distinct-page allowance and is counted apart from a failed read.
      const candidates = pages.filter(n => native.get(n)?.trim());
      const funded = pageReaderCostCapPagesRemaining(state, OCR_PAGE_READER_METRIC);
      if (candidates.length > funded) {
        counts.costCapped = candidates.length - funded;
        candidates.length = funded;
      }
      if (!candidates.length && counts.costCapped) { counts.stop = "cost-cap"; return []; }
      const admitted = await this.admitMathReaderPages(state, document, candidates, gates);
      counts.admitted = admitted.length;
      if (!admitted.length) { counts.stop = "not-admitted"; return []; }
      const formulas = new Map<number, { text: string; agreement: number; hasTable: boolean }>();
      const read = await this.readPagesWithPageReader(state, document, provider, admitted, signal, undefined, {
        metric: OCR_PAGE_READER_METRIC, logTag: "[ocr] raster-math", route: "math", requireReady: !queuedMathReader(),
        acceptsText: (text, page) => {
          const math = recoveredFormulas(native.get(page.pageNumber), text);
          if (math) formulas.set(page.pageNumber, math);
          else {
            counts.rejected += 1;
            skips.set(page.pageNumber, { pageNumber: page.pageNumber, outcome: "rejected", fallbackText: true });
          }
          return Boolean(math);
        },
      });
      for (const output of read.outputs) skips.delete(output.pageNumber);
      return read.outputs.map((output) => {
        const math = formulas.get(output.pageNumber)!;
        counts.accepted += 1;
        counts.formulas += latexMathSpans(math.text);
        return { ...output, rasterMathAgreement: math.agreement, text: math.text };
      });
    } finally {
      report();
      // No hosted retry. Even a discarded transcription counts toward the durable distinct-page limit.
      for (const gate of gates.values()) await gate.finish();
    }
  }

  /**
   * Admit the math reader's `pages` against the document's durable `encoding-read` distinct-page budget (the vision
   * attempt ledger, encodingReadPageCap), before any is rendered or sent: the budget their hosted reads draw on, so reads by
   * either route together never pass the document's cap, across activity retries, worker restarts and re-routed facts
   * that nominate other pages. Each admission is atomic in the ledger. A page the run already admitted under that budget
   * is not a new page (a retry reads it again); a page past the cap is not sent, and its hosted read meets the same
   * refusal. Each admission is one request at a nominal weight: the reader's spend is bounded by the organization's daily
   * reader cost cap, not the uncharged hosted request budget. The caller hands the admission of every page the reader does
   * not return back (handBackMathReaderAdmissions) before that page goes hosted, so only pages the reader read keep one:
   * the reader never takes a request of a page's hosted bound, and an activity retry finds it whole. Admitted pages' gates
   * are put in `gates` for the caller to settle. Returns the admitted pages in order.
   */
  private async admitMathReaderPages(state: WorkflowState, document: import("../models.js").Document, pages: readonly number[], gates: Map<number, VisionCallGate>): Promise<number[]> {
    const guard = visionGuardFor(state);
    const documentPageLimit = encodingReadPageCap(maxInt(1, document.pageCount));
    const admitted: number[] = [];
    for (const pageNumber of pages) {
      const gate = guard.call({ documentId: document.id, pageNumber, purpose: "encoding-read", documentPageLimit });
      try {
        await gate.admit({ weightCents: MATH_READER_ADMISSION_WEIGHT_CENTS });
      } catch (error) {
        await gate.finish();
        const stop = findVisionGuardStop(error);
        if (!stop) throw error;
        // The guard logged the refusal; the page keeps the hosted route, where the same budget decides.
        if (stop.sticky) break;
        continue;
      }
      gates.set(pageNumber, gate);
      admitted.push(pageNumber);
    }
    if (admitted.length < pages.length) {
      console.log(`${MATH_READER_USE.logTag} encoding-read budget document=${document.id} admitted=${admitted.length}/${pages.length} cap=${documentPageLimit}`);
    }
    return admitted;
  }

  /**
   * The pages of `pages` the math page reader may read for this run and document (math-page-reader.ts): math encoding reads
   * of a PDF with page triage, not drawn-content (ink-checked), figure or table-reader pages, at most the document's
   * encoding-read cap (encodingReadPageCap, the same bound classify-route put on them). Empty when the reader is off.
   */
  private mathReaderCandidates(state: WorkflowState, document: import("../models.js").Document, vision: VisionConfig, pages: readonly number[], hints: LegacyPageHints): number[] {
    if (document.mimeType !== "application/pdf" || !hints.triaged || !hints.mathReadPages?.size || !mathPageReaderFor(state, vision)) return [];
    const tables = tablePageRead(vision, state.run.pipeline.outputSchema) ? hints.tablePages : undefined;
    return pages.filter((page) => hints.mathReadPages!.has(page) && !hints.inkCheckPages.has(page) && !hints.figurePages?.has(page) && !tables?.has(page))
      .slice(0, encodingReadPageCap(maxInt(1, document.pageCount)));
  }

  /**
   * The reader candidates planPageTasks holds back from fan-out for run() to read in batches: the math reader's pages,
   * then the vision reader's, each at most the document's remaining reader page budget, and none when the organization's
   * daily reader cap has no headroom (or the ledger cannot say). Every other page fans out to the hosted route as without
   * the readers.
   */
  private async plannedReaderPages(state: WorkflowState, document: import("../models.js").Document, vision: VisionConfig, pages: readonly number[], hints: LegacyPageHints): Promise<number[]> {
    const math = this.mathReaderCandidates(state, document, vision, pages, hints);
    const mathHeld = await this.heldReaderPages(state, document, mathPageReaderFor(state, vision), math, MATH_READER_USE.logTag, 0, mathPageReaderWarmOnly());
    const taken = new Set(mathHeld);
    const visionPages = this.pageReaderCandidates(state, document, vision, pages.filter((page) => !taken.has(page)), hints);
    const visionHeld = await this.heldReaderPages(state, document, visionPageReaderFor(state, vision), visionPages, VISION_READER_USE.logTag, mathHeld.length);
    return [...mathHeld, ...visionHeld];
  }

  /**
   * Which of one reader's `candidates` planning holds back (plannedReaderPages), after `alreadyHeld` pages of the budget.
   * A ready-only route (`requireReady`, DOCSLURP_MATH_PAGE_READER=warm) holds pages back only while its reader reports
   * ready for the run: a cold reader never delays pages its jobs could not take.
   */
  private async heldReaderPages(state: WorkflowState, document: import("../models.js").Document, provider: PageImageReaderProvider | null,
    candidates: readonly number[], logTag: string, alreadyHeld = 0, requireReady = false): Promise<number[]> {
    if (!provider || !candidates.length || !state.run.orgId) return [];
    // Non-launching: the reader's warm status, else its isReady probe (unknown readiness holds nothing back).
    if (requireReady && pageReaderReadyNow(provider, { orgId: state.run.orgId, runId: state.run.id }, logTag) !== true) return [];
    let maxPages: number;
    let capCents: number;
    try {
      maxPages = ocrPageReaderMaxPages();
      capCents = ocrPageReaderOrgDailyMaxCostCents();
    } catch {
      return [];
    }
    if (!(await pageReaderOrgHasHeadroom(state, state.run.orgId, capCents))) return [];
    const held = candidates.slice(0, Math.max(0, pageReaderPagesRemaining(state.usageLedger, document.id, maxPages) - alreadyHeld));
    // Ready-only (checked above): its jobs never launch a reader, so no warm threshold applies.
    if (requireReady) return held;
    // Keep small documents on normal hosted fan-out unless a queue-aware reader already has room.
    const warm = pageReaderWarmPolicy(provider);
    if (warm && held.length < warm.minPages) {
      // A small document can use spare capacity now. The execution worker checks again
      // and never launches on the strength of this planning observation.
      if (!provider.warm?.shouldStart || pageReaderWarmState(provider, { orgId: state.run.orgId, runId: state.run.id }, logTag) !== "ready") return [];
    }
    return held;
  }

  /**
   * Read plain-transcription PDF pages with the vision page reader (vision-page-reader.ts), in jobs of the provider's page
   * cap, two in flight: each batch rendered at the reader's long edge, downloaded to temp files and sent under the run's
   * tenant scope by readPageImagesWithProvider (budget, caps, validation, usage, Rich page charge). Returns the pages it
   * read; every other page is the caller's, for the hosted route. Nothing is rendered past the document's remaining reader
   * budget, and no batch starts once a budget, cap or ledger stopped one. A reader failure never fails the document; render
   * and download errors propagate as they would on the hosted route (which renders the same pages).
   */
  private async readPagesWithPageReader(
    state: WorkflowState,
    document: import("../models.js").Document,
    provider: PageImageReaderProvider,
    pages: number[],
    signal?: AbortSignal,
    readHosted?: (pages: number[], signal: AbortSignal) => Promise<VisionPageOutput[]>,
    use: ReaderRouteUse = VISION_READER_USE,
    // The caller's record of pages the reader returned, filled as each is kept, so it survives a later batch's error.
    readerKept?: Set<number>,
  ): Promise<{ outputs: VisionPageOutput[]; handled: Set<number> }> {
    const outputs: VisionPageOutput[] = [];
    // Pages this call settled: read by the reader, or read on the hosted route while a warm-started reader booted.
    const handled = new Set<number>();
    // Rendered within the reader's caps clamped to the global model image caps (ocr/page-reader.ts pageReaderImageBounds).
    const { maxLongEdgePx, maxBytes } = pageReaderImageBounds(provider);
    let maxPages: number;
    let orgDailyMaxCostCents: number;
    try {
      maxPages = ocrPageReaderMaxPages();
      orgDailyMaxCostCents = ocrPageReaderOrgDailyMaxCostCents();
    } catch (error) {
      console.error(`${use.logTag} configuration invalid document=${document.id}; pages go hosted: ${formatLogError(error)}`);
      return { outputs, handled };
    }
    // Never render pages the per-document budget cannot send.
    const sendable = pages.slice(0, pageReaderPagesRemaining(state.usageLedger, document.id, maxPages));
    // Warm start (page-reader-warm.ts): jobs go to the reader only once it is ready for this run; never waited on.
    const warm = pageReaderWarmPolicy(provider);
    const scope = state.run.orgId ? { orgId: state.run.orgId, runId: state.run.id } : null;
    if (use.requireReady && scope && sendable.length) {
      // A ready-only route (DOCSLURP_MATH_PAGE_READER=warm) never counts demand toward a start, nor starts a reader: it
      // asks whether one is serving now, without launching (warm status, else the isReady probe), and its jobs stay
      // `requireReady`. Unknown readiness (neither) sends the ready-only job, which a cold reader refuses.
      if (pageReaderReadyNow(provider, scope, use.logTag) === false) {
        if (warm) {
          recordPageReaderWarmRouting(provider, scope, "hostedUnavailable", sendable.length);
          logPageReaderWarmSummary(provider, scope, use.route, document.id, use.logTag);
        }
        return { outputs, handled };
      }
    } else if (warm && scope && sendable.length) {
      const gate = await pageReaderWarmGate(provider, { state, logTag: use.logTag, minPages: warm.minPages, orgDailyMaxCostCents, rechecksReady: !!readHosted }, sendable.length);
      if (gate === "below-threshold" || gate === "unavailable") {
        recordPageReaderWarmRouting(provider, scope, gate === "below-threshold" ? "hostedBelowThreshold" : "hostedUnavailable", sendable.length);
        logPageReaderWarmSummary(provider, scope, use.route, document.id, use.logTag);
        return { outputs, handled };
      }
    }
    const queue = [...sendable];
    let stopped: string | null = null;
    // Two batches in flight. The first error (a render or download failure) stops the other worker and aborts its job, and
    // is rethrown only once both workers have finished: no batch keeps reading after the stage failed.
    const local = new AbortController();
    const batchSignal = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
    let failure: { error: unknown } | null = null;
    let readerJobs = 0;
    let readersInFlight = 0;
    let drainStart = 0;
    let drainEnd = 0;
    let drained = 0;
    const work = async () => {
      while (queue.length && !failure && !stopped) {
        try {
          const state_ = warm && scope ? pageReaderWarmState(provider, scope, use.logTag) : "ready";
          if (state_ === "ready") {
            // At most two reader jobs in flight per document; a lane past that retires (the others carry the queue).
            if (readersInFlight >= 2) return;
            const batch = queue.splice(0, provider.maxPagesPerJob);
            readerJobs += 1;
            readersInFlight += 1;
            try {
              await readBatch(batch);
            } finally {
              readersInFlight -= 1;
            }
          } else if (state_ === "booting" && readHosted) {
            // The reader is starting: these pages go hosted now (and stay there); the next chunk checks again.
            const chunk = queue.splice(0, VISION_READER_WARMING_HOSTED_CHUNK);
            for (const page of chunk) handled.add(page);
            recordPageReaderWarmRouting(provider, scope!, "hostedWhileWarming", chunk.length);
            drainStart ||= Date.now();
            const completed = await readHosted(chunk, batchSignal);
            outputs.push(...completed);
            drained += completed.length;
            drainEnd = Date.now();
          } else {
            // The start failed or was refused (or the reader went away): the rest go hosted after this call.
            return;
          }
        } catch (error) {
          failure ??= { error };
          local.abort();
        }
      }
    };
    const readBatch = async (batch: number[]) => {
      batchSignal.throwIfAborted();
      if (stopped) return;
      const temps: string[] = [];
      try {
        const rasters = await renderReaderRasters(this.rasters, {
          document, runId: state.run.id, pageNumbers: batch, maxLongEdgePx, signal: batchSignal,
        }, maxBytes);
        const inputs: Array<PageImageInput & { artifactUri: string }> = [];
        for (const raster of rasters) {
          if (raster.mimeType !== "image/png" || raster.sizeBytes > maxBytes || !batch.includes(raster.pageNumber)) continue;
          const imagePath = await this.storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-vision-reader-", document), { maxBytes });
          temps.push(imagePath);
          inputs.push({ pageNumber: raster.pageNumber, imagePath, artifactUri: raster.artifactUri });
        }
        if (stopped) return;
        for (const input of inputs) await emitDocumentPageProgress(state, document, this.name, input.pageNumber, pages.length, "processing");
        const started = Date.now();
        const read: Array<{ page: PageImageInput & { artifactUri: string }; output: VisionPageOutput }> = [];
        let summary: Awaited<ReturnType<typeof readPageImagesWithProvider>> | null = null;
        try {
          summary = await readPageImagesWithProvider(inputs, provider, {
            state, documentId: document.id, mode: "all", maxPages, orgDailyMaxCostCents, signal: batchSignal,
          }, {
            metric: use.metric,
            acceptsText: use.acceptsText,
            logTag: use.logTag,
            requireCostEstimate: true,
            // Warm start: sent only because the reader reported ready; the provider never boots a reader for this job.
            // Or the route sends only to a reader already serving (DOCSLURP_MATH_PAGE_READER=warm).
            ...(warm || use.requireReady ? { requireReady: true } : {}),
            ...(maxLongEdgePx !== undefined ? { maxLongEdgePx } : {}),
            // Kept as soon as it is validated: a later error in this batch never sends a read page to the hosted route too.
            onRead: (page, result) => {
              const output: VisionPageOutput = {
                pageNumber: page.pageNumber, runtime: "page-reader", provider: `page-reader:${provider.id}`, model: provider.model, prompt: "", baseUrl: null,
                latencyMs: 0, inputTokens: result.inputTokens, outputTokens: result.outputTokens,
                usageSource: "page-reader", fallbackUsed: false, fallbackReason: null, text: result.text,
                // Provider cost is on the usage ledger (the route's metric, 0 credits); the page's charge is its Rich page.
                costCents: 0,
              };
              read.push({ page: page as PageImageInput & { artifactUri: string }, output });
              outputs.push(output);
              handled.add(page.pageNumber);
              readerKept?.add(page.pageNumber);
            },
          });
        } catch (error) {
          // readPageImagesWithProvider never fails a page; anything it throws (a ledger write) is telemetry, and the unread
          // pages go hosted. Only an abort propagates.
          if (batchSignal.aborted) throw error;
          console.error(`${use.logTag} error document=${document.id} pages=${batch.join(",")}; unread pages go hosted: ${formatLogError(error)}`);
        }
        // A capacity failure stops the reader for this document at once (page-reader.ts), before another batch is rendered.
        const stop = summary && (PAGE_READER_STOP_REASONS.find((reason) => (summary!.skipped[reason] ?? 0) > 0)
          ?? (!warm && (summary.failed.capacity ?? 0) > 0 ? "reader-capacity" : undefined));
        if (stop) stopped = stop;
        if (warm && scope && summary) {
          // The first job on the warmed reader records its boot: this provider's start-up reservation goes back (never
          // another reader's, which may still be booting).
          if (summary.replaced + summary.empty > 0) await releasePageReaderWarmReservation(provider, scope);
          recordPageReaderWarmRouting(provider, scope, "reader", summary.replaced);
        }
        // The job's wall time, shared by the pages it read (pages per minute stay comparable with hosted reads).
        const latencyMs = read.length ? Math.round((Date.now() - started) / read.length) : 0;
        for (const { page, output } of read) {
          output.latencyMs = latencyMs;
          state.artifactLedger.recordDocument(document.id, `page-${page.pageNumber}`, page.artifactUri);
          await emitDocumentPageProgress(state, document, this.name, page.pageNumber, pages.length, "completed", { inputTokens: output.inputTokens, outputTokens: output.outputTokens, latencyMs });
        }
      } finally {
        for (const temp of temps) await cleanupTempFile(temp);
      }
    };
    // Two lanes; with warm start four, so pages read hosted while the reader boots keep eight in flight (two per lane).
    await Promise.all(Array.from({ length: warm ? VISION_READER_WARMING_LANES : 2 }, () => work()));
    if (failure) throw (failure as { error: unknown }).error;
    if (drained && drainEnd > drainStart) {
      try { provider.warm?.observeDrain?.(drained, drainEnd - drainStart); } catch { /* observations cannot fail a read */ }
    }
    // Every page not settled here goes hosted after this call, once.
    if (warm && scope) recordPageReaderWarmRouting(provider, scope, "hostedUnavailable", sendable.length - handled.size);
    const byReader = outputs.filter((output) => output.runtime === "page-reader").length;
    console.log(`${use.logTag} document=${document.id} read=${byReader}/${pages.length} jobs=${readerJobs} provider=${provider.id}${stopped ? ` stopped=${stopped}` : ""}` +
      (warm ? ` hostedWhileWarming=${handled.size - byReader}` : ""));
    if (warm && scope) logPageReaderWarmSummary(provider, scope, use.route, document.id, use.logTag);
    return { outputs, handled };
  }

  /**
   * One vision call over an image on disk: runs the runtime, prices it, and records the usage
   * event. Shared by whole-page extraction and the page router's region/image-scoped calls.
   */
  /**
   * A table page's read (lib/table-page-reader.ts): the table page reader first; when it fails, or a policy or the margin
   * gate refuses it before anything is sent, the run's own read with its own fallback ladder (vision degrades gradually).
   * A guard stop or a cancellation ends the page as it would any read. Each call records its own usage; the page bills once.
   */
  private async readTablePage(
    state: WorkflowState,
    document: import("../models.js").Document,
    vision: VisionConfig,
    read: TablePageRead,
    image: Parameters<VisionExtractStage["callVisionOnImage"]>[3],
    signal: AbortSignal | undefined,
    usageSink: ((event: UsageEvent | null, pageNumber: number) => void) | undefined,
    purpose: VisionAttemptPurpose,
    limits: Pick<VisionAttemptTarget, "documentPageLimit" | "documentAttemptLimit" | "scope">,
  ): Promise<VisionPageOutput> {
    const where = `document=${document.id} page=${image.pageNumber} member=${read.member.id}`;
    // Paused after repeated failures in this process: the page takes the run's own read, untouched.
    if (tablePageReaderPaused()) {
      return await this.callVisionOnImage(state, document, vision, image, signal, usageSink, purpose, limits);
    }
    let reason: string;
    try {
      const output = await this.callVisionOnImage(state, document, read.vision, image, signal, usageSink, purpose, limits, undefined, { tablePage: read });
      recordTablePageReadOutcome(true);
      console.log(`[table-page-reader] ${where} reader=${TABLE_PAGE_READER_LABEL} outcome=served`);
      return { ...output, tablePageReader: TABLE_PAGE_READER_LABEL };
    } catch (error) {
      if (signal?.aborted) throw error;
      const stop = findVisionGuardStop(error);
      if (stop && stop.reason !== "route-overrun") throw error;
      reason = error instanceof AutomaticCallRefusedError ? "margin" : error instanceof ModelCallRefusedError ? "policy" : visionFallbackReasonCode(error, signal);
      // A margin or policy refusal sent nothing; only a sent read that failed counts toward the pause.
      if (reason !== "margin" && reason !== "policy") recordTablePageReadOutcome(false);
      // The error text can quote a provider response: the worker log only, never the page's record.
      console.warn(`[table-page-reader] ${where} reader=${TABLE_PAGE_READER_LABEL} outcome=fallback reason=${reason} ` +
        `detail=${formatLogError(error)}`);
    }
    // The page's own read keeps every request it had without a sent table read (afterTablePageRead).
    const sent = reason !== "margin" && reason !== "policy";
    const output = await this.callVisionOnImage(state, document, vision, image, signal, usageSink, purpose, sent ? { ...limits, afterTablePageRead: true } : limits,
      undefined, { tableFallback: reason });
    return { ...output, tablePageReader: `fallback:${reason}` };
  }

  /**
   * A cascade page's read (lib/table-escalation.ts): the run's own read first, which is the page's one billed read. Its
   * tables' shape comes from the parser VM (counts only); when they hold merged cells, two or more header rows or ragged
   * rows, the same image is read again by the table page reader. That read is recorded for its provider cost only
   * (`discarded`, NON_CHARGING_READ_OUTCOMES): the page bills once, as its first read, whichever text it keeps. The first
   * read is kept when the check is unavailable, the setting is `shadow`, the reader is paused, the document's escalation
   * cap is spent, or the second read fails, is refused, comes back empty, is cut off or answers in another mode.
   * A guard stop or cancellation of the first read ends the page as it would any read.
   */
  private async readCascadePage(
    state: WorkflowState,
    document: import("../models.js").Document,
    vision: VisionConfig,
    read: TablePageRead,
    cascade: CascadeReason,
    image: Parameters<VisionExtractStage["callVisionOnImage"]>[3],
    signal: AbortSignal | undefined,
    usageSink: ((event: UsageEvent | null, pageNumber: number) => void) | undefined,
    limits: Pick<VisionAttemptTarget, "documentPageLimit" | "documentAttemptLimit" | "scope">,
    escalationCap: number,
    reader: VisionReaderChoice = {},
  ): Promise<VisionPageOutput> {
    const first = await this.callVisionOnImage(state, document, vision, image, signal, usageSink, "page", limits, undefined, reader);
    const where = `document=${document.id} page=${image.pageNumber} lane=${cascade}`;
    const keep = (outcome: string, extra = "") => {
      console.log(`[table-escalation] ${where} outcome=${outcome}${extra}`);
      return { ...first, tablePageReader: `kept:${outcome}` };
    };
    // Repeated failed checks pause them in this process: candidates keep their first read without paying a VM call.
    if (shapeCheckPaused()) return keep("check-paused");
    let check: Awaited<ReturnType<typeof readVisionTableShape>>;
    try {
      check = await readVisionTableShape(first.text, this.runner, { signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      recordShapeCheckOutcome(false);
      return keep("check-unavailable", ` detail=${JSON.stringify(toError(error).message.slice(0, 120))}`);
    }
    if (check.shape) recordShapeCheckOutcome(true);
    const trigger = escalationTrigger(check.shape);
    const timing = ` checkMs=${check.vmMs}`;
    if (!trigger) return first;
    const shape = ` trigger=${trigger}${timing} tables=${check.shape!.tables} spanCells=${check.shape!.spanCells}`;
    if (readTableEscalation() === "shadow") return keep("shadow", shape);
    if (tablePageReaderPaused()) return keep("paused", shape);
    let escalatedText: string | null = null;
    let output: VisionPageOutput;
    try {
      output = await this.callVisionOnImage(state, document, read.vision, image, signal, usageSink, "table-escalation",
        { documentPageLimit: escalationCap, orgShare: TABLE_ESCALATION_ORG_SHARE },
        // Recorded for its provider cost only: the page's first read is its billed read (one Rich page, once).
        async (text) => { escalatedText = text; return null; },
        { tablePage: read, escalation: trigger });
    } catch (error) {
      if (signal?.aborted) throw error;
      const stop = findVisionGuardStop(error);
      if (stop?.reason === "document-page-limit") return keep("capped", shape);
      if (stop?.reason === "org-share-limit") return keep("org-budget", shape);
      const reason = stop ? `guard-${stop.reason}` : error instanceof AutomaticCallRefusedError ? "margin" : error instanceof ModelCallRefusedError ? "policy"
        : visionFallbackReasonCode(error, signal);
      if (!stop && reason !== "margin" && reason !== "policy") recordTablePageReadOutcome(false);
      console.warn(`[table-page-reader] ${where} reader=${TABLE_PAGE_READER_LABEL} outcome=escalation-failed reason=${reason} ` +
        `detail=${formatLogError(error)}`);
      return keep(`fallback:${reason}`, shape);
    }
    const text = (escalatedText as string | null) ?? "";
    // Empty and mode-flipped answers follow from the page's content, not the reader's health: they never count toward the
    // reader's shared pause, so one tenant's pages cannot pause it for everyone.
    if (!text.trim()) return keep("fallback:empty", shape);
    if (output.finishReason === "length") return keep("fallback:truncated", shape);
    const overlap = tokenF1(first.text, text);
    if (overlap < ESCALATION_MIN_TOKEN_F1) {
      return keep("fallback:mode", `${shape} overlap=${overlap.toFixed(2)}`);
    }
    recordTablePageReadOutcome(true);
    console.log(`[table-escalation] ${where} outcome=escalated${shape} overlap=${overlap.toFixed(2)}`);
    // The page keeps the escalated text; its tokens and cost cover both reads (each read's usage is recorded on its own).
    return {
      ...output,
      text,
      inputTokens: first.inputTokens + output.inputTokens,
      outputTokens: first.outputTokens + output.outputTokens,
      latencyMs: first.latencyMs + output.latencyMs,
      costCents: first.costCents + output.costCents,
      tablePageReader: `escalated:${trigger}`,
    };
  }

  private async callVisionOnImage(
    state: WorkflowState,
    document: import("../models.js").Document,
    vision: VisionConfig,
    image: {
      imagePath: string; mimeType: string; pageNumber: number; artifactUri?: string;
      widthPx?: number | null; heightPx?: number | null;
    },
    signal?: AbortSignal,
    usageSink?: (event: UsageEvent | null, pageNumber: number) => void,
    purpose: VisionAttemptPurpose = "page",
    limits: Pick<VisionAttemptTarget, "documentPageLimit" | "documentAttemptLimit" | "scope" | "afterTablePageRead" | "orgShare"> = {},
    /**
     * Decides, before the read is recorded, what of its text the page keeps: the text to keep, or null to keep nothing. A
     * discarded read is recorded for its provider cost with outcome `discarded` and charges the customer nothing.
     */
    accept?: (text: string, finishReason?: string | null) => Promise<string | null>,
    /** The reader choice (lib/table-page-reader.ts): a table page read, or the run's own read after one failed. */
    reader: VisionReaderChoice = {},
  ): Promise<VisionPageOutput> {
    const imagePath = image.imagePath;
    const page = { mimeType: image.mimeType, pageNumber: image.pageNumber, artifactUri: image.artifactUri ?? "" };
    const outputPath = `${imagePath}.vision.json`;
    const pageRef = { documentId: document.id, pageNumber: page.pageNumber };
    // Every request of every vision call of the run (legacy page, routed region, refusal fallback,
    // cascade leg; first try, inline retries, streaming fallback, alternate route) is admitted by the
    // run's attempt guard through this gate before it is sent.
    return await withVisionCall(state, { ...pageRef, purpose, ...limits }, async (gate) => {
      let skippedLimit = false;
      let skippedBudget = false;
      const orientation: { normalized: Awaited<ReturnType<typeof normalizeImageOrientation>> | null } = { normalized: null };
      // An image's compact table read: the VM fit runs here, once the read is admitted, and orientation (if on) sees the fit.
      const bound: { image: Awaited<ReturnType<BoundImage>> | null } = { image: null };
      const boundImage = reader.boundImage;
      const source = async () => {
        if (!boundImage) return { imagePath, mimeType: page.mimeType };
        bound.image ??= await boundImage(gate);
        return { imagePath: bound.image.imagePath, mimeType: bound.image.mimeType };
      };
      const prepareImage = !imageOrientationEnabled() ? (boundImage ? source : undefined) : async () => {
        const { imagePath, mimeType } = await source();
        orientation.normalized = await withOrientationAdmission(gate, async () => {
          if (isCostCapExceeded(state)) throw new Error("Image orientation refused: run cost cap exceeded");
          if (!reserveOrientationAttempt(state)) { skippedLimit = true; return null; }
          // A failed orientation job never fails the page: the model reads the image as uploaded (vision degrades
          // gradually; the VM exit is logged with its spend recorded).
          const prepared = await normalizeImageOrientationOrKeep(imagePath, event => {
            state.usageLedger.enqueue({ ...event, metadata: { ...event.metadata, documentId: document.id, stage: "image-orientation", pageNumber: image.pageNumber } });
          }, signal);
          if (prepared.error) {
            console.warn(`[image-orientation] document=${document.id} page=${image.pageNumber} failed; reading the image as uploaded: ` +
              prepared.error.message.slice(0, 200));
          }
          return prepared.normalized;
        });
        const normalized = orientation.normalized;
        // A JPEG keeps its fitted bytes unless orientation changed the pixels within the byte budget; another format is sent
        // as the oriented PNG (it may be the only form a model accepts). Only an unchanged JPEG or PNG may come back without one.
        const choice = await chooseOrientedVisionImage(normalized, imagePath, mimeType, visionImageMaxBytes());
        if (choice.unwrittenRefused) {
          console.warn(`[image-orientation] document=${document.id} page=${image.pageNumber} returned no image for a ${mimeType.slice(0, 40)} page; reading the image as uploaded`);
        }
        if (choice.budgetSkipped) {
          console.warn(`[image-orientation] document=${document.id} page=${image.pageNumber} corrected image over the byte budget; reading the image as fitted`);
          // Record what the model was sent: the correction it never received is not reported as applied.
          skippedBudget = true;
        }
        if (normalized && !choice.keepRecord) {
          orientation.normalized = null;
          await normalized.release();
        }
        return { imagePath: choice.useOriented ? normalized!.path : imagePath, mimeType: choice.useOriented ? "image/png" : mimeType };
      };
      try {
        const result = await this.runVisionCall(state, document, vision, { ...image, imagePath, outputPath },
          page, gate, signal, usageSink, prepareImage, accept, reader);
        return orientation.normalized ? { ...result, orientation: orientation.normalized.metadata }
          : skippedLimit || skippedBudget ? { ...result, orientation: { status: "skipped-limit" } } : result;
      } finally {
        await orientation.normalized?.release();
        await bound.image?.release();
      }
    });
  }

  private async runVisionCall(
    state: WorkflowState,
    document: import("../models.js").Document,
    vision: VisionConfig,
    image: { imagePath: string; outputPath: string },
    page: { mimeType: string; pageNumber: number; artifactUri: string },
    gate: import("../lib/vision-attempt-guard.js").VisionCallGate,
    signal?: AbortSignal,
    usageSink?: (event: UsageEvent | null, pageNumber: number) => void,
    prepareImage?: Parameters<typeof executeVisionRuntime>[0]["prepareImage"],
    accept?: (text: string, finishReason?: string | null) => Promise<string | null>,
    reader: VisionReaderChoice = {},
  ): Promise<VisionPageOutput> {
    const { imagePath, outputPath } = image;
    const readerMetadata = visionReaderMetadata(reader);
    const captionTable = vision.prompt === "table-region" && captionTableReads(state, document.mimeType);
    const pageRef = { documentId: document.id, pageNumber: page.pageNumber };
    try {
      let result: Awaited<ReturnType<typeof executeVisionRuntime>>;
      try {
        result = await executeVisionRuntime({
          imagePath,
          mimeType: page.mimeType,
          prepareImage,
          privacyMode: state.run.pipeline.privacyMode,
          outputPath,
          vision,
          cfg: this.cfg,
          runner: this.runner,
          outputSchema: state.run.pipeline.outputSchema,
          signal,
          gate,
          // A page read of the vision capability: region-checked routes, pool serves and the pool default fallback.
          pageRead: true,
          ...(reader.optimizeCaption ? { captionOnly: true, singleAttempt: true, billedRetries: 0, maxOutputTokens: 256 } : {}),
          // A captioned table gets one attempt. Allow room for cell markup, with no model ladder or length retry.
          ...(captionTable ? { captionOnly: true, singleAttempt: true, billedRetries: 0, maxOutputTokens: 2048 } : {}),
          // An uploaded image has no text layer behind it: an empty answer is a failed read (another route, the fallback
          // model, then OCR in extractVisionPagesFromCache), never an empty page. Not an image's compact table read: its
          // empty answer means "no table", and the page keeps its OCR text.
          ...(!reader.caption && !reader.boundImage && !sniffedPdf(document) ? { rejectEmptyOutput: true, uploadedImagePage: true } : {}),
          // An image's compact table read is one billed request: no resend on an empty or cut-off answer, output capped.
          ...(reader.boundImage ? { singleAttempt: true, billedRetries: 0, maxOutputTokens: IMAGE_TABLE_READ_MAX_OUTPUT_TOKENS, imageTableRead: true } : {}),
          visionModelFromProfile: state.run.pipeline.visionModelFromProfile,
          ...pageReadRuntimeOptions(reader),
          ...(reader.tablePage ? { tablePage: { member: reader.tablePage.member }, reasoning: TABLE_PAGE_READ_REASONING } : {}),
          ...(reader.avoidProvider ? { avoidProvider: reader.avoidProvider } : {}),
          ...(reader.boundedTableRead ? { boundedTableRead: true } : {}),
          ...(reader.wholePageTextTables ? { wholePageTextTables: true } : {}),
        });
      } catch (caught) {
        // Recorded here, once, for every caller (whole page, routed region and their fallbacks). A
        // request refused by the guard was never sent; requests before it are recorded if billed.
        const error = caught instanceof Object ? caught : toError(caught);
        if (!findVisionGuardStop(error) && !findImageTableFitError(error) && !isVisionModelRefusal(error, { includePolicyDenials: true })) {
          this.recordFailedVisionAttempt(state, document, vision, page, toError(error).message, error, readerMetadata);
        } else {
          // Refused before this request was sent: record only what was billed before it, once (the route's own
          // earlier attempts, and a billed primary whose fallback was refused), with no zero-cost failure marker.
          recordVisionFailureUsages(state, visionFailureUsages(error, vision, this.cfg, {
            documentId: document.id, pageNumber: page.pageNumber, rasterArtifactUri: page.artifactUri,
          }));
        }
        recordedVisionErrors.add(error);
        throw error;
      }
      // The fallback served this page: the primary route's billed failure is ours too.
      recordVisionFailureUsages(state, primaryFailureUsages(result.primaryFailure, this.cfg, {
        documentId: document.id, pageNumber: page.pageNumber, rasterArtifactUri: page.artifactUri,
      }));
      const output: VisionPageOutput = {
        pageNumber: page.pageNumber,
        runtime: result.runtime,
        provider: result.route.provider,
        model: result.model,
        prompt: result.prompt,
        baseUrl: result.baseUrl,
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        usageSource: result.usageSource,
        fallbackUsed: result.fallbackUsed,
        fallbackReason: result.fallbackReason,
        text: result.text,
        costCents: priceVisionResult(result, this.cfg),
        ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
        ...(result.servedModel ? { servedModel: result.servedModel } : {}),
        ...(result.servedProvider ? { servedProvider: result.servedProvider } : {}),
        ...(result.modelSwap ? { modelSwap: result.modelSwap } : {}),
      };
      let acceptError: unknown;
      // An incomplete description is never a page read for billing. Keep the
      // provider receipt even when the page retains only its source content.
      let discarded = (reader.caption === true || captionTable) && (!result.text.trim() || result.finishReason === "length");
      if (discarded) output.text = "";
      if (accept && !discarded) {
        try {
          const kept = await accept(result.text, result.finishReason);
          discarded = kept === null;
          output.text = kept ?? "";
        } catch (error) {
          // Recorded as discarded (its provider cost) before the error goes on.
          acceptError = error;
          discarded = true;
          output.text = "";
        }
      }
      // A page read charges the customer one Rich page, once per run and page: the first read of the
      // page un-counts its request from the org's uncharged attempts; a second read does not.
      const usageEvent = recordVisionRead(state.usageLedger, gate, pageRef, {
          provider: result.route.provider,
          model: result.model,
          metric: "page-analysis",
          amount: 1,
          unit: "page",
          costCents: output.costCents,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          metadata: {
            ...result.costMetadata,
            costSource: result.costMetadata?.costSource ?? (result.costCents !== undefined ? "provider" : "estimate"),
            ...(result.costCents === undefined ? { pricingSource: visionPricingSource(result.route) } : {}),
            billing: result.route.billing,
            documentId: document.id,
            pageNumber: page.pageNumber,
            rasterArtifactUri: page.artifactUri,
            runtime: result.runtime,
            prompt: result.prompt,
            outcome: discarded ? "discarded" : result.text.trim() ? "completed" : "empty-output",
            fallbackUsed: result.fallbackUsed,
            usageSource: result.usageSource,
            ...(result.servedModel ? { servedModel: result.servedModel } : {}),
            ...(result.modelSwap ? { modelSwap: result.modelSwap } : {}),
            ...readerMetadata,
          },
        },
      );
      usageSink?.(usageEvent, page.pageNumber);
      if (acceptError !== undefined) throw acceptError;
      return output;
    } finally {
      try {
        // Sidecar only: cleanupTempFile would delete the directory holding the caller's image.
        await rm(outputPath, { force: true });
      } catch (error) {
        // A cleanup failure never replaces the call's own result or error.
        console.warn(`[vision-extract] document=${document.id} page=${page.pageNumber} sidecar cleanup failed: ${formatLogError(error)}`);
      }
    }
  }

  /**
   * Records a failed vision attempt once: a rejected page's summed spend, a failed call's billed
   * usage (earlier attempts, a model swap, a response cut off mid-stream), or a zero-cost marker
   * when the provider never accepted the call. Returns the provider cost recorded.
   */
  private recordFailedVisionAttempt(
    state: WorkflowState,
    document: import("../models.js").Document,
    vision: VisionConfig,
    page: Pick<RasterPageArtifact, "pageNumber" | "artifactUri">,
    reason: string,
    error?: unknown,
    readerMetadata: Record<string, string> = {},
  ): { providerCostCents: number; rejected: boolean } {
    // Priced and labelled on the route each request was billed on (a fallback's, the configured OpenAI base URL),
    // never the configured primary: both attempts of a rejected page, a failure billed mid-stream, and the primary's
    // billed failure before a failed fallback.
    const pageMetadata = { documentId: document.id, pageNumber: page.pageNumber, rasterArtifactUri: page.artifactUri };
    const usages = visionFailureUsages(error, vision, this.cfg, pageMetadata);
    const route = findVisionServedRoute(error) ?? configuredVisionServedRoute(vision, this.cfg);
    const rejected = findVisionOutputRejected(error);
    const providerCostCents = recordVisionFailureUsages(state, usages);
    if (!rejected && !findVisionBilledUsage(error)) {
      // The provider never accepted the call on its last route: a zero-cost marker.
      state.usageLedger.enqueue(buildFailedVisionAttemptUsage({
        ...pageMetadata,
        runtime: route.runtime as VisionRuntime,
        provider: route.provider,
        model: route.model,
        reason,
      }), { logAiUsage: true });
    }
    state.pendingPerformance.push({
      documentId: document.id,
      scope: "page",
      stageName: this.name,
      metric: "vision-attempt-failure",
      pageNumber: page.pageNumber,
      value: 1,
      unit: "attempt",
      tags: ["page", "vision", "failure"],
      metadata: {
        model: route.model,
        runtime: route.runtime,
        billing: route.billing,
        reason,
        usagePersisted: true,
        rejected: rejected !== null,
        providerCostCents,
        routingVersion: state.artifactLedger?.read(VISION_ROUTING_VERSION_SLOT) ?? null,
        ...readerMetadata,
      },
    });
    return { providerCostCents, rejected: rejected !== null };
  }

  /**
   * Per-document vision outcome telemetry: the rejection rate (alertable per org in SigNoz from
   * the `[vision-rejections]` log line and the `vision-rejection-rate` performance metric), each
   * page without output, and a guard stop with its reason.
   */
  private recordVisionOutcomeTelemetry(
    state: WorkflowState,
    document: import("../models.js").Document,
    /** Pages whose read finished: extracted, or a table check that found nothing the page lacks. */
    readPages: number,
    failedPages: VisionPageSkip[],
    guardStop: VisionGuardStop | null,
    routingV2: boolean,
  ): void {
    const rejected = failedPages.filter((page) => page.outcome === "rejected").length;
    const attempted = readPages + failedPages.filter((page) => page.outcome === "rejected" || page.outcome === "failed").length;
    const orgId = state.run.orgId ?? null;
    if (attempted > 0) {
      const rate = rejected / attempted;
      console.log(
        `[vision-rejections] org=${orgId ?? "none"} run=${state.run.id} document=${document.id} ` +
          `rejected=${rejected} attempted=${attempted} rate=${rate.toFixed(4)} routingVersion=${routingVersion(routingV2)}`,
      );
      state.pendingPerformance.push({
        documentId: document.id,
        scope: "document",
        stageName: this.name,
        metric: "vision-rejection-rate",
        value: rate,
        unit: "ratio",
        tags: ["document", "vision", "rejection", "alert"],
        metadata: { orgId, rejectedPages: rejected, attemptedPages: attempted, routingVersion: routingVersion(routingV2) },
      });
    }
    for (const page of failedPages) {
      if (page.outcome === "blank-render" || page.outcome === "caption-decoration") continue;
      // A page selected for a model read that keeps only its text (every ladder step failed or was refused): a failed
      // read the ingest report warns about (page reason `vision-text-fallback`) and SigNoz alerts on.
      if (page.fallbackText && page.outcome !== "ladder-capped" && page.outcome !== "unverified-render") {
        console.warn(`[vision-ladder] text-fallback org=${state.run.orgId ?? "none"} run=${state.run.id} document=${document.id} page=${page.pageNumber} outcome=${page.outcome}`);
      }
      recordPageEscalation("vision", page.outcome, 1);
      state.pendingPerformance.push({
        documentId: document.id,
        scope: "page",
        stageName: this.name,
        metric: "vision-page-outcome",
        pageNumber: page.pageNumber,
        value: 1,
        unit: "page",
        tags: ["page", "vision", page.outcome],
        metadata: { outcome: page.outcome, fallbackText: page.fallbackText, routingVersion: routingVersion(routingV2) },
      });
    }
    if (guardStop) {
      console.warn(
        `[vision-guard] org=${orgId ?? "none"} run=${state.run.id} document=${document.id} stopped=${guardStop.reason} ` +
          `runFailures=${guardStop.runFailures}/${guardStop.runAttempts} orgCents=${guardStop.orgCents}/${guardStop.orgLimitCents}`,
      );
      state.pendingPerformance.push({
        documentId: document.id,
        scope: "document",
        stageName: this.name,
        metric: "vision-guard-stop",
        value: 1,
        unit: "document",
        tags: ["document", "vision", "cost", guardStop.reason],
        metadata: { orgId, ...guardStop, routingVersion: routingVersion(routingV2) },
      });
    }
  }

  private async loadAdaptiveRouting(
    state: WorkflowState,
    documentId: string,
    options?: { strict?: boolean },
  ): Promise<Extract<ReturnType<typeof adaptiveRoutingDecisionSurfaceSchema.parse>, { status: "ready" }> | null> {
    const artifactUri = state.artifactLedger.readDocument(documentId, "classification");
    if (!artifactUri) {
      return null;
    }

    try {
      const key = keyFromStorageUri(artifactUri, this.storage.bucket);
      if (!key) {
        if (options?.strict) throw new Error("Invalid classification artifact reference");
        return null;
      }

      const payload = adaptiveRoutingDecisionSurfaceSchema.parse(
        await this.storage.getJson(key),
      );
      return payload.status === "ready" ? payload : null;
    } catch (error) {
      if (options?.strict) throw error;
      return null;
    }
  }

  /**
   * Chart export without general vision (vision fallback off, Fast quality, or vision refused by privacy mode): no page
   * is re-read; each document runs only the chart export pass, which exports detected visuals from crops or page
   * rasters. Documents run one at a time under a cost cap, like the vision path, so the cap cannot be overshot.
   */
  private async runChartExportOnly(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    const freeInline = freeInlineMode(state.run.pipeline);
    await runDocuments(healthyDocuments(state), isSequentialCappedVision(state) ? 1 : state.docConcurrency, async (document) => {
      if (freeInline && !this.freeInlineHasWork(state, document)) {
        console.log(`[extract-debug] stage=${this.name} document=${document.id} chart-export-skipped=free-no-signal`);
        return;
      }
      if (isCostCapExceeded(state)) {
        console.log(`[extract-debug] stage=${this.name} document=${document.id} chart-export-skipped=cost-cap`);
        return;
      }
      const session = this.chartExportSession(state, document);
      await runDocumentStage(state, document, this.name, `${document.id}:vision`, "chart export ready", async () =>
        this.withChartExport(state, document, session, signal, async () => ({
          stats: { pages: 0, skipped: true, reason: "chart-export-only", selectedPages: [] },
        })));
    });
  }

  /**
   * Free tier, inline mode: whether the pass has anything to do for this document: a previous export to replace, an
   * inline answer with visuals (or one too big to carry inline), or figure charts from the Doppler VM (protocol 15) with
   * visuals. Anything else does no chart work. A source quarantined before inline mode was on gets no free charts.
   */
  private freeInlineHasWork(state: WorkflowState, document: import("../models.js").Document): boolean {
    // Ledger only, no reads: quarantine records the chart-inline slot exactly when its inline answer has work.
    return Boolean(state.artifactLedger.readDocument(document.id, "chart-export"))
      || chartInlineSlotHasWork(state.artifactLedger.readDocument(document.id, CHART_INLINE_SLOT))
      || figureChartsSlotHasWork(state.artifactLedger.readDocument(document.id, FIGURE_CHARTS_SLOT));
  }

  /**
   * Export off and vision not reading pages: nothing runs, except that a partial reprocess of a document an earlier run
   * exported charts for (its seeded `chart-export` slot) removes those blocks and `charts[]`. No slot, no read.
   */
  private async clearStaleChartExports(state: WorkflowState): Promise<void> {
    const documents = healthyDocuments(state).filter((document) => state.artifactLedger.readDocument(document.id, "chart-export"));
    if (documents.length === 0) return;
    await runDocuments(documents, state.docConcurrency, async (document) => {
      await this.clearChartExportFor(state, document);
    });
  }

  private async clearChartExportFor(state: WorkflowState, document: import("../models.js").Document): Promise<void> {
    try {
      if (await clearChartExport({ document, run: state.run, storage: this.storage, ledger: state.artifactLedger })) {
        console.log(`[chart-export] cleared previous export document=${document.id} reason=chart-export-off`);
      }
    } catch (error) {
      console.warn(`[chart-export] clearing previous export failed document=${document.id} error=${formatLogError(error)}`);
    }
  }

  /** Generator calls across this run's documents (per-run cap). */
  private readonly chartRunBudgets = new WeakMap<WorkflowState, ChartExportRunBudget>();

  /**
   * Chart export for one document: config, admitted generator catalog, model client, usage ledger and caps. The model
   * client is built only for the billed `models` tier with the kill switch `on`: a free-tier session has no client, so
   * it cannot call a model whatever happens downstream (the session's `canCallModel` is the second fence).
   */
  private chartExportSession(state: WorkflowState, document: import("../models.js").Document): ChartExportSession {
    let runBudget = this.chartRunBudgets.get(state);
    if (!runBudget) {
      runBudget = { calls: 0 };
      this.chartRunBudgets.set(state, runBudget);
    }
    const config = chartExportConfigOf(state.run.pipeline);
    const models = chartExportModelsActive(state.run.pipeline);
    const session: ChartExportSession = new ChartExportSession({
      documentId: document.id,
      config,
      catalog: () => buildRuntimeCatalog({ privacyMode: state.run.pipeline.privacyMode }).targets,
      envModel: process.env.CHART_EXPORT_GENERATOR_MODEL?.trim() || null,
      client: models ? this.chartModelClient(state, document) : null,
      recordUsage: (input) => { state.usageLedger.record(input); },
      // The session combines this with its per-document and per-run call caps.
      canCallModel: () => chartExportCanSpend(state),
      runBudget,
      // Charged as soon as the read is done (idempotent), so the cost cap and credit lease see it before the next call.
      onModelRead: (attempt) => {
        chargeChartExports(state, { documentId: document.id, attempts: [attempt], calls: session.calls, config });
      },
    });
    return session;
  }

  /**
   * One chart-export model call through the vision runtime: privacy gate, the run's attempt guard, model-swap and
   * fallback handling. Billed failures are recorded like any vision attempt; the generator records the success.
   */
  private chartModelClient(state: WorkflowState, document: import("../models.js").Document): ChartModelClient {
    return {
      complete: async (request) => {
        // Never the project's vision fallback model: chart calls are priced per visual, not per page read.
        const vision = chartExportVisionConfig(state.run.pipeline.vision, request.modelUri);
        if (!(await allowHostedCall(state, visionCall(resolveVisionRoute(vision)), [document.id]))) {
          throw new Error("chart export model refused by privacy mode");
        }
        const page = { documentId: document.id, pageNumber: request.pageNumber, rasterArtifactUri: "" };
        const outputPath = `${request.image.path}.chart-export-${request.purpose}-${Date.now()}.json`;
        return await withVisionCall(state, { documentId: document.id, pageNumber: request.pageNumber, purpose: "region" }, async (gate) => {
          try {
            const result = await executeVisionRuntime({
              imagePath: request.image.path,
              mimeType: request.image.mimeType,
              outputPath,
              vision,
              cfg: this.cfg,
              runner: this.runner,
              privacyMode: state.run.pipeline.privacyMode,
              outputSchema: null,
              gate,
              promptText: request.prompt,
              ...(chartExportReasoning(request.modelUri) ? { reasoning: chartExportReasoning(request.modelUri)! } : {}),
              ...chartCallRuntimeOptions(request),
              ...(request.signal ? { signal: request.signal } : {}),
            });
            recordVisionFailureUsages(state, primaryFailureUsages(result.primaryFailure, this.cfg, page));
            return {
              text: result.text,
              model: result.model,
              provider: result.route.provider,
              inputTokens: result.inputTokens,
              outputTokens: result.outputTokens,
              costCents: priceVisionResult(result, this.cfg),
              latencyMs: result.latencyMs,
              finishReason: result.finishReason ?? null,
              ...promptCacheCounts(result.costMetadata),
            };
          } catch (error) {
            // Refused before admission (image above the chart limit): nothing was sent, so there is no attempt to record.
            if (error instanceof VisionImageOverBudgetError) throw error;
            if (!findVisionGuardStop(error)) {
              this.recordFailedVisionAttempt(state, document, vision, { pageNumber: request.pageNumber, artifactUri: "" }, toError(error).message, error);
            } else {
              recordVisionFailureUsages(state, visionFailureUsages(error, vision, this.cfg, page));
            }
            throw error;
          } finally {
            await rm(outputPath, { force: true }).catch(() => undefined);
          }
        });
      },
    };
  }

  /**
   * Runs the stage body inside the document's chart export pass: candidates and deterministic partials first (so
   * routed crops in the body see them), the body, then the end-of-stage export. With export off (`session` null) the
   * body runs alone, plus the removal of a previous run's blocks when a reprocess seeded them. Export is optional
   * enrichment: its failure is logged and the stage result stands. Every generator call is billed per visual, whatever
   * happens to the pass.
   */
  private async withChartExport(
    state: WorkflowState,
    document: import("../models.js").Document,
    session: ChartExportSession | null,
    signal: AbortSignal | undefined,
    body: () => Promise<DocumentStageResult>,
  ): Promise<DocumentStageResult> {
    if (!session) {
      const result = await body();
      if (state.artifactLedger.readDocument(document.id, "chart-export")) await this.clearChartExportFor(state, document);
      return result;
    }
    try {
      let input: ChartExportPassInput | null = null;
      let prepared: PreparedChartExport | null = null;
      try {
        input = await this.chartPassInput(state, document, session, signal);
        prepared = await prepareChartExport(input);
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`[chart-export] prepare failed document=${document.id} error=${formatLogError(error)}`);
      }
      const result = await body();
      if (!input || !prepared) return result;
      try {
        const pass = await finishChartExport(input, prepared);
        const totals = session.calls.reduce((acc, call) => ({
          calls: acc.calls + 1, inputTokens: acc.inputTokens + call.inputTokens, outputTokens: acc.outputTokens + call.outputTokens, costCents: acc.costCents + call.costCents,
        }), { calls: 0, inputTokens: 0, outputTokens: 0, costCents: 0 });
        return {
          ...result,
          stats: {
            ...result.stats,
            [VISUAL_CANDIDATE_STATS_KEY]: pass.stats,
            chartExport: {
              ...totals, lowConfidenceCandidates: pass.lowConfidence, changedPages: pass.changedPages, artifactUri: pass.artifactUri,
              // Repeated pictures read once (readsAvoided: placements served by another placement's read, never charged).
              dedupe: pass.dedupe,
              ...(pass.facts ? { factsCandidates: pass.facts } : {}),
            },
          },
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`[chart-export] pass failed document=${document.id} error=${formatLogError(error)}`);
        return result;
      }
    } finally {
      // Each read is charged when it completes (`onModelRead`); this sweep in `finally` catches anything not yet charged
      // whatever happened to the pass. Idempotent per visual (ledger slot and event id), so a retried document stage
      // never charges a visual twice.
      if (session.modelReads.size > 0) {
        chargeChartExports(state, { documentId: document.id, attempts: [...session.modelReads.values()], calls: session.calls, config: session.config });
      }
    }
  }

  /** The pass's inputs: stored plan or classifier pages, quarantine presence (Office sources), rasters and crops. */
  private async chartPassInput(
    state: WorkflowState,
    document: import("../models.js").Document,
    session: ChartExportSession,
    signal: AbortSignal | undefined,
  ): Promise<ChartExportPassInput> {
    const routed = await this.loadRoutedExecution(state, document, { strict: false }).catch(() => null);
    // Without routed vision, any stored plan (shadow included) still names the chart and diagram pages.
    const routedPlan = routed?.plan ?? await storedRoutePlan(this.storage, state.artifactLedger, document.id);
    const adaptive = routedPlan ? null : await this.loadAdaptiveRouting(state, document.id);
    // One quarantine artifact read: Office presence, and the inline chart answer for any chart-capable source.
    const facts = deterministicSourceKind(document.mimeType) !== null
      ? await quarantineChartFacts(this.storage, state.artifactLedger, document.id)
      : null;
    const presence = deterministicSourceKind(document.mimeType) === "office" ? facts?.presence : undefined;
    return {
      session,
      document,
      run: state.run,
      storage: this.storage,
      ledger: state.artifactLedger,
      routedPlan,
      legacyPages: adaptive?.pages ?? [],
      ...(presence ? { presence } : {}),
      ...(facts?.inline ? { inline: facts.inline } : {}),
      pageImage: async (pageNumber) => {
        const [raster] = await this.rasters.renderSelectedPages({ document, runId: state.run.id, pageNumbers: [pageNumber], signal });
        if (!raster) return null;
        const path = await this.storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-chart-export-raster-", document));
        return {
          path, mimeType: raster.mimeType ?? "image/png", dpi: raster.dpi ?? null, release: () => cleanupTempFile(path),
          // A customer's own image (an image document) is never decoded here, so it is never cropped.
          ...(raster.customerOriginal ? { customerOriginal: true } : {}),
        } as PageImage;
      },
      cropImage: (image, bbox) => this.cropChartImage(image, bbox),
      // Parser-VM time of the deterministic extractor: a cost-only event in this run's ledger, scoped to the document.
      recordUsage: (event) => { state.usageLedger.enqueue(event); },
      // The per-org hourly cap on free-tier VM runs, shared by every worker. No store or no org: refused (fail closed).
      reserveFreeVmRun: async () => {
        const reserve = state.store?.budgets.reserveChartExportFreeVmRun.bind(state.store.budgets);
        if (!reserve || !state.run.orgId) return false;
        try {
          return await reserve({ orgId: state.run.orgId, runId: state.run.id, documentId: document.id, perHour: chartExportFreeVmCap() });
        } catch (error) {
          console.warn(`[chart-export] free VM reservation failed document=${document.id} error=${formatLogError(error)}`);
          return false;
        }
      },
      ...(signal ? { signal } : {}),
    };
  }

  /** A placement crop of a page raster we rendered (page points -> raster pixels), through the isolated image codec. */
  private async cropChartImage(image: PageImage & { customerOriginal?: boolean }, bbox: BBox): Promise<PageImage | null> {
    if (image.customerOriginal || !(bbox.width > 0 && bbox.height > 0)) return null;
    const scale = (image.dpi && image.dpi > 0 ? image.dpi : 150) / 72;
    const decoded = chartSharp(image.path);
    const meta = await decoded.metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width < 1 || height < 1) return null;
    const left = Math.max(0, Math.min(width - 1, Math.floor(bbox.x * scale)));
    const top = Math.max(0, Math.min(height - 1, Math.floor(bbox.y * scale)));
    const cropWidth = Math.max(1, Math.min(width - left, Math.ceil(bbox.width * scale)));
    const cropHeight = Math.max(1, Math.min(height - top, Math.ceil(bbox.height * scale)));
    const path = `${image.path}.chart-crop-${left}-${top}-${cropWidth}x${cropHeight}.png`;
    await decoded.extract({ left, top, width: cropWidth, height: cropHeight }).png().toFile(path);
    return { path, mimeType: "image/png", dpi: image.dpi ?? null, release: () => rm(path, { force: true }) };
  }

  private async reconcileExtractionArtifacts(
    state: WorkflowState,
    document: import("../models.js").Document,
    selection: VisionConfig,
    outputs: VisionPageOutput[],
    visionArtifactUri: string,
  ): Promise<{
    changedPages: number[];
    decisions: CanonicalReconciliationDecision[];
    /** The reconciled Markdown (and its slot URI) and canonical document now in the document's slots (absent when nothing was reconciled). */
    markdown?: string;
    markdownUri?: string;
    canonicalDocument?: CanonicalDocument;
  }> {
    const contractUri = state.artifactLedger.readDocument(document.id, "extraction-contract");
    const canonicalUri = state.artifactLedger.readDocument(document.id, "canonical-document");
    if (!contractUri || !canonicalUri) {
      console.warn(
        `[vision-extract] reconciliation skipped document=${document.id} ` +
          `contract=${contractUri ? "present" : "missing"} canonical=${canonicalUri ? "present" : "missing"}`,
      );
      return { changedPages: [], decisions: [] };
    }

    const contractKey = keyFromStorageUri(contractUri, this.storage.bucket);
    const canonicalKey = keyFromStorageUri(canonicalUri, this.storage.bucket);
    if (!contractKey || !canonicalKey) {
      return { changedPages: [], decisions: [] };
    }

    // Independent reads: fetch them together rather than one storage round trip after another.
    const [contractJson, canonicalJson, routing] = await Promise.all([
      this.storage.getJson(contractKey),
      this.storage.getJson(canonicalKey),
      this.loadAdaptiveRouting(state, document.id),
    ]);
    const contract = extractionContractSchema.parse(contractJson);
    const canonicalDocument = canonicalDocumentSchema.parse(canonicalJson);
    const routingByPage = new Map(
      (routing?.pages ?? []).map((page) => [page.pageNumber, page]),
    );
    const replayedScanPages = new Set(canonicalDocument.blocks
      .filter((block) => block.metadata.extractor === "scan-ocr-fallback").map((block) => block.pageNumber));
    const hasSavedOcr = !additiveCaption(state) && ladderSkipsOcr(state.run.pipeline) && state.artifactLedger.readDocument(document.id, FIRST_PASS_RESULT_ARTIFACT);
    let comparisonOcr: ReturnType<typeof readFirstPassScanFill> | undefined;
    const transcription = isPageTranscription({ vision: selection, outputSchema: state.run.pipeline.outputSchema });
    const replacements: CanonicalPageReplacement[] = [];
    const rejectedVision: CanonicalReconciliationDecision[] = [];
    const blockTexts = new Map<number | null, string[]>();
    for (const { pageNumber, text } of canonicalDocument.blocks) {
      const texts = blockTexts.get(pageNumber);
      if (texts) texts.push(text);
      else blockTexts.set(pageNumber, [text]);
    }
    const pageText = (pageNumber: number) => (blockTexts.get(pageNumber) ?? []).join("\n\n");
    // Compose coexisting table-region + raster-math outputs for the same page into ONE replacement so
    // `reconcileCanonicalArtifacts` (`selectBestReplacementPerPage`) never silently drops either.
    const rasterMathByPage = new Map<number, VisionPageOutput>();
    const tableOutputPages = new Set<number>();
    for (const output of outputs) {
      if (output.rasterMathAgreement !== undefined && !output.mixedRasterRegion && output.caption === undefined) {
        rasterMathByPage.set(output.pageNumber, output);
      } else if (output.mixedRasterRegion?.kind === "table" && htmlTables(output.text).length > 0) {
        tableOutputPages.add(output.pageNumber);
      }
    }
    for (const output of outputs) {
      if (output.rasterMathAgreement !== undefined && !output.mixedRasterRegion && tableOutputPages.has(output.pageNumber)) continue;
      const pageEvidence = routingByPage.get(output.pageNumber);
      // Routed outputs can contain native prose, tables and specialist reads
      // together. Only a dedicated image description is an appended caption.
      const caption = output.caption !== undefined;
      if (caption && !output.text.trim()) continue;
      let markdown = caption
        ? "**Image description:** " + escapeMarkdownText(output.text.replace(/\s+/gu, " ").trim())
        : output.text;
      let append = output.rasterMathAgreement !== undefined || output.mixedRasterRegion !== undefined;
      let composedMath: VisionPageOutput | undefined;
      if (output.mixedRasterRegion?.kind === "table") {
        const existing = pageText(output.pageNumber);
        // The read's tables are the ones its acceptance kept (new to the page, rebuilt in the VM): placed as they are.
        const tables = htmlTables(output.text);
        if (!tables.length) continue;
        // A scanned page's OCR flattened the tables into lines: each takes the place of its own rows, the rest stays.
        if (output.mixedRasterRegion.source === "scan" && existing.trim()) {
          markdown = replaceFlattenedRows(existing, tables);
          append = false;
        }
        // A born-digital page's text-layer tables: the read's tables take the place of those they cover, the rest stays.
        if (output.mixedRasterRegion.source === "text" && existing.trim()) {
          markdown = replaceTextLayerTables(existing, output.atomicTableRun ? [tables.join("\n\n")] : tables);
          append = false;
        }
        const pairedMath = rasterMathByPage.get(output.pageNumber);
        if (pairedMath && pairedMath.text.trim()) {
          composedMath = pairedMath;
          if (append) {
            // Preserve native blocks and their metadata (figure IDs, image anchors) by appending both inset table and math.
            markdown = `${tables.join("\n\n")}\n\n${pairedMath.text}`;
          } else {
            markdown = `${markdown.trimEnd()}\n\n${pairedMath.text}`;
          }
        }
      }
      if (output.tableDescription) markdown += "\n\n**Image description:** " + escapeMarkdownText(output.tableDescription);
      const baseConfidence = output.rasterMathAgreement ?? (output.mixedRasterRegion?.kind === "table"
        ? Math.max(pageEvidence?.confidence ?? 0, pageEvidence?.ocrDecision?.confidence ?? 0)
        : pageEvidence?.confidence ?? 0);
      const baseReason = output.fallbackReason?.startsWith("smartest-") ? output.fallbackReason : pageEvidence
        ? `${pageEvidence.route}:${pageEvidence.signals.join(",") || "selected"}`
        : "missing-page-triage-evidence";
      const replacement: CanonicalPageReplacement = {
        pageNumber: output.pageNumber,
        markdown,
        // A table and the page preview both append. Give them distinct replay keys.
        append: caption ? "caption" : output.tableDescription ? "table" : append,
        source: {
          adapter: "vision",
          model: output.model,
          // A table region's read is scoped by its own routing decision (classify-route's scoped read): its confidence is
          // that decision's, not the page route's, so Fastest's replacement gate weighs the evidence that asked for it.
          confidence: composedMath ? Math.max(baseConfidence, composedMath.rasterMathAgreement ?? 0) : baseConfidence,
          confidenceBasis: (output.rasterMathAgreement !== undefined || composedMath) ? "specialist" : "page-triage",
          reason: composedMath ? `${baseReason}+ocr-raster-math` : baseReason,
          artifactUri: visionArtifactUri,
        },
      };
      let rejection: string | null = null;
      if (!output.mixedRasterRegion && replayedScanPages.has(output.pageNumber) && !ocrPageHasWords(output.text)) {
        rejection = "no-usable-vision-text";
      } else if (!output.mixedRasterRegion && output.runtime === "ocr-vm" && !append) {
        // Protect already-readable embedded OCR layers (script-aware across Latin and CJK/Thai) from drastic truncation.
        if (dropsMostOfPage(pageText(output.pageNumber), output.text)) rejection = "truncated-ocr-replacement";
      } else if (transcription && !output.mixedRasterRegion && !append && !caption &&
                 transcriptionDropsPage(pageText(output.pageNumber), output.text)) {
        // A model can stop after a heading and still report a complete answer: the page keeps its readable text.
        rejection = "truncated-page-replacement";
        console.warn(`[vision] near-empty-read document=${document.id} page=${output.pageNumber} kept=existing-text`);
      } else if (hasSavedOcr && transcription && !output.mixedRasterRegion && output.runtime !== "ocr-vm" &&
                 output.text.length <= MAX_SCAN_OCR_COMPARE_CHARS) {
        comparisonOcr ??= readFirstPassScanFill(state, document, this.storage, MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES);
        const ocr = (await comparisonOcr)?.pages.get(output.pageNumber);
        if (ocr && transcriptionDropsPage(ocr, output.text)) rejection = "truncated-page-replacement";
        else if (ocr && disagreesWithScanOcr(ocr, output.text)) rejection = "disagrees-with-scan-ocr";
      }
      if (rejection) {
        rejectedVision.push({ pageNumber: output.pageNumber, outcome: "rejected", reason: rejection,
          source: replacement.source, replacedBlockIds: [] });
      } else {
        replacements.push(replacement);
      }
    }
    const restored: CanonicalPageReplacement[] = [];
    if (hasSavedOcr) {
      const rejectedPages = new Set(rejectedVision.map((decision) => decision.pageNumber));
      const readablePages = new Set(canonicalDocument.blocks.filter((block) => ocrPageHasWords(block.text))
        .map((block) => block.pageNumber));
      for (const output of outputs) {
        if (!rejectedPages.has(output.pageNumber) && (output.mixedRasterRegion || ocrPageHasWords(output.text))) {
          readablePages.add(output.pageNumber);
        }
      }
      if (!readablePages.has(null) && readablePages.size < canonicalDocument.stats.pageCount) {
        // A failed optional comparison read may have hit its smaller limit.
        // Keep the original limit when restoring OCR for otherwise unreadable pages.
        const firstPassOcr = await comparisonOcr ?? await readFirstPassScanFill(state, document, this.storage);
        if (firstPassOcr) {
          for (const [pageNumber, markdown] of firstPassOcr.pages) {
            if (readablePages.has(pageNumber)) continue;
            restored.push({
              pageNumber, markdown,
              source: { adapter: "scan-ocr-fallback", model: "page-ocr", confidence: 0, confidenceBasis: "specialist",
                reason: "first-pass-scan-ocr-fallback", artifactUri: firstPassOcr.uri },
            });
          }
        }
      }
    }
    const restoredPages = new Set(restored.map((replacement) => replacement.pageNumber));
    const regionReplacementPages = new Set(outputs.filter((output) => output.mixedRasterRegion !== undefined).map((output) => output.pageNumber));
    const finalReplacements = [...replacements.filter((replacement) => !restoredPages.has(replacement.pageNumber)), ...restored];
    let reconciled = reconcileCanonicalArtifacts({
      canonicalDocument,
      extractionContract: contract,
      minimumConfidence: ladderSkipsOcr(state.run.pipeline) ? 0 : undefined,
      replacements: finalReplacements,
    });
    // Split printed page numbers, attribution lines and margin furniture ONLY from accepted whole-page PDF replacements
    // (excluding mixed-raster region replacements whose native page was already split in extract-markdown).
    // Strictly validate document ownership and completeness of any existing furniture artifact, and verify final
    // post-strip acceptance BEFORE writing furniture.jsonl so rejected/unchanged replacements never publish furniture.
    if (document.mimeType === "application/pdf" && !state.run.pipeline.piiPolicy?.enabled && pageFurnitureSplitEnabled()) {
      const acceptedPages = new Set(reconciled.decisions.filter((d) => d.outcome === "accepted").map((d) => d.pageNumber));
      const wholePageReplacements = finalReplacements.filter((r) =>
        !r.append && !regionReplacementPages.has(r.pageNumber) && acceptedPages.has(r.pageNumber) && r.markdown.trim().length > 0,
      );
      if (wholePageReplacements.length > 0) {
        const pageCount = Math.max(1, canonicalDocument.stats.pageCount);
        const expectedKey = dopplerFolderKey(document, state.run.id, "furniture");
        const furnitureUri = state.artifactLedger.readDocument(document.id, DOPPLER_FURNITURE_SLOT);
        let baseFurniture: import("../lib/doppler-furniture.js").DopplerFurnitureDocument | undefined;
        let furnitureReadable = true;
        if (furnitureUri) {
          const furnitureKey = keyFromStorageUri(furnitureUri, this.storage.bucket);
          if (furnitureKey !== expectedKey) {
            console.warn(`[vision-extract] refusing post-reconcile furniture with foreign key document=${document.id}`);
            furnitureReadable = false;
          } else {
            try {
              const raw = (await this.storage.getBytes(furnitureKey, { maxBytes: dopplerFurnitureByteBudget(pageCount) })).toString("utf8");
              const parsed = parseDopplerFurniture(raw, { pageCount });
              if (parsed.ok && parsed.furniture.complete && parsed.furniture.linesDropped === 0) {
                baseFurniture = parsed.furniture;
              } else {
                const detail = parsed.ok ? `complete=${parsed.furniture.complete} dropped=${parsed.furniture.linesDropped}` : parsed.reason;
                console.warn(`[vision-extract] declining post-reconcile furniture split on invalid/incomplete artifact document=${document.id} detail=${detail}`);
                furnitureReadable = false;
              }
            } catch (error) {
              rethrowIfTeardown(error);
              console.warn(`[vision-extract] declining post-reconcile furniture split on unreadable artifact document=${document.id}: ${formatLogError(error)}`);
              furnitureReadable = false;
            }
          }
        }
        if (furnitureReadable) {
          const baseLineKeys = new Set(
            (baseFurniture?.lines ?? []).map((line) => `${line.page}:${line.edge}:${furnitureKey(line.text)}`),
          );
          const budgetByPage = furnitureBudgetByPage(baseFurniture);
          let remainingTotal = furnitureBudgetTotal(baseFurniture);
          const candidateByReplacement = new Map<CanonicalPageReplacement, { body: string; newLines: import("../lib/page-furniture-split.js").PageFurnitureLine[]; overBudget?: boolean }>();
          for (const replacement of wholePageReplacements) {
            const pageBudget = Math.min(remainingTotal, budgetByPage(replacement.pageNumber));
            const margins = pageCount === 1 && !baseFurniture?.marginsTruncated && baseFurniture?.margins ? baseFurniture.margins : undefined;
            // Allow already-recorded retry lines to strip even if pageBudget is 0; enforce budget strictly on net-new lines.
            const split = splitPageFurniture([replacement.markdown], {
              maxLinesPerPage: MAX_FURNITURE_CONTEXT_LINES_PER_PAGE,
              maxLines: MAX_FURNITURE_CONTEXT_LINES_PER_PAGE,
              ...(margins ? { margins } : {}),
            });
            if (!split.lines.length) continue;
            const renumbered = split.lines.map((line) => ({ ...line, page: replacement.pageNumber }));
            const netNew = renumbered.filter((line) => !baseLineKeys.has(`${line.page}:${line.edge}:${furnitureKey(line.text)}`));
            const overBudget = netNew.length > pageBudget || netNew.length > remainingTotal;
            if (!overBudget) remainingTotal -= netNew.length;
            candidateByReplacement.set(replacement, { body: split.pages[0]!, newLines: overBudget ? [] : netNew, overBudget });
          }
          if (candidateByReplacement.size > 0) {
            // Reconcile the post-strip candidates in memory FIRST so any page that becomes unchanged/rejected after
            // stripping its footer is excluded before anything is published to furniture.jsonl (even when furniture budget is full).
            const candidateReplacements = finalReplacements.map((r) => {
              const cand = candidateByReplacement.get(r);
              return cand ? { ...r, markdown: cand.body } : r;
            });
            const postStripReconciled = reconcileCanonicalArtifacts({
              canonicalDocument,
              extractionContract: contract,
              minimumConfidence: ladderSkipsOcr(state.run.pipeline) ? 0 : undefined,
              replacements: candidateReplacements,
            });
            const finalAcceptedPages = new Set(
              postStripReconciled.decisions.filter((d) => d.outcome === "accepted").map((d) => d.pageNumber),
            );
            const seenNewKeys = new Set(baseLineKeys);
            const finalMovedLines: import("../lib/page-furniture-split.js").PageFurnitureLine[] = [];
            let allCandidatesAccepted = true;
            let anyOverBudgetAccepted = false;
            for (const [replacement, cand] of candidateByReplacement) {
              if (!finalAcceptedPages.has(replacement.pageNumber)) {
                allCandidatesAccepted = false;
                continue;
              }
              if (cand.overBudget) {
                anyOverBudgetAccepted = true;
                continue;
              }
              for (const line of cand.newLines) {
                const dedupKey = `${line.page}:${line.edge}:${furnitureKey(line.text)}`;
                if (seenNewKeys.has(dedupKey)) continue;
                seenNewKeys.add(dedupKey);
                finalMovedLines.push(line);
              }
            }
            const merged = finalMovedLines.length > 0 ? mergeSplitFurniture(baseFurniture, finalMovedLines, pageCount) : baseFurniture;
            let storedOk = finalMovedLines.length === 0;
            if (finalMovedLines.length > 0 && merged) {
              try {
                await this.storage.putBytes(expectedKey, Buffer.from(dopplerFurnitureJsonl(merged), "utf8"), "application/x-ndjson; charset=utf-8");
                state.artifactLedger.recordDocument(document.id, DOPPLER_FURNITURE_SLOT, this.storage.uri(expectedKey));
                storedOk = true;
              } catch (error) {
                rethrowIfTeardown(error);
                console.warn(`[vision-extract] post-reconcile furniture not stored document=${document.id}: ${formatLogError(error)}`);
              }
            }
            if (storedOk && !anyOverBudgetAccepted) {
              // Reuse postStripReconciled directly (avoids a 3rd full reconcile on 10k-page docs AND ensures any
              // footer-only replacement that became unchanged after stripping stays rejected rather than re-entering body).
              reconciled = postStripReconciled;
            } else if (storedOk || !allCandidatesAccepted) {
              // Keep unstripped body for over-budget or unstored accepted replacements (never drop moved lines without storing them)
              // while still dropping any footer-only replacement whose stripped body was unchanged (even if furniture byte budget was full).
              const resolvedReplacements = finalReplacements.flatMap((r) => {
                const cand = candidateByReplacement.get(r);
                if (!cand) return [r];
                if (!finalAcceptedPages.has(r.pageNumber)) return [];
                return [storedOk && !cand.overBudget ? { ...r, markdown: cand.body } : r];
              });
              reconciled = reconcileCanonicalArtifacts({
                canonicalDocument,
                extractionContract: contract,
                minimumConfidence: ladderSkipsOcr(state.run.pipeline) ? 0 : undefined,
                replacements: resolvedReplacements,
              });
            }
          }
        }
      }
    }
    reconciled.decisions.push(...rejectedVision);

    if (outputs.length === 0 && reconciled.changedPages.length === 0) {
      return { changedPages: [], decisions: [], markdown: contract.markdown, markdownUri: state.artifactLedger.readDocument(document.id, "markdown") };
    }

    const acceptedConfidence = reconciled.decisions
      .filter((decision) => decision.outcome === "accepted" && decision.source.adapter === "vision")
      .map((decision) => decision.source.confidence);
    // Always a string: the contract schema requires one, and this reconciled contract is what a retried attempt, render-images
    // and chart export parse next. VisionConfig names no model of its own (it was `selection.model`, always undefined,
    // which JSON dropped, so every retry after a reconciliation failed schema validation).
    if (outputs.some((output) => !output.caption && !output.tableDescription)) reconciled.extractionContract.metadata.ocrStats = {
      method: "vision",
      confidence:
        acceptedConfidence.length > 0
          ? acceptedConfidence.reduce((sum, value) => sum + value, 0) / acceptedConfidence.length
          : 0,
      pageCount: acceptedConfidence.length,
    };
    for (const output of outputs) {
      if (output.mixedRasterRegion || !output.text.trim()) continue;
      const imageId = `vision-${output.pageNumber}`;
      const current = reconciled.extractionContract.images.find((image) => image.id === imageId);
      if (current) {
        if (output.caption && reconciled.changedPages.includes(output.pageNumber)) current.description = output.text.slice(0, 500);
        continue;
      }
      reconciled.extractionContract.images.push({
        id: imageId,
        path: `vision-page-${output.pageNumber}.png`,
        description: output.text.slice(0, 500),
        pageNumber: output.pageNumber,
        bbox: null,
      });
    }

    const reconciledCanonicalKey = `${runArtifactRoot(state.run, document.userId)}/canonical-reconciled/${document.id}.json`;
    const reconciledContractKey = `${runArtifactRoot(state.run, document.userId)}/extraction-reconciled/${document.id}.contract.json`;
    const reconciledMarkdownKey = `${runArtifactRoot(state.run, document.userId)}/markdown-reconciled/${document.id}.md`;
    const reconciliationKey = `${runArtifactRoot(state.run, document.userId)}/canonical-reconciliation/${document.id}.json`;
    // The four new keys are written together. Every write settles before a failure propagates, so none is left
    // running; only then is the published summary evidence overwritten and the ledger pointed at the new keys.
    await settleAll([
      this.storage.putJson(reconciledCanonicalKey, reconciled.canonicalDocument),
      this.storage.putJson(reconciledContractKey, reconciled.extractionContract),
      this.storage.putBytes(
        reconciledMarkdownKey,
        Buffer.from(reconciled.markdown, "utf8"),
        "text/markdown; charset=utf-8",
      ),
      this.storage.putJson(reconciliationKey, {
        documentId: document.id,
        changedPages: reconciled.changedPages,
        decisions: reconciled.decisions,
        sourceCanonicalUri: canonicalUri,
        sourceContractUri: contractUri,
      }),
    ]);
    // Summary evidence was cut from the pre-reconciliation markdown; rebuild it from this one.
    await refreshSummaryEvidence({
      storage: this.storage, ledger: state.artifactLedger, document,
      text: reconciled.markdown, sourceUri: this.storage.uri(reconciledMarkdownKey), textIsStored: true,
      runRoot: runArtifactRoot(state.run, document.userId),
    });

    state.artifactLedger.recordDocument(
      document.id,
      "canonical-document",
      this.storage.uri(reconciledCanonicalKey),
    );
    state.artifactLedger.recordDocument(
      document.id,
      "extraction-contract",
      this.storage.uri(reconciledContractKey),
    );
    state.artifactLedger.recordDocument(
      document.id,
      "markdown",
      this.storage.uri(reconciledMarkdownKey),
    );
    state.artifactLedger.recordDocument(
      document.id,
      "canonical-reconciliation",
      this.storage.uri(reconciliationKey),
    );

    return {
      changedPages: reconciled.changedPages,
      decisions: reconciled.decisions,
      markdown: reconciled.markdown,
      markdownUri: this.storage.uri(reconciledMarkdownKey),
      canonicalDocument: reconciled.canonicalDocument,
    };
  }

  /**
   * vision-extract is the last stage that writes the document's tables before pii-detect: when it re-read pages, store
   * the cells of every HTML table of the reconciled document (extract-markdown left them to it) from this activity's VM
   * lane, warm from rebuilding the pages' tables, so embed reuses them (DOCSLURP_TABLE_CELLS_CACHE). Best effort.
   */
  async storeTableCellsForEmbed(
    state: WorkflowState,
    document: import("../models.js").Document,
    reconciliation: { changedPages: number[]; markdown?: string; markdownUri?: string; canonicalDocument?: CanonicalDocument },
    signal?: AbortSignal,
  ): Promise<StoreEmbedTableCellsStats | null> {
    if (reconciliation.changedPages.length === 0 || reconciliation.markdown === undefined) return null;
    if (!mayHaveHtmlTables(reconciliation.markdown, reconciliation.canonicalDocument?.blocks)) return { status: "no-tables" };
    return await storeEmbedTableCells({
      run: state.run, document, runner: this.runner, storage: this.storage, stage: this.name,
      markdown: reconciliation.markdown, canonicalDocument: reconciliation.canonicalDocument, signal,
    });
  }
}

/**
 * Records billed vision failures (one [ai-usage] line each): a rejected page's summed attempts as an AI call, a
 * failure billed mid-stream as a cost event. Returns the provider cost recorded.
 */
function recordVisionFailureUsages(state: WorkflowState, usages: VisionFailureUsage[]): number {
  let providerCostCents = 0;
  for (const usage of usages) {
    providerCostCents += usage.input.costCents ?? 0;
    if (usage.kind === "rejected") {
      state.usageLedger.record(usage.input);
      continue;
    }
    state.usageLedger.enqueue({
      ...usage.input,
      amount: usage.input.amount ?? 1,
      unit: usage.input.unit ?? "attempt",
      costCents: usage.input.costCents ?? 0,
      inputTokens: usage.input.inputTokens ?? 0,
      outputTokens: usage.input.outputTokens ?? 0,
    }, { logAiUsage: true });
  }
  return providerCostCents;
}

/** How a receipt-less vision result was priced on the route that served it; recorded on the usage event. */
export function visionPricingSource(route: VisionServedRoute) {
  if (!isBilledVisionRoute(route.billing)) return "non-billable-runtime";
  return visionModelTokenPricing(route.model) ? "vision-catalog-list-price" : "configured-fallback";
}

export function buildFailedVisionAttemptUsage(args: {
  documentId: string;
  pageNumber: number;
  rasterArtifactUri: string;
  runtime: VisionRuntime;
  /** Usage-ledger label of the route that failed (`VisionServedRoute.provider`). */
  provider?: string;
  model: string;
  reason: string;
}): UsageEvent {
  return {
    provider: args.provider ?? (args.runtime === "remote-openai" ? "openai" : "vision-runtime"),
    model: args.model,
    metric: "page-analysis-attempt",
    amount: 1,
    unit: "attempt",
    costCents: 0,
    inputTokens: 0,
    outputTokens: 0,
    metadata: {
      documentId: args.documentId,
      pageNumber: args.pageNumber,
      rasterArtifactUri: args.rasterArtifactUri,
      runtime: args.runtime,
      outcome: "failure",
      reason: args.reason,
      usageSource: "unavailable",
      billable: false,
    },
  };
}

/** The refusal cause of a failed read's error, as an optional field of its VisionPageSkip. */
function refusalCause(error: unknown): { cause?: VisionRefusalCause } {
  const cause = error === undefined ? undefined : visionRefusalCause(error);
  return cause ? { cause } : {};
}

/**
 * The outcome a routed page keeps when several of its executor calls fail: a guard stop, rejection or known refusal says
 * more than a generic failure on another region of the page, so a later generic failure never replaces it.
 */
export function preferExecutorOutcome(previous: VisionPageSkip | undefined, next: VisionPageSkip): VisionPageSkip {
  if (previous && next.outcome === "failed" && !next.cause && (previous.outcome !== "failed" || previous.cause)) return previous;
  return next;
}

/** Every selected page of a read that failed open as a whole, with the outcome and refusal cause of that one error. */
export function failOpenVisionSkips(error: unknown, selectedPages: readonly number[], fallbackTextPages?: ReadonlySet<number>): VisionPageSkip[] {
  const stop = findVisionGuardStop(error);
  const outcome: VisionPageSkip["outcome"] = stop ? stop.reason
    : findVisionOutputRejected(error) ? "rejected" : isVisionModelRefusal(error) ? "model-refused" : "failed";
  const cause = stop ? {} : refusalCause(error);
  return selectedPages.map((pageNumber) => ({ pageNumber, outcome, fallbackText: fallbackTextPages?.has(pageNumber) ?? false, ...cause }));
}

/** The stage stats' `failedPages`: each page's internal outcome as `reason`, and its stable public code as `reasonCode`. */
export function publicVisionFailedPages(failedPages: readonly VisionPageSkip[], ocrFallbackPages: ReadonlySet<number>) {
  return failedPages.map((page) => ({
    pageNumber: page.pageNumber,
    reason: page.outcome,
    reasonCode: visionPagePublicReason(page.outcome, page.cause),
    fallbackText: page.fallbackText || ocrFallbackPages.has(page.pageNumber),
  }));
}

/** The stage stats' `reconciliationDecisions`, each with the stable public code of its reason. */
export function publicVisionReconciliationDecisions(decisions: readonly Pick<CanonicalReconciliationDecision, "pageNumber" | "outcome" | "reason">[]) {
  return decisions.map((decision) => ({
    pageNumber: decision.pageNumber,
    outcome: decision.outcome,
    reason: decision.reason,
    reasonCode: visionReconciliationPublicReason(decision.outcome, decision.reason),
  }));
}

export { isVisionModelRefusal } from "../tools/vision-runtime.js";

export function shouldFailOpenVisionError(error: unknown): boolean {
  // Throttling (429/5xx after retries) is transient: fail the page task so
  // Temporal retries it, rather than silently dropping the page's content.
  if (findProviderRetryableError(error)) return false;
  // Output rejected after the alternate-route retry (degenerate, refusal, truncated): the page
  // keeps its native or OCR text instead of failing the whole document (and records `rejected`,
  // or `failed` when it has no usable text).
  if (findVisionOutputRejected(error)) return true;
  // The run's vision attempt guard refused the request: it was never sent.
  if (findVisionGuardStop(error)) return true;
  // The run's vision model is refused (not admitted, or no host with a stated US or EU region): nothing was sent, and a
  // stored setting naming it must not fail the document. The page keeps its own text.
  if (isVisionModelRefusal(error)) return true;
  const message = toError(error).message.toLowerCase();

  return [
    "insufficient_quota",
    "vision request failed: 401",
    "vision request failed: 402",
    "vision request failed: 403",
    "api key",
    "invalid_api_key",
    "incorrect_api_key",
    "billing",
  ].some((needle) => message.includes(needle));
}

/**
 * Equation evidence on an OCR-rung document, counted for the run's log and stats: pages carrying each signal (a page
 * counts once in `detected`), how many of them the queued equation read took, and whether a reader was eligible.
 */
export function autoMathDetection(
  pages: ReadonlyArray<{ pageNumber: number; signals: readonly string[] }>, pageCount: number,
  dispatched: ReadonlySet<number>, readerEligible: boolean,
): { detected: number; strips: number; equations: number; scanLayout: number; dispatched: number; reader: "eligible" | "ineligible" } {
  const counts = { detected: 0, strips: 0, equations: 0, scanLayout: 0, dispatched: 0, reader: readerEligible ? "eligible" as const : "ineligible" as const };
  for (const page of pages) {
    if (page.pageNumber > pageCount) continue;
    const strip = page.signals.includes(RASTER_MATH_SIGNAL);
    const equation = page.signals.includes(OCR_EQUATION_SIGNAL);
    if (!strip && !equation) continue;
    counts.detected += 1;
    if (strip) counts.strips += 1;
    if (equation) counts.equations += 1;
    if (page.signals.includes(SCAN_EQUATION_LAYOUT_SIGNAL)) counts.scanLayout += 1;
    if (dispatched.has(page.pageNumber)) counts.dispatched += 1;
  }
  return counts;
}

function isSequentialCappedVision(state: WorkflowState): boolean {
  return !state.visionStageSpendAdmitted && (state.run.pipeline.maxCostCents ?? 0) > 0;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workerCount = Math.min(values.length, Math.max(1, Math.floor(concurrency)));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex++;
        results[index] = await operation(values[index]!, index);
      }
    }),
  );
  return results;
}

/** Awaits every promise, then rethrows the first rejection (in argument order); unlike `Promise.all`, none is left running. */
async function settleAll(promises: Array<Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(promises);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** Collapse multiple outputs for the same page (e.g. raster math + table region) into one per-page summary record. */
export function collapseOutputsByPage(outputs: readonly VisionPageOutput[]): VisionPageOutput[] {
  const byPage = new Map<number, VisionPageOutput>();
  for (const output of outputs) {
    const existing = byPage.get(output.pageNumber);
    if (!existing) {
      byPage.set(output.pageNumber, output);
      continue;
    }
    const primary = output.mixedRasterRegion?.kind === "table" && existing.rasterMathAgreement !== undefined ? output : existing;
    byPage.set(output.pageNumber, {
      ...primary,
      text: [existing.text, output.text].filter((t) => t.trim()).join("\n\n"),
      latencyMs: existing.latencyMs + output.latencyMs,
      inputTokens: existing.inputTokens + output.inputTokens,
      outputTokens: existing.outputTokens + output.outputTokens,
      costCents: existing.costCents + output.costCents,
    });
  }
  return [...byPage.values()].sort((a, b) => a.pageNumber - b.pageNumber);
}

/** The prompt-cache counts a vision result's cost metadata carries (summed over its attempts), for chart usage rows. */
function promptCacheCounts(metadata: Record<string, unknown> | undefined): { cachedInputTokens?: number; cacheWriteInputTokens?: number } {
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  const cached = count(metadata?.cachedInputTokens), written = count(metadata?.cacheWriteInputTokens);
  return { ...(cached ? { cachedInputTokens: cached } : {}), ...(written ? { cacheWriteInputTokens: written } : {}) };
}
