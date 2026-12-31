import { captionTableReads, isCaptionTableRegion } from "./caption-policy.js";
import { FULL_PAGE_SCAN_SIGNAL } from "../lib/scan-vision-model.js";
import { discoverMixedRasterRegion, MAX_MIXED_RASTER_REGIONS, MIXED_RASTER_REGION_SIGNAL, mixedRasterRegionsEnabled } from "../lib/mixed-raster-region.js";
import { maxTableRegions, TABLE_PREVIEW_SIGNAL, TABLE_REGION_SIGNAL, tableRegionDocument, tableRegionReadsAllowed } from "../lib/table-region.js";
import { smartestTablePageReads, smartestTableVisionAllowed } from "../lib/table-page-reader.js";
import { isMathPage, MATH_PAGE_READ_REASON, TEXT_MATH_CHARS_MIN_BUCKET, TEXT_MATH_CHARS_SIGNAL, smartestMathPageReads, smartestMathVisionAllowed } from "../lib/math-page-vision.js";
import { AUTO_OCR_LAYER_RESCAN_SIGNAL, autoOcrLayerRescanCandidate, isOcrLayerScan, OCR_LAYER_SCAN_MIN_COVERAGE, OCR_LAYER_PAGE_READ_REASON, smartestOcrLayerVisionAllowed, OCR_LAYER_SCAN_SIGNAL, smartestOcrLayerPageReads } from "../lib/ocr-layer-page-reader.js";
import {
  adaptiveRoutingDecisionSurfaceSchema,
  adaptiveRoutingArtifactSchema,
  BLANK_PAGE_SIGNAL,
  DRAWN_CONTENT_SIGNAL,
  GARBLED_TEXT_LAYER_SIGNAL,
  ladderForbidsVision,
  ladderSkipsOcr,
  effectiveLadder,
  MIXED_SCAN_IMAGE_SIGNAL,
  PAGE_RASTER_ROUTING,
  SPARSE_FULL_PAGE_IMAGE_SIGNAL,
  STAMPED_RASTER_SIGNAL,
  TEXT_LAYER_DISAGREES_SIGNAL,
  assessTextLayer,
  decidePageRaster,
  markdownTables,
  rasterPageSignal,
  type PageTable,
  splitTextIntoPages,
  type AdaptiveDocumentComplexity,
  type AdaptivePageRoute,
  type AdaptivePageRoutingEntry,
  type AdaptiveOcrDecision,
  type AdaptiveRoutingArtifact,
  type AdaptiveRoutingDecisionSurface,
  type AdaptiveSpecializedContentEntry,
  type AdaptiveSpecializedContentKind,
  type AdaptiveSpecializedContentSummary,
  type ParserPlaybookKey,
  tableLeakPageCap,
  tableReliability,
  hasHtmlTableMarkup,
  TABLE_HTML_UNSCANNED_SIGNAL,
  TABLE_LEAK,
  TABLE_LEAK_SIGNALS,
  TABLE_SCAN_MAX_PAGE_CHARS,
  type HtmlTableScan,
} from "@docslurp/shared";
import { recordPagesRouted } from "../pipeline/run-milestones.js";
import type { Stage } from "../pipeline/pipeline.js";
import { runDocumentStage, runDocuments, } from "../pipeline/checkpoints.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import { type ArtifactStore, keyFromStorageUri } from "../tools/storage.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { parsePageLayoutFacts, type PageLayoutFacts } from "../lib/page-layout-facts.js";
import { pageEvidenceFromLayout, pageTableDecision, type PageTableDecision } from "../lib/page-evidence.js";
import { encodingMathVisionFlags, TEXT_LAYER_TABLE_FLAGS, VISION_TABLE_FLAGS, type PageEncodingRoute } from "../lib/doppler-encoding-facts.js";
import { readEncodingFactsRouting } from "../routing/flags.js";
import { RASTER_MATH_MAX_CHARS } from "./ocr-raster-math.js";
import { scanHasEquationLayout } from "../lib/scan-equation-layout.js";
import { FRAGMENTARY_OCR_LAYER_REASON, UNMAPPED_GLYPH_REASON } from "../lib/doppler-page-facts-evidence.js";
import { SPARSE_PAGE_WORDS, pageAlignedTexts, pageEvidenceWordCount, type PageImageEvidence, type PageTextLayerEvidence } from "../lib/page-image-evidence.js";
import { pageTextYield } from "../lib/page-yield-evidence.js";
import { resolveRunRoutingV2, routingVersion, type RoutingVersionOptions } from "../lib/vision-routing-v2.js";
import { scanDocumentTables } from "../pipeline/table-routing-vm.js";
import type { CommandRunner } from "../tools/runner.js";
import { isPageTranscription } from "../tools/vision-runtime.js";
import { effectivePageRouterMode } from "../routing/runtime.js";
import type { Config } from "../config.js";
import { routingPageTags, tagPageExtracts } from "../pipeline/page-extracts.js";

/**
 * The parser VM's reading of each page text's HTML tables (scanDocumentTables), by page text; null for a page it did not
 * read. Given, a page with `<table` that is missing from it counts as unread (never scanned on the host).
 */
export type PageTableScans = ReadonlyMap<string, HtmlTableScan | null>;

function tableScanOf(text: string, scans: PageTableScans | undefined): HtmlTableScan | null | undefined {
  if (!scans || !hasHtmlTableMarkup(text)) return undefined;
  return scans.get(text) ?? null;
}

// Lightweight document-type classification using filename + extracted/canonical text heuristics.
// Emits a classification artifact and (optionally) a suggested parser playbook override per document.

/** A page whose extracted table is unreliable or leaked out of the tables (tableReliability): a model reads it, billed Rich. */
export const TABLE_UNRELIABLE_SIGNAL = "ocr-authorized:table-unreliable";
/**
 * A scan whose invisible OCR layer reads as fragments (doppler-page-facts-evidence.ts fragmentaryOcrLayer), as an OCR
 * engine writes it from a page turned on its side or upside down: its OCR read is a scanned-page read, with orientation.
 */
export const FRAGMENTARY_OCR_LAYER_SIGNAL = FRAGMENTARY_OCR_LAYER_REASON;
/**
 * Authorized by leak signals alone (TABLE_LEAK_SIGNALS on a page that is not a table-heavy page with an unreliable table):
 * counted against the document's tableLeakPageCap here, and read under the guard's `table-rescue` page budget.
 */
export const TABLE_LEAK_ONLY_SIGNAL = "table:leak-only";
/** A leak-qualified page past the document's cap: served from the extraction, recorded for telemetry. */
export const TABLE_LEAK_CAPPED_SIGNAL = "table:leak-capped";
/**
 * A page whose grids are unknown and whose other table evidence (its extractor's tables, aligned rows, a text-layer table
 * encoding) makes it table-heavy on its own (page-evidence.ts `tablesBesideGrids`), whatever its route: a table page
 * (lib/table-page-reader.ts isTablePage). Without it, unknown grids alone say nothing about a table being there.
 */
export const UNKNOWN_GRID_TABLE_SIGNAL = "grids-unknown:tables";
/**
 * The page's own extracted text holds a table (a Markdown pipe table or an HTML table the parser VM scanned, at least two
 * rows and two columns), whatever its route: a prose-led page, a form or a page without layout table evidence can still
 * carry one. A signal only: it changes no route or read by itself; Smartest reads such pages whole (table-page-reader.ts).
 */
export const TEXT_LAYER_TABLE_SIGNAL = "text-layer-table";
/**
 * The page's text holds a table (TEXT_LAYER_TABLE_SIGNAL) and Doppler's page facts state that it is confident in the grid of
 * every text-layer table on the page (`tableLayout.untrustedTables` is 0). Absent when the facts do not state the count:
 * an unknown count never reads as confident. A signal only.
 */
export const TEXT_LAYER_TABLES_TRUSTED_SIGNAL = "text-layer-tables-trusted";
/**
 * The page's text outside its tables reads as an index or a table of contents: at least INDEX_LAYOUT_MIN_LINES lines of
 * three or more words that each end in a page reference (`12`, `F-3`, `A-12`). The text layer keeps such a page as prose
 * lines, though it is a two-column table of entries and pages. A signal only: Smartest reads such pages whole
 * (table-page-reader.ts isSmartestTablePage).
 */
export const TEXT_LAYER_INDEX_SIGNAL = "text-layer-index";
export const INDEX_LAYOUT_MIN_LINES = 4;
/** An index entry is a short line; a longer one is prose, and is never split into words. */
const INDEX_LINE_MAX_CHARS = 240;
/** Three or more words, the last a page reference. */
const INDEX_ENTRY = /^\s*\S+\s+\S+.*\s(?:[A-Z]{1,2}-)?\d{1,3}\s*$/;

/** Whether lines of page text read as an index (TEXT_LAYER_INDEX_SIGNAL). Pure; linear in the lines it is given. */
export function readsAsIndex(lines: readonly string[]): boolean {
  let found = 0;
  for (const line of lines) {
    if (line.length <= INDEX_LINE_MAX_CHARS && INDEX_ENTRY.test(line) && ++found >= INDEX_LAYOUT_MIN_LINES) return true;
  }
  return false;
}
/**
 * Page facts know a ruled grid on the page (lib/page-evidence.ts `ruledGrids`): a drawn table with connected vertical and
 * horizontal rules. The table page reader takes such table pages (lib/table-page-reader.ts isTableReaderPage).
 */
export const RULED_GRID_SIGNAL = "grid:ruled";

export class ClassifyRouteStage implements Stage {
  readonly name = "classify-route";

  constructor(
    private readonly storage: ArtifactStore,
    private readonly runner: Pick<CommandRunner, "run"> | null = null,
    private readonly cfg?: Pick<Config, "pageRouterMode">,
  ) {}

  /**
   * Every candidate page text's HTML tables, scanned in the parser VM in one batched job per document (none when no page
   * holds `<table`): routing's table checks read these, never a host scan.
   */
  private async scanPageTables(text: string, pageCount: number, documentId: string, signal?: AbortSignal): Promise<PageTableScans> {
    const candidates = new Set([...(pageAlignedTexts(text, pageCount) ?? []), ...splitTextIntoPages(text, pageCount)].filter(hasHtmlTableMarkup));
    const texts = [...candidates];
    const { scans, stats } = await scanDocumentTables(texts, this.runner, { documentId, ...(signal ? { signal } : {}) });
    if (stats.pages > 0) {
      console.log(`[classify-route] document=${documentId} table-scan htmlPages=${stats.pages} unscanned=${stats.unscanned} vmCalls=${stats.vmCalls} vmMs=${stats.vmMs}`);
    }
    return new Map(texts.map((page, index) => [page, scans[index] ?? null]));
  }

