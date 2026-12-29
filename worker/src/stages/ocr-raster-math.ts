import { effectiveLadder } from "@docslurp/shared";
import { autoScanPageImageReaderProvider, mathPageImageReaderProvider } from "../extractors/plugins.js";
import { pageHoldsAnyTable, tokenF1 } from "../lib/table-region.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { resolveOcrMode } from "../ocr/mode.js";
import { autoScanReaderAllows, autoScanPageReaderOrgIds, mathPageReaderMode, mathPageReaderOrgIds, ocrPageReaderMode } from "../ocr/page-reader-mode.js";
import { pageReaderReadyNow } from "../ocr/page-reader-warm.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { readEncodingFactsRouting } from "../routing/flags.js";
import { isPageTranscription } from "../tools/vision-runtime.js";
import { visionPageReaderRegionAllowed } from "./vision-page-reader.js";

/** Only the explicit queued policy can use ordinary Auto scan admission, including a paid start. */
export function queuedMathReader(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DOCSLURP_OCR_RASTER_MATH === "queued";
}

/** Never select a Vision-only provider or substitute hosted transcription. */
export function rasterMathReader(state: WorkflowState, env: NodeJS.ProcessEnv = process.env) {
  if (!queuedMathReader(env) && env.DOCSLURP_OCR_RASTER_MATH !== "on") return null;
  const { pipeline, orgId, id: runId } = state.run;
  const ladder = effectiveLadder(pipeline);
  if (!orgId?.trim() || !runId || pipeline.quality !== "auto" || ladder.maxRung !== "ocr" ||
      ladder.aboveFast !== undefined || ladder.aboveOcr !== undefined || pipeline.privacyMode !== "standard" ||
      !pipeline.visionFallback || pipeline.maxCostCents || state.usageLedger.optionPageClass() !== "ocr" ||
      !isPageTranscription(pipeline) || !vmOnlyParsing(env) || resolveOcrMode(env) !== "vm" || !readEncodingFactsRouting(env)) return null;
  if (ocrPageReaderMode(env) !== "all" || mathPageReaderMode(env) === "off") return null;
  for (const scope of [autoScanPageReaderOrgIds(env), mathPageReaderOrgIds(env)]) {
    if (scope && !scope.has(orgId.toLowerCase())) return null;
  }
  const provider = mathPageImageReaderProvider();
  if (!provider || provider !== autoScanPageImageReaderProvider() || !visionPageReaderRegionAllowed(provider)) return null;
  if (queuedMathReader(env)) return autoScanReaderAllows(pipeline, orgId, env) ? provider : null;
  return pageReaderReadyNow(provider, { orgId, runId }, "[ocr] raster-math") === true ? provider : null;
}

const FORMULA_SPANS =
  /\$\$([^$]{1,4096})\$\$|\\\[([\s\S]{1,4096}?)\\\]|\\\(([^\n]{1,2048}?)\\\)|\\begin\{(equation|align|gather|multline|eqnarray)\*?\}([\s\S]{1,4096}?)\\end\{\4\*?\}|\$([^$\n]{1,512})\$/gu;

// Block HTML tags, comments, event attributes, raw $/backticks, Markdown links, double newlines, URLs,
// and active/exfil TeX macros, while allowing bare `<` and `>` inequalities (including unspaced `x<y + 1`).
const UNSAFE_HTML_TAG =
  /<\/[a-zA-Z]|<[!?]|<(?:script|iframe|object|embed|svg|math|img|style|link|meta|base|form|input|button|textarea|select|a|div|span|p|br|hr|table|tr|td|th|thead|tbody|tfoot|ul|ol|li|pre|code|h[1-6]|body|html|head|video|audio|source|details|summary|marquee|template|noscript)\b|<[a-zA-Z][\w-]*\s+[a-zA-Z-]+\s*=|<[a-zA-Z][a-zA-Z0-9-]+\s*\/?>/i;
