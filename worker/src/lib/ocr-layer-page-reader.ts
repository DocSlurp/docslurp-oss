/**
 * OCR-layer scan page reads: a scanned page that carries an invisible OCR text layer (text drawn in render mode 3 over a
 * page-sized image, as copiers, archives and digitization projects write it) is routed as a text page, because its layer
 * holds real words: the stale OCR is served and no read is made. Smartest reads such a page whole with the run's vision
 * model, as it reads a scan without a layer. Every other option keeps the layer.
 *
 * Measured 2026-12-06 (olmOCR-Bench, official rules): 2026-12-06 production Smartest passed 51.9% of the old-scans math
 * tests, mostly on pages like this (the layer: "x- + V 2 = 2 ax", "a unifprm wire"); the run's own vision read of the same
 * pages passed 84.3%. Pure scans were already read and score the same either way.
 *
 * A page read this way is a vision read like any other: admitted by the run's vision guard and the automatic-call margin
 * gate, the page keeps its text layer when the read fails, and it bills as the run's option (one page read, as before).
 */
import { effectiveLadder, ladderSkipsOcr, type AdaptivePageRoutingEntry } from "@docslurp/shared";

import { autoScanPageReaderTableMode } from "../ocr/page-reader-mode.js";
import { ocrTextHasTableRun, pageHoldsAnyTable } from "./table-region.js";
import { isTablePage } from "./table-page-reader.js";

import type { PageEncodingRoute } from "./doppler-encoding-facts.js";
import type { PageLayoutFacts } from "./page-layout-facts.js";

/** The signal classify-route puts on a page whose text layer is an invisible OCR layer over a page-sized image. */
export const OCR_LAYER_SCAN_SIGNAL = "ocr-layer-scan";
/** Evidence signal for an invisible OCR-layer scan page exhibiting math, table, or OCR-corruption patterns eligible for Auto GPU rescan. */
export const AUTO_OCR_LAYER_RESCAN_SIGNAL = "ocr-layer-scan:rescan";
/** The page read reason such a page carries in routing stats (`pagesReadByReason`) and counters. */
export const OCR_LAYER_PAGE_READ_REASON = "ocr-layer-page";

/** An image covering at least this share of the page is the page's scan (the trust rule's inset ceiling). */
export const OCR_LAYER_SCAN_MIN_COVERAGE = 0.85;

/**
 * Whether a page's layout facts show an OCR layer over a scan: every word of the text layer is invisible and one image
 * covers the page, by the placement list where the facts have one, else by the page-level largest-image share (the
 * routing facts production asks Doppler for list no placements). Unknown facts are never one.
 */
export function isOcrLayerScan(layout: Pick<PageLayoutFacts, "textLayer" | "images" | "invisibleWords" | "largestImageCoverage"> | null | undefined): boolean {
  if (!layout || layout.textLayer !== "invisible") return false;
  if (layout.invisibleWords !== undefined && layout.invisibleWords !== null && layout.invisibleWords <= 0) return false;
  if (layout.images?.some((image) => (image.coverage ?? 0) >= OCR_LAYER_SCAN_MIN_COVERAGE)) return true;
  return (layout.largestImageCoverage ?? 0) >= OCR_LAYER_SCAN_MIN_COVERAGE;
}

/**
 * DOCSLURP_SMARTEST_OCR_LAYER_VISION: whether Smartest reads every OCR-layer scan page whole with its vision model (`on`,
 * the default) or serves the layer (`off`). DOCSLURP_SMARTEST_OCR_LAYER_VISION_MAX_PAGES: the most such pages one document
 * adds (default 1,000; 0 adds none). An unknown setting reads as off and a malformed cap as the default, logged once.
 */
export const SMARTEST_OCR_LAYER_VISION_ENV = "DOCSLURP_SMARTEST_OCR_LAYER_VISION";
export const SMARTEST_OCR_LAYER_VISION_MAX_PAGES_ENV = "DOCSLURP_SMARTEST_OCR_LAYER_VISION_MAX_PAGES";
export const DEFAULT_SMARTEST_OCR_LAYER_VISION_MAX_PAGES = 1_000;
const MAX_PAGES_CEILING = 20_000;

const warned = new Set<string>();

