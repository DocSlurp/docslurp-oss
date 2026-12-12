import { measuredTextPages, pagedTextPages } from "./media-upload-estimate.js";

/**
 * Page equivalents: what a page costs to process, measured from what was actually extracted or read, never from the
 * document's metadata. A PDF page counts as the larger of 1, its extracted text by characters
 * (TEXT_PAGE_CHARS a page, white space runs as one: pagedTextEquivalents) and the area of the pixels a reader read, against
 * a standard page (readAreaEquivalents). Line breaks do not count on such a page: they are our extractors' formatting, so
 * the same page counts the same on every option. Text, HTML and Office files keep the whole text rule (TEXT_PAGE_LINES
 * lines or TEXT_PAGE_CHARS characters a page), whose line breaks are the customer's. Packing a book onto one page (tiny or
 * invisible text, text outside the visible box) counts as the pages of text it holds. This is a measurement only; prices
 * are applied elsewhere. An uploaded image is one page a frame on every option, whatever it holds (owner decision
 * 2026-12-07): billing measures neither its text nor its size.
 */

/**
 * The largest area that still counts as one page, in square points: an A4 page (210 x 297 mm, about 501,157 pt2) plus
 * 3%, rounded down to a multiple of ten (owner decision 2026-12-03). A4 is the larger of the two everyday page sizes, so
 * A4 and US Letter pages, and scans of them with a little overscan, are one page each. The Letter area used before made
 * every A4 page (3.4% larger) count as two.
 */
export const STANDARD_PAGE_AREA_PT2 = 516_190;
/** Most standard pages one real page's area may count as: rendering and OCR are pixel-bounded per page (raster caps). */
export const PAGE_AREA_EQUIVALENTS_CAP = 8;
/**
 * DPI an uploaded image's pixels are read at to give it a page area: the standard scan resolution, so a Letter page scanned
 * at 300 dpi (2550 x 3300 px) and an A4 page (2480 x 3508 px) are one page each.
 */
export const IMAGE_AREA_DPI = 300;
/** A page whose text counts as more than this many pages is reported as dense (possible hidden or stuffed text). */
export const DENSE_PAGE_EQUIVALENTS = 3;

/**
 * The dense-page allowance for paged documents (PDF pages), owner decision 2026-11-05: a page whose text counts
 * as this many pages or fewer bills as 1; above it, the page bills its full text volume (the text rule, rounded up). Dense
 * papers, contracts and statements stay one page each; stuffed pages are still caught. Area equivalents and their cap are not
 * affected, and Office, EPUB, HTML and text files keep the whole-document text rule (no allowance). The pricing provider may
 * set its own (`pageEquivalentAllowance`); this is core's default.
 */
export const DEFAULT_PAGE_EQUIVALENT_ALLOWANCE = 3;

/** Text equivalents one paged-document page bills under `allowance`: 1 up to the allowance, its full volume above it. */
export function billedPageEquivalents(textEquivalents: number, allowance: number = DEFAULT_PAGE_EQUIVALENT_ALLOWANCE): number {
  const text = Math.max(1, Math.floor(textEquivalents) || 1);
  return text > Math.max(1, Math.floor(allowance) || 1) ? text : 1;
}

/** Pages of text by the whole text rule (lines or characters, never sampled), at least 1: text, HTML and Office output. */
export function pageTextEquivalents(pageText: string): number {
  return pageText.trim() ? Math.max(1, measuredTextPages(pageText)) : 1;
}

/**
 * Pages of text on one PDF page, at least 1: its characters only, TEXT_PAGE_CHARS a page, each run of
 * white space one character (pagedTextPages). The same text bills the same whether an extractor wrote it as Markdown
 * paragraphs, OCR lines or a padded table.
 */
export function pagedTextEquivalents(pageText: string): number {
  return pagedTextPages(pageText);
}

/**
 * The default long-edge cap a page is read at, in pixels (the OCR read's, worker ocr/engine.ts): a page's billed area is
 * the pixels read after this cap. 2,000 px at IMAGE_AREA_DPI is under one standard page, so with the default every read
 * page's area is 1; only an operator-raised cap (up to 4,000 px) lets a giant page count as 2.
 */
export const PAGE_READ_LONG_EDGE_PX = 2_000;

/**
 * Area equivalents of a page a reader rendered from a PDF, from the rendered pixels at the read cap
 * (imageAreaEquivalents). A page no reader renders bills no area; the page box alone never
 * bills area, since the work a page costs is the pixels read, not the size the file declares.
 */
export function renderedAreaEquivalents(widthPx: number, heightPx: number, readLongEdge: number = PAGE_READ_LONG_EDGE_PX): number {
  return imageAreaEquivalents(widthPx, heightPx, readLongEdge);
}

/**
 * renderedAreaEquivalents for a page of `widthPt` x `heightPt` points rendered at IMAGE_AREA_DPI: the area a quote expects
 * when the page is read (the estimator's measure). With the default read cap this is 1 for every page size.
 */
export function readAreaEquivalentsPt(widthPt: number, heightPt: number, readLongEdge: number = PAGE_READ_LONG_EDGE_PX): number {
  return renderedAreaEquivalents(widthPt * IMAGE_AREA_DPI / 72, heightPt * IMAGE_AREA_DPI / 72, readLongEdge);
}

/** Standard pages one rendered page's area counts as: its pixels at `dpi` back to points, against the standard page, 1..cap. */
export function pageAreaEquivalents(widthPx: number, heightPx: number, dpi: number): number {
  if (![widthPx, heightPx, dpi].every((value) => Number.isFinite(value) && value > 0)) return 1;
  const areaPt2 = (widthPx * 72 / dpi) * (heightPx * 72 / dpi);
  return Math.min(PAGE_AREA_EQUIVALENTS_CAP, Math.max(1, Math.ceil(areaPt2 / STANDARD_PAGE_AREA_PT2 - 1e-9)));
}

/** Standard pages a page of `widthPt` x `heightPt` points covers, 1..cap: its size, not what billing measures (readAreaEquivalentsPt). */
export function pageAreaEquivalentsPt(widthPt: number, heightPt: number): number {
  return pageAreaEquivalents(widthPt, heightPt, 72);
}

/**
 * Area equivalents of a rendered page image (a PDF page as a reader renders it; uploaded images bill one page a frame
 * and are not measured): its pixels as the OCR read takes them (scaled down so the long edge is at
 * most `readLongEdge`, the OCR boundary's cap, when given), against the standard page at IMAGE_AREA_DPI, capped per frame. An
 * ordinary upload (a scan, a phone photo) is one page; only a read cap above the default lets one frame count as more.
 */
export function imageAreaEquivalents(widthPx: number, heightPx: number, readLongEdge?: number): number {
  const longEdge = Math.max(widthPx, heightPx);
  const scale = readLongEdge && readLongEdge > 0 && longEdge > readLongEdge ? readLongEdge / longEdge : 1;
  return pageAreaEquivalents(widthPx * scale, heightPx * scale, IMAGE_AREA_DPI);
}

/** One page's equivalents: the larger of its text and its area, at least 1. */
export function pageEquivalents(text: number, area = 1): number {
  return Math.max(1, Math.floor(text) || 1, Math.floor(area) || 1);
}

/** What one paged-document page bills: the larger of its billed text (under the allowance) and its full area, at least 1. */
export function billedPagePageEquivalents(text: number, area = 1, allowance: number = DEFAULT_PAGE_EQUIVALENT_ALLOWANCE): number {
  return Math.max(billedPageEquivalents(text, allowance), Math.floor(area) || 1, 1);
}
