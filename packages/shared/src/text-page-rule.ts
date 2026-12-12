/*
 * The text page rule: pages of a text file from its decoded text. Pure and dependency-free, so the parser VM's text-pages
 * guest (worker/src/lib/text-pages-guest.ts, loaded by worker/scripts/quarantine-inspect.mjs) loads it without the rest of
 * the package.
 */

/** Text pages: one per TEXT_PAGE_LINES lines or per TEXT_PAGE_CHARS characters, whichever is more. */
export const TEXT_PAGE_LINES = 60;
export const TEXT_PAGE_CHARS = 3_500;

/** East Asian characters carry about three times the content of a Latin one, so each counts as this many characters toward a page. */
export const TEXT_PAGE_CJK_WEIGHT = 3;

function isCjkCodePoint(code: number): boolean {
  return (code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff66 && code <= 0xff9f)
    || (code >= 0x20000 && code <= 0x2fa1f);
}

function asciiLower(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

/** Index of lower-case ASCII `needle` in `text` ignoring ASCII case, from `from`; -1 when absent. */
function indexOfAsciiInsensitive(text: string, needle: string, from: number): number {
  for (let at = from; at + needle.length <= text.length; at++) {
    let hit = true;
    for (let offset = 0; offset < needle.length && hit; offset++) hit = asciiLower(text.charCodeAt(at + offset)) === needle.charCodeAt(offset);
    if (hit) return at;
  }
  return -1;
}

/** Longest stretch of text measured in full; a longer file is measured on its first part and scaled. */
export const TEXT_MEASURE_SAMPLE_CHARS = 2_000_000;

/**
 * Walks the visible text of HTML without building it: `text(from, to)` for each literal stretch and `tag()` where a tag stood
 * (it reads as a line break). Tags, comments, scripts and styles are skipped. One forward pass: every search starts at the
 * cursor and a search that finds nothing is never repeated, so hostile input ("<a" repeated, unclosed comments or scripts)
 * costs O(n), and nothing is allocated per tag.
 */
function visitHtmlVisible(text: string, visit: { text(from: number, to: number): void; tag(): void }): void {
  // Literal text from `pending` is not yet visited: a "<" that is not markup stays in it, so a flood of them is one stretch.
  let pending = 0;
  let at = 0;
  // Position of the next ">" at or after the last search, or -1 once none remains, so a "<" that never
  // closes does not rescan the rest of the file.
  let nextClose = -2;
  const closeFrom = (from: number): number => {
    if (nextClose === -1 || nextClose >= from) return nextClose;
    nextClose = text.indexOf(">", from);
    return nextClose;
  };
  const skip = (open: number, resume: number, isTag: boolean) => {
    if (open > pending) visit.text(pending, open);
    if (isTag) visit.tag();
    pending = resume;
    at = resume;
  };
  while (at < text.length) {
    const open = text.indexOf("<", at);
    if (open < 0) break;
    if (text.startsWith("<!--", open)) {
      const close = text.indexOf("-->", open + 4);
      skip(open, close < 0 ? text.length : close + 3, false);
      continue;
    }
    const first = text.charCodeAt(open + 1);
    const lowerFirst = asciiLower(first);
    // Only "<s..." can open a script or style.
    const block = lowerFirst === 115 ? ["script", "style"].find((name) => {
      if (indexOfAsciiInsensitive(text.slice(open, open + name.length + 2), `<${name}`, 0) !== 0) return false;
      const next = text.charAt(open + name.length + 1);
      return next === ">" || next === "/" || next === " " || next === "\t" || next === "\n" || next === "\r" || next === "\f";
    }) : undefined;
    if (block) {
      // No closing tag swallows the rest of the file, as a browser would.
      const close = indexOfAsciiInsensitive(text, `</${block}`, open);
      const end = close < 0 ? -1 : text.indexOf(">", close);
      skip(open, end < 0 ? text.length : end + 1, false);
      continue;
    }
    const tagStart = first === 33 || first === 47 || first === 63 || (lowerFirst >= 97 && lowerFirst <= 122);
    const end = tagStart ? closeFrom(open) : -1;
    if (end < 0) {
      // Not a tag, or no ">" anywhere after it: a literal "<".
      at = open + 1;
      continue;
    }
    skip(open, end + 1, true);
  }
  if (pending < text.length) visit.text(pending, text.length);
}

/** The visible text of HTML: tags, comments, scripts and styles removed (each tag a line break). Markup is not content a page holds. */
export function stripHtmlMarkup(text: string): string {
  const parts: string[] = [];
  visitHtmlVisible(text, { text: (from, to) => parts.push(text.slice(from, to)), tag: () => parts.push("\n") });
  return parts.join("");
}

/**
 * Pages of a text file: one per TEXT_PAGE_LINES lines or per TEXT_PAGE_CHARS characters, whichever is more. East Asian
 * characters count TEXT_PAGE_CJK_WEIGHT each. With `markup` (HTML) the tags, scripts and styles are removed first and
 * only non-blank lines count, so markup and inline code do not bill as pages of reading. The first
 * TEXT_MEASURE_SAMPLE_CHARS are measured and a longer text is scaled by its length, so the cost is bounded.
 */
export function textPageCount(text: string, options: { markup?: boolean } = {}): number {
  if (text.length > TEXT_MEASURE_SAMPLE_CHARS) {
    const sampled = measuredTextPages(text.slice(0, TEXT_MEASURE_SAMPLE_CHARS), options);
    return Math.max(1, Math.ceil(sampled * (text.length / TEXT_MEASURE_SAMPLE_CHARS)));
  }
  return measuredTextPages(text, options);
}

/** Whether `code` is a character String.prototype.trim removes (ECMAScript WhiteSpace and LineTerminator). */
function isTrimSpace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/**
 * The same text rule as textPageCount over the whole text, never sampled: the worker's measured count of a text file, which
 * billing reads (worker/src/lib/text-page-count.ts). The caller bounds the text's size.
 *
 * Counted by one scan with constant extra memory (no split into lines: a 128 MiB file of newlines would otherwise build an
 * array of about 134 million strings). Lines are the "\n" characters plus one ("\r\n" is one break, a lone "\r" none),
 * as `split(/\r?\n/)` counts them; with `markup`, only lines holding a character `trim` keeps.
 */
export function measuredTextPages(text: string, options: { markup?: boolean } = {}): number {
  if (options.markup) return measuredMarkupPages(text);
  const visible = text;
  let lines = 1;
  for (let at = visible.indexOf("\n"); at >= 0; at = visible.indexOf("\n", at + 1)) lines++;
  // Characters of the trimmed text, East Asian code points weighted.
  let start = 0, end = visible.length;
  while (start < end && isTrimSpace(visible.charCodeAt(start))) start++;
  while (end > start && isTrimSpace(visible.charCodeAt(end - 1))) end--;
  let chars = end - start;
  for (let at = start; at < end; at++) {
    let code = visible.charCodeAt(at);
    if (code >= 0xd800 && code <= 0xdbff && at + 1 < end) {
      const low = visible.charCodeAt(at + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        at++;
      }
    }
    if (isCjkCodePoint(code)) chars += TEXT_PAGE_CJK_WEIGHT - 1;
  }
  return Math.max(1, Math.ceil(lines / TEXT_PAGE_LINES), Math.ceil(chars / TEXT_PAGE_CHARS));
}

/** Contiguous pages of `text` (already unified to "\n") packed greedily to at most `lineBudget` lines and `charBudget` characters. */
function packTextPages(text: string, lineBudget: number, charBudget: number): string[] {
  const pages: string[] = [];
  let pageStart = 0, pageLines = 0, at = 0;
  while (at < text.length) {
    const newline = text.indexOf("\n", at);
    const lineEnd = newline < 0 ? text.length : newline;
    if (pageLines > 0 && (pageLines >= lineBudget || lineEnd - pageStart > charBudget)) {
      pages.push(text.slice(pageStart, at));
      pageStart = at;
      pageLines = 0;
    }
    // A line longer than a page wraps at the last space in the page's second half, else at the budget.
    while (lineEnd - pageStart > charBudget) {
      let cut = text.lastIndexOf(" ", pageStart + charBudget);
      if (cut <= pageStart + charBudget / 2) cut = pageStart + charBudget;
      const code = text.charCodeAt(cut);
      if (code >= 0xdc00 && code <= 0xdfff) cut--;
      pages.push(text.slice(pageStart, cut));
      pageStart = cut;
    }
    pageLines++;
    at = newline < 0 ? text.length : newline + 1;
  }
  if (pageStart < text.length) pages.push(text.slice(pageStart));
  return pages;
}

/**
 * A text-rule file's extracted text cut into exactly `pageCount` pages, the virtual pages its page count names: contiguous
 * stretches of about TEXT_PAGE_LINES lines or TEXT_PAGE_CHARS characters, cut at line breaks (a longer line at a space),
 * budgets widened when the extracted text is longer than the count, and trailing pages left empty when it is shorter. Every
 * character of the text lands on exactly one page. Form feeds are line breaks here: a text file has no structural pages.
 * Empty text has no pages.
 */
export function splitTextIntoRulePages(text: string, pageCount: number): string[] {
  const count = Number.isFinite(pageCount) && pageCount >= 1 ? Math.trunc(pageCount) : 1;
  const unified = text.replace(/\r\n?/g, "\n").replace(/\f/g, "\n");
  if (!unified.trim()) return [];
  if (count === 1) return [unified.trim()];
  let lines = 1;
  for (let at = unified.indexOf("\n"); at >= 0; at = unified.indexOf("\n", at + 1)) lines++;
  let lineBudget = Math.max(TEXT_PAGE_LINES, Math.ceil(lines / count));
  let charBudget = Math.max(TEXT_PAGE_CHARS, Math.ceil(unified.length / count));
  let pages = packTextPages(unified, lineBudget, charBudget);
  // Cutting at line breaks leaves slack on each page; widen the budgets until the text fits the count.
  for (let attempt = 0; attempt < 8 && pages.length > count; attempt++) {
    const grow = pages.length / count;
    lineBudget = Math.ceil(lineBudget * grow) + 1;
    charBudget = Math.ceil(charBudget * grow) + 1;
    pages = packTextPages(unified, lineBudget, charBudget);
  }
  if (pages.length > count) pages = [...pages.slice(0, count - 1), pages.slice(count - 1).join("")];
  const trimmed = pages.map((page) => page.trim());
  while (trimmed.length < count) trimmed.push("");
  return trimmed;
}

/** Characters of white space one counted character stands for, at most, on an extracted page (pagedTextChars). */
export const PAGED_WHITESPACE_RUN_CHARS = 64;

/**
 * Characters of one extracted page (a PDF page) for billing: the trimmed text with each run of white
 * space (spaces, tabs, line breaks, blank lines) counted as one character per PAGED_WHITESPACE_RUN_CHARS (so one for any
 * ordinary gap), East Asian code points weighted TEXT_PAGE_CJK_WEIGHT. Line breaks and spacing on an extracted page are
 * ours, not the customer's: blank lines between Markdown paragraphs, one line per OCR box, table padding. Collapsing them
 * makes the same page count the same whichever extractor or reader wrote it, while a page bloated with megabytes of white
 * space still counts (and meets the page-equivalent limit). One scan, constant extra memory.
 */
export function pagedTextChars(text: string): number {
  let chars = 0, run = 0, leading = 0, seen = false;
  for (let at = 0; at < text.length; at++) {
    let code = text.charCodeAt(at);
    if (isTrimSpace(code)) {
      if (seen) run++;
      else leading++;
      continue;
    }
    if (run > 0) chars += Math.ceil(run / PAGED_WHITESPACE_RUN_CHARS);
    run = 0;
    seen = true;
    chars++;
    if (code >= 0xd800 && code <= 0xdbff && at + 1 < text.length) {
      const low = text.charCodeAt(at + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        chars++;
        at++;
      }
    }
    if (isCjkCodePoint(code)) chars += TEXT_PAGE_CJK_WEIGHT - 1;
  }
  // White space before the first and after the last character: free up to a run's worth, then one per run's worth, so
  // a page cannot carry megabytes of padding at either end for nothing.
  if (seen) chars += Math.floor(run / PAGED_WHITESPACE_RUN_CHARS);
  return chars + Math.floor(leading / PAGED_WHITESPACE_RUN_CHARS);
}

/**
 * Pages of text on one extracted page (PDF page): one per TEXT_PAGE_CHARS characters (pagedTextChars), at
 * least 1. Characters only: the TEXT_PAGE_LINES rule is for text, HTML and Office files, whose line breaks are the
 * customer's own.
 */
export function pagedTextPages(text: string): number {
  return Math.max(1, Math.ceil(pagedTextChars(text) / TEXT_PAGE_CHARS));
}

/**
 * measuredTextPages with markup, counted while walking the visible text (visitHtmlVisible) instead of building it: only
 * lines holding a character `trim` keeps, and the characters of the trimmed visible text, East Asian code points weighted.
 * The same count as the rule over stripHtmlMarkup's output, in constant extra memory.
 */
function measuredMarkupPages(text: string): number {
  let lines = 0, content = false;
  // Visible characters, the white space before the first other one, the run of white space since the last, and the extra
  // East Asian weight (an East Asian character is never white space, so all of it lies inside the trimmed text).
  let visible = 0, leading = 0, trailing = 0, seen = false, weight = 0;
  const space = () => {
    visible++;
    if (!seen) leading++;
    else trailing++;
  };
  visitHtmlVisible(text, {
    tag: () => {
      if (content) lines++;
      content = false;
      space();
    },
    text: (from, to) => {
      for (let at = from; at < to; at++) {
        let code = text.charCodeAt(at);
        if (code === 10) {
          if (content) lines++;
          content = false;
          space();
          continue;
        }
        if (isTrimSpace(code)) {
          space();
          continue;
        }
        content = true;
        seen = true;
        trailing = 0;
        visible++;
        if (code >= 0xd800 && code <= 0xdbff && at + 1 < to) {
          const low = text.charCodeAt(at + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            code = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
            visible++;
            at++;
          }
        }
        if (isCjkCodePoint(code)) weight += TEXT_PAGE_CJK_WEIGHT - 1;
      }
    },
  });
  if (content) lines++;
  const chars = seen ? visible - leading - trailing + weight : 0;
  return Math.max(1, Math.ceil(lines / TEXT_PAGE_LINES), Math.ceil(chars / TEXT_PAGE_CHARS));
}