export function readSmartestOcrLayerVision(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SMARTEST_OCR_LAYER_VISION_ENV]?.trim().toLowerCase();
  if (!value) return true;
  if (value === "off" || value === "0" || value === "false") return false;
  if (value === "on" || value === "1" || value === "true") return true;
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[ocr-layer-page-reader] unknown ${SMARTEST_OCR_LAYER_VISION_ENV}=${value.slice(0, 32)}; using off`);
  }
  return false;
}

export function smartestOcrLayerVisionMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[SMARTEST_OCR_LAYER_VISION_MAX_PAGES_ENV]?.trim();
  if (!raw) return DEFAULT_SMARTEST_OCR_LAYER_VISION_MAX_PAGES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_PAGES_CEILING) : DEFAULT_SMARTEST_OCR_LAYER_VISION_MAX_PAGES;
}

/** Whether this process reads OCR-layer scan pages at all (the setting on and a cap above 0). Callers also check Smartest. */
export function smartestOcrLayerVisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readSmartestOcrLayerVision(env) && smartestOcrLayerVisionMaxPages(env) > 0;
}

/** Whether a run reads OCR-layer scan pages: Smartest (OCR skipped, no active ladder) with the setting on. Its own switch. */
export function smartestOcrLayerVisionAllowed(
  pipeline: Parameters<typeof effectiveLadder>[0],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return smartestOcrLayerVisionEnabled(env) && ladderSkipsOcr(pipeline) && !effectiveLadder(pipeline).active;
}

/**
 * The OCR-layer scan pages (OCR_LAYER_SCAN_SIGNAL) a Smartest run adds as whole-page vision reads: pages no read was
 * authorized for, not in `exclude` (already selected), not table pages (the table page reader's own selection and cap
 * decide those), within the document's page count, in page order, at most the per-document cap. Pure.
 */
export function smartestOcrLayerPageReads(
  pages: ReadonlyArray<Pick<AdaptivePageRoutingEntry, "pageNumber" | "signals" | "ocrDecision"> & Partial<Pick<AdaptivePageRoutingEntry, "route" | "mixedRasterRegion">>>,
  options: { exclude?: ReadonlySet<number>; pageCount?: number; env?: NodeJS.ProcessEnv } = {},
): number[] {
  if (!smartestOcrLayerVisionEnabled(options.env)) return [];
  const cap = smartestOcrLayerVisionMaxPages(options.env);
  const selected: number[] = [];
  for (const page of [...pages].sort((a, b) => a.pageNumber - b.pageNumber)) {
    if (selected.length >= cap) break;
    if (page.ocrDecision?.authorized === true || options.exclude?.has(page.pageNumber)) continue;
    if (options.pageCount !== undefined && page.pageNumber > options.pageCount) continue;
    if ((page.signals ?? []).includes(OCR_LAYER_SCAN_SIGNAL) && !isTablePage(page, options.env)) selected.push(page.pageNumber);
  }
  return selected;
}

/**
 * DOCSLURP_AUTO_OCR_LAYER_SCAN_READER: whether Auto re-reads invisible OCR-layer scan pages via the GPU scan reader:
 * - `targeted` (default): only pages with math, table, or OCR-noise evidence in their invisible OCR layer;
 * - `all`: every invisible OCR-layer scan page;
 * - `off`: disabled (serve the invisible OCR layer as before).
 */
export type AutoOcrLayerScanReaderSetting = "off" | "targeted" | "all";
export const AUTO_OCR_LAYER_SCAN_READER_ENV = "DOCSLURP_AUTO_OCR_LAYER_SCAN_READER";

export function readAutoOcrLayerScanReader(env: NodeJS.ProcessEnv = process.env): AutoOcrLayerScanReaderSetting {
  const value = env[AUTO_OCR_LAYER_SCAN_READER_ENV]?.trim().toLowerCase();
  if (!value || value === "targeted") return "targeted";
  if (value === "off" || value === "0" || value === "false") return "off";
  if (value === "all" || value === "on" || value === "1" || value === "true") return "all";
  if (!warned.has(`auto:${value}`)) {
    warned.add(`auto:${value}`);
    console.warn(`[ocr-layer-page-reader] unknown ${AUTO_OCR_LAYER_SCAN_READER_ENV}=${value.slice(0, 32)}; using off`);
  }
  return "off";
}

export function autoOcrLayerScanReaderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readAutoOcrLayerScanReader(env) !== "off";
}

const MAX_OCR_LAYER_SCAN_CHARS = 65_536;
// Algebraic equation: requires an actual mathematical operator, script, non-ASCII relation, or parenthesized/multi-term
// expression on one side (so plain key-value assignments like "a = 10 and b = 20" never trigger).
const OCR_LAYER_ALGEBRA_EQ = /(?:^|[\s(,;])(?:[a-zA-Z](?:[\^_]\w+|\d)?|\d+(?:\.\d+)?|[)\]}])[ \t]*(?:(?:[+−\-–—*/^_][ \t]*[a-zA-Z0-9(\[{][^=\n]{0,24}[=≠≤≥≈±])|(?:[≠≤≥≈±][ \t]*[-+−–—]?[a-zA-Z0-9(\[{])|(?:=[ \t]*[-+−–—]?[a-zA-Z0-9(\[{][^\n]{0,24}[+−\-–—*/^_][ \t]*[a-zA-Z0-9(\[{]))/g;
const PROSE_WORD_IN_EQ = /\b(?!(?:sin|cos|tan|cot|sec|csc|log|ln|lim|exp|mod|max|min|det|dim)\b)[a-zA-Z]{3,}\b|\b\d{4}-\d{2}-\d{1,2}\b|\b\d+[ \t]*[–—][ \t]*\d+[ \t]*=|=[ \t]*\d+[ \t]*[–—][ \t]*\d+\b/i;
const OCR_LAYER_MATH_NOTATION = /\b(?:sin|cos|tan|cot|sec|csc|log|ln|lim)\s*\(|\b(?:integral|derivative|polynomial|determinant|quadratic|differential|trigonometric|logarithm)\b|[∑∫√∂∇∏±×÷∞≤≥≠≈∈⊂α-ωΑ-Ω]/iu;
const OCR_LAYER_ALGEBRA_VAR = /\b(?:[fFgGpP]\([a-zA-Z]\)|[a-zA-Z][ \t]*[+−–—][ \t]*[a-zA-Z])\b/g;
const OCR_LAYER_EXERCISE_LINE = /(?:^|\n)[ \t]*(?:§[ \t]*\d+|Ex\.[ \t]*\d+|\d+\.[ \t]+[a-zA-Z0-9(\[+−=]{1,40})/g;
const OCR_LAYER_CORRUPT_TOKEN = /[a-zA-Z][?!~£%*^`][a-zA-Z0-9]|[a-zA-Z]\(\)[a-zA-Z]/g;

