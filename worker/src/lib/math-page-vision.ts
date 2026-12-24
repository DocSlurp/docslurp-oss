/**
 * Smartest math page reads: a born-digital page whose text layer holds equations is served as text, and a text layer
 * flattens display math: a fraction's numerator and denominator drop onto their own lines (`P = × 100%`), vector arrows
 * and hats print apart from their letter, and subscripts become plain digits (`P1V1`). Routing already reads the pages
 * whose math no text layer holds (raster strips, glyph outlines) and pages it finds flattened, but only a few a document
 * (encodingReadPageCap: 8 of 100 pages), and leaves the rest as text; a page the cap drops keeps its `encoding-math`
 * signal, so it is selected here. With DOCSLURP_SMARTEST_MATH_VISION on (off by default), Smartest reads every page with math evidence whole with the run's vision model, as it reads
 * every table page, so its equations come back as LaTeX.
 *
 * Math evidence (any one), all computed by routing already:
 * - Doppler's encodings place math in the page's text (`encoding-math:text`); a page whose math is carried as TeX or
 *   MathML source (`encoding-math:source`) keeps the text layer that copies it. `encoding-math:vision` alone (glyph
 *   outlines or raster strips with no math in the text) is not evidence here: on the measured textbooks 4 of its 63 such
 *   pages held a formula, and routing's own capped encoding reads already cover those pages;
 * - Doppler counts math characters drawn by text fonts (TEXT_MATH_CHARS_SIGNAL), which a page whose equations are set in
 *   the body font carries without any math flag;
 * - the page's own text routes it as formula-heavy.
 *
 * Measured 2026-12-24 against LaTeX transcribed from page renders: see docs/extraction/smartest-math-pages.md.
 *
 * A page read this way is a vision read like any other: admitted by the run's vision guard and the automatic-call margin
 * gate, the page keeps its text layer when the read fails, and it bills as the run's option (one page, as before).
 */
import { effectiveLadder, ladderSkipsOcr, type AdaptivePageRoutingEntry } from "@docslurp/shared";

import { OCR_LAYER_SCAN_SIGNAL } from "./ocr-layer-page-reader.js";
import { isSmartestTablePage } from "./table-page-reader.js";

/** The signal classify-route puts on a page whose text fonts draw at least TEXT_MATH_CHARS_MIN_BUCKET's math characters. */
export const TEXT_MATH_CHARS_SIGNAL = "encoding-math-text-chars";
/** encodingCounts `plainUnicodeMath` bucket 3: 4 or more math characters drawn by text fonts. */
export const TEXT_MATH_CHARS_MIN_BUCKET = 3;
/** The page read reason such a page carries in routing stats (`pagesReadByReason`) and counters. */
export const MATH_PAGE_READ_REASON = "math-page";

/**
 * DOCSLURP_SMARTEST_MATH_VISION: whether Smartest reads every page with math evidence whole with its vision model (`on`)
 * or serves the text layer as before (`off`, the default until a measured run shows no component regresses).
 * DOCSLURP_SMARTEST_MATH_VISION_MAX_PAGES: the most such pages one document adds (default 1,000, at most 20,000; 0 adds
 * none). An unknown setting reads as off, logged once; a malformed cap reads as the default.
 */
export const SMARTEST_MATH_VISION_ENV = "DOCSLURP_SMARTEST_MATH_VISION";
export const SMARTEST_MATH_VISION_MAX_PAGES_ENV = "DOCSLURP_SMARTEST_MATH_VISION_MAX_PAGES";
export const DEFAULT_SMARTEST_MATH_VISION_MAX_PAGES = 1_000;
const MAX_PAGES_CEILING = 20_000;

const warned = new Set<string>();

export function readSmartestMathVision(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SMARTEST_MATH_VISION_ENV]?.trim().toLowerCase();
  if (!value) return false;
  if (value === "off" || value === "0" || value === "false") return false;
  if (value === "on" || value === "1" || value === "true") return true;
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[math-page-vision] unknown ${SMARTEST_MATH_VISION_ENV}=${value.slice(0, 32)}; using off`);
  }
  return false;
}

export function smartestMathVisionMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[SMARTEST_MATH_VISION_MAX_PAGES_ENV]?.trim();
  if (!raw) return DEFAULT_SMARTEST_MATH_VISION_MAX_PAGES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_PAGES_CEILING) : DEFAULT_SMARTEST_MATH_VISION_MAX_PAGES;
}

/** Whether this process reads math pages at all (the setting on and a cap above 0). Callers also check Smartest. */
export function smartestMathVisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readSmartestMathVision(env) && smartestMathVisionMaxPages(env) > 0;
}

/** Whether a run reads math pages: Smartest (OCR skipped, no active ladder) with the setting on. Its own switch. */
export function smartestMathVisionAllowed(
  pipeline: Parameters<typeof effectiveLadder>[0],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return smartestMathVisionEnabled(env) && ladderSkipsOcr(pipeline) && !effectiveLadder(pipeline).active;
}

type MathPage = Pick<AdaptivePageRoutingEntry, "pageNumber" | "signals" | "ocrDecision"> &
  Partial<Pick<AdaptivePageRoutingEntry, "route" | "mixedRasterRegion" | "specializedContent">>;

/** Whether routing found math on the page (the evidence in this module's header). Pure. */
export function isMathPage(page: MathPage): boolean {
  const signals = page.signals ?? [];
  // TeX or MathML source: the text layer copies it. An OCR-layer scan is the OCR-layer reader's (its switch and cap).
  if (signals.includes("encoding-math:source") || signals.includes(OCR_LAYER_SCAN_SIGNAL)) return false;
  if (signals.includes("encoding-math:text") || signals.includes(TEXT_MATH_CHARS_SIGNAL)) return true;
  return page.route === "formula-heavy" || page.specializedContent?.some((entry) => entry.kind === "formula") === true;
}

/**
 * The math pages (isMathPage) a Smartest run adds as whole-page vision reads: pages no read was authorized for, not in
 * `exclude` (already selected), not table pages (isSmartestTablePage: the table page reader's own selection, switch and cap
 * decide those), within the
 * document's page count, in page order, at most the per-document cap. Pure.
 */
export function smartestMathPageReads(
  pages: ReadonlyArray<MathPage>,
  options: { exclude?: ReadonlySet<number>; pageCount?: number; env?: NodeJS.ProcessEnv } = {},
): number[] {
  if (!smartestMathVisionEnabled(options.env)) return [];
  const cap = smartestMathVisionMaxPages(options.env);
  const selected: number[] = [];
  for (const page of [...pages].sort((a, b) => a.pageNumber - b.pageNumber)) {
    if (selected.length >= cap) break;
    if (page.ocrDecision?.authorized === true || options.exclude?.has(page.pageNumber)) continue;
    if (options.pageCount !== undefined && page.pageNumber > options.pageCount) continue;
    if (isMathPage(page) && !isSmartestTablePage(page, options.env)) selected.push(page.pageNumber);
  }
  return selected;
}