const UNSAFE_FORMULA_BODY =
  /[$`]|\]\(|\n\s*\n|\\(?:href|url|includegraphics|html\w*|class|style|require|input|include|write|openin|openout|catcode|def|edef|gdef|xdef|let|csname|special|pdf\w*|lua\w*|directlua|usepackage|documentclass)\b|(?:https?|javascript|data|vbscript):|\/\//iu;
const MATH_BODY_SIGNAL = /[=^_<>]|\\[a-zA-Z]+/u;
const CURRENCY_ONLY = /^[\d,.\s]+(?:and|to|-|–|—)?[\d,.\s]*$/iu;

function wordBag(text: string, minLen = 1): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (token.length < minLen) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function longAlphaBag(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of text.normalize("NFKC").toLowerCase().match(/\p{L}{4,}/gu) ?? []) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function bagMetrics(a: Map<string, number>, b: Map<string, number>): { shared: number; sizeA: number; sizeB: number } {
  let shared = 0;
  let sizeA = 0;
  let sizeB = 0;
  for (const [k, v] of a) {
    sizeA += v;
    const bv = b.get(k);
    if (bv) shared += Math.min(v, bv);
  }
  for (const v of b.values()) sizeB += v;
  return { shared, sizeA, sizeB };
}

function stripLatexSyntax(text: string): string {
  return text.replace(/\\[a-zA-Z]+/g, " ").replace(/[{}$^_\\]/g, " ");
}

/**
 * Corroborate that `read` transcribed the same page as `native`, invariant to math density:
 * - Standard prose token F1 >= 0.6 passes immediately.
 * - On math-dense pages (where stripping formulas removes 40-85% of tokens), check that the remaining non-math
 *   prose has high precision against `native` (>= 0.65) and strong overlap on long alphabetic words (>= 4 chars, F1 >= 0.6).
 * - On near-pure-equation pages (< 10 long prose words), corroborate against LaTeX-stripped `read` (F1 >= 0.5).
 */
export function mathReadCorroboration(native: string, read: string, prose: string): number {
  const f1Prose = tokenF1(native, prose);
  if (f1Prose >= 0.6) return f1Prose;

  const nativePlain = native.replace(/<[^<>]*>/g, " ");
  const prosePlain = prose.replace(/<[^<>]*>/g, " ");
  const proseBag = wordBag(prosePlain);
  const nativeBag = wordBag(nativePlain);
  const { shared: proseShared, sizeA: proseSize } = bagMetrics(proseBag, nativeBag);
  const prosePrecision = proseSize > 0 ? proseShared / proseSize : 0;

  const longNative = longAlphaBag(nativePlain);
  const longProse = longAlphaBag(prosePlain);
  const longStats = bagMetrics(longNative, longProse);
  if (longStats.sizeA >= 10 && longStats.sizeB >= 8) {
    const longF1 = (2 * longStats.shared) / (longStats.sizeA + longStats.sizeB);
    if (prosePrecision >= 0.65 && longF1 >= 0.6) {
      return Math.min(1, Math.max(longF1, prosePrecision));
    }
  }

  // Near-pure-equation page: compare native text against full transcription with LaTeX commands removed.
  const fullPlain = stripLatexSyntax(read.replace(/<[^<>]*>/g, " "));
  const fullF1 = tokenF1(nativePlain, fullPlain);
  if (fullF1 >= 0.5 && (longStats.sizeB < 8 || prosePrecision >= 0.6)) {
    return fullF1;
  }
  return 0;
}

// Keep the native blocks, including their numbers and table cells. Only append explicit formulas from a
// corroborating transcription. Bound each span and reject currency pairs, links, HTML tags and page breaks.
export function recoveredFormulas(
  native: string | undefined,
  read: string,
): { text: string; agreement: number; hasTable: boolean } | null {
  if (!native || native.length > 64_000 || read.length > 64_000 || read.includes("\f")) return null;
  const found = new Set<string>();
  const prose = read.replace(FORMULA_SPANS, (span, display, bracket, paren, _env, envBody, inline) => {
    const body: string = (display ?? bracket ?? paren ?? envBody ?? inline ?? "").trim();
    if (
      found.size < 128 &&
      body.length > 0 &&
      MATH_BODY_SIGNAL.test(body) &&
      !CURRENCY_ONLY.test(body) &&
      !UNSAFE_HTML_TAG.test(body) &&
      !UNSAFE_FORMULA_BODY.test(body) &&
      !native.includes(span)
    ) {
      found.add(span);
    }
    return " ";
  });
  if (!found.size) return null;
  const agreement = mathReadCorroboration(native, read, prose);
  return agreement >= 0.5 ? { text: [...found].join("\n\n"), agreement, hasTable: pageHoldsAnyTable(read) } : null;
}
