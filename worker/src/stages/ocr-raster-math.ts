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

// Block HTML tags (including HTML5 slash-separated attributes and custom elements), comments, raw $/backticks,
// Markdown links, double newlines, URLs, and active/macro/IO TeX primitives, while preserving bare `<` and `>`
// inequalities such as `0<p<1` and `x<a + 1`.
const UNSAFE_HTML_TAG =
  /<\/[a-zA-Z]|<[!?]|<[a-zA-Z][a-zA-Z0-9:-]*(?:[\s/][^>]*>|\s*\/?>)|<(?:script|iframe|object|embed|svg|math|style|textarea|title|xmp|noscript|template)\b/i;
const UNSAFE_FORMULA_BODY =
  /[$`]|\]\(|\n\s*\n|\\(?:href|url|includegraphics|html\w*|class|style|cssId|require|RequirePackage|input|include\w*|write|read|openin|openout|closein|closeout|catcode|def|edef|gdef|xdef|let|futurelet|newcommand|renewcommand|providecommand|Declare\w*|csname|expandafter|immediate|aftergroup|afterassignment|loop|repeat|toks|scantokens|special|pdf\w*|lua\w*|directlua|usepackage|documentclass|verbatim|verb|lstinline|mintinline|unicode|char|toggle|bbox)\b|(?:https?|javascript|data|vbscript):|\/\//iu;
const MATH_BODY_SIGNAL = /[=^_<>]|\\[a-zA-Z]+/u;
const CURRENCY_ONLY = /^[\d,.\s]+(?:and|to|-|–|—)?[\d,.\s]*$/iu;
const ALLOWED_ENVS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*", "eqnarray", "eqnarray*"]);

/**
 * Extract bounded math spans in strictly linear O(N) time (no backtracking on unclosed delimiters,
 * exact starred environment matching, and currency-safe inline `$...$` bounds).
 */
function extractFormulaSpans(read: string): { spans: Array<{ span: string; body: string }>; prose: string } {
  const spans: Array<{ span: string; body: string }> = [];
  const proseParts: string[] = [];
  let i = 0;
  let lastPush = 0;
  const len = read.length;
  // Once a delimiter has no closing match anywhere ahead, skip scanning for it again (strictly O(N)).
  let noMoreDoubleDollar = false;
  let noMoreSingleDollar = false;
  let noMoreBracket = false;
  let noMoreParen = false;
  const noMoreEnv = new Set<string>();
  while (i < len) {
    const ch = read.charCodeAt(i);
    // Display `$$...$$` or currency-safe inline `$...$`
    if (ch === 0x24) {
      if (i + 1 < len && read.charCodeAt(i + 1) === 0x24) {
        if (!noMoreDoubleDollar) {
          const close = read.indexOf("$$", i + 2);
          if (close === -1) {
            noMoreDoubleDollar = true;
          } else if (close - (i + 2) >= 1 && close - (i + 2) <= 4096) {
            proseParts.push(read.slice(lastPush, i), " ");
            spans.push({ span: read.slice(i, close + 2), body: read.slice(i + 2, close) });
            i = close + 2;
            lastPush = i;
            continue;
          }
        }
        i += 2;
        continue;
      }
      const prev = i > 0 ? read.charCodeAt(i - 1) : 0;
      const next = i + 1 < len ? read.charCodeAt(i + 1) : 0;
      const prevOk = prev !== 0x5c && !(prev >= 0x30 && prev <= 0x39);
      const nextOk = next !== 0 && next !== 0x20 && next !== 0x09 && next !== 0x0a && next !== 0x24;
      if (!noMoreSingleDollar && prevOk && nextOk) {
        const close = read.indexOf("$", i + 1);
        if (close === -1) {
          noMoreSingleDollar = true;
        } else {
          const nl = read.indexOf("\n", i + 1);
          const limit = Math.min(len, nl === -1 ? len : nl, i + 1 + 512);
          if (close < limit) {
            const beforeClose = read.charCodeAt(close - 1);
            const afterClose = close + 1 < len ? read.charCodeAt(close + 1) : 0;
            const body = read.slice(i + 1, close);
            // Allow leading digits for genuine inequalities/expressions like `$0<p<1$` while rejecting currency spans
            // such as `$50 = $100` (closing `$` followed by digit) or `$50 and more text $` (digit-led prose).
            const digitLedCurrency = next >= 0x30 && next <= 0x39 && /\s/.test(body) && !/[\\^_<>]/.test(body);
            const closeOk = beforeClose !== 0x20 && beforeClose !== 0x09 && beforeClose !== 0x5c
              && !(afterClose >= 0x30 && afterClose <= 0x39) && !digitLedCurrency;
            if (closeOk) {
              proseParts.push(read.slice(lastPush, i), " ");
              spans.push({ span: read.slice(i, close + 1), body });
              i = close + 1;
              lastPush = i;
              continue;
            }
          }
        }
      }
      i += 1;
      continue;
    }
    // Backslash forms: `\[...\]`, `\(...\)`, `\begin{env[*]}...\end{env[*]}`
    if (ch === 0x5c && i + 1 < len) {
      const next = read.charCodeAt(i + 1);
      if (next === 0x5b) {
        if (!noMoreBracket) {
          const close = read.indexOf("\\]", i + 2);
          if (close === -1) {
            noMoreBracket = true;
          } else if (close - (i + 2) >= 1 && close - (i + 2) <= 4096) {
            proseParts.push(read.slice(lastPush, i), " ");
            spans.push({ span: read.slice(i, close + 2), body: read.slice(i + 2, close) });
            i = close + 2;
            lastPush = i;
            continue;
          }
        }
        i += 2;
        continue;
      }
      if (next === 0x28) {
        if (!noMoreParen) {
          const close = read.indexOf("\\)", i + 2);
          if (close === -1) {
            noMoreParen = true;
          } else {
            const nl = read.indexOf("\n", i + 2);
            if ((nl === -1 || close < nl) && close - (i + 2) >= 1 && close - (i + 2) <= 2048) {
              proseParts.push(read.slice(lastPush, i), " ");
              spans.push({ span: read.slice(i, close + 2), body: read.slice(i + 2, close) });
              i = close + 2;
              lastPush = i;
              continue;
            }
          }
        }
        i += 2;
        continue;
      }
      if (read.startsWith("\\begin{", i)) {
        const nameEnd = read.indexOf("}", i + 7);
        if (nameEnd !== -1 && nameEnd - (i + 7) <= 16) {
          const envName = read.slice(i + 7, nameEnd);
          if (ALLOWED_ENVS.has(envName) && !noMoreEnv.has(envName)) {
            const closeMarker = `\\end{${envName}}`;
            const close = read.indexOf(closeMarker, nameEnd + 1);
            if (close === -1) {
              noMoreEnv.add(envName);
            } else if (close - (nameEnd + 1) >= 1 && close - (nameEnd + 1) <= 4096) {
              proseParts.push(read.slice(lastPush, i), " ");
              spans.push({ span: read.slice(i, close + closeMarker.length), body: read.slice(nameEnd + 1, close) });
              i = close + closeMarker.length;
              lastPush = i;
              continue;
            }
          }
        }
      }
    }
    i += 1;
  }
  proseParts.push(read.slice(lastPush));
  return { spans, prose: proseParts.join("") };
}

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
  const { spans, prose } = extractFormulaSpans(read);
  for (const { span, body: rawBody } of spans) {
    const body = rawBody.trim();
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
  }
  if (!found.size) return null;
  const agreement = mathReadCorroboration(native, read, prose);
  return agreement >= 0.5 ? { text: [...found].join("\n\n"), agreement, hasTable: pageHoldsAnyTable(read) } : null;
}