/** Strip URLs and email tokens in strictly linear O(N) time without overlapping regexes. */
function stripUrlsAndEmails(text: string): string {
  if (!text.includes("://") && !text.includes("@")) return text;
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch <= 32) {
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) <= 32) j += 1;
      out.push(text.slice(i, j));
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < text.length && text.charCodeAt(j) > 32) j += 1;
    const token = text.slice(i, j);
    const lower = token.toLowerCase();
    const isUrl = lower.includes("http://") || lower.includes("https://");
    const at = token.indexOf("@");
    const isEmail = at > 0 && at < token.length - 2 && token.indexOf(".", at + 1) > at + 1;
    out.push(isUrl || isEmail ? " " : token);
    i = j;
  }
  return out.join("");
}

function countAtLeast(text: string, pattern: RegExp, target: number, rejectMatch?: (match: string) => boolean): boolean {
  pattern.lastIndex = 0;
  let hits = 0;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    if (rejectMatch && rejectMatch(m[0])) continue;
    hits += 1;
    if (hits >= target) return true;
  }
  return false;
}

/**
 * Whether an invisible OCR-layer scan page carries math, table, or OCR-corruption evidence justifying a targeted
 * whole-page GPU rescan in Auto (while leaving clean searchable prose PDFs on their fast text layer).
 */
export function autoOcrLayerRescanCandidate(
  entry: Pick<AdaptivePageRoutingEntry, "route" | "signals" | "specializedContent">,
  text: string,
  facts: PageEncodingRoute | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const mode = readAutoOcrLayerScanReader(env);
  if (mode === "off") return false;
  if (mode === "all") return true;
  const bounded = text.length > MAX_OCR_LAYER_SCAN_CHARS ? text.slice(0, MAX_OCR_LAYER_SCAN_CHARS) : text;
  // Linearly strip URLs and email addresses so query parameters (`?a=1&b=2`) and `@` never trigger math/corruption checks.
  const clean = stripUrlsAndEmails(bounded);
  // 1. Math evidence (from Doppler encodings, page route/content, or algebraic equations in stale OCR).
  if (entry.route === "formula-heavy" || entry.specializedContent?.some((item) => item.kind === "formula")) return true;
  if (facts && (facts.math !== "none" || facts.plainUnicodeMath >= 2 || facts.mathFlags.length > 0)) return true;
  const rejectProseEq = (matched: string) => PROSE_WORD_IN_EQ.test(matched);
  if (countAtLeast(clean, OCR_LAYER_ALGEBRA_EQ, 2, rejectProseEq)) return true;
  if (countAtLeast(clean, OCR_LAYER_ALGEBRA_EQ, 1, rejectProseEq) && OCR_LAYER_MATH_NOTATION.test(clean)) return true;
  if (countAtLeast(clean, OCR_LAYER_ALGEBRA_VAR, 3) && countAtLeast(clean, OCR_LAYER_EXERCISE_LINE, 2)) return true;
  // 2. Table evidence: only when Auto scan page reader keeps tables (`reader`), otherwise leave to table-region.
  if (autoScanPageReaderTableMode(env) === "reader") {
    if (entry.route === "table-heavy" || pageHoldsAnyTable(clean) || ocrTextHasTableRun(clean)) return true;
    if (facts && (facts.table !== "none" || facts.rasterTableCandidate)) return true;
  }
  // 3. Elevated stale-OCR glyph noise.
  if (countAtLeast(clean, OCR_LAYER_CORRUPT_TOKEN, 4)) return true;
  return false;
}
