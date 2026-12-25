/**
 * Cheap per-page source facts for the ingest report: how much plain text each
 * page's native text layer holds and how many embedded images it draws, plus
 * the vision outcome per page. Facts are best effort: a failure here never
 * fails the document, it only leaves the report saying "not recorded".
 *
 * Kill switch: WORKER_PAGE_FACTS=false skips recording entirely.
 */
import { pageWordCount, type VisionRefusalCause } from "@docslurp/shared";
import type { CommandRunner } from "../tools/runner.js";
import { pdfImagesListFields } from "../lib/page-yield-evidence.js";
import { DOPPLER_ENCODING_COUNTS_MAX, DOPPLER_FLAG_WORD_MAX } from "../lib/doppler-encoding-facts.js";
import type { DocumentContentWriter } from "../db/document-content.js";

/**
 * `rejected`: vision ran but its output was rejected (degenerate, refusal, truncated) and the page
 * kept usable native or OCR text; a rejected page without usable text is `failed`. `guarded`: the
 * run's vision attempt guard (page bound, rejection breaker, org attempt bound) refused the page.
 */
export type PageVisionStatus = "extracted" | "failed" | "rejected" | "guarded" | "not-selected" | "over-cap" | "cost-cap" | "kept-as-image" | "not-read";

/** Why a selected page has no vision output (vision-extract `VisionPageSkip`). */
export interface VisionPageOutcome {
  outcome:
    | "cost-cap"
    | "rejected"
    | "failed"
    | "page-attempt-limit"
    | "rejection-breaker"
    | "org-attempt-limit"
    | "org-share-limit"
    | "unscoped-run"
    | "no-attempt-ledger"
    | "route-overrun"
    | "overrun-unreconciled"
    /**
     * A per-document distinct-page budget: OCR escalation, and the vision page reads one capped signal family authorized
     * (`table-rescue`, tableLeakPageCap; `encoding-read`, encodingReadPageCap). An ordinary page read sets none.
     */
    | "document-page-limit"
    /** A per-document attempt budget (OCR escalation); vision page reads never set one. */
    | "document-attempt-limit"
    | "caption-decoration"
    | "blank-render"
    /** Nominated only by drawn-content bytes and its render could not be confirmed to hold ink. */
    | "unverified-render"
    /** Outside the document's Auto ladder plan (pipeline.ladder): no model reads the page. */
    | "ladder-capped"
    /**
     * An optional table check of a page that already has its text finished and found no table the page lacks: the page is
     * complete as it stands, so this is neither a failed nor a rejected read and the customer is not warned.
     */
    | "no-new-table"
    /**
     * The run's vision model (or its fallback) is refused (not admitted, or no host with a stated US or EU region): nothing
     * was sent, and the page keeps its own text. The ingest report recommends choosing another vision model.
     */
    | "model-refused";
  /** The page has usable native or OCR text to keep when vision gives nothing. */
  fallbackText: boolean;
  /** For `model-refused` and `failed`: which refusal stopped the read (visionRefusalCause), when one did. */
  cause?: VisionRefusalCause;
}

export function visionStatusForOutcome(outcome: VisionPageOutcome): PageVisionStatus {
  switch (outcome.outcome) {
    case "cost-cap":
      return "cost-cap";
    case "rejected":
      return outcome.fallbackText ? "rejected" : "failed";
    case "page-attempt-limit":
    case "rejection-breaker":
    case "org-attempt-limit":
    case "org-share-limit":
    case "unscoped-run":
    case "no-attempt-ledger":
    case "route-overrun":
    case "overrun-unreconciled":
    case "document-page-limit":
    case "document-attempt-limit":
    case "model-refused":
      return "guarded";
    case "caption-decoration":
    case "blank-render":
    case "unverified-render":
    case "ladder-capped":
    case "no-new-table":
      return "not-selected";
    default:
      return "failed";
  }
}

