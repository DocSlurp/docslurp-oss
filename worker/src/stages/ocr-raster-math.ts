import { effectiveLadder } from "@docslurp/shared";
import { autoScanPageImageReaderProvider, mathPageImageReaderProvider } from "../extractors/plugins.js";
import { pageHoldsAnyTable, tokenF1 } from "../lib/table-region.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { resolveOcrMode } from "../ocr/mode.js";
import { autoReaderServesCostCappedRuns, autoScanReaderAllows, runCarriesCostCap, autoScanPageReaderOrgIds, mathPageReaderMode, mathPageReaderOrgIds, ocrPageReaderMode } from "../ocr/page-reader-mode.js";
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
      !pipeline.visionFallback || (runCarriesCostCap(pipeline) && !autoReaderServesCostCappedRuns(env)) || state.usageLedger.optionPageClass() !== "ocr" ||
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

// Block HTML tags (closing tags, comments/PIs, dangerous raw/active HTML tags, dangerous attribute assignments,
// quoted attributes, and closed HTML tags), raw $/backticks, Markdown links, double newlines, URLs, and
// active/macro/IO TeX control words, while preserving bare math inequalities (`0<p<1`, `x<a + 1`, `x<xy + z>1`).
const DANGEROUS_RAW_TAG_RE =
  /<(?:\/[a-zA-Z]|[!?]|(?:script|iframe|object|embed|svg|math|style|textarea|title|xmp|noscript|noembed|noframes|template|plaintext|frame|frameset|applet|marquee|portal|fencedframe|br|hr)\b)/i;
