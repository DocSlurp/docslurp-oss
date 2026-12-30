/**
 * Facts-routed table regions: a table on a page the page's route would drop (a table printed as an image inside a text
 * page, a table whose glyphs are drawn as vector outlines, a scanned page OCR flattens into lines), found from evidence
 * the run already has, and read on its own with a vision model.
 *
 * Detection is pure: it reads Doppler's page facts (lib/doppler-page-facts.ts validated them; they came from the parser
 * VM) and, for scanned pages, the OCR text the VM returned. Nothing here decodes a file or an image. The read itself is
 * vision-extract's region read: the page is rendered in the parser VM and cropped through the isolated image codec.
 *
 * Routing evidence only: a region never bills, limits or authorizes anything beyond its own read, which the run's vision
 * guard, budget and margin check admit like every other region read.
 */
import { effectiveLadder, ladderSkipsOcr, type AdaptivePageRoutingEntry } from "@docslurp/shared";

type LadderPipeline = Parameters<typeof effectiveLadder>[0];

import type { Box, DopplerPageFacts } from "./doppler-page-facts.js";

export type TableRegion = NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>;
export type TableRegionSource = NonNullable<TableRegion["source"]>;

/** Signal on a page that carries a table region. */
export const TABLE_REGION_SIGNAL = "table-region";
/** Preserve the rendered page beside native text. Never authorizes a model read. */
export const TABLE_PREVIEW_SIGNAL = "table-preview";

/** Margin around a detected box, in points: rules and the outer cell padding sit on or just outside it. */
export const TABLE_REGION_MARGIN_PT = 6;
/** Default most table regions read per document (DOCSLURP_TABLE_REGION_MAX_PAGES). */
export const DEFAULT_MAX_TABLE_REGIONS = 25;
/** Hard ceiling on the per-document setting. */
const MAX_TABLE_REGIONS_CEILING = 200;
/** An image covering this much of the page or more is the page, not an inset (a scan); scans are routed by their text. */
const MAX_INSET_COVERAGE = 0.85;
/** Smaller images are icons, bullets or rules, never a table worth a read. */
const MIN_INSET_COVERAGE = 0.01;

/**
 * DOCSLURP_TABLE_REGION_READS: which runs read facts-routed table regions.
 * - `off`: none.
 * - `smartest` (the default): Smartest (auto quality, highest rung intelligent) only.
 * - `on`: Smartest and Fastest (auto quality, highest rung ocr). A Fastest page whose read keeps a table bills as a model
 *   read (Rich), so turning this on for Fastest is a pricing decision. Fast (text only) never reads a page.
 * Unknown values read as the default, logged once.
 */
export type TableRegionReadsSetting = "off" | "smartest" | "on";
export const TABLE_REGION_READS_ENV = "DOCSLURP_TABLE_REGION_READS";
export const DEFAULT_TABLE_REGION_READS: TableRegionReadsSetting = "smartest";

const warned = new Set<string>();