export interface PageFactUpsert {
  documentId: string;
  pageNumber: number;
  runId: string;
  /** Undefined keeps the stored value; the stage that knows a fact writes it. */
  textBytes?: number | null;
  wordCount?: number | null;
  imageCount?: number | null;
  factsSource?: string | null;
  visionStatus?: PageVisionStatus | null;
  visionTextBytes?: number | null;
  /** Routing facts (document_page_facts.text_layer / scan_class, migration 0141): closed enums; absent keeps the stored value. */
  textLayer?: PageTextLayer | null;
  scanClass?: PageScanClass | null;
  /**
   * Doppler's packed math and table encoding words (document_page_facts.math_bits / table_bits / encoding_counts, migration
   * 0189; lib/doppler-encoding-facts.ts decodes them). Written together or not at all; absent keeps the stored values.
   */
  mathBits?: number | null;
  tableBits?: number | null;
  encodingCounts?: number | null;
}

export const PAGE_TEXT_LAYERS = ["none", "invisible", "visible", "mixed"] as const;
export type PageTextLayer = (typeof PAGE_TEXT_LAYERS)[number];
export const PAGE_SCAN_CLASSES = ["none", "single", "tiled", "layered"] as const;
export type PageScanClass = (typeof PAGE_SCAN_CLASSES)[number];

/**
 * Per-page text layers (and scan classes, when known) from validated layout facts, whatever the figure setting: the
 * routing facts land in document_page_facts through the ordinary page-facts write, never through the asset ledger.
 * Values outside the closed enums are dropped.
 */
export function buildRoutingPageFacts(args: {
  documentId: string;
  runId: string;
  pageCount: number;
  layoutFacts: ReadonlyMap<number, { textLayer?: string | null; scanClass?: string | null; mathBits?: number | null; tableBits?: number | null; encodingCounts?: number | null }> | undefined;
}): PageFactUpsert[] {
  if (!args.layoutFacts) return [];
  const max = Math.min(Math.max(0, Math.trunc(args.pageCount)) || PAGE_FACTS_MAX_PAGES, PAGE_FACTS_MAX_PAGES);
  const rows: PageFactUpsert[] = [];
  for (const [pageNumber, facts] of args.layoutFacts) {
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > max) continue;
    const textLayer = (PAGE_TEXT_LAYERS as readonly string[]).includes(facts.textLayer ?? "") ? facts.textLayer as PageTextLayer : undefined;
    const scanClass = (PAGE_SCAN_CLASSES as readonly string[]).includes(facts.scanClass ?? "") ? facts.scanClass as PageScanClass : undefined;
    const word = (value: unknown, max: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
    const words = word(facts.mathBits, DOPPLER_FLAG_WORD_MAX) && word(facts.tableBits, DOPPLER_FLAG_WORD_MAX) && word(facts.encodingCounts, DOPPLER_ENCODING_COUNTS_MAX)
      ? { mathBits: facts.mathBits!, tableBits: facts.tableBits!, encodingCounts: facts.encodingCounts! } : undefined;
    if (!textLayer && !scanClass && !words) continue;
    rows.push({ documentId: args.documentId, runId: args.runId, pageNumber, ...(textLayer ? { textLayer } : {}), ...(scanClass ? { scanClass } : {}), ...(words ?? {}) });
  }
  return rows.sort((a, b) => a.pageNumber - b.pageNumber);
}

/** Hard ceiling on rows per document so a pathological page count stays cheap. */
export const PAGE_FACTS_MAX_PAGES = 5_000;
/**
 * Pages probed with poppler per PDF (WORKER_PAGE_FACTS_MAX_PAGES, default 300).
 * Later pages are reported as "not recorded"; a 2,700-page catalog would
 * otherwise cost tens of CPU seconds next to extraction.
 */
export function pageFactsProbePages(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.WORKER_PAGE_FACTS_MAX_PAGES);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(PAGE_FACTS_MAX_PAGES, Math.trunc(parsed)) : 300;
}
const PAGE_FACTS_TIMEOUT_MS = 20_000;

export function pageFactsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.WORKER_PAGE_FACTS?.trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off");
}