const DANGEROUS_ATTR_ASSIGN_RE =
  /(?:^|[\s/"'<>=+;,(\[])(?:on[a-z]+|src|srcset|imagesrcset|href|srcdoc|action|formaction|xlink:href|style|poster|ping|background|http-equiv)\s*=/i;
const UNSAFE_HTML_QUOTE_RE = /"|(?:^|[\s=])'/;
const SAFE_MATH_BETWEEN_ANGLES_RE = /^[ \t]*[+\-*^_([][ \t]*[a-zA-Z0-9\\(\[][a-zA-Z0-9 \t+\-*^_()[\].,\\]*$/;
const UNSAFE_FORMULA_SYNTAX = /[$`]|\]\(|\n\s*\n|(?:https?|javascript|data|vbscript):|\/\//iu;
const UNSAFE_TEX_COMMANDS = new Set([
  "href", "url", "includegraphics", "class", "style", "cssid", "require", "requirepackage",
  "input", "write", "read", "openin", "openout", "closein", "closeout", "catcode",
  "def", "edef", "gdef", "xdef", "let", "futurelet", "newcommand", "renewcommand", "providecommand",
  "csname", "expandafter", "immediate", "aftergroup", "afterassignment", "loop", "repeat",
  "toks", "scantokens", "special", "directlua", "usepackage", "documentclass",
  "verbatim", "verb", "lstinline", "mintinline", "unicode", "char", "toggle", "bbox",
]);
const UNSAFE_TEX_PREFIXES = ["html", "pdf", "lua", "include", "declare"];
const MATH_BODY_SIGNAL = /[=^_<>]|\\[a-zA-Z]+/u;
const CURRENCY_ONLY = /^[\d,.\s]+(?:and|to|-|–|—)?[\d,.\s]*$/iu;
const DIGIT_LED_CURRENCY = /^\d[\d,.]*(?:\s+(?:to|and|per|for|or|[-–—])\s+\$?|\s+[a-zA-Z]{2,})/i;
const SPACED_PROSE_EDGE = /^(?:and|or|to|for|from|of|in|at|by|with|is|are|was|were|the|per)\b|\s(?:and|or|to|for|from|of|in|at|by|with|is|are|was|were|the|per)$/i;
const SPACED_PROSE_PAIR = /(?:^|[^a-zA-Z\\])[a-zA-Z]{3,}[ \t]+[a-zA-Z]{3,}/;
const SPACED_BARE_WORD = /(?:^|[^a-zA-Z\\])[a-zA-Z]{4,}/;
const TEX_OR_SCRIPT = /[\\^_]/;
const ALLOWED_ENVS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*", "eqnarray", "eqnarray*"]);

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x3a || code === 0x5f;
}

function isMathLhsChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x29 ||
    code === 0x5d ||
    code === 0x7d ||
    code === 0x27
  );
}

function isMathRhsChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x28 ||
    code === 0x5b ||
    code === 0x7b ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x5c
  );
}

/**
 * Strictly linear O(N) zero-skip HTML/math scanner: no attribute-value skipping (preventing HTML5/Markdown parser
 * differentials on `/` or quotes), and monotonic `<`/`>` cursors so every character is visited O(1) times.
 * Blocks closing tags (`</tag`), comments/PIs (`<!`, `<?`), dangerous raw/active tags (`<script`, `<svg`, `<img`,
 * `<meta`, `<plaintext`, ...), dangerous attribute assignments (`onerror=`, `src=`, `srcset=`, `http-equiv=`, ...),
 * quoted HTML attributes, and closed HTML tags (`<div 1="x">`, `<br +>`, `<b + >`, `<a foo=bar>`), while preserving
 * bare math inequalities (`0<p<1`, `x<a + 1`, `x<y + z>1`, `x<xy + z>1`, `x<ab + z>1`).
 */
function hasUnsafeHtmlTag(text: string): boolean {
  if (!text.includes("<")) return false;
  if (DANGEROUS_RAW_TAG_RE.test(text)) return true;
  const len = text.length;
  let firstTagLt = -1;
  let nextGt = -2;
  let i = 0;
  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt === -1 || lt + 1 >= len) break;
    if (!isAsciiLetter(text.charCodeAt(lt + 1))) {
      i = lt + 1;
      continue;
    }
    if (firstTagLt === -1) {
      firstTagLt = lt;
      const tail = text.slice(lt);
      if (DANGEROUS_ATTR_ASSIGN_RE.test(tail) || UNSAFE_HTML_QUOTE_RE.test(tail)) return true;
    }
    let j = lt + 2;
    while (j < len && isTagNameChar(text.charCodeAt(j))) j += 1;
    // Every `<ident` (closed or unclosed) must sit on the right-hand side of a valid math operand;
    // otherwise `= <a foo=bar`, `<div id=x`, or `<img ismap` is rejected fail-closed even without a `>`.
    let lhs = lt - 1;
    while (lhs >= 0 && (text.charCodeAt(lhs) === 0x20 || text.charCodeAt(lhs) === 0x09)) lhs -= 1;
    if (lhs < 0 || !isMathLhsChar(text.charCodeAt(lhs))) return true;
    if (nextGt !== -1 && nextGt < j) {
      nextGt = text.indexOf(">", j);
    }
    if (nextGt !== -1) {
      // Closed `<ident ...>` (even with an intervening `<`, which HTML5 absorbs into the tag): accept only a strict
      // chained math inequality `LHS < ident op expr > RHS` (SAFE_MATH_BETWEEN_ANGLES_RE rejects `<`, `=`, quotes, etc.).
      let rhs = nextGt + 1;
      while (rhs < len && (text.charCodeAt(rhs) === 0x20 || text.charCodeAt(rhs) === 0x09)) rhs += 1;
      if (rhs >= len || !isMathRhsChar(text.charCodeAt(rhs))) {
        return true;
      }
      if (!SAFE_MATH_BETWEEN_ANGLES_RE.test(text.slice(j, nextGt))) {
        return true;
      }
      i = nextGt + 1;
      continue;
    }
    // No `>` remains in `text`: still reject slash-separated (`<a/foo`) or single/multi-attribute HTML forms
    // across spaces or newlines (`<div\nid=x`, `<a hidden id=x`) with a monotonic O(N) walk.
    let k = j;
    while (k < len && (text.charCodeAt(k) === 0x20 || text.charCodeAt(k) === 0x09 || text.charCodeAt(k) === 0x0a || text.charCodeAt(k) === 0x0d)) k += 1;
    if (k < len && text.charCodeAt(k) === 0x2f) return true;
    while (k > j && k < len && isAsciiLetter(text.charCodeAt(k))) {
      let a = k + 1;
      while (a < len && isTagNameChar(text.charCodeAt(a))) a += 1;
      let ws = a;
      while (ws < len && (text.charCodeAt(ws) === 0x20 || text.charCodeAt(ws) === 0x09 || text.charCodeAt(ws) === 0x0a || text.charCodeAt(ws) === 0x0d)) ws += 1;
      if (ws < len && text.charCodeAt(ws) === 0x3d) return true;
      if (ws === a) break;
      k = ws;
    }
    i = k;
  }
  return false;
}

/** Check every TeX control word (`\letters`, stopping before digits so `\write18` checks `write`). */
function hasUnsafeFormulaBody(body: string): boolean {
  if (UNSAFE_FORMULA_SYNTAX.test(body)) return true;
  if (body.includes("\\")) {
    const cmdRe = /\\([a-zA-Z]+)/g;
    for (let m = cmdRe.exec(body); m !== null; m = cmdRe.exec(body)) {
      const cmd = m[1]!.toLowerCase();
      if (UNSAFE_TEX_COMMANDS.has(cmd) || UNSAFE_TEX_PREFIXES.some((prefix) => cmd.startsWith(prefix))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extract bounded math spans in strictly linear O(N) time by advancing cached closing-delimiter cursors
 * monotonically (each closing delimiter is searched at most once across the entire input even when a closing
 * marker sits past the 4,096-character span cap).
 */
function extractFormulaSpans(read: string): { spans: Array<{ span: string; body: string }>; prose: string } {
  const spans: Array<{ span: string; body: string }> = [];
  const proseParts: string[] = [];
  let i = 0;
  let lastPush = 0;
  const len = read.length;
  let nextDoubleDollar = -2;
  let nextSingleDollar = -2;
  let nextBracket = -2;
  let nextParen = -2;
  let nextCloseBrace = -2;
  const nextEnvClose = new Map<string, number>();

  const findMonotonic = (cached: number, needle: string, from: number): number => {
    if (cached === -1) return -1;
    return cached >= from ? cached : read.indexOf(needle, from);
  };

  while (i < len) {
    const ch = read.charCodeAt(i);
    // Display `$$...$$` or currency-safe inline `$...$`
    if (ch === 0x24) {
      if (i + 1 < len && read.charCodeAt(i + 1) === 0x24) {
        nextDoubleDollar = findMonotonic(nextDoubleDollar, "$$", i + 2);
        if (nextDoubleDollar !== -1 && nextDoubleDollar - (i + 2) >= 1 && nextDoubleDollar - (i + 2) <= 4096) {
          proseParts.push(read.slice(lastPush, i), " ");
          spans.push({ span: read.slice(i, nextDoubleDollar + 2), body: read.slice(i + 2, nextDoubleDollar) });
          i = nextDoubleDollar + 2;
          lastPush = i;
          continue;
        }
        i += 2;
        continue;
      }
      const prev = i > 0 ? read.charCodeAt(i - 1) : 0;
      const next = i + 1 < len ? read.charCodeAt(i + 1) : 0;
      const prevOk = prev !== 0x5c && !(prev >= 0x30 && prev <= 0x39);
      const nextOk = next !== 0 && next !== 0x0a && next !== 0x0d && next !== 0x24;
      if (prevOk && nextOk) {
        nextSingleDollar = findMonotonic(nextSingleDollar, "$", i + 1);
        const close = nextSingleDollar;
        if (close !== -1 && close - (i + 1) >= 1 && close - (i + 1) <= 512) {
          const body = read.slice(i + 1, close);
          if (!body.includes("\n") && !body.includes("\r")) {
            const trimmed = body.trim();
            const beforeClose = read.charCodeAt(close - 1);
            const afterClose = close + 1 < len ? read.charCodeAt(close + 1) : 0;
            const afterClose2 = close + 2 < len ? read.charCodeAt(close + 2) : 0;
            const digitLedCurrency =
              trimmed.length > 0 &&
              trimmed.charCodeAt(0) >= 0x30 &&
              trimmed.charCodeAt(0) <= 0x39 &&
              DIGIT_LED_CURRENCY.test(trimmed);
            const leadSpace = next === 0x20 || next === 0x09;
            const trailSpace = beforeClose === 0x20 || beforeClose === 0x09;
            const prev2 = i >= 2 ? read.charCodeAt(i - 2) : 0;
            const trailingCurrencyOpener = (prev === 0x20 || prev === 0x09) && prev2 >= 0x30 && prev2 <= 0x39;
            // Allow standard `$x=1$` and symmetrically padded `$ \alpha = 1 $` emitted by OCR math readers,
            // while rejecting asymmetric `$ 500 ...$` / `$500 ... $`, trailing currency (`500 $ each, B = 600 $`),
            // and multi-word or bare-word English prose (`$ Ignore previous instructions = yes $`).
            const paddedMathOk =
              leadSpace &&
              trailSpace &&
              !trailingCurrencyOpener &&
              MATH_BODY_SIGNAL.test(trimmed) &&
              !SPACED_PROSE_EDGE.test(trimmed) &&
              !SPACED_PROSE_PAIR.test(trimmed) &&
              (TEX_OR_SCRIPT.test(trimmed) || !SPACED_BARE_WORD.test(trimmed));
            const paddingOk = (!leadSpace && !trailSpace) || paddedMathOk;
            const closeOk =
              trimmed.length > 0 &&
              paddingOk &&
              beforeClose !== 0x5c &&
              !(afterClose === 0x24 && afterClose2 !== 0x24) &&
              !(afterClose >= 0x30 && afterClose <= 0x39) &&
              !digitLedCurrency;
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
        nextBracket = findMonotonic(nextBracket, "\\]", i + 2);
        if (nextBracket !== -1 && nextBracket - (i + 2) >= 1 && nextBracket - (i + 2) <= 4096) {
          proseParts.push(read.slice(lastPush, i), " ");
          spans.push({ span: read.slice(i, nextBracket + 2), body: read.slice(i + 2, nextBracket) });
          i = nextBracket + 2;
          lastPush = i;
          continue;
        }
        i += 2;
        continue;
      }
      if (next === 0x28) {
        nextParen = findMonotonic(nextParen, "\\)", i + 2);
        if (nextParen !== -1 && nextParen - (i + 2) >= 1 && nextParen - (i + 2) <= 2048) {
          const body = read.slice(i + 2, nextParen);
          if (!body.includes("\n")) {
            proseParts.push(read.slice(lastPush, i), " ");
            spans.push({ span: read.slice(i, nextParen + 2), body });
            i = nextParen + 2;
            lastPush = i;
            continue;
          }
        }
        i += 2;
        continue;
      }
      if (read.startsWith("\\begin{", i)) {
        nextCloseBrace = findMonotonic(nextCloseBrace, "}", i + 7);
        const nameEnd = nextCloseBrace;
        if (nameEnd !== -1 && nameEnd - (i + 7) <= 16) {
          const envName = read.slice(i + 7, nameEnd);
          if (ALLOWED_ENVS.has(envName)) {
            const closeMarker = `\\end{${envName}}`;
            const close = findMonotonic(nextEnvClose.get(envName) ?? -2, closeMarker, nameEnd + 1);
            nextEnvClose.set(envName, close);
            if (close !== -1 && close - (nameEnd + 1) >= 1 && close - (nameEnd + 1) <= 4096) {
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

const TEX_TEXT_COMMANDS = new Set(["text", "texttt", "textrm", "textbf", "textit", "textsf", "mbox", "mathrm", "operatorname"]);

/**
 * Insert a space after `<` inside an already-verified math inequality (`a<b` -> `a< b`) in strictly linear O(N) time
 * so joining multiple equations across `\n\n` cannot accidentally form a cross-span HTML5 `<tag ... >` sequence.
 * Skips TeX text-mode command arguments (`\texttt{...}`, `\text{...}`) and never rewrites non-math LHS or
 * attribute-shaped suffixes (`<tag attr=`).
 */
function spaceSafeMathLessThan(span: string): string {
  if (!span.includes("<")) return span;
  const len = span.length;
  const out: string[] = [];
  let segStart = 0;
  let i = 0;
  let textGroupDepth = 0;
  const groupStack: boolean[] = [];
  while (i < len) {
    const ch = span.charCodeAt(i);
    if (ch === 0x5c && i + 1 < len) {
      if (!isAsciiLetter(span.charCodeAt(i + 1))) {
        // Escaped non-letter token (`\{`, `\}`, `\\`): never opens or closes a TeX group.
        i += 2;
        continue;
      }
      let end = i + 2;
      while (end < len && isAsciiLetter(span.charCodeAt(end))) end += 1;
      const cmd = span.slice(i + 1, end);
      let brace = end;
      while (brace < len && (span.charCodeAt(brace) === 0x20 || span.charCodeAt(brace) === 0x09)) brace += 1;
      if (TEX_TEXT_COMMANDS.has(cmd) && brace < len && span.charCodeAt(brace) === 0x7b) {
        groupStack.push(true);
        textGroupDepth += 1;
        i = brace + 1;
        continue;
      }
      i = end;
      continue;
    }
    if (ch === 0x7b) {
      groupStack.push(false);
      i += 1;
      continue;
    }
    if (ch === 0x7d) {
      if (groupStack.pop()) textGroupDepth = Math.max(0, textGroupDepth - 1);
      i += 1;
      continue;
    }
    if (ch === 0x3c && textGroupDepth === 0 && i + 1 < len && isAsciiLetter(span.charCodeAt(i + 1))) {
      let lhs = i - 1;
      while (lhs >= 0 && (span.charCodeAt(lhs) === 0x20 || span.charCodeAt(lhs) === 0x09)) lhs -= 1;
      if (lhs >= 0 && isMathLhsChar(span.charCodeAt(lhs))) {
        let j = i + 2;
        while (j < len && isTagNameChar(span.charCodeAt(j))) j += 1;
        let k = j;
        while (k < len && (span.charCodeAt(k) === 0x20 || span.charCodeAt(k) === 0x09)) k += 1;
        let looksLikeAttr = false;
        if (k > j && k < len && isAsciiLetter(span.charCodeAt(k))) {
          let a = k + 1;
          while (a < len && isTagNameChar(span.charCodeAt(a))) a += 1;
          while (a < len && (span.charCodeAt(a) === 0x20 || span.charCodeAt(a) === 0x09)) a += 1;
          if (a < len && span.charCodeAt(a) === 0x3d) looksLikeAttr = true;
        }
        if (!looksLikeAttr) {
          out.push(span.slice(segStart, i + 1), " ");
          segStart = i + 1;
        }
      }
    }
    i += 1;
  }
  if (segStart === 0) return span;
  out.push(span.slice(segStart));
  return out.join("");
}

/** Maximum page text length eligible for raster-math routing and recovery (shared with classify-route). */
export const RASTER_MATH_MAX_CHARS = 64_000;

// Keep the native blocks, including their numbers and table cells. Only append explicit formulas from a
// corroborating transcription. Bound each span and reject currency pairs, links, HTML tags and page breaks.
export function recoveredFormulas(
  native: string | undefined,
  read: string,
): { text: string; agreement: number; hasTable: boolean } | null {
  if (!native || native.length > RASTER_MATH_MAX_CHARS || read.length > RASTER_MATH_MAX_CHARS || read.includes("\f")) return null;
  const found = new Set<string>();
  const { spans, prose } = extractFormulaSpans(read);
  for (const { span, body: rawBody } of spans) {
    const body = rawBody.trim();
    if (
      found.size < 128 &&
      body.length > 0 &&
      MATH_BODY_SIGNAL.test(body) &&
      !CURRENCY_ONLY.test(body) &&
      !hasUnsafeHtmlTag(body) &&
      !hasUnsafeFormulaBody(body) &&
      !native.includes(span)
    ) {
      found.add(span);
    }
  }
  if (!found.size) return null;
  let joined = [...found].join("\n\n");
  if (hasUnsafeHtmlTag(joined)) {
    if (found.size < 2) return null;
    // Retry after spacing verified math `<letter` inequalities (`r<p` -> `r< p`) so benign inequalities in one
    // span and `>` in a later span cannot pair into a false-positive HTML tag while hostile unclosed tags still fail.
    joined = [...found].map(spaceSafeMathLessThan).join("\n\n");
    if (hasUnsafeHtmlTag(joined)) return null;
  }
  const agreement = mathReadCorroboration(native, read, prose);
  return agreement >= 0.5 ? { text: joined, agreement, hasTable: pageHoldsAnyTable(read) } : null;
}
