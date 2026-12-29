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

// Block HTML tags (closed tags, HTML5 slash-separated/custom attributes, AND unclosed event-handler/raw-text tags
// regardless of how many valued attributes precede them), comments, raw $/backticks, Markdown links, double newlines,
// URLs, and active/macro/IO TeX control words, while preserving inequalities (`0<p<1`, `x<a + 1`, `x<y + z>1`).
const DANGEROUS_RAW_TAGS = new Set([
  "script", "iframe", "object", "embed", "svg", "math", "style", "textarea", "title", "xmp", "noscript", "template",
]);
const DANGEROUS_ATTR_RE = /^(?:on[a-z]+|src|href|srcdoc|action|formaction|xlink:href|style)$/i;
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
const ALLOWED_ENVS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*", "eqnarray", "eqnarray*"]);

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x3a || code === 0x5f;
}

/**
 * Strictly linear O(N) HTML5 tag & attribute scanner: each character in `text` is visited at most once.
 * Catches closing tags (`</tag`), comments/PIs (`<!`, `<?`), dangerous raw tags (`<script`, `<svg`, ...),
 * any closed HTML tag (`<b/onclick=...>`, `<br/>`, `<img src=x>`), and any unclosed tag carrying a dangerous
 * attribute (`onerror=`, `src=`, `href=`, `style=`, etc.) even after arbitrary preceding `attr=val` pairs,
 * while leaving bare math inequalities (`0<p<1`, `x<a + 1`, `x<y + z>1`) untouched.
 */
function hasUnsafeHtmlTag(text: string): boolean {
  if (!text.includes("<")) return false;
  const len = text.length;
  let i = 0;
  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt === -1 || lt + 1 >= len) return false;
    const c1 = text.charCodeAt(lt + 1);
    if (c1 === 0x21 || c1 === 0x3f) return true; // `<!` or `<?`
    if (c1 === 0x2f && lt + 2 < len && isAsciiLetter(text.charCodeAt(lt + 2))) return true; // `</a`
    if (!isAsciiLetter(c1)) {
      i = lt + 1;
      continue;
    }
    let j = lt + 2;
    while (j < len && isTagNameChar(text.charCodeAt(j))) j += 1;
    const tagName = text.slice(lt + 1, j).toLowerCase();
    if (DANGEROUS_RAW_TAGS.has(tagName) && (j === len || !isTagNameChar(text.charCodeAt(j)))) return true;
    // Skip spaces/slashes after tag name.
    let k = j;
    while (k < len && (text.charCodeAt(k) <= 0x20 || text.charCodeAt(k) === 0x2f)) k += 1;
    if (k < len && text.charCodeAt(k) === 0x3e) return true; // `<tag>` or `<tag/>`
    // Must have at least one whitespace or `/` separator after the tag name.
    if (k === j || k >= len) {
      i = j;
      continue;
    }
    const attrStartCode = text.charCodeAt(k);
    // Only exempt single-letter math variables followed by a non-attribute token (e.g. `x<y + z>1` where `+` follows `<y `).
    // Multi-letter tag names (e.g. `<img 1 onerror=...>`, `<img "x" onerror=...>`) always enter the attribute loop.
    if (tagName.length === 1 && !isAsciiLetter(attrStartCode) && attrStartCode !== 0x5f && attrStartCode !== 0x3a) {
      i = k;
      continue;
    }
    // Linear HTML5 attribute scan advancing cursor monotonically until `>` or end of text (`<` does not abort a start tag).
    let cur = k;
    while (cur < len) {
      const ch = text.charCodeAt(cur);
      if (ch === 0x3e) return true; // Closed HTML tag (`<tag ...>`)
      if (ch <= 0x20 || ch === 0x2f) {
        cur += 1;
        continue;
      }
      if (!isAsciiLetter(ch) && ch !== 0x5f && ch !== 0x3a) {
        cur += 1;
        continue;
      }
      const nameStart = cur;
      while (cur < len && isTagNameChar(text.charCodeAt(cur))) cur += 1;
      const attrName = text.slice(nameStart, cur);
      while (cur < len && text.charCodeAt(cur) <= 0x20) cur += 1;
      if (cur < len && text.charCodeAt(cur) === 0x3d) {
        if (DANGEROUS_ATTR_RE.test(attrName)) return true; // Unclosed dangerous attribute (e.g. `<img alt=x onerror=...`)
        cur += 1;
        while (cur < len && text.charCodeAt(cur) <= 0x20) cur += 1;
        if (cur < len && (text.charCodeAt(cur) === 0x22 || text.charCodeAt(cur) === 0x27)) {
          const quote = text.charCodeAt(cur);
          cur += 1;
          while (cur < len && text.charCodeAt(cur) !== quote) cur += 1;
          if (cur >= len) return true; // Unclosed quoted attribute inside `<tag attr="..."`
          cur += 1;
        } else {
          while (cur < len) {
            const vc = text.charCodeAt(cur);
            if (vc <= 0x20 || vc === 0x2f || vc === 0x3e) break;
            cur += 1;
          }
        }
      }
    }
    i = cur;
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
      const nextOk = next !== 0 && next !== 0x20 && next !== 0x09 && next !== 0x0a && next !== 0x24;
      if (prevOk && nextOk) {
        nextSingleDollar = findMonotonic(nextSingleDollar, "$", i + 1);
        const close = nextSingleDollar;
        if (close !== -1 && close - (i + 1) >= 1 && close - (i + 1) <= 512) {
          const body = read.slice(i + 1, close);
          if (!body.includes("\n")) {
            const beforeClose = read.charCodeAt(close - 1);
            const afterClose = close + 1 < len ? read.charCodeAt(close + 1) : 0;
            const digitLedCurrency = next >= 0x30 && next <= 0x39 && DIGIT_LED_CURRENCY.test(body);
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
      !hasUnsafeHtmlTag(body) &&
      !hasUnsafeFormulaBody(body) &&
      !native.includes(span)
    ) {
      found.add(span);
    }
  }
  if (!found.size) return null;
  const joined = [...found].join("\n\n");
  if (hasUnsafeHtmlTag(joined)) return null;
  const agreement = mathReadCorroboration(native, read, prose);
  return agreement >= 0.5 ? { text: joined, agreement, hasTable: pageHoldsAnyTable(read) } : null;
}
