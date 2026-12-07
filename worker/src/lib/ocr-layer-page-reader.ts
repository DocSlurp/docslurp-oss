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

import { isTablePage } from "./table-page-reader.js";

import type { PageLayoutFacts } from "./page-layout-facts.js";

/** The signal classify-route puts on a page whose text layer is an invisible OCR layer over a page-sized image. */
export const OCR_LAYER_SCAN_SIGNAL = "ocr-layer-scan";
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
