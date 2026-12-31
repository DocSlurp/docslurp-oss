/**
 * Render resolution for pages whose text a page reader cannot resolve at the default 150 dpi.
 *
 * A page is rendered larger only when something measured before the read says its text is small:
 *
 * - **Dense text layer.** The page's text layer (visible or hidden, as the page facts count it) holds so many characters
 *   for its area that its lines render under `LEGIBLE_LINE_TRIGGER_PX` tall. The render is raised until they reach
 *   `LEGIBLE_LINE_TARGET_PX`.
 * - **Small-format scan.** The page has no usable text layer, its default render is under
 *   `SMALL_SCAN_DEFAULT_EDGE_PX` and its scan holds more pixels than that render. It is rendered at the scan's own pixels.
 *
 * Every target stays within `LEGIBLE_RENDER_MAX_LONG_EDGE_PX`, the reader's own edge cap and, for a scan, the scan's
 * native pixels: a low-resolution scan is never upsampled. A change under ten percent is not worth a second cache key and
 * is dropped. Ordinary pages (body text of 9 pt and up on Letter or A4) keep today's render, byte for byte.
 *
 * The inputs come from the parser VM's page facts, which describe customer bytes: every number is treated as hostile. A
 * crafted file can at most ask for the capped render on `legibleRenderMaxPages` of its pages. Page counts and prices never
 * depend on the render size.
 */
import { dopplerPageFactsLowConfidence, type DopplerPageFactsDocument } from "./doppler-page-facts.js";
import { boundedRasterEdge } from "./raster-bounds.js";

/** Line height, in rendered pixels, under which a page's dominant text is rendered larger. */
export const LEGIBLE_LINE_TRIGGER_PX = 20;
/** Line height, in rendered pixels, the larger render aims for. */
export const LEGIBLE_LINE_TARGET_PX = 24;
/** Longest edge a legibility target may ask for, whatever the evidence says. */
export const LEGIBLE_RENDER_MAX_LONG_EDGE_PX = 2_048;
/** Fewest text-layer characters that make a density estimate: a sparse page says nothing about its text size. */
export const LEGIBLE_MIN_TEXT_CHARS = 1_500;
/** A scan with no text evidence is raised only when its default render is under this edge (a page under 9.4 inches). */
export const SMALL_SCAN_DEFAULT_EDGE_PX = 1_400;
/** A scan image is the page's scan when it covers at least this share of the page. */
const SCAN_COVERAGE = 0.5;
const DEFAULT_DPI = 150;
/**
 * Line height in points from the page area per character: a page filled with text draws lines about 1.1 times the square
 * root of that area. Margins and figures only make real lines taller than the estimate, so the estimate errs towards
 * asking for the larger render on a page that is dense where it has text.
 */
const LINE_HEIGHT_PER_ROOT_AREA = 1.1;
const MIN_CHANGE = 1.1;

export const LEGIBLE_RENDER_ENV = "DOCSLURP_LEGIBLE_RENDER";
export const LEGIBLE_RENDER_MAX_PAGES_ENV = "DOCSLURP_LEGIBLE_RENDER_MAX_PAGES";
export const LEGIBLE_RENDER_DEFAULT_MAX_PAGES = 2_000;

export const LEGIBLE_RENDER_MAX_PAGES_LIMIT = 100_000;

/** A legible-render setting holds a value this module does not accept. Raised at worker startup, and by every read. */
export class LegibleRenderConfigurationError extends Error {
  constructor(readonly variable: string, value: string, accepted: string) {
    super(`${variable}=${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value)} is not valid; set ${accepted}, or leave it unset`);
    this.name = "LegibleRenderConfigurationError";
  }
}

/**
 * `DOCSLURP_LEGIBLE_RENDER`: `on` or `off`; unset or empty is on. Any other value (`false`, `0`, `no`) throws: a
 * misspelt off switch never leaves the policy on.
 */
export function legibleRenderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[LEGIBLE_RENDER_ENV]?.trim() ?? "";
  if (raw === "" || raw === "on") return true;
  if (raw === "off") return false;
  throw new LegibleRenderConfigurationError(LEGIBLE_RENDER_ENV, raw, "on or off");
}

/**
 * `DOCSLURP_LEGIBLE_RENDER_MAX_PAGES`: most pages of one document rendered larger, a plain whole number from 0 to
 * 100,000; unset or empty is 2,000. Any other value (`-1`, `1e3`, `200000`, `2,000`) throws: a mistyped cap never
 * becomes the default.
 */
export function legibleRenderMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[LEGIBLE_RENDER_MAX_PAGES_ENV]?.trim() ?? "";
  if (raw === "") return LEGIBLE_RENDER_DEFAULT_MAX_PAGES;
  const parsed = /^(?:0|[1-9]\d{0,5})$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(parsed <= LEGIBLE_RENDER_MAX_PAGES_LIMIT)) {
    throw new LegibleRenderConfigurationError(LEGIBLE_RENDER_MAX_PAGES_ENV, raw, `a whole number from 0 to ${LEGIBLE_RENDER_MAX_PAGES_LIMIT}`);
  }
  return parsed;
}

/**
 * Startup check: both settings parse. Throws `LegibleRenderConfigurationError` (the worker does not start) so a bad value
 * is refused before any document is read, not on the first page that would be rendered larger.
 */
export function assertLegibleRenderConfiguration(env: NodeJS.ProcessEnv = process.env): { enabled: boolean; maxPages: number } {
  return { enabled: legibleRenderEnabled(env), maxPages: legibleRenderMaxPages(env) };
}