  async run(state: import("../pipeline/pipeline.js").WorkflowState, signal?: AbortSignal): Promise<void> {
    await runDocuments(healthyDocuments(state), state.docConcurrency, async (document) => {
      const key = `${runArtifactRoot(state.run, document.userId)}/classify/${document.id}.json`;
      const artifactSlot = `${document.id}:classification`;

      await runDocumentStage(
        state,
        document,
        this.name,
        artifactSlot,
        "classification ready",
        async () => {
          const evidence = await this.loadEvidence(state, document);
          const imageEvidence = await this.loadPageImageEvidence(state, document.id);
          const routingV2 = resolveRunRoutingV2(state);
          const pageLayout = routingV2 ? await this.loadPageLayoutFacts(state, document.id) : null;
          const tableScans = await this.scanPageTables(evidence?.text ?? "", Math.max(1, document.pageCount), document.id, signal);
          const surface = buildAdaptiveRoutingDecisionSurface({
            documentId: document.id,
            filename: document.filename,
            text: evidence?.text ?? "",
            pageCount: Math.max(1, document.pageCount),
            evidence: evidence
              ? {
                  source: evidence.source,
                  artifactUri: evidence.artifactUri,
                }
              : imageEvidence
                  ? {
                      source: "page-image-evidence",
                      artifactUri: imageEvidence.artifactUri,
                    }
                  : null,
            pageImageEvidence: imageEvidence?.pages,
            drawnBytesPerPage: imageEvidence?.drawnBytesPerPage ?? null,
            ...(pageLayout ? { pageLayout } : {}),
            tableScans,
            routingV2,
            mixedRasterRegions: mixedRasterRegionsEnabled() && document.mimeType === "application/pdf"
              && state.run.pipeline.visionFallback && ladderSkipsOcr(state.run.pipeline)
              && !effectiveLadder(state.run.pipeline).active && effectivePageRouterMode(state, this.cfg) !== "active"
              && isPageTranscription({ vision: state.run.pipeline.vision, outputSchema: state.run.pipeline.outputSchema }),
            // Facts-routed table regions (lib/table-region.ts): Smartest, and Fastest when DOCSLURP_TABLE_REGION_READS is on.
            tableRegions: tableRegionReadsAllowed(state.run.pipeline) && tableRegionDocument(document.mimeType)
              && state.run.pipeline.visionFallback && effectivePageRouterMode(state, this.cfg) !== "active"
              && (captionTableReads(state, document.mimeType) ? "caption"
                : isPageTranscription({ vision: state.run.pipeline.vision, outputSchema: state.run.pipeline.outputSchema })),
            // Encoding-only rescues are for Vision. Fastest keeps its raster/OCR policy.
            encodingRouting: !ladderForbidsVision(state.run.pipeline) && readEncodingFactsRouting(),
            // OCR may record strip evidence without authorizing Vision's encoding rescues.
            ocrRasterMath: readEncodingFactsRouting() && effectiveLadder(state.run.pipeline).maxRung === "ocr"
              && (process.env.DOCSLURP_OCR_RASTER_MATH === "queued" ? "queued" : process.env.DOCSLURP_OCR_RASTER_MATH === "on"),
            tableRescue: !ladderForbidsVision(state.run.pipeline),
          });

          if (surface.status === "ready" && pageLayout) {
            for (const page of surface.pages) {
              if (pageLayout.get(page.pageNumber)?.tablePreview) page.signals.push(TABLE_PREVIEW_SIGNAL);
            }
          }
          await this.storage.putJson(key, surface);
          if (surface.status === "deferred") {
            return {
              artifactUri: this.storage.uri(key),
              stats: {
                skipped: true,
                reason: "extraction-evidence-unavailable",
                routingVersion: routingVersion(routingV2),
              },
            };
          }

          if (surface.suggestedPlaybook) {
            state.artifactLedger.recordDocument(document.id, "parser-playbook", surface.suggestedPlaybook);
          }

          // Table pages Smartest reads whole although no read was authorized for them (lib/table-page-reader.ts): the same
          // selection vision-extract's triage path makes, so stats and counters show them as `table-page` reads.
          const tablePageReads = routingV2 && document.mimeType === "application/pdf" && state.run.pipeline.visionFallback
            && smartestTableVisionAllowed(state.run.pipeline) && effectivePageRouterMode(state, this.cfg) !== "active"
            && isPageTranscription({ vision: state.run.pipeline.vision, outputSchema: state.run.pipeline.outputSchema })
            ? smartestTablePageReads(surface.pages, { pageCount: Math.max(1, document.pageCount) }).length
            : 0;
          // OCR-layer scan pages Smartest reads whole (lib/ocr-layer-page-reader.ts), after the table pages, as vision-extract selects them.
          const ocrLayerPageReads = routingV2 && document.mimeType === "application/pdf" && state.run.pipeline.visionFallback
            && smartestOcrLayerVisionAllowed(state.run.pipeline) && effectivePageRouterMode(state, this.cfg) !== "active"
            && isPageTranscription({ vision: state.run.pipeline.vision, outputSchema: state.run.pipeline.outputSchema })
            ? smartestOcrLayerPageReads(surface.pages, {
              pageCount: Math.max(1, document.pageCount),
              exclude: new Set(smartestTablePageReads(surface.pages, { pageCount: Math.max(1, document.pageCount) })),
            }).length
            : 0;
          // Math pages Smartest reads whole (lib/math-page-vision.ts), after the table and OCR-layer pages, as vision-extract selects them.
          const mathPageReads = routingV2 && document.mimeType === "application/pdf" && state.run.pipeline.visionFallback
            && smartestMathVisionAllowed(state.run.pipeline) && effectivePageRouterMode(state, this.cfg) !== "active"
            && isPageTranscription({ vision: state.run.pipeline.vision, outputSchema: state.run.pipeline.outputSchema })
            ? smartestMathPageReads(surface.pages, {
              pageCount: Math.max(1, document.pageCount),
              exclude: new Set([
                ...(smartestTableVisionAllowed(state.run.pipeline) ? smartestTablePageReads(surface.pages, { pageCount: Math.max(1, document.pageCount) }) : []),
                ...(smartestOcrLayerVisionAllowed(state.run.pipeline) ? smartestOcrLayerPageReads(surface.pages, { pageCount: Math.max(1, document.pageCount) }) : []),
              ]),
            }).length
            : 0;
          const decisions = summarizeRoutingDecisions(surface.pages, {
            intakePageCount: document.pageCount,
            measuredPages: imageEvidence?.pages.size ?? 0,
            imageEvidence: imageEvidence?.pages,
            tablePageReads,
            ocrLayerPageReads,
            mathPageReads,
          });
          // Page extract records: what routing learned about each page (tables, math, garbled layer, drawn, scanned).
          tagPageExtracts(state, document, routingPageTags(surface.pages, pageReadReason, BLANK_PAGE_SIGNAL));
          for (const [reason, count] of Object.entries(decisions.pagesReadByReason)) recordPagesRouted("read", reason, count);
          recordPagesRouted("blank", "blank", decisions.blankPages);
          recordPagesRouted("text", "text", Math.max(0, surface.pages.length - decisions.pagesRead - decisions.blankPages));
          console.log(
            `[classify-route] run=${state.run.id} document=${document.id} routing=${routingVersion(routingV2)} ` +
              `pages=${decisions.intakePages} measured=${decisions.measuredPages} read=${decisions.pagesRead} ` +
              `reasons=${JSON.stringify(decisions.pagesReadByReason)} blank=${decisions.blankPages} ` +
              `repeatedImagePages=${decisions.repeatedImagePages} textLayer=${JSON.stringify(decisions.textLayerVerdicts)} ` +
              `ocrChecked=${decisions.textLayerOcrChecked}`,
          );

          return {
            artifactUri: this.storage.uri(key),
            stats: {
              label: surface.label,
              confidence: surface.confidence,
              routingVersion: routingVersion(routingV2),
              suggestedPlaybook: surface.suggestedPlaybook,
              documentComplexity: surface.documentComplexity,
              visionPolicy: surface.visionPolicy,
              evidenceSource: surface.evidence.source,
              specializedContentKinds: surface.specializedContentSummary.map((entry) => entry.kind),
              nonStraightforwardPages: surface.pages.filter((page) => page.route !== "straightforward-text").length,
              // Ingest report: tables observed (heuristic, from the extracted text).
              tablePages: surface.pages.filter((page) => page.route === "table-heavy").length,
              // Of those, pages routed as tables because neither the walker nor the page facts knew their grids (#409).
              gridsUnknownPages: surface.pages.filter((page) => page.signals.includes("grids-unknown")).length,
              // What the routing decided, per document, so operators can see it in stage stats and SigNoz.
              ...decisions,
            }
          };
        },
        signal
      );
    });
  }