export function readTableRegionReads(env: NodeJS.ProcessEnv = process.env): TableRegionReadsSetting {
  const value = env[TABLE_REGION_READS_ENV]?.trim().toLowerCase();
  if (!value) return DEFAULT_TABLE_REGION_READS;
  if (value === "off" || value === "0" || value === "false") return "off";
  if (value === "smartest") return "smartest";
  if (value === "on" || value === "1" || value === "true") return "on";
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[table-region] unknown ${TABLE_REGION_READS_ENV}=${value.slice(0, 32)}; using ${DEFAULT_TABLE_REGION_READS}`);
  }
  return DEFAULT_TABLE_REGION_READS;
}

/**
 * DOCSLURP_TABLE_REGION_SECOND_READ: whether a scanned page's table region read that kept no table, on a page whose OCR
 * text reads like a table, is read once more on another host (vision-extract readTableRegion): `on` (the default) or `off`.
 */
export const TABLE_REGION_SECOND_READ_ENV = "DOCSLURP_TABLE_REGION_SECOND_READ";

export function tableRegionRetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[TABLE_REGION_SECOND_READ_ENV]?.trim().toLowerCase();
  return !(value === "off" || value === "0" || value === "false");
}

/** DOCSLURP_TABLE_REGION_MAX_PAGES: the most table regions read per document (default 25, 0 reads none). */
export function maxTableRegions(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOCSLURP_TABLE_REGION_MAX_PAGES?.trim();
  if (!raw) return DEFAULT_MAX_TABLE_REGIONS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_TABLE_REGIONS_CEILING) : DEFAULT_MAX_TABLE_REGIONS;
}

/**
 * Whether this run reads table regions: the setting allows its quality, and the run is `auto` with a highest rung of at
 * least `ocr`. Fast, and Auto capped at `fast` ("Read scans" off), read no page and so read no region.
 */
export function tableRegionReadsAllowed(pipeline: LadderPipeline, env: NodeJS.ProcessEnv = process.env): boolean {
  const setting = readTableRegionReads(env);
  if (setting === "off" || maxTableRegions(env) === 0) return false;
  if ((pipeline?.quality ?? "auto") !== "auto") return false;
  // A project's share caps limit which pages a model may read; region reads have no place in that plan, so none run.
  const ladder = effectiveLadder(pipeline);
  if (ladder.aboveFast !== undefined || ladder.aboveOcr !== undefined) return false;
  if (ladderSkipsOcr(pipeline)) return true;
  return setting === "on" && ladder.maxRung === "ocr";
}

// ── Detection from Doppler page facts ──

const overlaps = (a: Box, b: Box) => !(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]);
const area = (box: Box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);

/**
 * The page's displayed frame when its placements and its raster share it (unrotated, unit scale, no separate crop or
 * media box, as pageLayoutFactsFromDopplerPage requires for a crop); otherwise null and no region is cropped.
 */
function croppableFrame(page: DopplerPageFacts): { widthPt: number; heightPt: number } | null {
  const geometry = page.geometry;
  if (!geometry || geometry.rotation !== 0 || geometry.userUnit !== 1 || geometry.rasterCropFrameUnknown ||
      geometry.cropBox || geometry.mediaBox) return null;
  const { widthPt, heightPt } = geometry;
  return Number.isFinite(widthPt) && Number.isFinite(heightPt) && widthPt > 0 && heightPt > 0 ? { widthPt, heightPt } : null;
}

/**
 * Displayed page dimensions for a whole-page table read (`text` or `scan`), which sends the full rendered page
 * without coordinate cropping. Rotated pages (90/180/270) and pages with a separate CropBox/MediaBox are valid
 * because the VM renderer already applies rotation and CropBox.
 */
function wholePageFrame(page: DopplerPageFacts): { widthPt: number; heightPt: number } | null {
  const geometry = page.geometry;
  if (!geometry) return null;
  const { widthPt, heightPt } = geometry;
  return Number.isFinite(widthPt) && Number.isFinite(heightPt) && widthPt > 0 && heightPt > 0 ? { widthPt, heightPt } : null;
}

/** A box grown by the margin and clipped to the page, as a region; null when nothing is left. */
function regionFromBox(box: Box, frame: { widthPt: number; heightPt: number }, source: TableRegionSource): TableRegion | null {
  if (!box.every(Number.isFinite)) return null;
  const x0 = Math.max(0, box[0] - TABLE_REGION_MARGIN_PT);
  const y0 = Math.max(0, box[1] - TABLE_REGION_MARGIN_PT);
  const x1 = Math.min(frame.widthPt, box[2] + TABLE_REGION_MARGIN_PT);
  const y1 = Math.min(frame.heightPt, box[3] + TABLE_REGION_MARGIN_PT);
  if (!(x1 - x0 > 1 && y1 - y0 > 1)) return null;
  return { bbox: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source };
}

/** A grid with rules both ways: a table's frame, not a horizontal rule pair or a box. Counts absent: rows and columns. */
function twoWayGrid(grid: NonNullable<NonNullable<DopplerPageFacts["vectors"]>["grids"]>[number]): boolean {
  if (grid.hRules !== undefined && grid.vRules !== undefined) return grid.hRules >= 3 && grid.vRules >= 2;
  return grid.rows >= 2 && grid.columns >= 2;
}

/**
 * The page's table region from its facts, or null. In order:
 * 1. `raster`: Doppler flags a lossless line-art image shaped like a table (`raster-table-like`): the largest inset image
 *    (not the whole page, no text-layer word inside it). The shape is a heuristic, so charts and diagrams match too; the
 *    read's prompt returns nothing for them.
 * 2. `outlined`: Doppler flags a table drawn as glyph outlines (`outlined-text-grid`): the largest two-way grid.
 * 3. `grid`: a two-way ruled grid that holds drawing clusters, on a page whose text layer holds no ruled table
 *    (`tableLayout.ruledGrids` 0) and no shaded or whitespace table: glyph outlines in a ruled frame, where Doppler's own
 *    outline flag stayed off.
 * Scanned pages (`images.scan` set) are never routed here: their table evidence is their OCR text (scanTableRegion).
 */
export function discoverTableRegion(page: DopplerPageFacts): TableRegion | null {
  if (page.failed || page.images?.scan === undefined || page.images.scan !== "none") return null;
  const frame = croppableFrame(page);
  if (!frame) return null;
  const flags = page.tableFlags ?? [];
  if (flags.includes("raster-table-like")) {
    let best: Box | null = null;
    for (const image of page.images.items ?? []) {
      if (image.coverage < MIN_INSET_COVERAGE || image.coverage >= MAX_INSET_COVERAGE) continue;
      // A word of the text layer inside the image means the layer already holds (some of) what it shows.
      if ((image.visibleWordsCentredInside ?? image.visibleWordsInside ?? 0) > 0) continue;
      if (!best || area(image.bbox) > area(best)) best = image.bbox;
    }
    if (best) return regionFromBox(best, frame, "raster");
  }
  const grids = (page.vectors?.grids ?? []).filter(twoWayGrid);
  if (flags.includes("outlined-text-grid") && grids.length) {
    const best = grids.reduce((a, b) => area(b.bbox) > area(a.bbox) ? b : a);
    return regionFromBox(best.bbox, frame, "outlined");
  }
  const layout = page.tableLayout;
  const clusters = page.vectors?.clusters ?? [];
  if (grids.length && clusters.length && layout && (layout.ruledGrids ?? 1) === 0 && (layout.shadedRowTables ?? 1) === 0 &&
      (layout.whitespaceTables ?? 1) === 0 && !flags.some((flag) => flag === "rule-grid" || flag === "tagged-table")) {
    let best: Box | null = null;
    for (const grid of grids) {
      if (!clusters.some((cluster) => overlaps(cluster.bbox, grid.bbox))) continue;
      if (!best || area(grid.bbox) > area(best)) best = grid.bbox;
    }
    if (best) return regionFromBox(best, frame, "grid");
  }
  return null;
}

/**
 * Whole-page fallback table region for a born-digital page whose geometry prevents coordinate cropping (rotated page
 * or separate CropBox/MediaBox) when Doppler detected a raster, outlined-glyph, or cluster-filled ruled grid table.
 * Returns null when the page is croppable (use discoverTableRegion instead) or carries no matching table evidence.
 */
export function uncroppableTableRegion(page: DopplerPageFacts): TableRegion | null {
  if (page.failed || page.images?.scan === undefined || page.images.scan !== "none") return null;
  if (croppableFrame(page)) return null;
  const frame = wholePageFrame(page);
  if (!frame) return null;
  const flags = page.tableFlags ?? [];
  const hasRasterInset = flags.includes("raster-table-like") && (page.images.items ?? []).some(
    (image) => image.coverage >= MIN_INSET_COVERAGE && image.coverage < MAX_INSET_COVERAGE
      && (image.visibleWordsCentredInside ?? image.visibleWordsInside ?? 0) === 0,
  );
  const grids = (page.vectors?.grids ?? []).filter(twoWayGrid);
  const hasOutlinedGrid = flags.includes("outlined-text-grid") && grids.length > 0;
  const layout = page.tableLayout;
  const clusters = page.vectors?.clusters ?? [];
  const hasClusterGrid = grids.length > 0 && clusters.length > 0 && layout !== undefined
    && (layout.ruledGrids ?? 1) === 0 && (layout.shadedRowTables ?? 1) === 0 && (layout.whitespaceTables ?? 1) === 0
    && !flags.some((flag) => flag === "rule-grid" || flag === "tagged-table")
    && grids.some((grid) => clusters.some((cluster) => overlaps(cluster.bbox, grid.bbox)));
  if (!hasRasterInset && !hasOutlinedGrid && !hasClusterGrid) return null;
  return { bbox: { x: 0, y: 0, width: frame.widthPt, height: frame.heightPt }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source: "text" };
}

/**
 * DOCSLURP_AUTO_TEXT_TABLE_READS: whether an Auto run (highest rung `ocr`) that reads table regions also reads the tables of
 * a born-digital page whose text layer holds a table (textTableRegion): `on` (the default) or `off`. Smartest needs none:
 * it reads every table page whole. Unknown values read as the default, logged once.
 */
export const AUTO_TEXT_TABLE_READS_ENV = "DOCSLURP_AUTO_TEXT_TABLE_READS";

export function readAutoTextTableReads(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[AUTO_TEXT_TABLE_READS_ENV]?.trim().toLowerCase();
  if (!value) return true;
  if (value === "off" || value === "0" || value === "false") return false;
  if (value === "on" || value === "1" || value === "true") return true;
  if (!warned.has(`auto-text:${value}`)) {
    warned.add(`auto-text:${value}`);
    console.warn(`[table-region] unknown ${AUTO_TEXT_TABLE_READS_ENV}=${value.slice(0, 32)}; using on`);
  }
  return true;
}

export const AUTO_IMAGE_TABLE_READS_ENV = "DOCSLURP_AUTO_IMAGE_TABLE_READS";

/**
 * DOCSLURP_AUTO_IMAGE_TABLE_READS: `on` lets an uploaded PNG or JPEG's whole-frame Auto table region take the compact,
 * VM-bounded table read (fitted to the Auto long edge, then read once). Default `off`: an uploaded image's table region is
 * read as before. Scanned PDF pages' compact reads do not depend on it. Anything else is `off`, with one warning.
 */
export function autoImageTableReadsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[AUTO_IMAGE_TABLE_READS_ENV]?.trim().toLowerCase();
  if (!value || value === "off") return false;
  if (value === "on") return true;
  if (!warned.has(`auto-image:${value}`)) {
    warned.add(`auto-image:${value}`);
    console.warn(`[table-region] unknown ${AUTO_IMAGE_TABLE_READS_ENV}=${value.slice(0, 32)}; using off`);
  }
  return false;
}

export const AUTO_TABLE_READ_LONG_EDGE_ENV = "DOCSLURP_AUTO_TABLE_READ_LONG_EDGE";
/**
 * Longest edge, in pixels, of the page image an Auto whole-page table read (sources `text` and `scan`) sends. A smaller
 * image costs fewer input tokens, at a small cost in table fidelity against the 150 dpi page (1,650 px).
 */
export const AUTO_TABLE_READ_LONG_EDGE = 1_400;

/** DOCSLURP_AUTO_TABLE_READ_LONG_EDGE: an integer 256-4000, or 0/off for the page's default render; else the default. */
export function autoTableReadLongEdge(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = env[AUTO_TABLE_READ_LONG_EDGE_ENV]?.trim().toLowerCase();
  if (!value) return AUTO_TABLE_READ_LONG_EDGE;
  if (value === "0" || value === "off") return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 256 && parsed <= 4_000) return parsed;
  if (!warned.has(`long-edge:${value}`)) {
    warned.add(`long-edge:${value}`);
    console.warn(`[table-region] invalid ${AUTO_TABLE_READ_LONG_EDGE_ENV}=${value.slice(0, 32)}; using ${AUTO_TABLE_READ_LONG_EDGE}`);
  }
  return AUTO_TABLE_READ_LONG_EDGE;
}

/** Whether a table region is a whole-page Auto read (its image may be rendered smaller, autoTableReadLongEdge). */
export function wholePageTableRegion(region: { kind?: string; source?: string }): boolean {
  return region.kind === "table" && (region.source === "text" || region.source === "scan");
}

/**
 * The tables of a born-digital page's text layer that may not carry their grid faithfully: Doppler's own count of such
 * tables (`tableLayout.untrustedTables`) when it states one, else every table the text layer holds (ruled, whitespace and
 * shaded-row tables). A text-layer table's cells are the page's own text, but its grid (row and column splits, header
 * rows, spans) is inferred from placement, and that is what a read of the page image gets right more often.
 */
export function untrustedTextTables(page: DopplerPageFacts): number {
  const layout = page.tableLayout;
  if (!layout) return 0;
  if (layout.untrustedTables !== undefined) return layout.untrustedTables;
  return (layout.ruledGrids ?? 0) + (layout.whitespaceTables ?? 0) + (layout.shadedRowTables ?? 0);
}

/**
 * The whole displayed page as a table region (source `text`) of a born-digital page whose text layer holds a table it may
 * not carry faithfully (untrustedTextTables), or null. The read returns the page's tables only; they replace the text
 * layer's tables they cover (replaceTextLayerTables), and the rest of the page keeps its text layer.
 */
export function textTableRegion(page: DopplerPageFacts): TableRegion | null {
  if (page.failed || page.images?.scan === undefined || page.images.scan !== "none") return null;
  const frame = wholePageFrame(page);
  if (!frame || untrustedTextTables(page) <= 0) return null;
  return { bbox: { x: 0, y: 0, width: frame.widthPt, height: frame.heightPt }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source: "text" };
}

const STRONG_TEXT_TABLE_FLAGS = new Set(["rule-grid", "booktabs", "shaded-rows", "tagged-table"]);
const WEAK_TEXT_TABLE_FLAGS = new Set(["hrule-open", "whitespace"]);

/**
 * Fallback whole-page table region for a born-digital page whose extracted text holds no HTML/pipe table yet
 * Doppler flagged a table encoding (requiring corroborated numeric-tail rows for weak flags like hrule-open/whitespace).
 */
export function leakedTextTableRegion(page: DopplerPageFacts, pageText: string): TableRegion | null {
  if (page.failed || page.images?.scan === undefined || page.images.scan !== "none") return null;
  if (!pageText.trim() || pageHoldsAnyTable(pageText)) return null;
  const frame = wholePageFrame(page);
  if (!frame) return null;
  const flags = page.tableFlags ?? [];
  const hasStrongFlag = flags.some((flag) => STRONG_TEXT_TABLE_FLAGS.has(flag));
  const hasCorroboratedWeakFlag = !hasStrongFlag
    && flags.some((flag) => WEAK_TEXT_TABLE_FLAGS.has(flag))
    && ocrTextHasTableRun(pageText, 3, 6, true);
  if (!hasStrongFlag && !hasCorroboratedWeakFlag) return null;
  return { bbox: { x: 0, y: 0, width: frame.widthPt, height: frame.heightPt }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source: "text" };
}

/**
 * Select the table region for a born-digital page. Croppable inset/outlined/grid regions come first.
 * Uncroppable (rotated/cropped) raster/outlined/grid pages fall back to a whole-page `text` read only when
 * text-table replacement is enabled OR page-aligned text confirms the page holds no native table (so opting
 * out of text-table reads never rewrites an existing native table).
 */
export function selectBornDigitalTableRegion(
  page: DopplerPageFacts,
  pageText: string,
  options: { textTables: boolean; aligned: boolean },
): TableRegion | null {
  return discoverTableRegion(page)
    ?? (options.textTables || (options.aligned && !pageHoldsAnyTable(pageText)) ? uncroppableTableRegion(page) : null)
    ?? (options.textTables ? (textTableRegion(page) ?? leakedTextTableRegion(page, pageText)) : null);
}

// ── Scanned pages: table evidence from the OCR text ──

const NUMERIC_TOKEN = /^(?:\([\-+−$€£¥]?\d[\d.,:/%]*[;)]?|[+\-−$€£¥]?\d[\d.,:/%]*%?\)?)$/u;

/**
 * Whether OCR text reads like a table flattened into lines: within any six consecutive non-empty lines, at least three
 * that each hold three or more tokens, two or more of them numbers (a row of figures; label-only rows such as a section
 * heading inside the table may sit between them). Prose rarely packs rows of figures that densely; a table of figures does.
 */
export function ocrTextHasTableRun(text: string, minRows = 3, window = 6, numericTail = false): boolean {
  const bounded = text.length > MAX_COMPARED_CHARS ? text.slice(0, MAX_COMPARED_CHARS) : text;
  const rows: boolean[] = [];
  for (const line of bounded.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const numbers = (numericTail ? tokens.slice(-2) : tokens).filter((token) => NUMERIC_TOKEN.test(token)).length;
    rows.push(tokens.length >= 3 && numbers >= 2);
    if (rows.length > window) rows.shift();
    if (rows.filter(Boolean).length >= minRows) return true;
  }
  return false;
}

/** Long ruling strokes the OCR boundary counted on a page (OcrFrameRecord.rulings in @docslurp/shared). */
export interface OcrPageRulings {
  horizontal: number;
  vertical: number;
}

/**
 * Rules a scanned page must carry (horizontal or vertical) to read as ruled: a ruled grid or a three-line table draws at
 * least two, as do some page frames and column rules, so this is a recall-first trigger. A read that finds no table keeps
 * nothing and charges nothing (vision-extract's region read).
 */
export const RULED_PAGE_MIN_RULES = 2;

/** Whether the OCR boundary's ruling counts mark a page as ruled like a table. Absent counts (older boundaries) never do. */
export function ocrRulingsSuggestTable(rulings: OcrPageRulings | undefined): boolean {
  if (!rulings) return false;
  const { horizontal, vertical } = rulings;
  return (Number.isSafeInteger(horizontal) && horizontal >= RULED_PAGE_MIN_RULES)
    || (Number.isSafeInteger(vertical) && vertical >= RULED_PAGE_MIN_RULES);
}

/**
 * The whole displayed page as a table region of a scanned page whose OCR text reads like a table, or whose OCR read
 * counted table rulings on it (`rulings`, when the boundary counted them), or null.
 */
export function scanTableRegion(page: DopplerPageFacts | undefined, ocrText: string, rulings?: OcrPageRulings): TableRegion | null {
  if (!page || page.failed || !page.images || page.images.scan === "none") return null;
  const frame = wholePageFrame(page);
  if (!frame || !(ocrTextHasTableRun(ocrText) || ocrRulingsSuggestTable(rulings))) return null;
  return { bbox: { x: 0, y: 0, width: frame.widthPt, height: frame.heightPt }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source: "scan" };
}

/**
 * The nominal frame of an uploaded image's whole-frame region (points carry no meaning for an image: its region is never
 * cropped, the read takes the uploaded frame as it is).
 */
const IMAGE_FRAME = { widthPt: 612, heightPt: 792 } as const;

/**
 * The whole frame of an uploaded single-frame image as a table region, when its OCR text or ruling counts suggest a table and
 * holds no table already: the image counterpart of scanTableRegion (an image has no page facts to measure).
 */
export function imageScanTableRegion(ocrText: string, rulings?: OcrPageRulings, readerTables = false): TableRegion | null {
  // A table-aware reader already saw the layout. Notebook rulings, numbered
  // contents and prose with figures alone do not warrant replacing its words.
  // Still rescue flattened data where rows end in adjacent numeric columns.
  if (pageHoldsAnyTable(ocrText)) return null;
  const grid = rulings && rulings.horizontal >= RULED_PAGE_MIN_RULES && rulings.vertical >= RULED_PAGE_MIN_RULES;
  const requireNumericTail = readerTables && !grid;
  if (!ocrTextHasTableRun(ocrText, 3, 6, requireNumericTail) && (readerTables || !ocrRulingsSuggestTable(rulings))) return null;
  return { bbox: { x: 0, y: 0, width: IMAGE_FRAME.widthPt, height: IMAGE_FRAME.heightPt }, ...IMAGE_FRAME, kind: "table", source: "scan" };
}

/**
 * Uploaded image types a whole-frame table region reads as they are: single-frame types every vision route accepts. WebP
 * (which may be animated, so the OCR and the read could see different frames) is left out, failing closed.
 */
export const WHOLE_FRAME_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);
/** Legacy staging ceiling for whole-frame reads without a fitter. */
export const WHOLE_FRAME_IMAGE_MAX_BYTES = 15 * 1024 * 1024;

/**
 * Whether a document's pages may carry table regions: a PDF (regions from its page facts), or an uploaded single-frame image
 * of a type the read takes as it is (its whole frame, from its OCR text).
 */
export function tableRegionDocument(mimeType: string | null | undefined): boolean {
  return mimeType === "application/pdf" || (mimeType != null && WHOLE_FRAME_IMAGE_TYPES.has(mimeType));
}

/** Whether a region covers its whole frame (a scan's region): its read takes the page image uncropped. */
export function isWholeFrameRegion(region: TableRegion): boolean {
  const { bbox } = region;
  return bbox.x <= 0 && bbox.y <= 0 && bbox.width >= region.widthPt && bbox.height >= region.heightPt;
}

// ── Placing a read table in the page ──

const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}.,%+\-]*/gu;
/** Placement compares at most this much text: a page or read beyond it is compared by its head. */
const MAX_COMPARED_CHARS = 200_000;

function stripPlacementTags(text: string): string {
  // `[^<>]` keeps the tag scan linear on text full of unclosed `<`.
  return text.slice(0, MAX_COMPARED_CHARS).replace(/<[^<>]*>/g, " ");
}

function tokens(text: string): string[] {
  return stripPlacementTags(text).toLowerCase().match(TOKEN) ?? [];
}

/** Row corroboration keeps punctuation, including amount signs and currency markers. */
export function tableCorroborationTokens(text: string, nativeHtml = false): string[] {
  const plain = nativeHtml ? stripPlacementTags(text) : text.slice(0, MAX_COMPARED_CHARS);
  return plain.match(/[^\s|]+/gu) ?? [];
}

/** Han, Hiragana and Katakana: scripts written without spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/u;
const UNSPACED_SPLIT = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)/u;

/**
 * Tokens for matching a page's OCR lines with a read table's cells: `tokens`, with each run of a script written without
 * spaces (Chinese, Japanese) split into overlapping character pairs. Such a run is otherwise one token per line or cell
 * ("紹興分行地址"), so an OCR line and the cell it was read from share none (the OCR joins cells its line holds that the
 * table splits) and the read table followed the lines it repeats. Figures inside a run ("西路289號") stay tokens of their own.
 */
function rowTokens(text: string): string[] {
  const out: string[] = [];
  for (const token of tokens(text)) {
    if (!UNSPACED.test(token)) { out.push(token); continue; }
    for (const part of token.split(UNSPACED_SPLIT)) {
      if (!part) continue;
      if (!UNSPACED.test(part)) {
        const rest = part.match(TOKEN);
        if (rest) out.push(...rest);
        continue;
      }
      const chars = [...part];
      if (chars.length === 1) out.push(part);
      for (let index = 0; index + 1 < chars.length; index += 1) out.push(chars[index]! + chars[index + 1]!);
    }
  }
  return out;
}

type Bag = Map<string, number>;

function bag(list: readonly string[]): Bag {
  const counts: Bag = new Map();
  for (const token of list) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/** Tokens two bags share, counted with multiplicity: O(the smaller bag). */
function sharedTokens(left: Bag, right: Bag): number {
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;
  for (const [token, count] of small) shared += Math.min(count, large.get(token) ?? 0);
  return shared;
}

function bagSize(counts: Bag): number {
  let size = 0;
  for (const count of counts.values()) size += count;
  return size;
}

/** Token F1 between two texts (bag of words). */
export function tokenF1(left: string, right: string): number {
  const a = bag(tokens(left));
  const b = bag(tokens(right));
  const total = bagSize(a) + bagSize(b);
  return total && bagSize(a) && bagSize(b) ? (2 * sharedTokens(a, b)) / total : 0;
}

/** The page already holds this table: one of its tables shares at least this token F1 with the read. */
export const EXISTING_TABLE_MIN_F1 = 0.6;

const PIPE_TABLE = /(?:^[ \t]*\|.*\|[ \t]*$\n?){2,}/gm;

/** Each `<table …>…</table>` span of the text, found by index scans (no backtracking on hostile text). */
export function htmlTables(text: string): string[] {
  const lower = text.slice(0, MAX_COMPARED_CHARS).replace(/[A-Z]/g, c => c.toLowerCase());
  const tables: string[] = [];
  let from = 0;
  for (;;) {
    const start = openingTableTag(lower, from);
    if (start < 0) break;
    const end = lower.indexOf("</table>", start);
    if (end < 0) break;
    tables.push(text.slice(start, end + "</table>".length));
    from = end + "</table>".length;
  }
  return tables;
}

/** The index of the next `<table` opening tag (not `<tables` or `<tablex`) at or after `from`, or -1. */
function openingTableTag(lower: string, from: number): number {
  for (let at = lower.indexOf("<table", from); at >= 0; at = lower.indexOf("<table", at + 1)) {
    const next = lower.charAt(at + "<table".length);
    if (next === ">" || next === "/" || /\s/.test(next)) return at;
  }
  return -1;
}

/** At most this many of the page's tables are compared with a read; past them the read counts as new (it is kept). */
const MAX_COMPARED_TABLES = 200;

/** Compare token sequences once per table before asking the VM to check structure and cell roles. */
export function nativeTableCandidates(native: string[], unmatched: string[]): string[] {
  const keys = new Set(unmatched.map((table) => tokens(table).join(" ")));
  // htmlTables bounds the total input. Retain multiplicity for comparison after batch normalization.
  return native.filter((table) => keys.has(tokens(table).join(" ")));
}

export function pageHoldsTable(pageMarkdown: string, table: string): boolean {
  const read = bag(tokens(table));
  const readSize = bagSize(read);
  if (!readSize) return false;
  const page = pageMarkdown.slice(0, MAX_COMPARED_CHARS);
  const candidates = htmlTables(page);
  for (const match of page.matchAll(PIPE_TABLE)) {
    if (candidates.length >= MAX_COMPARED_TABLES) break;
    candidates.push(match[0]);
  }
  // Each candidate costs O(its own tokens): the read is tokenized once, and the candidates hold at most the compared text.
  return candidates.slice(0, MAX_COMPARED_TABLES).some((candidate) => {
    const counts = bag(tokens(candidate));
    const size = bagSize(counts);
    return size > 0 && (2 * sharedTokens(counts, read)) / (size + readSize) >= EXISTING_TABLE_MIN_F1;
  });
}

/** A region read keeps at most this many tables (a page of small tables); later ones are dropped. */
export const MAX_REGION_READ_TABLES = 8;

/**
 * The HTML tables a region read returned, in order (at most MAX_REGION_READ_TABLES): none for an empty response (the figure
 * guard), prose or a pipe table. Text around and between the tables (a code fence, a note) is dropped; the page keeps its own.
 */
export function regionReadTables(text: string): string[] {
  return htmlTables(text).slice(0, MAX_REGION_READ_TABLES);
}

/** A line is a flattened row of the table when it holds at least this many tokens and this share of them is in the table. */
const FLATTENED_ROW_MIN_TOKENS = 2;
const FLATTENED_ROW_MIN_SHARE = 0.6;
/** Outside the table's rows, a line is removed only when the table holds it nearly word for word (the read took it in). */
const HELD_LINE_MIN_TOKENS = 4;
/** A line left outside a table's place sharing this share of its tokens with a table is a near copy of one of its rows. */
const LEFTOVER_ROW_MIN_SHARE = 0.5;
const HELD_LINE_MIN_SHARE = 0.9;

/**
 * A scanned page's OCR text with each read table in place of the lines it flattened.
 * - A row is a line (never one holding table markup) at least 60% of whose tokens the table holds, counted with
 *   multiplicity; a line is a row of the table that holds most of it.
 * - A table's rows separated only by blank lines form a block. The table's largest block is its place, and a neighbouring
 *   block of two or more of its own rows joins across one other line (a section label, a wrapped cell).
 * - Only rows in a table's place are removed; elsewhere only a line of four or more tokens a table holds nearly word for
 *   word (90%) goes. A short matching line elsewhere (a page footer, a heading naming a column) stays.
 * - Fail safe: a line holding a figure no read table holds stays (an OCR misread, or a figure the read left out).
 * - Chinese and Japanese runs count as overlapping character pairs, since such a line or cell has no spaces.
 * Each table takes the place of its first removed row; a table with no rows follows the text.
 */
export function replaceFlattenedRows(pageText: string, tableOrTables: string | readonly string[]): string {
  return placeFlattenedTables(pageText, tableOrTables).text;
}

/**
 * replaceFlattenedRows, also saying whether every table took the place of its rows (`placed`): false
 * when a table found no rows and follows the text (it then repeats what the lines already say), or when
 * a line half of whose tokens (a figure among them) a table holds stays outside its place (a row the OCR split or misread would then be on the page
 * twice).
 */
export function placeFlattenedTables(pageText: string, tableOrTables: string | readonly string[], requireFigures = false): { text: string; placed: boolean } {
  const tables = (typeof tableOrTables === "string" ? [tableOrTables] : [...tableOrTables]).filter((table) => table.trim());
  if (!tables.length) return { text: pageText, placed: true };
  const tableBags = tables.map((table) => bag(rowTokens(table)));
  const lines = pageText.split("\n");
  const rowOf: number[] = [];
  const held: boolean[] = [];
  // Lines half of whose tokens, a figure among them, a table holds: a row the OCR split or misread stays a near copy of it
  // (a title naming a column holds no figure).
  const nearRow: boolean[] = [];
  // A partial read must never replace lines inside a grid or bridge its boundaries.
  const barriers = new Set<number>();
  let depth = 0;
  for (const [index, line] of lines.entries()) {
    let protectedLine = depth > 0 || /^\s*\|.*\|\s*$/.test(line);
    for (const tag of line.matchAll(/<\/?table\b/gi)) {
      protectedLine = true;
      depth = tag[0][1] === "/" ? Math.max(0, depth - 1) : depth + 1;
    }
    if (protectedLine) barriers.add(index);
    const lineBag = protectedLine ? new Map<string, number>() : bag(rowTokens(line));
    const size = bagSize(lineBag);
    let best = -1;
    let bestShare = 0;
    tableBags.forEach((tableBag, index) => {
      const share = size ? sharedTokens(lineBag, tableBag) / size : 0;
      if (share > bestShare) { best = index; bestShare = share; }
    });
    rowOf.push(size >= FLATTENED_ROW_MIN_TOKENS && bestShare >= FLATTENED_ROW_MIN_SHARE ? best : -1);
    held.push(size >= HELD_LINE_MIN_TOKENS && bestShare >= HELD_LINE_MIN_SHARE);
    nearRow.push(size >= FLATTENED_ROW_MIN_TOKENS && bestShare >= LEFTOVER_ROW_MIN_SHARE
      && [...lineBag.keys()].some((token) => NUMERIC_TOKEN.test(token) && tableBags[best]!.has(token)));
  }
  // The last line of a paragraph whose lines above are not rows is prose that quotes a cell (a sentence the table repeats),
  // not a row: it stays.
  const tails = lines.flatMap((line, index) => index > 0 && line.trim() && lines[index - 1]!.trim() && rowOf[index - 1]! < 0
    && !lines[index + 1]?.trim() ? [index] : []);
  for (const index of tails) { rowOf[index] = -1; held[index] = false; nearRow[index] = false; }
  // Blocks: runs of one table's rows separated only by blank lines.
  type Block = { table: number; start: number; end: number; rows: number; gapBefore: number };
  const blocks: Block[] = [];
  let textSince = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (barriers.has(index)) { textSince = Infinity; continue; }
    const table = rowOf[index]!;
    const last = blocks.at(-1);
    if (table >= 0) {
      if (last && last.table === table && textSince === 0) { last.end = index; last.rows += 1; }
      else blocks.push({ table, start: index, end: index, rows: 1, gapBefore: last ? textSince : Infinity });
      textSince = 0;
    } else if (lines[index]!.trim()) textSince += 1;
  }
  const remove = new Set<number>();
  const placeAt = new Map<number, number>();
  for (let table = 0; table < tables.length; table += 1) {
    let first = -1;
    blocks.forEach((block, index) => { if (block.table === table && (first < 0 || block.rows > blocks[first]!.rows)) first = index; });
    if (first < 0) continue;
    let last = first;
    while (first > 0 && blocks[first]!.gapBefore <= 1 && blocks[first - 1]!.table === table && blocks[first - 1]!.rows >= 2) first -= 1;
    while (last + 1 < blocks.length && blocks[last + 1]!.gapBefore <= 1 && blocks[last + 1]!.table === table && blocks[last + 1]!.rows >= 2) last += 1;
    for (let index = blocks[first]!.start; index <= blocks[last]!.end; index += 1) if (rowOf[index] === table) remove.add(index);
    placeAt.set(blocks[first]!.start, table);
  }
  lines.forEach((_line, index) => { if (held[index] && !placeAt.has(index)) remove.add(index); });
  // Fail safe: every figure a removed line held must be in a read table. A line holding one the tables do not (an OCR
  // misread, or a figure the read left out) stays where it is; the other rows still go, so one such line no longer leaves
  // every row on the page beside the table that repeats it.
  const tableFigures = new Set(tables.flatMap((table) => rowTokens(table).filter((token) => NUMERIC_TOKEN.test(token))));
  for (const index of [...remove]) {
    if (rowTokens(lines[index]!).some((token) => NUMERIC_TOKEN.test(token) && !tableFigures.has(token))) remove.delete(index);
  }
  if (requireFigures && [...remove].filter(i => rowTokens(lines[i]!).some(t => NUMERIC_TOKEN.test(t))).length < 2)
    return { text: pageText, placed: false };
  const out: string[] = [];
  lines.forEach((line, index) => {
    const table = placeAt.get(index);
    if (table !== undefined) out.push("", tables[table]!, "");
    if (!remove.has(index)) out.push(line);
  });
  const unplaced = tables.filter((_table, index) => ![...placeAt.values()].includes(index));
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n");
  if (unplaced.length) return { text: `${text.trimEnd()}\n\n${unplaced.join("\n\n")}\n`, placed: false };
  const rowsLeft = nearRow.some((near, index) => near && !remove.has(index));
  return { text, placed: !rowsLeft };
}

/** The page text already holds a table (HTML or a pipe table). */
export function pageHoldsAnyTable(pageMarkdown: string): boolean {
  return /<table\b/i.test(pageMarkdown) || new RegExp(PIPE_TABLE.source, "m").test(pageMarkdown);
}

/** A text-layer table is covered by a read when the read's tables hold at least this share of its tokens. */
export const TEXT_TABLE_COVERED_MIN_SHARE = 0.8;

/** Check the table against its OCR evidence without penalizing unrelated prose on the same page. */
export function ocrSupportsTable(pageText: string, table: string): boolean {
  const cells = bag(tokens(table));
  const size = bagSize(cells);
  return size > 0 && sharedTokens(cells, bag(tokens(pageText))) / size >= TEXT_TABLE_COVERED_MIN_SHARE;
}

/** Extended non-blank lines either side checked only when 100% of a line's tokens are unused read-table tokens (zero lost prose). */
export const TEXT_TABLE_EXTENDED_ADJACENT_LINES = 24;

/**
 * A born-digital page's text with the read's tables in place of the text-layer tables they cover.
 * - A text-layer table (HTML or pipe) is covered when the read's tables together hold at least 80% of its tokens, counted
 *   with multiplicity: the read carries the same cells. Covered tables are removed; each read table takes the place of the
 *   covered table it shares the most tokens with (the first covered table when it shares none), so two tables keep the
 *   prose between them. A text-layer table the read does not cover stays.
 * - Lines next to a removed table that the text layer left outside it (a wrapped cell's continuation, a split header, a
 *   totals line) go too: up to TEXT_TABLE_EXTENDED_ADJACENT_LINES non-blank lines either side, walking outward and stopping at the
 *   first line that stays, each removed only when all of its tokens are read-table
 *   tokens the removed tables did not already account for (so prose that repeats a cell's words stays).
 * - With no covered table (the text layer printed the table as lines), the read's tables take the place of the lines
 *   they flatten (replaceFlattenedRows).
 */
export function replaceTextLayerTables(pageText: string, tableOrTables: string | readonly string[]): string {
  const tables = (typeof tableOrTables === "string" ? [tableOrTables] : [...tableOrTables]).filter((table) => table.trim());
  return reconcileTextLayerTables(pageText, tables).text;
}

/** A long phrase present in the source occurs more often after placement. Repeated values alone are insufficient. */
function repeatedPhrase(source: string[], merged: string[]): boolean {
  const phrases = (words: string[]) => {
    const counts = new Map<string, number>();
    for (let i = 0; i + 6 <= words.length; i++) {
      const phrase = words.slice(i, i + 6);
      if (new Set(phrase).size < 4) continue;
      const key = phrase.join(" ");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const before = phrases(source);
  for (const [key, count] of phrases(merged)) {
    if (count > 1 && before.has(key) && count > before.get(key)!) return true;
  }
  return false;
}

/** Return the same subset for the recorded read and final placement. */
export function reconcileTextLayerTables(pageText: string, tables: string[]): { text: string; kept: string[] } {
  if (!tables.length) return { text: pageText, kept: [] };
  // A native grid may contain several distinct tables. A proper prefix or suffix alone
  // cannot account for the missing rows. Bind complete pairs to their own original span.
  const split = splitGridReads(pageText, tables);
  if (split.omitted.size) {
    return reconcileTextLayerTables(pageText, tables.filter((_table, i) => !split.omitted.has(i)));
  }
  const rejected = new Set<number>();
  const result = placeNativeTables(pageText, tables, split.targets, rejected);
  if (rejected.size) return reconcileTextLayerTables(pageText, tables.filter((_, i) => !rejected.has(i)));
  if (result === pageText) return { text: pageText, kept: [] };
  if (pageText.length > MAX_COMPARED_CHARS || result.length > MAX_COMPARED_CHARS) return { text: result, kept: tables };
  const native = htmlTables(pageText);
  if (!native.length) return { text: result, kept: tables };

  // Count lines in existing table spans, without interpreting customer HTML here.
  const longGrid = native.some((table) => table.split("\n").length >= 12);
  // Count only unfilled dotted lines, including checkbox and numbered entry blanks.
  const leaders = (s: string) => {
    const plain = stripPlacementTags(s.replace(/<\/?tr\b[^<>]*>/gi, "\n"));
    let blanks = 0;
    for (const dots of plain.matchAll(/(?:\.[ \t]*){6,}/g)) {
      const end = dots.index + dots[0].length;
      // A populated amount after the leaders is evidence for a statement, not a blank.
      const tail = plain.slice(end, end + 64);
      if (!tail || /^[\r\n]/u.test(tail) || /^(?:\d{1,2}[a-z]?[ \t]*)?(?:\.(?!\d)|\[\s*\])/i.test(tail)) blanks++;
    }
    return blanks;
  };
  const runs = leaders(pageText);
  if (!longGrid && runs < 3) return { text: result, kept: tables };
  const original = tokens(pageText);
  const source = bag(original);
  const size = bagSize(source);
  function damagesPage(candidate: string): boolean {
    if (runs >= 3 && runs - leaders(candidate) >= 3) return true;
    // Compare the complete page so moving text into a better grid is free.
    const words = tokens(candidate);
    const merged = bag(words);
    if (runs >= 3 && candidate.startsWith(pageText.trimEnd()) && words.length > size) {
      const added = bag(tokens(candidate.slice(pageText.trimEnd().length)));
      if (sharedTokens(source, added) >= bagSize(added) * 0.9) return true;
    }
    let echoes = 0;
    for (const [token, count] of merged) {
      const before = source.get(token);
      if (before) echoes += Math.max(0, count - before);
    }
    return echoes >= Math.max(10, size * 0.1)
      && echoes >= (bagSize(merged) - sharedTokens(source, merged)) * 0.7 && repeatedPhrase(original, words);
  }
  if (!damagesPage(result)) return { text: result, kept: tables };
  // Keep independent improvements on the same page. Bound the extra placement work.
  if (tables.length === 1 || tables.length > MAX_REGION_READ_TABLES) return { text: pageText, kept: [] };
  const safe: string[] = [];
  let partial = pageText;
  const handled = new Set<number>();
  for (const [index, table] of tables.entries()) {
    const target = split.targets.get(index);
    if (target !== undefined && handled.has(target)) continue;
    if (target !== undefined) handled.add(target);
    const group = target === undefined ? [table] : tables.filter((_part, i) => split.targets.get(i) === target);
    const subset = [...safe, ...group];
    const check = splitGridReads(pageText, subset);
    if (check.omitted.size) continue;
    const attempt = placeNativeTables(pageText, subset, check.targets);
    if (attempt === pageText || damagesPage(attempt)) continue;
    safe.push(...group);
    partial = attempt;
  }
  return { text: partial, kept: safe };
}

/** Require exact ordered coverage, allowing only short plain headings between whole grids. */
function splitHeadings(words: string[], parts: string[][]): string[] | null {
  if (parts.length < 2) return null;
  const headings: string[] = [];
  let cursor = 0;
  for (const [index, part] of parts.entries()) {
    if (part.length < 4) return null;
    const last = index === parts.length - 1;
    let at = last ? words.length - part.length : cursor;
    if (at < cursor || at - cursor > 40) return null;
    while (!part.every((word, j) => word === words[at + j])) {
      if (last || !cursor || at >= words.length || at - cursor >= 40) return null;
      at++;
    }
    const gap = words.slice(cursor, at).join(" ");
    if (gap && !/^[\p{L}][\p{L} -]{0,79}$/u.test(gap)) return null;
    headings.push(gap);
    cursor = at + part.length;
  }
  return cursor === words.length ? headings : null;
}

function splitGridReads(pageText: string, tables: string[]) {
  const targets = new Map<number, number>();
  const omitted = new Set<number>();
  if (tables.length > MAX_REGION_READ_TABLES || pageText.length > MAX_COMPARED_CHARS) return { targets, omitted };
  const reads = tables.map((table) => tableCorroborationTokens(table, true));
  const native = htmlTables(pageText).slice(0, MAX_COMPARED_TABLES).map((table) => tableCorroborationTokens(table, true));
  const exact = new Set(native.map((words) => words.join(" ")));
  const known = reads.map((part) => exact.has(part.join(" ")));
  native.forEach((words, index) => {
    // Match whole consecutive runs before classifying a single read as an incomplete fragment.
    // One part may also be an independent grid elsewhere on the page.
    for (let first = 0; first + 1 < reads.length; first++) {
      if (targets.has(first) || reads[first]![0] !== words[0]) continue;
      for (let last = first + 1; last < reads.length; last++) {
        if (targets.has(last)) break;
        if (reads[last]!.at(-1) !== words.at(-1)) continue;
        if (!splitHeadings(words, reads.slice(first, last + 1))) continue;
        for (let i = first; i <= last; i++) { targets.set(i, index); omitted.delete(i); }
        return;
      }
    }
    for (const [i, part] of reads.entries()) {
      if (part.length < 4 || part.length >= words.length || targets.has(i) || known[i]) continue;
      // A replacement matching a separate summary belongs there even if its tokens overlap this grid.
      if (native.some((other) => other !== words && other.length >= 3 && other.length <= part.length
          && other.every((word, j) => word === part[j]))) continue;
      if (!part.every((word, j) => word === words[j]) &&
          !part.every((word, j) => word === words[words.length - part.length + j])) continue;
      const missing = part.every((word, j) => word === words[j]) ? words.slice(part.length) : words.slice(0, -part.length);
      if (missing.some((word) => /\d/.test(word)) || missing.length >= 4) omitted.add(i);
    }
  });
  return { targets, omitted };
}

function placeNativeTables(pageText: string, tables: string[], targets: Map<number, number>, rejected?: Set<number>): string {
  const read = bag(tokens(tables.join("\n")));
  const text = pageText.slice(0, MAX_COMPARED_CHARS);
  const spans: Array<{ start: number; end: number }> = [];
  const lower = text.replace(/[A-Z]/g, c => c.toLowerCase());
  for (let from = 0; spans.length < MAX_COMPARED_TABLES;) {
    const start = openingTableTag(lower, from);
    if (start < 0) break;
    const end = lower.indexOf("</table>", start);
    if (end < 0) break;
    spans.push({ start, end: end + "</table>".length });
    from = end + "</table>".length;
  }
  for (const match of text.matchAll(PIPE_TABLE)) {
    if (spans.length >= MAX_COMPARED_TABLES) break;
    const start = match.index ?? 0;
    if (!spans.some((span) => start < span.end && span.start < start + match[0].length)) spans.push({ start, end: start + match[0].length });
  }
  const tableBags = tables.map((table) => bag(tokens(table)));
  const spanEntries = spans.map((span) => ({ ...span, counts: bag(tokens(text.slice(span.start, span.end))) }));
  // Assign each returned table to its single best-matching native span across ALL spans first (preventing a
  // second read whose best match is already taken from erasing a distinct table at 65% overlap), deducting matched
  // tokens from that returned table's remaining token budget. Additional spans are removed ONLY as genuine disjoint
  // split fragments whose tokens (including every numeric token) are covered >= 80% by UNCONSUMED tokens.
  const remainingBags = tableBags.map((tb) => new Map(tb));
  const deductTokens = (target: Map<string, number>, consumed: Map<string, number>) => {
    for (const [token, count] of consumed) {
      const left = (target.get(token) ?? 0) - count;
      if (left > 0) target.set(token, left);
      else target.delete(token);
    }
  };
  const allFiguresCovered = (spanCounts: Map<string, number>, target: Map<string, number>): boolean => {
    for (const [token, count] of spanCounts) {
      if (NUMERIC_TOKEN.test(token) && (target.get(token) ?? 0) < count) return false;
    }
    return true;
  };
  const coveredSet = new Set<number>();
  const splitSpans = new Set(targets.values());
  const assignments = new Map(targets);
  // A proper subset cannot replace an entire grid and silently drop its totals.
  const figures = (counts: Map<string, number>) => {
    let total = 0;
    for (const [word,n] of counts) if (NUMERIC_TOKEN.test(word)) total += n;
    return total;
  };
  const edges = spanEntries.map(span => {
    const words = tokens(text.slice(span.start,span.end));
    // Preserve edge identifiers even on narrow tables or beside repeated labels.
    const boundary = (ordered: string[]) => {
      const i = ordered.findIndex(w => /\d/.test(w));
      return i < 0 ? [] : ordered.slice(Math.max(0,i-3),i+1);
    };
    return [boundary(words), boundary(words.reverse())];
  });
  const preservesFigures = (index: number, counts: Map<string, number>, candidate: string) => {
    // Additional figures in another row cannot make up for an absent
    // metadata or totals block. Allow a correction beside its existing label.
    if (edges[index]!.some(edge => {
      const figure = edge.length - 1;
      if (figure < 0 || counts.has(edge[figure]!)) return false;
      const absent = edge.filter(w => !counts.has(w)).length;
      return (edge.length === 1 && /[a-z]\d{3,}/.test(edge[0]!)) || absent >= 2 && (absent === edge.length || absent >= 3 ||
        edge.some(w => /^(?:id|total|subtotal|due|manifest|balance)$/.test(w) && !counts.has(w)));
    })) return false;
    if (figures(counts) >= figures(spanEntries[index]!.counts)) return true;
    const span = spanEntries[index]!;
    // A wrapped identifier may have a space after its hyphen.
    const raw = text.slice(span.start, span.end);
    const parts = htmlTables(candidate);
    if (parts.length === 2) {
      const meta = tableCorroborationTokens(parts[0]!, true);
      const label = meta.findIndex(w => w.endsWith(":"));
      const value = meta.slice(label+1);
      const original = tableCorroborationTokens(raw,true);
      const body = tableCorroborationTokens(parts[1]!,true);
      if (label >= 0 && value.length && meta.length <= 24 && meta.slice(0,label+1).every((w,i) => w === original[i])) {
        let at = label+1;
        for (const word of body) {
          if (original[at] !== word && value.every((w,i) => original[at+i] === w)) at += value.length;
          if (original[at++] !== word) return false;
        }
        if (at === original.length && at > body.length + meta.length) return true;
      }
    }
    if (!raw.includes("- ")) return false;
    const joined = (value: string) => stripPlacementTags(value).replace(/(\w-) +(?=\w)/g, "$1").replace(/\s+/g, " ").trim();
    return joined(raw) === joined(candidate);
  };
  // Pass 1: primary 1:1 assignment — evaluate each returned table against ALL native spans so a duplicate read
  // cannot fall through to delete an unrelated table. Relaxed 65% match also requires all numeric figures covered.
  for (let tIdx = 0; tIdx < tableBags.length; tIdx += 1) {
    const target = targets.get(tIdx);
    if (target !== undefined) {
      coveredSet.add(target);
      remainingBags[tIdx]!.clear();
      continue;
    }
    const tb = tableBags[tIdx]!;
    let bestIndex = -1;
    let bestShared = 0;
    let bestShare = 0;
    spanEntries.forEach((span, index) => {
      if (splitSpans.has(index)) return;
      const size = bagSize(span.counts);
      if (size <= 0) return;
      const shared = sharedTokens(span.counts, tb);
      const share = shared / size;
      const qualifies = (share >= TEXT_TABLE_COVERED_MIN_SHARE && preservesFigures(index, tb, tables[tIdx]!))
        || (shared >= 4 && share >= 0.65 && allFiguresCovered(span.counts, tb) && preservesFigures(index, tb, tables[tIdx]!));
      if (qualifies && (shared > bestShared || (shared === bestShared && share > bestShare))) {
        bestIndex = index;
        bestShared = shared;
        bestShare = share;
      }
    });
    if (bestIndex >= 0 && !coveredSet.has(bestIndex)) {
      assignments.set(tIdx, bestIndex);
      coveredSet.add(bestIndex);
      deductTokens(remainingBags[tIdx]!, spanEntries[bestIndex]!.counts);
    } else if (bestIndex >= 0) {
      // Duplicate read whose best match was already claimed: zero its remaining budget so it cannot erase a 2nd distinct table in Pass 2.
      remainingBags[tIdx]!.clear();
    }
  }
  // Pass 2: split-table fragments whose tokens AND numeric figures are covered >= 80% by a returned table's UNCONSUMED tokens.
  spanEntries.forEach((span, index) => {
    if (coveredSet.has(index)) return;
    const size = bagSize(span.counts);
    if (size <= 0) return;
    const matchIdx = remainingBags.findIndex((rem) =>
      sharedTokens(span.counts, rem) / size >= TEXT_TABLE_COVERED_MIN_SHARE && allFiguresCovered(span.counts, rem),
    );
    if (matchIdx >= 0 && preservesFigures(index, remainingBags[matchIdx]!, tables[matchIdx]!)) {
      coveredSet.add(index);
      deductTokens(remainingBags[matchIdx]!, span.counts);
    }
  });
  // Single native table fallback: if one native table was split into two returned tables, allow union >= 80%.
  if (spanEntries.length === 1 && !coveredSet.size) {
    const size = bagSize(spanEntries[0]!.counts);
    if (size > 0 && preservesFigures(0,read,tables.join("\n")) && sharedTokens(spanEntries[0]!.counts, read) / size >= TEXT_TABLE_COVERED_MIN_SHARE) {
      coveredSet.add(0);
    }
  }
  const covered = spanEntries.filter((_span, index) => coveredSet.has(index)).sort((a, b) => a.start - b.start);
  // Check only unclaimed grids after split/union placement. An overlapping
  // fragment must not attach to another grid or suppress a neighboring repair.
  if (tables.length <= MAX_REGION_READ_TABLES) {
    const untouched = spanEntries.filter((_, i) => !coveredSet.has(i));
    for (const [i, counts] of tableBags.entries()) {
      if (assignments.has(i) || bagSize(counts) < 4) continue;
      const fragment = tokens(tables[i]!).join(" ");
      if ([...assignments.keys()].some(j => bagSize(tableBags[j]!) > bagSize(counts)
          && (" " + tokens(tables[j]!).join(" ") + " ").includes(" " + fragment + " "))) {
        if (!rejected) return pageText;
        rejected.add(i);
        continue;
      }
      if (untouched.some(grid => sharedTokens(grid.counts, counts) >= bagSize(counts) * 0.6)
          && (covered.length || !placeFlattenedTables(pageText, tables[i]!, true).placed)) {
        if (!rejected) return pageText;
        rejected.add(i);
      }
    }
    if (rejected?.size) return pageText;
  }
  if (!covered.length) return replaceFlattenedRows(pageText, tables);
  // Each read table at the covered table it shares the most tokens with.
  const placed: string[][] = covered.map(() => []);
  const supplements: string[] = [];
  for (const [i, table] of tables.entries()) {
    const target = assignments.get(i);
    if (target !== undefined) {
      placed[covered.indexOf(spanEntries[target]!)]!.push(table);
      continue;
    }
    const counts = bag(tokens(table));
    let best = -1;
    let bestShared = 0;
    covered.forEach((span, index) => {
      if (splitSpans.has(spanEntries.indexOf(span))) return;
      const shared = sharedTokens(counts, span.counts);
      if (best < 0 || shared > bestShared || (shared === bestShared && bagSize(span.counts) < bagSize(covered[best]!.counts))) {
        best = index; bestShared = shared;
      }
    });
    if (best < 0) supplements.push(table);
    else placed[best]!.push(table);
  }
  // Preserve the original headings between the separated grids.
  covered.forEach((span, index) => {
    const parts = placed[index]!;
    if (parts.length < 2) return;
    const nativeTable = text.slice(span.start, span.end);
    const original = tableCorroborationTokens(nativeTable, openingTableTag(nativeTable.toLowerCase(), 0) === 0);
    const headings = splitHeadings(original, parts.map((part) => tableCorroborationTokens(part, true)));
    if (headings) placed[index] = parts.flatMap((part, i) => headings[i] ? [headings[i]!, part] : [part]);
  });
  // The read's tokens the removed tables did not account for: what a leftover line may hold.
  const unused = new Map(read);
  for (const span of covered) {
    for (const [token, count] of span.counts) {
      const left = (unused.get(token) ?? 0) - count;
      if (left > 0) unused.set(token, left);
      else unused.delete(token);
    }
  }
  const leftover = (line: string): boolean => {
    if (/<table\b|^\s*\|/i.test(line)) return false;
    // A bare URL or email repeated as its own link destination contributes
    // one visible occurrence. Keep distinct destinations in the evidence.
    const visible = line.replace(/\[([^\[\]\n]{1,512})\]\(([^()\s]{1,512})\)/g,
      (full: string, label: string, target: string) => {
        const address = target.replace(/^mailto:/i, "").replace(/\/$/, "");
        return /^(?:mailto:|https?:\/\/)/i.test(target) &&
          label.replace(/^\(/, "").replace(/[),.]+$/, "") === address ? label : full;
      });
    const list = tokens(visible);
    if (list.length < 2) return false;
    const counts = bag(list);
    if (sharedTokens(counts, unused) !== list.length) return false;
    for (const [token, count] of counts) {
      const left = (unused.get(token) ?? 0) - count;
      if (left > 0) unused.set(token, left);
      else unused.delete(token);
    }
    return true;
  };
  // Drop leftover lines from one end of a piece of text between tables, walking outward from the table.
  const trim = (piece: string, fromEnd: boolean): string => {
    const lines = piece.split("\n");
    const order = fromEnd ? lines.map((_line, index) => lines.length - 1 - index) : lines.map((_line, index) => index);
    const drop = new Set<number>();
    let seen = 0;
    for (const index of order) {
      if (!lines[index]!.trim()) continue;
      seen += 1;
      if (seen > TEXT_TABLE_EXTENDED_ADJACENT_LINES) break;
      if (!leftover(lines[index]!)) break;
      drop.add(index);
    }
    return drop.size ? lines.filter((_line, index) => !drop.has(index)).join("\n") : piece;
  };
  let out = "";
  let at = 0;
  covered.forEach((span, index) => {
    let piece = text.slice(at, span.start);
    if (index > 0) piece = trim(piece, false);
    out += trim(piece, true);
    if (placed[index]!.length) out += `\n\n${placed[index]!.join("\n\n")}\n\n`;
    at = span.end;
  });
  out += trim(text.slice(at), false) + pageText.slice(text.length);
  if (supplements.length) out += "\n\n" + supplements.join("\n\n");
  return out.replace(/\n{3,}/g, "\n\n");
}