/** Whitespace-collapsed UTF-8 byte length: layout padding and blank lines do not count as text. */
export function plainTextBytes(text: string): number {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed ? Buffer.byteLength(collapsed, "utf8") : 0;
}

/** Words by Unicode script: the one counter routing, billing evidence and the ingest report share. */
export function wordCount(text: string): number {
  return pageWordCount(text);
}

/**
 * Splits form-feed-paged text into its pages, keeping empty pages in place (unlike splitTextIntoPages, which drops them).
 * Both conventions are read, the known page count deciding: pdftotext ends every page, the last included, with a form
 * feed; Doppler's converter, vm-pdf and native-pdf separate N pages with N-1 form feeds, so a trailing form feed is a
 * blank last page (real-Modal finding F1: read as a terminator, that page was never OCR'd). Returns null when neither
 * lines up, so no page gets another page's numbers.
 */
export function splitFormFeedPages(text: string, pageCount: number): string[] | null {
  const body = text.replace(/[^\S\f]+$/, "");
  if (body.endsWith("\f")) {
    const terminated = body.slice(0, -1).split("\f");
    if (terminated.length === pageCount) return terminated;
  }
  const separated = body.split("\f");
  return separated.length === pageCount ? separated : null;
}

/**
 * Parses `pdfimages -list` into image counts per page. Only `image` rows count;
 * `mask`, `smask` and `stencil` rows are parts of another image.
 */
export function parsePdfImagesList(stdout: string): Map<number, number> {
  const counts = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const fields = pdfImagesListFields(line);
    if (fields.length < 3 || !/^\d+$/.test(fields[0]!) || !/^\d+$/.test(fields[1]!)) continue;
    if (fields[2] !== "image") continue;
    const page = Number(fields[0]);
    counts.set(page, (counts.get(page) ?? 0) + 1);
  }
  return counts;
}

/** Builds per-page rows from the text layer and image list of a PDF. */
export function buildPdfPageFacts(args: {
  documentId: string;
  runId: string;
  pageCount: number;
  pageText: string | null;
  imagesList: string | null;
}): PageFactUpsert[] {
  const pageCount = Math.min(Math.max(0, Math.trunc(args.pageCount)), PAGE_FACTS_MAX_PAGES);
  if (pageCount === 0) return [];
  const pages = args.pageText === null ? null : splitFormFeedPages(args.pageText, pageCount);
  const images = args.imagesList === null ? null : parsePdfImagesList(args.imagesList);
  if (!pages && !images) return [];
  const source = [pages ? "pdftotext" : null, images ? "pdfimages" : null].filter(Boolean).join("+");
  return Array.from({ length: pageCount }, (_, index) => {
    const pageNumber = index + 1;
    const text = pages?.[index];
    return {
      documentId: args.documentId,
      runId: args.runId,
      pageNumber,
      textBytes: text === undefined ? null : plainTextBytes(text),
      wordCount: text === undefined ? null : wordCount(text),
      imageCount: images ? images.get(pageNumber) ?? 0 : null,
      factsSource: source,
    };
  });
}

/**
 * Runs pdftotext and pdfimages -list (both poppler, no pixel decoding) and
 * returns per-page facts, or [] when neither tool produced usable output.
 */