  private async loadEvidence(
    state: import("../pipeline/pipeline.js").WorkflowState,
    document: import("../models.js").Document
  ): Promise<{
    text: string;
    source: "canonical-document" | "markdown-manifest" | "extraction-contract";
    artifactUri: string;
  } | null> {
    // Prefer canonical document text when available
    const canonicalUri = state.artifactLedger.readDocument(document.id, "canonical-document");
    if (canonicalUri) {
      try {
        const key = keyFromStorageUri(canonicalUri, this.storage.bucket);
        if (key) {
          const json = (await this.storage.getJson(key)) as {
            stats?: { pageCount?: number };
            blocks?: Array<{ text?: string; pageNumber?: number | null; order?: number }>;
          } | null;
          const text = Array.isArray(json?.blocks)
            ? canonicalBlocksToPageText(json.blocks, Math.max(1, document.pageCount))
            : null;
          if (text && text.trim()) {
            return { text, source: "canonical-document", artifactUri: canonicalUri };
          }
        }
      } catch {
        // fall back
      }
    }

    // Else try markdown manifest pointer
    const md = state.artifactLedger.readDocument(document.id, "markdown-manifest");
    if (md) {
      try {
        const key = keyFromStorageUri(md, this.storage.bucket);
        if (key) {
          const json = (await this.storage.getJson(key)) as { textArtifactUri?: string } | null;
          const nested = json?.textArtifactUri;
          if (nested) {
            const mk = keyFromStorageUri(nested, this.storage.bucket);
            if (mk) {
              const bytes = await this.storage.getBytes(mk);
              const text = bytes.toString("utf8");
              if (text.trim()) {
                return { text, source: "markdown-manifest", artifactUri: nested };
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }

    const contractUri = state.artifactLedger.readDocument(document.id, "extraction-contract");
    if (contractUri) {
      try {
        const key = keyFromStorageUri(contractUri, this.storage.bucket);
        if (key) {
          const json = (await this.storage.getJson(key)) as { markdown?: string; rawText?: string } | null;
          const text = json?.markdown?.trim() ? json.markdown : json?.rawText;
          if (text?.trim()) {
            return { text, source: "extraction-contract", artifactUri: contractUri };
          }
        }
      } catch {
        // no usable extraction evidence
      }
    }

    return null;
  }

  /** Layout facts extract-markdown persisted (pdf-layout-facts@1); null when absent or unreadable, never invented. */
  private async loadPageLayoutFacts(
    state: import("../pipeline/pipeline.js").WorkflowState,
    documentId: string,
  ): Promise<Map<number, PageLayoutFacts> | null> {
    const artifactUri = state.artifactLedger.readDocument(documentId, "page-layout-facts");
    if (!artifactUri) return null;
    try {
      const key = keyFromStorageUri(artifactUri, this.storage.bucket);
      if (!key) return null;
      const pages = parsePageLayoutFacts(await this.storage.getJson(key));
      return pages.size > 0 ? pages : null;
    } catch {
      return null;
    }
  }

  private async loadPageImageEvidence(
    state: import("../pipeline/pipeline.js").WorkflowState,
    documentId: string,
  ): Promise<{ pages: Map<number, PageImageEvidence>; artifactUri: string; drawnBytesPerPage: number | null } | null> {
    const artifactUri = state.artifactLedger.readDocument(documentId, "page-image-evidence");
    if (!artifactUri) return null;
    try {
      const key = keyFromStorageUri(artifactUri, this.storage.bucket);
      if (!key) return null;
      const payload = (await this.storage.getJson(key)) as { pages?: unknown[]; drawnBytesPerPage?: unknown } | null;
      const pages = new Map<number, PageImageEvidence>();
      for (const entry of payload?.pages ?? []) {
        const page = parsePageImageEvidence(entry);
        if (page) pages.set(page.pageNumber, page);
      }
      const bytes = payload?.drawnBytesPerPage;
      const drawnBytesPerPage = typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
      return pages.size > 0 ? { pages, artifactUri, drawnBytesPerPage } : null;
    } catch {
      return null;
    }
  }
}

function parsePageImageEvidence(value: unknown): PageImageEvidence | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  const number = (field: string, max = Number.POSITIVE_INFINITY) => {
    const raw = entry[field];
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= max ? raw : null;
  };
  const pageNumber = number("pageNumber");
  const wordCount = number("wordCount");
  const imageCount = number("imageCount");
  const imageCoverage = number("imageCoverage", 1);
  const largestImageCoverage = number("largestImageCoverage", 1);
  if (
    pageNumber === null || !Number.isInteger(pageNumber) || pageNumber < 1 ||
    wordCount === null || imageCount === null || imageCoverage === null || largestImageCoverage === null
  ) {
    return null;
  }
  const textLayer = parseTextLayerEvidence(entry.textLayer);
  return { pageNumber, wordCount, imageCount, imageCoverage, largestImageCoverage,
    embeddedImageBytes: number("embeddedImageBytes", Number.MAX_SAFE_INTEGER),
    ...(entry.imagesKnown === false ? { imagesKnown: false } : {}),
    ...(number("anyImageCount") !== null ? { anyImageCount: number("anyImageCount")! } : {}),
    ...(number("repeatedImageCount") !== null ? { repeatedImageCount: number("repeatedImageCount")! } : {}),
    ...(number("scanLikeImageCoverage", 1) !== null ? { scanLikeImageCoverage: number("scanLikeImageCoverage", 1)! } : {}),
    ...(textLayer ? { textLayer } : {}) };
}

function parseTextLayerEvidence(value: unknown): PageTextLayerEvidence | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  if (entry.verdict !== "suspect" && entry.verdict !== "garbled") return null;
  return {
    verdict: entry.verdict,
    reasons: Array.isArray(entry.reasons) ? entry.reasons.filter((reason): reason is string => typeof reason === "string").slice(0, 8) : [],
    ...(typeof entry.matchesOcr === "boolean" || entry.matchesOcr === null ? { matchesOcr: entry.matchesOcr } : {}),
    source: entry.source === "extracted" ? "extracted" : "text-layer",
  };
}

export interface StructuredPageComplexityEvidence {
  textLength: number;
  textCoverage: number;
  hasSubstantialImages: boolean;
  imageCoverage: number;
  largestImageCoverage: number;
  fullPageImage: boolean;
  uncoveredVectorArea?: number;
  isGarbled: boolean;
  pageArea: number;
  needsOcr: boolean;
  reasons: string[];
}

export function buildAdaptiveRoutingDecisionSurface(args: {
  documentId: string;
  filename: string;
  text: string;
  pageCount: number;
  evidence: {
    source:
      | "canonical-document"
      | "markdown-manifest"
      | "extraction-contract"
      | "page-image-evidence";
    artifactUri: string;
  } | null;
  /**
   * Per-page layout evidence from a structured PDF parser (text and image coverage, garbling). No shipped extractor
   * produces it today (the parser that did was removed); routing then uses the raster evidence alone.
   */
  structuredComplexity?: Map<number, StructuredPageComplexityEvidence>;
  /** Raster evidence for sparse-text PDF pages (lib/page-image-evidence.ts). */
  pageImageEvidence?: Map<number, PageImageEvidence>;
  /** Structural page layout (pdf-layout-facts@1: placed images with stream facts and text overlap, tables with geometry). */
  pageLayout?: Map<number, PageLayoutFacts>;
  /** (File bytes - all embedded image bytes) / pages, from the raster evidence artifact. */
  drawnBytesPerPage?: number | null;
  /** Legacy vision routing v2 (lib/vision-routing-v2.ts). Off reproduces v1 routing. */
  routingV2?: boolean;
  /**
   * Read extractor math and table encoding facts (`pageLayout` pages' `encodings`) in evidence routing. Omitted: the
   * DOCSLURP_ENCODING_FACTS_ROUTING setting (routing/flags.ts readEncodingFactsRouting).
   */
  encodingRouting?: boolean;
  /** Record OCR math evidence. Queued mode can fill spare slots with additional native equations. */
  ocrRasterMath?: boolean | "queued";
  mixedRasterRegions?: boolean;
  /** Read the facts-routed table regions extraction attached to pages (`pageLayout` regions of kind `table`). */
  tableRegions?: boolean | "caption";
  /** Native table repair can request a model read only when the pipeline permits vision. */
  tableRescue?: boolean;
  /**
   * The parser VM's scans of the page texts' HTML tables (ClassifyRouteStage). Omitted, the tables are scanned
   * in-process, which the service profile refuses on the host.
   */
  tableScans?: PageTableScans;
}): AdaptiveRoutingDecisionSurface {
  const routingV2 = args.routingV2 === true;
  const hasPageEvidence =
    (args.structuredComplexity?.size ?? 0) > 0 || (args.pageImageEvidence?.size ?? 0) > 0 || (args.pageLayout?.size ?? 0) > 0;
  if ((!args.text.trim() && !hasPageEvidence) || !args.evidence) {
    return adaptiveRoutingDecisionSurfaceSchema.parse({
      status: "deferred",
      documentId: args.documentId,
      reason: "extraction-evidence-unavailable",
      pages: [],
    });
  }
  const { label, confidence, signals } = classifyTextAndFilename(args.text, args.filename, { routingV2 });
  const pageCount = Math.max(1, args.pageCount);
  const pages = routingV2
    ? capTableLeakPages(capEncodingReadPages(buildEvidencePages(args, pageCount), pageCount), pageCount)
    : buildLegacyPages(args, pageCount);
  const summary = summarizeAdaptiveRouting(pages);
  const specializedContentSummary = summarizeSpecializedContent(pages);
  const suggestedPlaybook = resolveAdaptivePlaybook({
    label,
    documentComplexity: summary.documentComplexity,
    dominantRoutes: summary.dominantRoutes,
  });
  const routing: AdaptiveRoutingArtifact = adaptiveRoutingArtifactSchema.parse({
    documentId: args.documentId,
    label,
    confidence,
    signals,
    suggestedPlaybook,
    documentComplexity: summary.documentComplexity,
    dominantRoutes: summary.dominantRoutes,
    visionPolicy: summary.visionPolicy,
    specializedContentSummary,
    pages,
  });
  return adaptiveRoutingDecisionSurfaceSchema.parse({
    ...routing,
    status: "ready",
    evidence: {
      ...args.evidence,
      characterCount: args.text.length,
      pageCount: Math.max(1, args.pageCount),
    },
  });
}


/** Routing v1 (runs started before evidence routing): text heuristics plus raster evidence, as it has always been. */
function buildLegacyPages(
  args: Parameters<typeof buildAdaptiveRoutingDecisionSurface>[0],
  pageCount: number,
): AdaptivePageRoutingEntry[] {
  const routingV2 = false;
  const hasPageAlignment = pageAlignedTexts(args.text, args.pageCount) !== null;
  const pageTexts = splitTextIntoPages(args.text, pageCount);
  const pageText = (pageNumber: number) => pageTexts[pageNumber - 1] ?? "";
  const documentWithoutText = !args.text.trim();
  const drawnContent = () =>
    documentWithoutText && args.drawnBytesPerPage != null && args.drawnBytesPerPage >= DRAWN_CONTENT_MIN_BYTES_PER_PAGE;
  return buildAdaptivePageRoutesFromTexts(pageTexts, pageCount, { routingV2, ...(args.tableScans ? { tableScans: args.tableScans } : {}) }).map((page) => {
    const complexity = args.structuredComplexity?.get(page.pageNumber);
    const imageEvidence = args.pageImageEvidence?.get(page.pageNumber);
    if (!complexity && !imageEvidence) return page;
    const evidenceDecision = complexity
      ? authorizeStructuredOcr(complexity, pageText(page.pageNumber), imageEvidence, hasPageAlignment)
      : authorizeRasterPageOcr(imageEvidence!);
    const ocrDecision: AdaptiveOcrDecision =
      evidenceDecision.signals.includes(BLANK_PAGE_SIGNAL) && drawnContent()
        ? { authorized: true, confidence: 0.7, signals: [DRAWN_CONTENT_SIGNAL] }
        : evidenceDecision;
    if (!ocrDecision.authorized) {
      if (ocrDecision.signals.includes(BLANK_PAGE_SIGNAL)) {
        return { ...page, confidence: Math.max(page.confidence, ocrDecision.confidence), signals: [...page.signals, ...ocrDecision.signals], ocrDecision };
      }
      if (!complexity) return { ...page, signals: [...page.signals, ...ocrDecision.signals] };
      return { ...page, signals: [...page.signals, ...ocrDecision.signals], ocrDecision };
    }
    return {
      ...page,
      route: "handwriting-or-degraded" as const,
      extractorHint: "vision-rescue" as const,
      confidence: Math.max(page.confidence, ocrDecision.confidence),
      signals: [...page.signals, ...ocrDecision.signals],
      ocrDecision,
    };
  });
}

/**
 * Evidence routing: whether a page is read by a model comes from facts about the PDF page alone (`decidePageRaster`:
 * native words from the text layer, significant non-repeated images, the text layer's own quality, drawn content).
 * Text routes still label pages for the report (tables, forms, formulas, code) but never authorize or veto a read.
 * Page boundaries must be known: with text that does not line up with the page count, labels are not made.
 */
function buildEvidencePages(
  args: Parameters<typeof buildAdaptiveRoutingDecisionSurface>[0],
  pageCount: number,
): AdaptivePageRoutingEntry[] {
  const aligned = pageAlignedTexts(args.text, pageCount);
  const texts = aligned ?? Array.from({ length: pageCount }, () => "");
  const evidence = args.pageImageEvidence;
  // The document has no text layer worth the name and its bytes, less its images, say the pages are drawn.
  let nativeWordTotal = 0;
  let allPagesKnown = (evidence?.size ?? 0) >= pageCount;
  for (let page = 1; page <= pageCount && allPagesKnown; page += 1) {
    const entry = evidence?.get(page);
    if (!entry) allPagesKnown = false;
    else nativeWordTotal += entry.wordCount;
  }
  const documentWithoutText = allPagesKnown && nativeWordTotal / pageCount < DRAWN_TEXT_MAX_WORDS_PER_PAGE;
  const drawnBytes = args.drawnBytesPerPage != null && args.drawnBytesPerPage >= DRAWN_CONTENT_MIN_BYTES_PER_PAGE;
  const encodingRouting = args.encodingRouting ?? readEncodingFactsRouting();
  let remainingRegions = MAX_MIXED_RASTER_REGIONS;
  let remainingTableRegions = args.tableRegions ? maxTableRegions() : 0;
  return texts.map((text, index) => {
    const pageNumber = index + 1;
    const layout = args.pageLayout?.get(pageNumber);
    const encodings = encodingRouting ? layout?.encodings ?? null : null;
    const classify = (withEncodings: PageEncodingRoute | null) =>
      classifyAdaptivePage(pageNumber, text, { routingV2: true, layout: layout ?? null, encodings: withEncodings, ...(args.tableScans ? { tableScans: args.tableScans } : {}) });
    // An invisible OCR layer over a page-sized scan is marked, whatever the route: Smartest reads it whole
    // (lib/ocr-layer-page-reader.ts); every other option serves the layer as before.
    const ocrLayerScan = isOcrLayerScan(layout);
    const imageEvidence = evidence?.get(pageNumber);
    const largestImageCoverage = imageEvidence && imageEvidence.imagesKnown !== false
      ? imageEvidence.largestImageCoverage : layout?.largestImageCoverage ?? 0;
    const nativeWordCount = imageEvidence?.wordCount ?? layout?.words;
    const fullPageScan = ocrLayerScan || (nativeWordCount === 0 && largestImageCoverage >= OCR_LAYER_SCAN_MIN_COVERAGE);
    const marked = (entry: AdaptivePageRoutingEntry) => {
      const scanSignals = ocrLayerScan ? [OCR_LAYER_SCAN_SIGNAL] : [];
      // Its OCR layer reads as fragments: the OCR engine reads the scan again, upright (vision-extract scannedOcrPages).
      if (imageEvidence?.textLayer?.reasons?.includes(FRAGMENTARY_OCR_LAYER_REASON)) scanSignals.push(FRAGMENTARY_OCR_LAYER_SIGNAL);
      // Targeted Auto rescan evidence for invisible OCR-layer scans with math, table, or OCR corruption.
      if (ocrLayerScan && aligned && text.trim() && imageEvidence?.textLayer?.verdict !== "garbled"
          && autoOcrLayerRescanCandidate(entry, text, layout?.encodings)) {
        scanSignals.push(AUTO_OCR_LAYER_RESCAN_SIGNAL);
      }
      // Evidence only. OCR decides independently whether its own reader may read these pixels.
      // Only let `actualtext-tex` / `mathml` / `alt-tex` suppress recovery when the extracted text actually carries
      // authored math delimiters/commands; otherwise formulas dropped from `/ActualText` still qualify for rescue.
      // Gate on RASTER_MATH_MAX_CHARS (matching recoveredFormulas) before scanning so oversized pages never do
      // unbounded work or trigger a reader dispatch that recovery would necessarily reject.
      const facts = layout?.encodings;
      if (args.ocrRasterMath && aligned && text.trim() && text.length <= RASTER_MATH_MAX_CHARS && !fullPageScan && facts) {
        const hasSourceMathFlag = facts.mathFlags.some(flag => flag === "actualtext-tex" || flag === "mathml" || flag === "alt-tex");
        const sourceMathExtracted = hasSourceMathFlag && hasAuthoredMathOrCode(text);
        if (!sourceMathExtracted) {
          const unreadableMath = facts.math === "vision"
            || facts.mathFlags.includes("raster-strips")
            || facts.mathFlags.includes("glyph-outlines")
            || facts.mathFlags.includes("type3-bitmap-font")
            || hasSourceMathFlag;
          const hasTableFacts = facts.table !== "none" || facts.rasterTableCandidate;
          if (unreadableMath || hasFlattenedMath(facts, text, { allowTables: true })) {
            scanSignals.push(RASTER_MATH_SIGNAL);
          } else if (args.ocrRasterMath === "queued" && mathCandidateText(text)) {
            const strongDopplerMath = facts.mathGrid
              || facts.mathFlags.some((flag) => flag === "stacked-math" || flag === "math-matrix");
            const generalMath = !hasTableFacts && (
              isMathPage(entry)
              || facts.plainUnicodeMath >= TEXT_MATH_CHARS_MIN_BUCKET
              || (facts.math === "text" && /[=∈∉∋∝∼≃≈≅≡≠≤≥⊂⊆⊃⊇→↔⇒⇔∑∫√∂∇∏]/u.test(text))
            );
            if (strongDopplerMath || generalMath) {
              scanSignals.push(OCR_EQUATION_SIGNAL);
            }
          }
        }
      }
      // An image scan may have no font facts. Use only a dense combination
      // of equation structure and math operators from its first transcript.
      // Keep the queued reader's ordinary admission and corroboration gates.
      if (args.ocrRasterMath === "queued" && aligned && text.length <= RASTER_MATH_MAX_CHARS &&
          (fullPageScan || facts?.math === "none") && !scanSignals.includes(OCR_EQUATION_SIGNAL) &&
          !scanSignals.includes(RASTER_MATH_SIGNAL) && !layout?.mixedRasterRegion &&
          !facts?.rasterTableCandidate && (!facts || facts.table === "none") &&
          !/<table\b|\|/i.test(text) && countMatches(text, /[∑∫√∂∇∏∞∈∉⊆∩∪]/g) >= 3 &&
          flattenedMath(text)) {
        scanSignals.push(OCR_EQUATION_SIGNAL);
      }
      // A recogniser has no formula model, so a scanned equation page often keeps none of its operators. Its line
      // layout still shows the equations (lib/scan-equation-layout.ts). Same queued read, cap and corroboration.
      if (args.ocrRasterMath === "queued" && aligned && fullPageScan && !ocrLayerScan && text.trim() &&
          !scanSignals.includes(OCR_EQUATION_SIGNAL) && !scanSignals.includes(RASTER_MATH_SIGNAL) &&
          !/<table\b/i.test(text) && mathCandidateText(text) && scanHasEquationLayout(text)) {
        scanSignals.push(OCR_EQUATION_SIGNAL, SCAN_EQUATION_LAYOUT_SIGNAL);
      }
      // Leave recognizable math and forms to their existing model paths. This signal is evidence only.
      if (fullPageScan && (entry.route === "straightforward-text" || entry.route === "handwriting-or-degraded") &&
          !entry.specializedContent?.length && !layout?.encodings?.mathFlags.length && !layout?.mixedRasterRegion) {
        scanSignals.push(FULL_PAGE_SCAN_SIGNAL);
      }
      return scanSignals.length ? { ...entry, signals: [...entry.signals, ...scanSignals] } : entry;
    };
    const page = marked(classify(encodings));
    // The page as it is without extractor encoding facts: what a capped encoding read falls back to (capEncodingReadPages).
    const pageWithoutEncodings = encodings ? marked(classify(null)) : page;
    const complexity = args.structuredComplexity?.get(pageNumber);
    // A table region alone (extraction attaches it under fewer gates than this stage reads it) never makes the layout known.
    const allowTable = args.tableRegions === "caption" ? isCaptionTableRegion(layout?.mixedRasterRegion) : args.tableRegions;
    const layoutKnown = layout !== undefined && (layout.images !== null ||
      (layout.mixedRasterRegion !== undefined && (layout.mixedRasterRegion.kind !== "table" || allowTable)));
    if (!complexity && !imageEvidence && !layoutKnown) return aligned ? page : { ...page, signals: [...page.signals, "page-text-unknown"] };
    const nativeText = aligned ? text : "";
    const words = imageEvidence?.wordCount ?? (complexity || layoutKnown ? (layout?.words ?? pageEvidenceWordCount(nativeText)) : null);
    // OCR of a render found words on a page whose layer has none and that holds no image: the words are drawn.
    const ocrWordsOnBarePage = aligned !== null && imageEvidence !== undefined && imageEvidence.wordCount === 0 &&
      imageEvidence.imageCount === 0 && pageEvidenceWordCount(text) >= DRAWN_TEXT_MIN_WORDS;
    const uncoveredVectors = complexity ? (complexity.uncoveredVectorArea ?? 0) / Math.max(1, complexity.pageArea) >= 0.05 : false;
    const textLayer = imageEvidence?.textLayer ??
      (complexity?.isGarbled ? { verdict: "garbled" as const, reasons: ["structured-parser-garbled"], source: "text-layer" as const } : null);
    const images = imageEvidence
      ? imageEvidence.imagesKnown === false ? null : { count: imageEvidence.imageCount, coverage: imageEvidence.imageCoverage, largestCoverage: imageEvidence.largestImageCoverage, scanLikeCoverage: imageEvidence.scanLikeImageCoverage ?? null }
      : complexity
        ? { count: complexity.hasSubstantialImages ? 1 : 0, coverage: complexity.imageCoverage, largestCoverage: complexity.largestImageCoverage }
        : null;
    const decision = decidePageRaster({
      nativeWords: words,
      images,
      textLayer: textLayer ? { verdict: textLayer.verdict, matchesOcr: textLayer.matchesOcr ?? null } : null,
      drawnContent: ocrWordsOnBarePage || uncoveredVectors || (documentWithoutText && drawnBytes),
      layoutImages: layout?.images ?? null,
    });
    // A facts-routed table region (extraction attached it): a text page whose route would drop the table, or a scanned page
    // whose OCR text flattened one. Never with a whole-page read of the page (that read has the table already).
    const tableRegion = allowTable && aligned !== null && nativeText.trim() && layout?.mixedRasterRegion?.kind === "table"
      ? layout.mixedRasterRegion : null;
    // A table region extraction attached is never a mixed raster region: without table reads (or past their cap) the page
    // keeps the mixed region its layout holds, as it would have without table regions.
    const region = args.mixedRasterRegions && aligned !== null && nativeText.trim() && layout
      && (!textLayer || textLayer.verdict === "ok")
      && (!decision.read || decision.signals.includes(MIXED_SCAN_IMAGE_SIGNAL))
      ? (layout.mixedRasterRegion?.kind === "table" ? null : layout.mixedRasterRegion) ?? discoverMixedRasterRegion(layout) : null;
    const yieldEvidence = complexity && aligned !== null && !decision.read
      ? pageTextYield(nativeText, complexity.textLength) : null;
    const yieldDeficit = yieldEvidence?.substantialDeficit === true && complexity !== undefined && !complexity.isGarbled &&
      Number.isFinite(complexity.textCoverage) && complexity.textCoverage >= 0.05 && complexity.textCoverage <= 1;
    const baseDecision: AdaptiveOcrDecision = yieldDeficit
      ? {
          authorized: true,
          confidence: 0.8,
          signals: [
            "ocr-authorized:structured-text-yield-deficit",
            `text-yield:expected-chars=${yieldEvidence!.expectedCharacters}:actual-chars=${yieldEvidence!.actualCharacters}:actual-utf8-bytes=${yieldEvidence!.actualTextBytes}`,
          ],
        }
      : { authorized: decision.read, confidence: decision.confidence, signals: decision.signals };
    // extractor encoding facts may add a read (never remove one): a read of their own, or a table-unreliable read on a table
    // route only they added. Either is capped per document (capEncodingReadPages); a capped page is the page as it is
    // without the encodings (its route, hint and decision), so it neither reads nor carries their vision-rescue hint.
    // Never replace an existing crop or a table repair with an optional whole-page formula read.
    const mathText = region || tableRegion || layout?.mixedRasterRegion || page.route === "table-heavy" ? "" : nativeText;
    const withEncoding = encodingReadDecision(baseDecision, encodings, mathText);
    const finished = finishEvidencePage(page, withEncoding);
    // A caption requested solely because of outlined table cells cannot transcribe them.
    // Preserve independent whole-page reads (e.g. a scan or figure) and the ordinary encoding cap.
    const captionOutline = args.tableRegions === "caption" && remainingTableRegions > 0 &&
      finished.ocrDecision?.signals.includes(ENCODING_TABLE_READ_SIGNAL);
    if (tableRegion && (captionOutline || tableRegion.source === "scan" || !finished.ocrDecision?.authorized)) {
      // The scan's whole-page read was its OCR during extraction: the region is the only further read, never a second page read.
      const ocrDecision = { authorized: false, confidence: 0.9, signals: ["ocr-not-authorized:scoped-raster"] };
      if (remainingTableRegions > 0) {
        remainingTableRegions -= 1;
        return { ...page, ocrDecision, mixedRasterRegion: tableRegion, signals: [...page.signals, TABLE_REGION_SIGNAL, `table-region:${tableRegion.source ?? "facts"}`] };
      }
      // Past the cap the page is routed as it would be without table regions: its mixed raster region, or its route.
      if (!region) return { ...finished, signals: [...finished.signals, "table-region-capped"] };
    }
    if (region && (!withEncoding.authorized || withEncoding.signals.every((signal) => signal === MIXED_SCAN_IMAGE_SIGNAL))
        && (!finished.ocrDecision?.authorized || withEncoding.authorized)) {
      // A crop never authorizes whole-page OCR or vision, even after the crop budget is exhausted.
      const ocrDecision = { authorized: false, confidence: 0.9, signals: ["ocr-not-authorized:scoped-raster"] };
      if (remainingRegions <= 0) return { ...page, ocrDecision, signals: [...page.signals, "mixed-raster-region-capped"] };
      remainingRegions -= 1;
      return { ...page, ocrDecision, mixedRasterRegion: region, signals: [...page.signals, MIXED_RASTER_REGION_SIGNAL] };
    }
    if (!encodings) return finished;
    const declined = finishEvidencePage(pageWithoutEncodings, baseDecision);
    // A read the page has without the encodings is independent of them only when it is not itself capped: a leak-only
    // table read (UNCAPPED, capTableLeakPages) is a capped selection, not an authorization. Treating it as independent let
    // a page whose encodings turned a leak-only read into a table-route read escape both caps.
    // Such a page is an encoding read; if the encoding cap drops it, it falls back to the leak-only read, which the table
    // cap then counts.
    const declinedIndependent = declined.ocrDecision?.authorized === true && (declined as { [UNCAPPED]?: unknown })[UNCAPPED] === undefined;
    // An independent table repair already authorizes this read. Keep its decision when encoding evidence
    // would replace it: the executor also recognizes legacy encoding signals without an explicit budget stamp.
    // Otherwise these repairs consume the slots reserved for pages that only encoding evidence can recover.
    if (declinedIndependent && withEncoding !== baseDecision) return declined;
    if (finished.ocrDecision?.authorized !== true || declinedIndependent) return finished;
    return {
      ...finished,
      [ENCODING_UNCAPPED]: {
        page: { ...declined, signals: [...declined.signals, ENCODING_READ_CAPPED_SIGNAL] },
        flattened: withEncoding.signals.includes(FLATTENED_MATH_SIGNAL),
        damaged: withEncoding.signals.includes(DAMAGED_PROSE),
        noNativeText: (words ?? 0) === 0,
        unreadable: encodings?.unreadableMathGlyphs ?? 0,
      },
    };

    function finishEvidencePage(page: AdaptivePageRoutingEntry, ocrDecision: AdaptiveOcrDecision): AdaptivePageRoutingEntry {
    // A born-digital table page is served from the extractor's table unless that table is unreliable (after the structural
    // repairs extract-markdown made): then a model reads the page. A table that leaked out of the extracted tables (rows
    // written as text, a header without its body, merged numeric columns) qualifies any page, table-heavy or not.
    const tableSignals = args.tableRescue !== false && !ocrDecision.authorized && aligned !== null
      ? tableReliability(text, TABLE_LEAK, tableScanOf(text, args.tableScans)).filter((signal) => page.route === "table-heavy" || TABLE_LEAK_SIGNALS.has(signal))
      : [];
    if (tableSignals.length > 0) {
      const leakOnly = !(page.route === "table-heavy" && tableSignals.some((signal) => !TABLE_LEAK_SIGNALS.has(signal)));
      return {
        ...page,
        extractorHint: "vision-rescue" as const,
        signals: [...page.signals, ...ocrDecision.signals, ...tableSignals],
        ocrDecision: { authorized: true, confidence: 0.7, signals: [TABLE_UNRELIABLE_SIGNAL, ...tableSignals, ...(leakOnly ? [TABLE_LEAK_ONLY_SIGNAL] : [])] },
        // What the page is without the leak read, for capTableLeakPages.
        ...(leakOnly ? { [UNCAPPED]: { ...page, signals: [...page.signals, ...ocrDecision.signals, ...tableSignals, TABLE_LEAK_CAPPED_SIGNAL], ocrDecision } } : {}),
      };
    }
    if (!ocrDecision.authorized) {
      return { ...page, signals: [...page.signals, ...ocrDecision.signals], ocrDecision };
    }
    return {
      ...page,
      // OCR text that keeps visible structure (numeric rows, field labels, equations) keeps its route, so the
      // ingest report counts the table; any other page a model reads is degraded.
      // A read the encodings asked for keeps the page's own route (a code page stays a code page).
      route: STRUCTURED_TEXT_ROUTES.has(page.route) || ocrDecision.signals.some((signal) => signal === ENCODING_MATH_READ_SIGNAL || signal === ENCODING_TABLE_READ_SIGNAL)
        ? page.route : ("handwriting-or-degraded" as const),
      extractorHint: "vision-rescue" as const,
      confidence: Math.max(page.confidence, ocrDecision.confidence),
      // A layer that only misses some letters is still text to fall back to: it is not marked as garbled text.
      signals: [...page.signals, ...ocrDecision.signals, ...(ocrDecision.signals.includes(GARBLED_TEXT_LAYER_SIGNAL) || decision.kind === "garbled-text-layer"
        ? [textLayer?.reasons?.includes(UNMAPPED_GLYPH_REASON) ? UNMAPPED_GLYPH_REASON : "garbled-text"] : [])],
      ocrDecision,
    };
    }
  });
}

const UNCAPPED = Symbol("table-leak-uncapped");
const ENCODING_UNCAPPED = Symbol("encoding-read-uncapped");

/**
 * At most encodingReadPageCap(pageCount) pages of a document are read because extractor encoding facts alone asked for it
 * (math only a read recovers, tables drawn as outlines): pages with no native text first, then the most unreadable math
 * glyphs, then page order. Flattened formulas use only leftover slots. The rest keep the decision they had without the encodings (signal `encoding-read-capped`);
 * the capped pages are logged.
 */
function capEncodingReadPages(pages: AdaptivePageRoutingEntry[], pageCount: number): AdaptivePageRoutingEntry[] {
  type Uncapped = { page: AdaptivePageRoutingEntry; damaged: boolean; flattened: boolean; noNativeText: boolean; unreadable: number };
  type Capped = AdaptivePageRoutingEntry & { [ENCODING_UNCAPPED]?: Uncapped };
  const reads = (pages as Capped[])
    .map((page, index) => ({ index, uncapped: page[ENCODING_UNCAPPED] }))
    .filter((entry): entry is { index: number; uncapped: Uncapped } => entry.uncapped !== undefined)
    .sort((a, b) =>
      Number(a.uncapped.damaged) - Number(b.uncapped.damaged) ||
      Number(a.uncapped.flattened) - Number(b.uncapped.flattened) ||
      Number(b.uncapped.noNativeText) - Number(a.uncapped.noNativeText) ||
      b.uncapped.unreadable - a.uncapped.unreadable || a.index - b.index);
  const cap = encodingReadPageCap(pageCount);
  const dropped = new Set(reads.slice(cap).map(({ index }) => index));
  if (dropped.size) {
    const capped = [...dropped].sort((a, b) => a - b).map((index) => pages[index]!.pageNumber);
    console.log(`[classify-route] encoding-read cap=${cap} pages=${reads.length} capped=${dropped.size} cappedPages=${capped.slice(0, 50).join(",")}${capped.length > 50 ? ",..." : ""}`);
  }
  return (pages as Capped[]).map((page, index) => {
    const { [ENCODING_UNCAPPED]: uncapped, ...kept } = page;
    if (!uncapped) return kept;
    if (dropped.has(index)) return uncapped.page;
    // The read exists only because of the encodings: say so on the decision, so execution admits it under the guard's
    // durable `encoding-read` budget (vision-extract legacyPageHints) and not as an ordinary page read. This cap holds for one
    // routing decision; the guard's holds across retries, restarts and re-routed facts.
    return kept.ocrDecision ? { ...kept, ocrDecision: { ...kept.ocrDecision, signals: [...kept.ocrDecision.signals, ENCODING_READ_ONLY_SIGNAL] } } : kept;
  });
}

/** Pages a document may have read on extractor encoding facts alone: the table-leak cap's shape (TABLE_LEAK_PAGE_CAP). */
export function encodingReadPageCap(pageCount: number): number {
  return tableLeakPageCap(pageCount);
}

/** Signals of encoding routing (Doppler math and table encoding facts, DOCSLURP_ENCODING_FACTS_ROUTING). */
export const ENCODING_READ_CAPPED_SIGNAL = "encoding-read-capped";
/** On a read extractor encoding facts alone authorized (and the per-document cap kept): read under the guard's `encoding-read` budget. */
export const ENCODING_READ_ONLY_SIGNAL = "encoding-read-only";

/**
 * The durable budget a triaged page's read is admitted under, from its routing decision: `encoding-read` for a read the
 * encodings alone authorized (ENCODING_READ_ONLY_SIGNAL), `table-rescue` for one table-leak signals alone authorized
 * (TABLE_LEAK_ONLY_SIGNAL), else none (an ordinary page read). The one rule for triage hints, route plans and page tasks.
 */
export function readBudgetOf(page: { ocrDecision?: { authorized?: boolean; signals: readonly string[] } | null }): "encoding-read" | "table-rescue" | null {
  const signals = page.ocrDecision?.signals ?? [];
  // The direct authorization signals also identify this budget in artifacts written before the explicit stamp.
  if (signals.includes(ENCODING_READ_ONLY_SIGNAL) ||
      signals.includes(ENCODING_MATH_READ_SIGNAL) ||
      signals.includes(ENCODING_TABLE_READ_SIGNAL)) return "encoding-read";
  if (signals.includes(TABLE_LEAK_ONLY_SIGNAL)) return "table-rescue";
  return null;
}

/** The stricter of two budgets: an encoding read over a table rescue over none. */
export function stricterReadBudget(a: "encoding-read" | "table-rescue" | null | undefined, b: "encoding-read" | "table-rescue" | null | undefined): "encoding-read" | "table-rescue" | null {
  return a === "encoding-read" || b === "encoding-read" ? "encoding-read" : a === "table-rescue" || b === "table-rescue" ? "table-rescue" : null;
}
export const OCR_EQUATION_SIGNAL = "ocr-equation-candidate";
/** Beside OCR_EQUATION_SIGNAL when the candidate came from a scan transcript's line layout, not from its symbols. */
export const SCAN_EQUATION_LAYOUT_SIGNAL = "scan-equation-layout";
export const RASTER_MATH_SIGNAL = "encoding-raster-math";
export const ENCODING_MATH_GRID_SIGNAL = "encoding-math-grid";
export const ENCODING_RASTER_TABLE_SIGNAL = "encoding-table-raster-candidate";
const FLATTENED_MATH_SIGNAL = "encoding-math-read:flattened";
export const ENCODING_MATH_READ_SIGNAL = "ocr-authorized:encoding-math-unreadable";
export const ENCODING_TABLE_READ_SIGNAL = "ocr-authorized:encoding-table-outlines";

/** `encoding-table:<flags>`: the table encodings that put a page on the table path. */
function encodingTableSignal(encodings: PageEncodingRoute): string {
  const flags = encodings.tableFlags.filter((flag) => TEXT_LAYER_TABLE_FLAGS.includes(flag) || VISION_TABLE_FLAGS.includes(flag));
  return `encoding-table:${flags.join("+")}`;
}

// Broken font maps can turn ligatures into a digit ("con9rm") and
// split suffixes ("opera ng"). Neither part numbers nor whitespace alone
// justify an extra read. Keep the existing encoding budget and crop gates.
const DAMAGED_PROSE = "ocr-authorized:encoding-damaged-prose";
function damagedProse(text: string): boolean {
  if (text.length < 400 || text.length > PAGE_SCAN_MAX_CHARS || /<table\b|```|\|/i.test(text)) return false;
  const substitutions = new Set<string>();
  const splits = new Set<string>();
  for (const match of text.matchAll(/\b[a-z]*\d[a-z]{2,}\b/g)) substitutions.add(match[0]);
  if (substitutions.size < 3) return false;
  for (const match of text.matchAll(/\b[a-z]{2,}[ \t]+(?:ng|ons|onal|onally|vity|ve)\b/g)) {
    splits.add(match[0]);
  }
  return splits.size >= 3;
}

/**
 * A selectable layer can have perfectly readable glyphs but lose the layout of formulas.
 * Require repeated relations and structural symbols beyond
 * minus signs and comparisons. Preserve authored math, tables and code. Never infer math
 * from Greek prose, numeric columns or a handful of scientific units alone.
 */
function hasFlattenedMath(encodings: PageEncodingRoute, nativeText: string, options: { allowTables?: boolean } = {}): boolean {
  if (!nativeText || nativeText.length > PAGE_SCAN_MAX_CHARS) return false;
  if (!options.allowTables && (encodings.table !== "none" || encodings.rasterTableCandidate || /<table\b|\|[ \t]*:?-{3,}:?[ \t]*\|/i.test(nativeText))) return false;
  if (encodings.math !== "text" || !encodings.mathFlags.some(flag => flag === "text-math" || flag === "stacked-math" || flag === "plain-unicode-math")) return false;
  // Strip HTML table tags (keeping cell text) only when Doppler already confirms math encodings on the page,
  // so aligned equations wrapped in `<table>` still evaluate cleanly. Input length is already bounded above.
  const scanText = options.allowTables && nativeText.includes("<table") ? nativeText.replace(/<\/?(?:table|thead|tbody|tfoot|tr|td|th)\b[^<>]{0,256}>/gi, " ") : nativeText;
  return flattenedMath(scanText);
}

function hasBoundedDelimitedSpan(
  text: string,
  open: string,
  close: string,
  maxBodyChars: number,
  allowNewlines: boolean,
): boolean {
  let nextClose = -1;
  let nextNewline = -1;
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(open, pos);
    if (start === -1) return false;
    const bodyStart = start + open.length;
    if (nextClose < bodyStart) {
      nextClose = text.indexOf(close, bodyStart);
      if (nextClose === -1) return false;
    }
    const bodyLen = nextClose - bodyStart;
    if (bodyLen >= 1 && bodyLen <= maxBodyChars) {
      if (allowNewlines) return true;
      if (nextNewline < bodyStart) nextNewline = text.indexOf("\n", bodyStart);
      if (nextNewline === -1 || nextNewline > nextClose) return true;
    }
    pos = bodyStart;
  }
  return false;
}

function hasAuthoredMathOrCode(text: string): boolean {
  if (!text || text.length > PAGE_SCAN_MAX_CHARS) return false;
  // Fenced code blocks at line start.
  if (/^[ \t]*(?:```|~~~)/m.test(text)) return true;
  // Authored MathML or explicit LaTeX math environments/commands.
  if (/<math\b|\\(?:begin\{(?:equation|align|gather|multline|eqnarray|math|displaymath)\*?\}|frac\b|sqrt\b)/i.test(text)) return true;
  // Balanced LaTeX inline/display delimiters scanned with monotonic cursors (strictly O(N)).
  if (hasBoundedDelimitedSpan(text, "\\(", "\\)", 512, false)) return true;
  if (hasBoundedDelimitedSpan(text, "\\[", "\\]", 1024, true)) return true;
  if (hasBoundedDelimitedSpan(text, "$$", "$$", 1024, true)) return true;
  if (text.includes("$")) {
    const inlineMath = /(?<![\\\d])\$(?![ \t])([^$\n]{1,256})(?<![ \t\\])\$(?!\d)/g;
    const inlineBody = /^[a-zA-Z]$|[=^_<>]|\\[a-zA-Z]+|[a-zA-Z][ \t]*[+\-*/=<>]|\d[ \t]*[+\-*/=<>][ \t]*\d/;
    const currencySpan = /^\d[\d,.\s]*(?:(?:to|and|per|for|or|[-–—])\s+\$?[\d,.]+|[a-zA-Z]{2,}\b)?$/i;
    for (let m = inlineMath.exec(text); m !== null; m = inlineMath.exec(text)) {
      const body = m[1]!;
      if (inlineBody.test(body) && !currencySpan.test(body)) return true;
    }
  }
  return false;
}

function mathCandidateText(text: string): boolean {
  if (!text || text.length > PAGE_SCAN_MAX_CHARS) return false;
  // A Markdown link can escape a bracketed label. Ignore short plain labels inside links for delimiter checks.
  const guarded = text.includes("\\[") ? text.replace(
    /(\[[^\[\]\\\n]{0,160})\\\[[a-zA-Z.-]{2,40}\\\](?=[^\[\]\\\n]{0,160}\]\()/g, "$1",
  ) : text;
  return !hasAuthoredMathOrCode(guarded);
}

function flattenedMath(text: string): boolean {
  if (!mathCandidateText(text)) return false;
  const relations = countMatches(text, /[=∈∉∋∝∼≃≈≅≡≠≤≥⊂⊆⊃⊇→↔⇒⇔]/g);
  if (relations < 3) return false;
  // A single integral, radical, summation, or tall bracket/brace piece can lose its structure even when
  // the surrounding notation uses mostly ASCII relations.
  if (/[∑∫√∂∇∏\u23a1-\u23ad]/.test(text) || hasDistinctTerms(text, /[∈∉⊂⊆∩∪∀∃]/g, 2)) return true;
  // A flattened script can appear as an index fused to a variable, or as
  // adjacent mathematical letters. Require repeated algebra in addition to
  // relations, so a column of comparisons or Greek prose alone cannot qualify.
  if (relations >= 6) {
    if (/[∈∉∥⊥∞]/.test(text) &&
        countMatches(text, /(?:\b[a-zA-Z]|[α-ωΑ-Ω])(?:\d+\b|\([a-zA-Zα-ωΑ-Ω])/g) >= 4) return true;
    // Mathematical Alphanumeric Symbols separated by a space can be displaced powers.
    if (countMatches(text, /[\u{1d400}-\u{1d7cb}] [\u{1d400}-\u{1d7cb}]/gu) >= 4) return true;
  }
  return relations >= 4 &&
    countMatches(text, /[\u2200-\u22ff]/g) >= 12 &&
    hasDistinctTerms(text, /[\u2200-\u22ff]/g, 2) &&
    countMatches(text, /[∀∃∅∇∈∉∋∏∑√∞∫∂∧∨∩∪⊂⊆⊃⊇⊕⊗]/g) >= 3;
}

/**
 * The page-image decision with extractor encoding facts added (evidence routing; `encodings` only when encoding routing is
 * on and the page's encodings are known). Facts can add a read, never remove one:
 * - math only a read recovers (raster strips, glyph outlines, Type 3 bitmap fonts; unmapped math glyphs when the run did
 *   not read math and the page has no TeX or MathML source): the page is read;
 * - dense math flattened into plain glyphs without TeX delimiters can use a remaining encoding slot;
 * - a table drawn as glyph outlines: the page is read;
 * - a raster image shaped like a table is a candidate only (charts and logos match too): a signal, no read.
 * Executors read whole pages here; extractor math regions (full level) are not yet a read scope.
 */
export function encodingReadDecision(decision: AdaptiveOcrDecision, encodings: PageEncodingRoute | null, nativeText = ""): AdaptiveOcrDecision {
  if (!encodings || decision.authorized) return decision;
  if (encodings.math === "vision") {
    return { authorized: true, confidence: Math.max(decision.confidence, 0.75), signals: [...decision.signals, ENCODING_MATH_READ_SIGNAL, `encoding-math-read:${encodingMathVisionFlags(encodings).join("+")}`] };
  }
  if (encodings.table === "vision") {
    return { authorized: true, confidence: Math.max(decision.confidence, 0.72), signals: [...decision.signals, ENCODING_TABLE_READ_SIGNAL, encodingTableSignal(encodings)] };
  }
  if (hasFlattenedMath(encodings, nativeText)) {
    return { authorized: true, confidence: Math.max(decision.confidence, 0.75), signals: [...decision.signals, ENCODING_MATH_READ_SIGNAL, FLATTENED_MATH_SIGNAL] };
  }
  if (encodings.math === "none" && encodings.table === "none" && !encodings.rasterTableCandidate && damagedProse(nativeText)) {
    return { authorized: true, confidence: Math.max(decision.confidence, 0.75), signals: [...decision.signals, DAMAGED_PROSE] };
  }
  return decision;
}

/**
 * At most tableLeakPageCap(pageCount) pages of a document are read for leak signals alone (TABLE_LEAK_PAGE_CAP): the
 * pages with the most leak signals first, then in page order. The rest keep the decision they had without the signal.
 */
function capTableLeakPages(pages: AdaptivePageRoutingEntry[], pageCount: number): AdaptivePageRoutingEntry[] {
  type Capped = AdaptivePageRoutingEntry & { [UNCAPPED]?: AdaptivePageRoutingEntry };
  const leak = (pages as Capped[])
    .map((page, index) => ({ page, index, strength: page.ocrDecision?.signals.filter((signal) => TABLE_LEAK_SIGNALS.has(signal)).length ?? 0 }))
    .filter(({ page }) => page[UNCAPPED] !== undefined)
    .sort((a, b) => b.strength - a.strength || a.index - b.index);
  const cap = tableLeakPageCap(pageCount);
  const dropped = new Set(leak.slice(cap).map(({ index }) => index));
  if (dropped.size) console.log(`[classify-route] table-leak cap=${cap} pages=${leak.length} capped=${dropped.size}`);
  return (pages as Capped[]).map((page, index) => {
    const { [UNCAPPED]: uncapped, ...kept } = page;
    return dropped.has(index) && uncapped ? uncapped : kept;
  });
}

export { DRAWN_CONTENT_SIGNAL };

/**
 * Why a page was sent to a vision/OCR read, from the signals of its routing decision. `table-page` (summarizeRoutingDecisions'
 * `tablePageReads`) is a Smartest table page read whole although no read was authorized for it (lib/table-page-reader.ts).
 */
export type PageReadReason = "raster" | "garbled" | "drawn" | "yield-deficit" | "encoding" | "other";
export type RoutedPageReadReason = PageReadReason | "table-page" | typeof OCR_LAYER_PAGE_READ_REASON | typeof MATH_PAGE_READ_REASON;

export function pageReadReason(signals: readonly string[]): PageReadReason {
  if (signals.includes(GARBLED_TEXT_LAYER_SIGNAL) || signals.includes(TEXT_LAYER_DISAGREES_SIGNAL) ||
      signals.includes("ocr-authorized:complexity-and-plausibility-failure")) return "garbled";
  if (signals.includes(DRAWN_CONTENT_SIGNAL)) return "drawn";
  if (signals.includes("ocr-authorized:structured-text-yield-deficit")) return "yield-deficit";
  if (signals.includes(ENCODING_MATH_READ_SIGNAL) || signals.includes(ENCODING_TABLE_READ_SIGNAL)) return "encoding";
  if (signals.some((signal) => signal.startsWith("ocr-authorized:"))) return "raster";
  return "other";
}

/**
 * Per-document counts of what routing decided (classify-route stage stats): pages sent to a read by reason, blank pages
 * skipped, pages whose significant images are all repeated furniture and so were left out of the raster rule, the text-layer
 * verdicts and how many suspect layers were cross-checked against an OCR, and the page count measured from evidence
 * against the count recorded at intake. Pure; reads only the routing decision and the page evidence.
 */
export function summarizeRoutingDecisions(
  pages: readonly AdaptivePageRoutingEntry[],
  args: { intakePageCount: number; measuredPages: number; imageEvidence?: ReadonlyMap<number, PageImageEvidence>; tablePageReads?: number; ocrLayerPageReads?: number; mathPageReads?: number },
) {
  const pagesReadByReason: Partial<Record<RoutedPageReadReason, number>> & Record<PageReadReason, number> =
    { raster: 0, garbled: 0, drawn: 0, "yield-deficit": 0, encoding: 0, other: 0 };
  let pagesRead = 0;
  let blankPages = 0;
  for (const page of pages) {
    if (page.ocrDecision?.authorized === true) {
      pagesRead += 1;
      pagesReadByReason[pageReadReason(page.ocrDecision.signals)] += 1;
    } else if (page.ocrDecision?.signals.includes(BLANK_PAGE_SIGNAL)) {
      blankPages += 1;
    }
  }
  // Present only when a Smartest run adds table page reads, so other runs' stats keep their shape.
  const tablePageReads = Math.max(0, Math.trunc(args.tablePageReads ?? 0));
  if (tablePageReads > 0) {
    pagesReadByReason["table-page"] = tablePageReads;
    pagesRead += tablePageReads;
  }
  // Likewise only when a Smartest run adds OCR-layer scan page reads.
  const ocrLayerPageReads = Math.max(0, Math.trunc(args.ocrLayerPageReads ?? 0));
  if (ocrLayerPageReads > 0) {
    pagesReadByReason[OCR_LAYER_PAGE_READ_REASON] = ocrLayerPageReads;
    pagesRead += ocrLayerPageReads;
  }
  // Likewise only when a Smartest run adds math page reads.
  const mathPageReads = Math.max(0, Math.trunc(args.mathPageReads ?? 0));
  if (mathPageReads > 0) {
    pagesReadByReason[MATH_PAGE_READ_REASON] = mathPageReads;
    pagesRead += mathPageReads;
  }
  const textLayerVerdicts: Record<string, number> = {};
  let repeatedImagePages = 0;
  let textLayerOcrChecked = 0;
  let textLayerOcrDisagrees = 0;
  for (const evidence of args.imageEvidence?.values() ?? []) {
    if ((evidence.repeatedImageCount ?? 0) > 0) repeatedImagePages += 1;
    const layer = evidence.textLayer;
    if (!layer) continue;
    textLayerVerdicts[layer.verdict] = (textLayerVerdicts[layer.verdict] ?? 0) + 1;
    if (layer.matchesOcr !== null && layer.matchesOcr !== undefined) {
      textLayerOcrChecked += 1;
      if (layer.matchesOcr === false) textLayerOcrDisagrees += 1;
    }
  }
  return {
    intakePages: args.intakePageCount,
    measuredPages: args.measuredPages,
    pagesRead,
    pagesReadByReason,
    blankPages,
    repeatedImagePages,
    textLayerVerdicts,
    textLayerOcrChecked,
    textLayerOcrDisagrees,
  };
}
/** A document averaging fewer native words per page than this has no text layer worth the name. */
const DRAWN_TEXT_MAX_WORDS_PER_PAGE = 3;
const NO_NATIVE_TEXT_SIGNALS = new Set([
  "ocr-authorized:no-native-text",
  "ocr-authorized:raster-page-without-text",
  // A scan with a stamp or a few words of text layer: its content is still pixels only a read can recover.
  STAMPED_RASTER_SIGNAL,
  SPARSE_FULL_PAGE_IMAGE_SIGNAL,
  DRAWN_CONTENT_SIGNAL,
]);
/**
 * Bytes per page above which a PDF with no extractable text holds drawn content. Blank pages
 * need well under 1 KB; a page of text drawn as paths needs tens to hundreds of KB.
 */
export const DRAWN_CONTENT_MIN_BYTES_PER_PAGE = PAGE_RASTER_ROUTING.drawnContentMinBytesPerPage;
/** Extracted words on a page with neither a text layer nor images that make it drawn text, not blank. */
export const DRAWN_TEXT_MIN_WORDS = 10;
// `chart-or-figure` (and `image-heavy` below) are no longer produced (DocSlurp/app issue 601); kept for triage an earlier release stored.
const STRUCTURED_TEXT_ROUTES = new Set<AdaptivePageRoute>(["table-heavy", "form", "formula-heavy", "chart-or-figure"]);

/**
 * True when routing authorized OCR because the page has no native text: vision is the
 * page's only source of searchable text, so it goes first when a page budget truncates
 * the selection.
 */
export function pageLacksNativeText(page: Pick<AdaptivePageRoutingEntry, "ocrDecision">): boolean {
  return page.ocrDecision?.authorized === true &&
    page.ocrDecision.signals.some((signal) => NO_NATIVE_TEXT_SIGNALS.has(signal));
}

/**
 * Pages the legacy vision selector sends to vision, pages lacking native text first: vision is
 * their only source of searchable text, so they keep their place when a page budget truncates
 * the selection.
 *
 * v1 (runs started before evidence routing): a routing decision from page evidence decides alone; otherwise
 * vision-rescue routes (a text layer degraded by its characters' measures, never by what its words say) and sparse table pages. v2 (evidence routing): exactly the pages whose own
 * evidence authorized a read (scans, raster pages, drawn content, an unreadable text layer); blank pages never,
 * and no text route adds or removes a page.
 */
export function selectLegacyVisionPages(
  pages: AdaptivePageRoutingEntry[],
  options: RoutingVersionOptions = {},
): number[] {
  if (options.routingV2 !== true) {
    return prioritizePagesWithoutNativeText(pages)
      .filter((page) => {
        if (page.ocrDecision !== undefined) {
          return page.ocrDecision.authorized;
        }
        // A form route comes from label words ("name", "date"), so it never adds a read; a sparse table route comes from
        // the page's structure (aligned rows, grids).
        return (
          page.extractorHint === "vision-rescue" ||
          (page.route === "table-heavy" && page.textDensityScore < 0.45)
        );
      })
      .map((page) => page.pageNumber);
  }
  // Evidence routing: the page's own facts decided (`ocrDecision`); text routes never add or remove a page.
  return prioritizePagesWithoutNativeText(pages)
    .filter((page) => page.ocrDecision?.authorized === true)
    .map((page) => page.pageNumber);
}

/** Page numbers ordered with pages lacking native text first, page order otherwise (stable). */
export function prioritizePagesWithoutNativeText<T extends Pick<AdaptivePageRoutingEntry, "ocrDecision">>(pages: T[]): T[] {
  return pages.slice().sort((left, right) => Number(pageLacksNativeText(right)) - Number(pageLacksNativeText(left)));
}
/** A page without native text whose largest image covers at least this share holds its content as pixels. */
export const RASTER_PAGE_MIN_LARGEST_IMAGE_COVERAGE = PAGE_RASTER_ROUTING.rasterPageMinLargestImageCoverage;
/** ...or whose significant images together cover at least this share (banded or tiled scans). */
export const RASTER_PAGE_MIN_TOTAL_IMAGE_COVERAGE = PAGE_RASTER_ROUTING.rasterPageMinTotalImageCoverage;
/**
 * A page whose native text is only a stamp, page number or generated footer ("Page 1 of 2",
 * a Bates number) over an image covering at least this share is a scan placed with margins.
 */
export const STAMP_TEXT_MAX_WORDS = PAGE_RASTER_ROUTING.stampTextMaxWords;
export const STAMPED_SCAN_MIN_IMAGE_COVERAGE = PAGE_RASTER_ROUTING.stampedScanMinImageCoverage;
/** A page with a little more native text (title, caption) needs an image this large to be a scan. */
export const SPARSE_TEXT_FULL_PAGE_IMAGE_COVERAGE = PAGE_RASTER_ROUTING.sparseTextFullPageImageCoverage;

/**
 * OCR authorization from raster evidence alone (no structured parser evidence): the
 * page has no or almost no native text and an image holds its content. Blank pages
 * (no text, no significant image) and pages whose only images are small are not
 * authorized, so they cost nothing.
 */
export function authorizeRasterPageOcr(evidence: PageImageEvidence): AdaptiveOcrDecision {
  if (evidence.wordCount === 0 && evidence.imageCount === 0) {
    return { authorized: false, confidence: 0.9, signals: [BLANK_PAGE_SIGNAL] };
  }
  const raster = rasterPageSignal(evidence.wordCount, {
    count: evidence.imageCount,
    coverage: evidence.imageCoverage,
    largestCoverage: evidence.largestImageCoverage,
  });
  if (raster) return { authorized: true, confidence: raster.confidence, signals: [raster.signal] };
  return {
    authorized: false,
    confidence: 0.8,
    signals: [`ocr-not-authorized:minor-images=${evidence.imageCount}`],
  };
}

export function authorizeStructuredOcr(
  complexity: StructuredPageComplexityEvidence,
  nativeText: string,
  imageEvidence?: PageImageEvidence,
  hasPageAlignment = true,
): AdaptiveOcrDecision {
  const yieldEvidence = pageTextYield(nativeText, complexity.textLength);
  // Independent structured text evidence shows a substantial text layer, yet canonical
  // extraction lost most of it. Image byte totals do not establish text expectations.
  if (hasPageAlignment && yieldEvidence.substantialDeficit && !complexity.isGarbled &&
      Number.isFinite(complexity.textCoverage) && complexity.textCoverage >= 0.05 && complexity.textCoverage <= 1) {
    return {
      authorized: true,
      confidence: 0.8,
      signals: [
        "ocr-authorized:structured-text-yield-deficit",
        `text-yield:expected-chars=${yieldEvidence.expectedCharacters}:actual-chars=${yieldEvidence.actualCharacters}:actual-utf8-bytes=${yieldEvidence.actualTextBytes}`,
      ],
    };
  }
  const reasons = new Set(complexity.reasons.map((reason) => reason.toLowerCase()));
  const noNativeText =
    !nativeText.trim() ||
    complexity.textLength === 0 ||
    reasons.has("no-text") ||
    reasons.has("no-native-text") ||
    reasons.has("scanned-page");
  const fullPageImage =
    complexity.fullPageImage ||
    complexity.largestImageCoverage >= SPARSE_TEXT_FULL_PAGE_IMAGE_COVERAGE ||
    reasons.has("full-page-image");
  const plausibilityFailed = nativeTextFailsPlausibility(nativeText);
  const uncoveredVectorRatio =
    (complexity.uncoveredVectorArea ?? 0) / Math.max(1, complexity.pageArea);
  const garbledOrUncovered =
    complexity.isGarbled ||
    reasons.has("garbled-text") ||
    reasons.has("uncovered-vector-text") ||
    uncoveredVectorRatio >= 0.05;
  const substantialRasterWithSparseText =
    complexity.needsOcr &&
    complexity.hasSubstantialImages &&
    complexity.largestImageCoverage >= 0.35 &&
    (reasons.has("sparse-text") || reasons.has("embedded-images"));

  // Something to read besides native text: image content, a scan, or vector-drawn text.
  const hasVisualContent =
    fullPageImage ||
    complexity.hasSubstantialImages ||
    complexity.imageCoverage > 0 ||
    complexity.largestImageCoverage > 0 ||
    reasons.has("scanned") ||
    reasons.has("scanned-page") ||
    uncoveredVectorRatio >= 0.05 ||
    (imageEvidence?.imageCount ?? 0) > 0;

  if (noNativeText && !hasVisualContent) {
    return { authorized: false, confidence: 0.9, signals: [BLANK_PAGE_SIGNAL] };
  }
  if (noNativeText) {
    return {
      authorized: true,
      confidence: 0.96,
      signals: ["ocr-authorized:no-native-text"],
    };
  }
  if (fullPageImage) {
    return {
      authorized: true,
      confidence: 0.92,
      signals: ["ocr-authorized:full-page-image"],
    };
  }
  if (substantialRasterWithSparseText) {
    return {
      authorized: true,
      confidence: 0.88,
      signals: ["ocr-authorized:substantial-raster-with-sparse-text"],
    };
  }
  if (garbledOrUncovered && plausibilityFailed) {
    return {
      authorized: true,
      confidence: 0.86,
      signals: ["ocr-authorized:complexity-and-plausibility-failure"],
    };
  }

  const ignoredReasons = [...reasons].filter(
    (reason) => reason.includes("sparse") || reason.includes("embedded-image"),
  );
  return {
    authorized: false,
    confidence: 0.9,
    signals: [
      "ocr-not-authorized",
      ...(ignoredReasons.length > 0
        ? ignoredReasons.map((reason) => `ocr-ignored:${reason}`)
        : []),
    ],
  };
}

function nativeTextFailsPlausibility(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return true;
  const words = normalized.split(/\s+/).filter(Boolean);
  const replacementCharacters = (normalized.match(/�/g) ?? []).length;
  const unusualCharacters = (normalized.match(/[^\p{L}\p{N}\s.,:%$()'"!?/\-]/gu) ?? []).length;
  const averageWordLength =
    words.reduce((sum, word) => sum + word.length, 0) / Math.max(1, words.length);
  return (
    replacementCharacters > 0 ||
    unusualCharacters > Math.max(4, normalized.length * 0.08) ||
    averageWordLength > 24 ||
    averageWordLength < 1.5
  );
}

/** A canonical document's blocks as classify-route reads them: each page's blocks in order, pages joined by form feeds. */
export function canonicalBlocksToPageText(
  blocks: Array<{ text?: string; pageNumber?: number | null; order?: number }>,
  pageCount: number,
): string {
  const pages = Array.from({ length: Math.max(1, pageCount) }, () => [] as typeof blocks);
  for (const block of blocks) {
    const pageIndex = Math.max(0, Math.min(pages.length - 1, (block.pageNumber ?? 1) - 1));
    pages[pageIndex]!.push(block);
  }
  return pages
    .map((pageBlocks) =>
      pageBlocks
        .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
        .map((block) => block.text?.trim() ?? "")
        .filter(Boolean)
        .join("\n\n"),
    )
    .join("\f");
}

export function classifyTextAndFilename(text: string, filename: string, options: RoutingVersionOptions = {}): {
  label: string;
  confidence: number;
  signals: string[];
} {
  const name = filename.toLowerCase();
  const routingV2 = options.routingV2 === true;
  // v2 classifies on a bounded prefix: the label comes from the opening pages, and term scans over
  // an unbounded upload must not grow with it.
  const body = (routingV2 ? text.slice(0, CLASSIFY_TEXT_MAX_CHARS) : text).toLowerCase();
  const signals: string[] = [];

  function hit(cond: boolean, token: string) {
    if (cond) signals.push(token);
    return cond;
  }

  // v2: whole-word terms, and at least two distinct ones from the body: substrings ("vat" in
  // "observation", "term" in "determine") and a single stray word labelled scanned brochures
  // and field notes as invoices or contracts.
  const isInvoice =
    hit(/invoice/.test(name), "name:invoice") ||
    hit(routingV2
      ? /\binvoice\s*(?:#|no\b|number\b)/i.test(body) ||
        hasDistinctTerms(body, /\b(?:invoice|billed to|bill to|remit to|subtotal|vat|amount due|balance due|due date)\b/gi, 2)
      : /invoice\s*#|billed to|remit to|subtotal|vat/i.test(body),
    "body:invoice-terms");

  const isBank = hit(
    routingV2
      ? hasDistinctTerms(body, /\b(?:statement period|account statement|routing\s+number|account\s+number|transactions|opening balance|closing balance)\b/gi, 2)
      : /statement|routing\s+number|account\s+number|transactions/i.test(body),
    "body:bank-terms",
  );

  const isContract = hit(
    routingV2
      ? hasDistinctTerms(body, /\b(?:agreement|parties|party|witnesseth|hereby|governing law|signature|indemnif\w*|termination)\b/gi, 2)
      : /agreement|party|term|witnesseth|hereby|governing law|signature/i.test(body),
    "body:contract-terms",
  );

  const isReport = hit(/table of contents|executive summary|introduction|conclusion|references/i.test(body), "body:report-structure");

  const isForm = hit(/\bform\b|fill out|please complete/i.test(body), "body:form-terms");

  const isTableHeavy = hit(/\|.*\|/.test(text) || /\btbl\b|table\s+\d+/i.test(body), "body:table-markers");

  let label = "generic";
  let confidence = 0.5;
  if (isInvoice) {
    label = "invoice"; confidence = 0.9;
  } else if (isBank) {
    label = "bank-statement"; confidence = 0.8;
  } else if (isContract) {
    label = "contract"; confidence = 0.75;
  } else if (isForm) {
    label = "form"; confidence = 0.7;
  } else if (isReport) {
    label = "report"; confidence = 0.65;
  }

  if (isTableHeavy && confidence < 0.9) {
    confidence = Math.min(0.9, confidence + 0.1);
  }

  return { label, confidence, signals };
}

/** Characters of a document the v2 label scan reads (`classifyTextAndFilename`). */
export const CLASSIFY_TEXT_MAX_CHARS = 256 * 1024;
/** Characters of a page the v2-only page scans read (numeric rows, garbled runs, Unicode math). */
export const PAGE_SCAN_MAX_CHARS = 64 * 1024;

/**
 * Whether `text` holds at least `needed` distinct matches of the global `pattern`. Walks matches
 * with `exec` and stops at the answer, so memory stays constant whatever the text's size.
 */
export function hasDistinctTerms(text: string, pattern: RegExp, needed: number): boolean {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  const seen = new Set<string>();
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    if (match[0] === "") {
      re.lastIndex += 1;
      continue;
    }
    seen.add(match[0].toLowerCase().replace(/\s+/g, " "));
    if (seen.size >= needed) return true;
  }
  return false;
}

/** Number of matches of the global `pattern` in `text`, without building the match array. */
function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    count += 1;
    if (match[0] === "") pattern.lastIndex += 1;
  }
  return count;
}

/** Total length of the matches of the global `pattern` in `text`, without building the match array. */
function matchedLength(text: string, pattern: RegExp): number {
  let total = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    total += match[0].length;
    if (match[0] === "") pattern.lastIndex += 1;
  }
  return total;
}

export function buildAdaptivePageRoutes(
  text: string,
  pageCount: number,
  options: RoutingVersionOptions = {},
): AdaptivePageRoutingEntry[] {
  return buildAdaptivePageRoutesFromTexts(splitTextIntoPages(text, Math.max(1, pageCount)), pageCount, options);
}

function buildAdaptivePageRoutesFromTexts(
  pageTexts: string[],
  pageCount: number,
  options: RoutingVersionOptions & { tableScans?: PageTableScans },
): AdaptivePageRoutingEntry[] {
  const resolvedPages = pageTexts.length > 0 ? pageTexts : Array.from({ length: Math.max(1, pageCount) }, () => "");
  return resolvedPages.map((pageText, index) => classifyAdaptivePage(index + 1, pageText, options));
}

/** Rows of a whitespace-aligned table that make a page a table page, like two Markdown table rows do. */
const ALIGNED_TABLE_MIN_ROWS = 3;

/**
 * The page's table decision (lib/page-evidence.ts pageTableDecision). Owner rule: a page is table-heavy only when some table
 * has PAGE_TABLE_ROUTING.tableHeavyMinRows rows or its tables cover PAGE_TABLE_ROUTING.tableHeavyMinCoverage of the page
 * (shared isTableHeavy). Tables are the extractor's own (pipe and HTML tables), rows a layout-preserving extractor or OCR
 * kept aligned, the known ruled grids (a drawn table the extractor flattened still counts by its rows), and, when known,
 * the layout walker's tables with their coverage. Never words that name a table ("total", "amount"). Unknown grids take the
 * table path; extractor encoding facts only add a table.
 */
function pageTable(args: { text: string; alignedRows: number; numericRows: number; layout?: PageLayoutFacts | null; tableScan?: HtmlTableScan | null; encodings: PageEncodingRoute | null; pageNumber: number }): PageTableDecision {
  const textRows: PageTable[] = [];
  if (args.alignedRows >= ALIGNED_TABLE_MIN_ROWS) textRows.push({ rows: args.alignedRows, columns: 3, coverage: null });
  if (args.numericRows > 0) textRows.push({ rows: args.numericRows, columns: 3, coverage: null });
  // The extractor's Markdown tables count only where the layout does not list the extractor's tables with their geometry.
  const evidence = args.layout ? pageEvidenceFromLayout(args.pageNumber, args.layout) : null;
  const markdown = evidence?.tables ? [] : markdownTables(args.text, args.tableScan).map((table) => ({ ...table, coverage: null }));
  return pageTableDecision(evidence, { markdownTables: markdown, textRows, encodings: args.encodings });
}

/** Cells separated by a run of two or more spaces (or a tab) after the line's own indentation. */
function alignedCells(line: string): string[] {
  return line.trim().split(/ {2,}|\t+/).filter(Boolean);
}

/** A line laid out in columns: at least three cells separated by wide gaps. */
function hasColumnGaps(line: string): boolean {
  return alignedCells(line).length >= 3;
}

/** A whitespace-aligned table row: three or more cells, two or more of them numbers, amounts or percentages. */
function isAlignedNumericRow(line: string): boolean {
  const cells = alignedCells(line);
  return cells.length >= 3 && cells.filter((cell) => /^[-+(]?[$€£¥]?\d[\d,.:/%)]*$/.test(cell)).length >= 2;
}

/**
 * The page with its HTML tables replaced by a line break, so table markup is never read as code, formula or chemistry.
 * The spans are the parser VM's validated reading (`tableScan`, offsets into the untrimmed page; `shift` maps them into
 * the trimmed one). Without a scan (unread page, no scans given, or a page over the scan limit) only closed
 * `<table…</table>` pairs are removed, found with indexOf (a tag-presence search, no tree). Never text after an unclosed
 * `<table`: prose there stays visible to the content checks (council round 3 L1).
 */
function withoutHtmlTables(normalized: string, shift: number, tableScan: HtmlTableScan | null | undefined): string {
  if (!/<table[\s>]/i.test(normalized)) return normalized;
  const spans: Array<[number, number]> = [];
  if (tableScan && tableScan.tables.length && normalized.length + shift <= TABLE_SCAN_MAX_PAGE_CHARS) {
    for (const table of tableScan.tables) spans.push([table.start - shift, table.end - shift]);
  } else if (!tableScan || normalized.length + shift > TABLE_SCAN_MAX_PAGE_CHARS) {
    const lower = normalized.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
    for (let at = lower.indexOf("<table"); at !== -1; at = lower.indexOf("<table", at + 1)) {
      const next = lower.charAt(at + 6);
      if (next !== ">" && !/\s/.test(next)) continue;
      const close = lower.indexOf("</table>", at + 6);
      if (close === -1) break;
      spans.push([at, close + 8]);
      at = close + 7;
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start < cursor || start < 0 || end > normalized.length) continue;
    parts.push(normalized.slice(cursor, start), "\n");
    cursor = end;
  }
  parts.push(normalized.slice(cursor));
  return parts.join("");
}

export function classifyAdaptivePage(
  pageNumber: number,
  text: string,
  options: RoutingVersionOptions & {
    layout?: PageLayoutFacts | null;
    tableScans?: PageTableScans;
    /** Doppler's encoding route for the page, when encoding routing is on and the page's encodings are known. */
    encodings?: PageEncodingRoute | null;
  } = {},
): AdaptivePageRoutingEntry {
  const routingV2 = options.routingV2 === true;
  // Extractor encoding facts only add table routes and reads (council #467): they never settle an unknown grid as "no table" and
  // never take a grid out of the table count. A ruled table of notation (T/F cells) can read as `math-grid` alone, and a
  // table of prose cells has no table bit at all.
  const encodings = options.encodings ?? null;
  const tableScan = tableScanOf(text, options.tableScans);
  const normalized = text.trim();
  const charCount = normalized.length;
  // Same count as splitting on whitespace, without an array of every word on the page.
  const wordCount = countMatches(normalized, /\S+/g);
  const lines = normalized ? normalized.split(/\n+/).filter(Boolean) : [];
  const digitCount = countMatches(normalized, /\d/g);
  // v2-only scans read a bounded prefix of the page (PAGE_SCAN_MAX_CHARS).
  const scanText = routingV2 ? normalized.slice(0, PAGE_SCAN_MAX_CHARS) : "";
  const scanLines = scanText ? scanText.split(/\n+/).filter(Boolean) : [];
  const colonLineCount = lines.filter((line) => line.includes(":")).length;
  // Tables reach routing as GFM pipe rows or, with preserveTables (the default), as the HTML tables normalizeExtractedMarkdown
  // writes (pageIsTableHeavy counts both); neither is read as code, formula or chemistry markup below.
  // A layout-preserving extractor (pdftotext -layout) keeps a table as rows of cells aligned by runs of spaces, not pipes.
  const alignedTableRowLines = lines.filter(isAlignedNumericRow).length;
  // v2: OCR flattens a table into rows of space-separated cells; several rows with two or more
  // numeric cells are the table that survives.
  const numericRowLines = !routingV2 ? 0 : scanLines.filter((line) => {
    const cells = line.trim().split(/\s+/);
    return cells.length >= 3 && cells.filter((cell) => /^[-+(]?[$€£¥]?\d[\d,.:/%)]*$/.test(cell)).length >= 2;
  }).length;
  const formFieldLineCount = lines.filter((line) =>
    /^(?:#{1,6}\s*)?(?:name|address|date|signature|phone|email|case\s+id|submitted\s+by|preferred\s+contact|reviewer\s+notes)\b/i.test(line.trim()),
  ).length;
  const formMarkers = [
    /_{3,}|\.{3,}|\[\s?\]|\(\s?\)/.test(text),
    colonLineCount >= Math.max(3, Math.ceil(lines.length * 0.25)),
    /name|address|date|signature|phone|email|account|policy|claim/i.test(normalized)
  ].filter(Boolean).length;
  // v2: text from fonts without a Unicode map comes out as long runs of shifted glyph codes
  // ("6FDOLQJDWWHQWLRQ...") rather than words: the text layer exists but is unreadable.
  const garbledCharacters = !routingV2 ? 0 : matchedLength(scanText, /[A-Za-z0-9]{20,}/g);
  const garbledText = routingV2 && charCount >= 200 && garbledCharacters / Math.max(1, scanText.length) >= 0.2;
  const degradationMarkers = [
    charCount < 80,
    /�/.test(normalized),
    countMatches(normalized, /[^\w\s.,:%$()/-]/g) > Math.max(6, charCount * 0.08),
    wordCount > 0 && charCount / Math.max(1, wordCount) < 3.2
  ].filter(Boolean).length;
  const textDensityScore = Math.min(1, (charCount / 900) * 0.6 + (wordCount / 180) * 0.4);
  const signals: string[] = [];
  const withoutTables = withoutHtmlTables(normalized, text.length - text.trimStart().length, tableScan)
    .split("\n").filter((line) => !/^\s*\|.*\|\s*$/.test(line)).join("\n");
  const specializedContent = detectSpecializedContent(withoutTables, withoutTables.split(/\n+/).filter(Boolean), routingV2);
  const table = pageTable({ text, alignedRows: alignedTableRowLines, numericRows: numericRowLines, layout: options.layout, encodings, pageNumber, ...(tableScan !== undefined ? { tableScan } : {}) });

  let route: AdaptivePageRoute = "straightforward-text";
  let extractorHint: AdaptivePageRoutingEntry["extractorHint"] = "cheap-text";
  let confidence = Math.max(0.45, textDensityScore);

  // No version reads a page's content class off its words: a chart or an image page only when facts about the PDF page
  // say so. v2 also never reads quality off the text (buildEvidencePages); v1 keeps its character-class degradation
  // measures (replacement characters, symbol noise), which describe the text layer, not what the words say.
  // The text still labels tables, forms, formulas, code.
  if (!routingV2 && garbledText) {
    route = "handwriting-or-degraded";
    extractorHint = "vision-rescue";
    confidence = 0.86;
    signals.push("garbled-text");
  } else if (!routingV2 && degradationMarkers >= 2) {
    route = "handwriting-or-degraded";
    extractorHint = "vision-rescue";
    confidence = 0.82;
    signals.push("low-text-density", "ocr-noise");
  } else if (specializedContent.length > 0) {
    const dominantSpecialized = specializedContent[0];
    route = mapSpecializedContentToRoute(dominantSpecialized.kind);
    extractorHint = "syntax-preserving";
    confidence = dominantSpecialized.confidence;
    signals.push(...dominantSpecialized.signals, "syntax-preserving");
  } else if (formMarkers >= 2 || formFieldLineCount >= 2) {
    route = "form";
    extractorHint = "layout-aware";
    confidence = 0.79;
    signals.push("field-markers", "label-value-layout");
  } else if (table.reason === "encoding-vision") {
    // A table drawn as glyph outlines (Doppler `outlined-text-grid`): no text layer holds it, whatever its size. The read
    // itself is evidence routing's (encodingReadDecision, capped per document); the hint never asks for one on its own.
    route = "table-heavy";
    extractorHint = "layout-aware";
    confidence = 0.72;
    signals.push(encodingTableSignal(encodings!));
  } else if (table.reason === "grids-unknown") {
    // Neither the walker nor the page facts could say whether this page has a ruled grid (settleUnknownGrids): the table
    // path, never a guessed "no table" a document could steer its own pages into. Extractor encoding facts never change that;
    // a text-layer table bit only names the encoding (`encoding-table:*`).
    route = "table-heavy";
    extractorHint = "layout-aware";
    confidence = encodings?.table === "text-layer" ? 0.74 : 0.6;
    signals.push("grids-unknown");
    if (encodings?.table === "text-layer") signals.push(encodingTableSignal(encodings));
  } else if (table.reason === "table-heavy") {
    route = "table-heavy";
    extractorHint = "layout-aware";
    confidence = 0.76;
    signals.push("table-markers");
  } else if (table.reason === "encoding-text-layer") {
    // A table the text layer holds that no grid or Markdown table showed (rules only across, whitespace columns, shaded
    // rows, tagged structure): the encodings add the table route.
    route = "table-heavy";
    extractorHint = "layout-aware";
    confidence = 0.7;
    signals.push(encodingTableSignal(encodings!));
  } else {
    // Words that name a chart, a figure or a photo ("photovoltaic", "see the diagram") are document content: they never
    // make a page a chart or image page, in either routing version (DocSlurp/app issue 601). Whether a page's content is
    // pixels is measured (page-image evidence, the text layer's own quality), and that decides a read.
    signals.push("dense-prose");
  }
  // Whatever the route (a form, a formula page): unknown grids beside the page's own table evidence.
  if (table.reason === "grids-unknown" && table.tablesBesideGrids === true) signals.push(UNKNOWN_GRID_TABLE_SIGNAL);
  if ((table.ruledGrids ?? 0) > 0) signals.push(RULED_GRID_SIGNAL);
  if (encodings) {
    // Signals only: the route stays what the page's text and grids made it (an encoding never relabels a page, so it never
    // reaches the complexity or playbook summaries).
    if (encodings.mathGrid) signals.push(ENCODING_MATH_GRID_SIGNAL);
    if (encodings.rasterTableCandidate) signals.push(ENCODING_RASTER_TABLE_SIGNAL);
    if (encodings.math !== "none") signals.push(`encoding-math:${encodings.math}`);
    // Math set in the body font (lib/math-page-vision.ts): evidence for Smartest's math page reads, never a read here.
    if (encodings.math !== "source" && encodings.plainUnicodeMath >= TEXT_MATH_CHARS_MIN_BUCKET) signals.push(TEXT_MATH_CHARS_SIGNAL);
  }

  if (digitCount > Math.max(12, charCount * 0.18)) {
    signals.push("numeric-heavy");
  }
  if (markdownTables(text, tableScan).some((found) => found.rows >= 2 && found.columns >= 2)) {
    signals.push(TEXT_LAYER_TABLE_SIGNAL);
    if (options.layout?.untrustedTables === 0) signals.push(TEXT_LAYER_TABLES_TRUSTED_SIGNAL);
  }
  // v2 only, over the bounded scan prefix like the other v2 scans (PAGE_SCAN_MAX_CHARS).
  if (routingV2 && readsAsIndex(withoutTables.slice(0, PAGE_SCAN_MAX_CHARS).split("\n"))) signals.push(TEXT_LAYER_INDEX_SIGNAL);
  // The parser VM did not read this page's HTML tables: none was counted (fail closed), and the reason is kept.
  if (tableScan === null) signals.push(TABLE_HTML_UNSCANNED_SIGNAL);

  return {
    pageNumber,
    route,
    confidence,
    textDensityScore,
    signals,
    extractorHint,
    specializedContent
  };
}

type SpecializedSignalCandidate = {
  kind: AdaptiveSpecializedContentKind;
  confidence: number;
  signals: string[];
};

function detectSpecializedContent(text: string, lines: string[], routingV2: boolean): AdaptiveSpecializedContentEntry[] {
  if (!text) {
    return [];
  }

  const candidates = [
    detectFormulaHeavyContent(text, lines, routingV2),
    detectSourceCodeContent(text, lines),
    detectChemicalNotationContent(text, lines)
  ].filter((candidate): candidate is SpecializedSignalCandidate => candidate !== null);

  return candidates
    .sort((left, right) => right.confidence - left.confidence)
    .map((candidate) => ({
      kind: candidate.kind,
      confidence: candidate.confidence,
      signals: candidate.signals
    }));
}

/**
 * A formula line such as `f(x) = ...` or `y = ...`. Lines over 4 KB are never formulas, for both alternatives (council M #5,
 * P #4): the bounded argument scan costs ~256 steps a character.
 */
export function isFunctionAssignmentLine(line: string): boolean {
  return line.length <= 4096 && (/\b[a-z]\w*\([^)]{0,256}\)\s*=/.test(line) || /\b(?:f|g|h|y)\s*=\s*[^.]{4,}/i.test(line));
}

function detectFormulaHeavyContent(text: string, lines: string[], routingV2: boolean): SpecializedSignalCandidate | null {
  const signals: string[] = [];
  const latexCommands = countMatches(text, /\\(?:frac|sum|int|alpha|beta|gamma|theta|lambda|mu|sigma|pi|sqrt|times|cdot|begin\{(?:equation|align)\}|end\{(?:equation|align)\})/g);
  const equationLines = lines.filter((line) => /[=<>]/.test(line) && /[+\-*/^_]/.test(line)).length;
  const mathFunctionTerms = countMatches(text, /\b(?:sin|cos|tan|cot|sec|csc|log|ln|lim|max|min|argmax|argmin|sqrt)\b/gi);
  const symbolDensity = countMatches(text, /[=+\-*/^_<>]/g);
  const functionAssignmentLines = lines.filter(isFunctionAssignmentLine).length;

  // v2: text layers of typeset math carry it as Unicode: mathematical alphanumerics (𝑑, 𝐱) and
  // operators (∑, ≤, √). Their linear order loses fractions, scripts and roots.
  const mathScan = routingV2 ? text.slice(0, PAGE_SCAN_MAX_CHARS) : "";
  const mathAlphanumerics = routingV2 ? countMatches(mathScan, /[\u{1D400}-\u{1D7FF}]/gu) : 0;
  const mathOperators = routingV2 ? countMatches(mathScan, /[\u2200-\u22FF\u27C0-\u27EF\u2980-\u2AFF]/gu) : 0;
  if (mathAlphanumerics >= 3) signals.push("math:unicode-alphanumerics");
  if (mathAlphanumerics + mathOperators >= 6) signals.push("math:unicode-symbols");
  if (latexCommands > 0) signals.push("math:latex");
  if (equationLines > 0) signals.push("math:equation-lines");
  if (mathFunctionTerms >= 2) signals.push("math:function-terms");
  if (symbolDensity > Math.max(12, text.length * 0.06) && equationLines > 0) signals.push("math:symbol-density");
  if (functionAssignmentLines > 0) signals.push("math:function-assignment");

  const hasStrongMathContext =
    latexCommands > 0 ||
    mathAlphanumerics >= 3 ||
    mathFunctionTerms >= 2 ||
    functionAssignmentLines > 0 ||
    equationLines >= 2;

  if (!hasStrongMathContext) {
    return null;
  }

  if (signals.length < 2) {
    return null;
  }

  return {
    kind: "formula",
    confidence: Math.min(0.94, 0.62 + signals.length * 0.08 + Math.min(0.08, latexCommands * 0.03)),
    signals
  };
}

function detectSourceCodeContent(text: string, lines: string[]): SpecializedSignalCandidate | null {
  const signals: string[] = [];
  const codeFenceCount = (text.match(/```|~~~/g) ?? []).length;
  const keywordCount = (text.match(/\b(?:function|const|let|var|class|interface|type|return|import|export|from|def|elif|else|for|while|switch|case|async|await|public|private|protected|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/g) ?? []).length;
  const codeSpecificKeywordCount = (text.match(/\b(?:function|const|let|var|class|interface|return|import|export|def|elif|switch|case|async|await|public|private|protected|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/g) ?? []).length;
  const structuralLines = lines.filter((line) =>
    /[{};]/.test(line) ||
    /=>/.test(line) ||
    /^#include\b/.test(line) ||
    /<\/?[A-Za-z][^<>]*>/.test(line) ||
    /\bconsole\.log\b|\bprint\(/.test(line)
  ).length;
  // Code indentation, not a layout-preserving extractor's column alignment (pdftotext -layout indents table rows and
  // two-column runs too): a line whose cells are separated by wide gaps is laid out, not nested.
  const indentationLines = lines.filter((line) => /^[ \t]{2,}\S/.test(line) && !hasColumnGaps(line)).length;
  const commentLines = lines.filter((line) => /^\s*(?:\/\/|#|\/\*|\*)/.test(line)).length;
  const mathLikeLines = lines.filter((line) =>
    /\\(?:frac|sum|int|sqrt|partial|nabla|alpha|beta|theta)\b/.test(line) ||
    (/[=<>]/.test(line) && /[+\-*/^_]/.test(line)),
  ).length;
  const hasCodeStructure =
    codeFenceCount > 0 || structuralLines >= 2 || indentationLines >= 2;
  const fencedMathWithoutCodeKeywords =
    codeFenceCount > 0 && mathLikeLines >= 2 && codeSpecificKeywordCount === 0;

  if (codeFenceCount > 0) signals.push("code:fence");
  if (keywordCount >= 2) signals.push("code:keywords");
  if (structuralLines >= 2) signals.push("code:structure");
  if (indentationLines >= 2) signals.push("code:indentation");
  if (commentLines >= 1 && keywordCount >= 1) signals.push("code:comments");

  if (signals.length < 2 || !hasCodeStructure || fencedMathWithoutCodeKeywords) {
    return null;
  }

  return {
    kind: "source-code",
    confidence: Math.min(0.96, 0.64 + signals.length * 0.08 + Math.min(0.08, codeFenceCount * 0.03)),
    signals
  };
}

function detectChemicalNotationContent(text: string, lines: string[]): SpecializedSignalCandidate | null {
  const signals: string[] = [];
  const reactionLines = lines.filter((line) =>
    /(?:->|=>|<->|<=>|⇌|→)/.test(line) &&
    /(?:[A-Z][a-z]?\d*){1,}/.test(line)
  ).length;
  const chemistryTerms = (text.match(/\b(?:InChI=|SMILES|CAS(?:\s+No\.?|\s+Number)?|m\/z|NMR|HPLC|LC-MS|GC-MS|IR|ppm|pH|mol%|mmol|μmol|stoichiometry|catalyst|solvent|reagent)\b/gi) ?? []).length;
  const formulaTokens = (text.match(/\b(?:NaCl|KCl|LiCl|HCl|HBr|H2O|CO2|NH3|O2|N2|CH4|C6H6|C6H12O6|EtOH|MeOH|DMSO|DMF|THF|AcOH|(?:[A-Z][a-z]?\d{1,3}){2,})\b/g) ?? []).length;
  const smilesLikeTokens = (text.match(/\b(?:InChI=[^\s]+|[CNOPSFIBrcl@+\-[\]()=#\\/]{8,})\b/g) ?? []).length;

  if (reactionLines > 0) signals.push("chem:reaction-arrow");
  if (chemistryTerms >= 1) signals.push("chem:domain-terms");
  if (formulaTokens >= 2) signals.push("chem:formulae");
  if (smilesLikeTokens >= 1) signals.push("chem:linear-notation");

  if (signals.length < 2) {
    return null;
  }

  return {
    kind: "chemical-notation",
    confidence: Math.min(0.95, 0.63 + signals.length * 0.08 + Math.min(0.08, reactionLines * 0.03)),
    signals
  };
}

function mapSpecializedContentToRoute(kind: AdaptiveSpecializedContentKind): AdaptivePageRoute {
  switch (kind) {
    case "formula":
      return "formula-heavy";
    case "source-code":
      return "code-heavy";
    case "chemical-notation":
      return "chemical-notation-heavy";
  }
}

export function summarizeSpecializedContent(pages: AdaptivePageRoutingEntry[]): AdaptiveSpecializedContentSummary[] {
  const summary = new Map<AdaptiveSpecializedContentKind, AdaptiveSpecializedContentSummary>();

  for (const page of pages) {
    for (const entry of page.specializedContent ?? []) {
      const existing = summary.get(entry.kind);
      if (existing) {
        existing.pageCount += 1;
        existing.pageNumbers.push(page.pageNumber);
        existing.maxConfidence = Math.max(existing.maxConfidence, entry.confidence);
      } else {
        summary.set(entry.kind, {
          kind: entry.kind,
          pageCount: 1,
          pageNumbers: [page.pageNumber],
          maxConfidence: entry.confidence
        });
      }
    }
  }

  return [...summary.values()].sort((left, right) => {
    if (right.pageCount !== left.pageCount) {
      return right.pageCount - left.pageCount;
    }
    return right.maxConfidence - left.maxConfidence;
  });
}

export function summarizeAdaptiveRouting(pages: AdaptivePageRoutingEntry[]): {
  documentComplexity: AdaptiveDocumentComplexity;
  dominantRoutes: AdaptivePageRoute[];
  visionPolicy: AdaptiveRoutingArtifact["visionPolicy"];
} {
  const counts = new Map<AdaptivePageRoute, number>();
  for (const page of pages) {
    counts.set(page.route, (counts.get(page.route) ?? 0) + 1);
  }

  const dominantRoutes = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 2)
    .map(([route]) => route);
  const totalPages = Math.max(1, pages.length);
  const hardPages = pages.filter((page) => page.route !== "straightforward-text").length;
  const degradedPages = pages.filter((page) => page.route === "handwriting-or-degraded").length;
  const hardRatio = hardPages / totalPages;

  let documentComplexity: AdaptiveDocumentComplexity = "simple";
  if (hardRatio >= 0.6 || degradedPages > 0) {
    documentComplexity = "complex";
  } else if (hardRatio >= 0.2) {
    documentComplexity = "mixed";
  }

  let visionPolicy: AdaptiveRoutingArtifact["visionPolicy"] = "skip";
  if (documentComplexity === "complex") {
    visionPolicy = "aggressive";
  } else if (hardPages > 0) {
    visionPolicy = "selective";
  }

  return { documentComplexity, dominantRoutes, visionPolicy };
}

export function suggestPlaybook(label: string): ParserPlaybookKey | null {
  switch (label) {
    case "invoice":
    case "bank-statement":
    case "form":
      return "layout-aware"; // prioritize tables and bbox alignment
    case "contract":
      return "balanced"; // prose with headings
    case "report":
      return "agentic"; // richer sections, figures
    default:
      return null;
  }
}

export function resolveAdaptivePlaybook(args: {
  label: string;
  documentComplexity: AdaptiveDocumentComplexity;
  dominantRoutes: AdaptivePageRoute[];
}): ParserPlaybookKey | null {
  const basePlaybook = suggestPlaybook(args.label);
  const specializedRoutes: AdaptivePageRoute[] = [
    "formula-heavy",
    "code-heavy",
    "chemical-notation-heavy"
  ];

  if (args.dominantRoutes.some((route) => specializedRoutes.includes(route))) {
    return "agentic";
  }

  if (args.documentComplexity === "simple" && args.label === "generic") {
    return "fast";
  }

  if (args.documentComplexity === "complex") {
    if (args.dominantRoutes.includes("handwriting-or-degraded")) {
      return "review-grade";
    }
    if (args.dominantRoutes.includes("chart-or-figure") || args.dominantRoutes.includes("image-heavy")) {
      return "agentic";
    }
  }

  if (args.dominantRoutes.includes("form") || args.dominantRoutes.includes("table-heavy")) {
    return "layout-aware";
  }

  return basePlaybook;
}

export { parsePageLayoutFacts, type PageLayoutFacts };