export interface LegibleRenderEvidence {
  widthPt: number;
  heightPt: number;
  /** Characters of the page's text layer, without whitespace. Absent: no text layer was measured. */
  textChars?: number;
  /** Longest side, in pixels, of the scan image that covers the page. Absent: the page is not a scan. */
  nativeScanLongEdgePx?: number;
}

export interface LegibleRenderLimits {
  /** The reader's own longest edge, when it has one: the default render and any target stay within it. */
  maxLongEdgePx?: number;
}

const positive = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value > 0;

/**
 * The long edge, in pixels, to render this page at so its text is legible, or undefined to keep the default render.
 * Pure arithmetic on the evidence: nothing is decoded or measured here.
 */
export function legibleLongEdge(evidence: LegibleRenderEvidence, limits: LegibleRenderLimits = {}): number | undefined {
  const { widthPt, heightPt, textChars, nativeScanLongEdgePx } = evidence;
  if (!positive(widthPt) || !positive(heightPt)) return undefined;
  if (textChars !== undefined && !positive(textChars)) return undefined;
  if (nativeScanLongEdgePx !== undefined && !positive(nativeScanLongEdgePx)) return undefined;
  const readerEdge = limits.maxLongEdgePx;
  if (readerEdge !== undefined && !(Number.isInteger(readerEdge) && readerEdge >= 1)) return undefined;

  const longPt = Math.max(widthPt, heightPt);
  // What today's render gives: 150 dpi inside the renderer's pixel bounds and the reader's edge.
  const defaultEdge = Math.min(boundedRasterEdge(widthPt, heightPt, DEFAULT_DPI), readerEdge ?? Number.POSITIVE_INFINITY);
  let cap = Math.min(LEGIBLE_RENDER_MAX_LONG_EDGE_PX, readerEdge ?? Number.POSITIVE_INFINITY);
  if (nativeScanLongEdgePx !== undefined) cap = Math.min(cap, Math.floor(nativeScanLongEdgePx));

  let wanted: number | undefined;
  if (textChars !== undefined && textChars >= LEGIBLE_MIN_TEXT_CHARS) {
    const lineHeightPt = LINE_HEIGHT_PER_ROOT_AREA * Math.sqrt((widthPt * heightPt) / textChars);
    if (lineHeightPt * (defaultEdge / longPt) < LEGIBLE_LINE_TRIGGER_PX) wanted = (LEGIBLE_LINE_TARGET_PX / lineHeightPt) * longPt;
  } else if (nativeScanLongEdgePx !== undefined && defaultEdge < SMALL_SCAN_DEFAULT_EDGE_PX) {
    wanted = nativeScanLongEdgePx;
  }
  if (wanted === undefined) return undefined;
  const edge = Math.floor(Math.min(wanted, cap));
  return edge >= defaultEdge * MIN_CHANGE ? edge : undefined;
}

/**
 * The legibility targets of a whole document, by page number, in page order, for at most `legibleRenderMaxPages` pages.
 * Computed over the whole document so every caller, whatever pages it renders, agrees on which pages the cap covers.
 */
export function legibleRenderPlan(
  facts: DopplerPageFactsDocument | undefined,
  limits: LegibleRenderLimits = {},
  env: NodeJS.ProcessEnv = process.env,
): Map<number, number> {
  const plan = new Map<number, number>();
  const maxPages = legibleRenderMaxPages(env);
  if (!facts || !legibleRenderEnabled(env) || maxPages === 0) return plan;
  for (const pageNumber of [...facts.pages.keys()].sort((a, b) => a - b)) {
    if (plan.size >= maxPages) break;
    const page = facts.pages.get(pageNumber)!;
    const geometry = page.geometry;
    if (page.failed || !geometry || dopplerPageFactsLowConfidence(page)) continue;
    let nativeScanLongEdgePx: number | undefined;
    for (const item of page.images?.items ?? []) {
      if (!(item.coverage >= SCAN_COVERAGE) || !Array.isArray(item.px)) continue;
      const long = Math.max(item.px[0], item.px[1]);
      if (positive(long)) nativeScanLongEdgePx = Math.max(nativeScanLongEdgePx ?? 0, long);
    }
    const chars = page.text?.charCount;
    const edge = legibleLongEdge({
      widthPt: geometry.widthPt,
      heightPt: geometry.heightPt,
      ...(positive(chars) ? { textChars: chars } : {}),
      ...(nativeScanLongEdgePx !== undefined ? { nativeScanLongEdgePx } : {}),
    }, limits);
    if (edge !== undefined) plan.set(pageNumber, edge);
  }
  return plan;
}

/** `legibleRenderPlan` for the pages one call renders, or undefined when none of them has a target. */
export function legibleRenderTargets(
  facts: DopplerPageFactsDocument | undefined,
  pages: readonly number[],
  limits: LegibleRenderLimits = {},
  env: NodeJS.ProcessEnv = process.env,
): Map<number, number> | undefined {
  return selectLegibleTargets(legibleRenderPlan(facts, limits, env), pages);
}

/** The entries of a document's plan for `pages`, or undefined when there are none. */
export function selectLegibleTargets(plan: ReadonlyMap<number, number>, pages: readonly number[]): Map<number, number> | undefined {
  if (plan.size === 0) return undefined;
  const targets = new Map<number, number>();
  for (const pageNumber of pages) {
    const edge = plan.get(pageNumber);
    if (edge !== undefined) targets.set(pageNumber, edge);
  }
  return targets.size ? targets : undefined;
}