export async function probePdfPageFacts(args: {
  runner: CommandRunner;
  sourcePath: string;
  documentId: string;
  runId: string;
  pageCount: number;
  signal?: AbortSignal;
  /**
   * Called with the pending `pdfimages -list` output (pages 1..lastPage, null on failure) as
   * soon as it starts, so other per-page evidence (page triage) can reuse the same run.
   */
  onImagesList?: (listing: { lastPage: number; stdout: Promise<string | null> }) => void;
  /**
   * Called with the pending `pdftotext` output (pages 1..lastPage, null on failure), so page
   * triage can tell a page's native text layer apart from text OCR produced for it.
   */
  onPageText?: (listing: { lastPage: number; stdout: Promise<string | null> }) => void;
}): Promise<PageFactUpsert[]> {
  const pageCount = Math.min(Math.max(0, args.pageCount), pageFactsProbePages());
  if (pageCount === 0) return [];
  const capture = async (plan: Awaited<ReturnType<CommandRunner["pageText"]>>) => {
    if (!plan.available) return null;
    try {
      const result = await args.runner.run({ ...plan, pages: pageCount, timeoutMs: PAGE_FACTS_TIMEOUT_MS }, args.signal);
      return result.stdout;
    } catch (error) {
      console.warn(`[page-facts] ${plan.binary} failed document=${args.documentId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  const imagesListing = args.runner.listImages(args.sourcePath, pageCount).then(capture);
  args.onImagesList?.({ lastPage: pageCount, stdout: imagesListing });
  const pageTextListing = args.runner.pageText(args.sourcePath, pageCount).then(capture);
  args.onPageText?.({ lastPage: pageCount, stdout: pageTextListing });
  const [pageText, imagesList] = await Promise.all([pageTextListing, imagesListing]);
  return buildPdfPageFacts({ documentId: args.documentId, runId: args.runId, pageCount, pageText, imagesList });
}

/**
 * Vision outcome per page for one document. `selected` pages the triage chose (in priority order),
 * `processed` pages that returned text.
 */
export function buildVisionPageFacts(args: {
  documentId: string;
  runId: string;
  pageCount: number;
  selected: number[];
  /** `degradedFrom`: the vision read failed and another reader's text was kept (recorded as that vision outcome, not `extracted`). */
  processed: Array<{ pageNumber: number; text?: string | null; degradedFrom?: VisionPageOutcome["outcome"] }>;
  costCapped?: boolean;
  /** Why attempted pages without output have none; absent pages read as `failed`. */
  outcomes?: ReadonlyMap<number, VisionPageOutcome>;
}): PageFactUpsert[] {
  const pageCount = Math.min(Math.max(0, Math.trunc(args.pageCount)), PAGE_FACTS_MAX_PAGES);
  const processed = new Map(args.processed.map((page) => [page.pageNumber, page.text ?? ""]));
  const degraded = new Map(args.processed.flatMap((page) => page.degradedFrom ? [[page.pageNumber, page.degradedFrom] as const] : []));
  const selectedSet = new Set(args.selected.filter((page) => page >= 1 && page <= pageCount));
  return Array.from({ length: pageCount }, (_, index) => {
    const pageNumber = index + 1;
    const text = processed.get(pageNumber);
    const degradedFrom = degraded.get(pageNumber);
    const visionStatus: PageVisionStatus = text !== undefined
      ? degradedFrom ? visionStatusForOutcome({ outcome: degradedFrom, fallbackText: true }) : "extracted"
      : args.costCapped && (selectedSet.has(pageNumber) || args.selected.length === 0)
        ? "cost-cap"
        : !selectedSet.has(pageNumber)
          ? "not-selected"
          : args.outcomes?.has(pageNumber)
            ? visionStatusForOutcome(args.outcomes.get(pageNumber)!)
            : "failed";
    return {
      documentId: args.documentId,
      runId: args.runId,
      pageNumber,
      visionStatus,
      visionTextBytes: text === undefined ? null : plainTextBytes(text),
    };
  });
}

/** Best-effort write; a failure is logged and never fails the stage. */
export async function recordPageFacts(
  state: { store?: { readonly content: Pick<DocumentContentWriter, "upsertPageFacts"> }; run: { id: string; orgId?: string | null } },
  rows: readonly PageFactUpsert[],
): Promise<void> {
  const store = state.store?.content;
  if (rows.length === 0 || !store || !pageFactsEnabled()) return;
  try {
    // Scoped to the run's organization and its own documents (db/document-content.ts).
    await store.upsertPageFacts({ orgId: state.run.orgId ?? null, runId: state.run.id }, rows);
  } catch (error) {
    console.warn(`[page-facts] write failed document=${rows[0]?.documentId ?? "unknown"}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
