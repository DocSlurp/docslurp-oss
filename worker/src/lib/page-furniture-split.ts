import { furnitureKey, MAX_FURNITURE_CONTEXT_LINES_PER_PAGE, stripMarkdownMarkers } from "./page-furniture-context.js";
import {
  dopplerFurnitureByteBudget, dopplerFurnitureJsonl, dopplerFurnitureRequested, MAX_FURNITURE_LINES, MAX_FURNITURE_LINES_PER_PAGE,
  type MarginHint, type DopplerFurnitureDocument, type DopplerFurnitureEdge,
} from "./doppler-furniture.js";

/**
 * Page furniture (printed page numbers, running headers and footers, publisher attribution lines) moved out of a page's
 * body Markdown into structured per-page metadata.
 *
 * Every reader (the PDF text layer, OCR, a vision model) prints a page's furniture as ordinary lines at the top and bottom
 * of the page. Left in the body, the same running title or "Page 3 of 40" lands in every page's Markdown, every chunk and
 * every search hit. Doppler already takes running headers it sees repeat out of the text layer's Markdown and returns them
 * as `doppler-furniture/1` lines; this module does the same on the host for every reader's page-separated Markdown and adds
 * the cases repetition cannot see: a single page, an OCR read, a printed page number.
 *
 * Rules:
 * - Only lines at a page's edges move, peeled from the outside in: the top lines before the first body line and the
 *   bottom lines after the last one. A line inside the body never moves, whatever it says.
 * - Structural Markdown is body content and stops an edge before any rule looks at it: headings, table rows (with or
 *   without outer pipes), list items, block quotes, HTML, images, links, inline and block math, indented code, fenced
 *   code and the text of a Setext heading (a line underlined by `===` or `---`). A code fence (matched by its character
 *   and length) or a `$$` display-math block left open across a page break protects the next page's top too.
 * - Each rule is precise rather than broad, since a moved line leaves the body (it stays in the metadata):
 *   - `page-number`: a printed page label alone on its line ("Page 3 of 40", "Page 1/2", "- 12 -", "p. 7"); a bare
 *     number or numeral ("12", "iv") needs a page with a real body and never sits under a label or beside another figure.
 *     "N/M" or "N of M" without a page word is a fraction or a count ("1/2"), never a page label. A footer ending in a
 *     page label moves unless it carries an identifier ("Order 901 Page 1": that line is the order's).
 *   - `attribution`: publisher and download furniture with explicit wording ("Downloaded from ... on ...", "Please cite
 *     this article as", an ISSN/ISBN line) at either edge, and at the bottom edge only a copyright notice ("© 2026 ...",
 *     "Copyright 2026 ...", "... All rights reserved"), a journal volume and issue line or a bare DOI line.
 *   - `running`: in a document of three or more pages, an edge line that recurs at the same edge on several pages, exactly
 *     (its first occurrence stays in the body, so search still finds it) or with a number that advances with the page
 *     (only beside a page word, or within a few pages of the page number and never on an order or invoice number).
 * - A page is never emptied: when every line would move, the page keeps them all.
 * - Bounded work: lines longer than {@link MAX_LINE_CHARS} are body text and never parsed; pass one reads only each page's
 *   edge lines, pass two handles one page at a time; no per-page line arrays are kept for the document.
 * - What moves is returned line for line (page, edge, text as printed), so citations, structured extraction and the
 *   inspector still have it. Callers store it beside the Markdown (`furniture.jsonl`) and never drop it silently.
 */

export type PageFurnitureKind = "page-number" | "running" | "attribution" | "margin";

export interface PageFurnitureLine {
  /** 1-based page number. */
  page: number;
  edge: DopplerFurnitureEdge;
  /** The line as printed, Markdown markers removed. */
  text: string;
  kind: PageFurnitureKind;
}

export interface PageFurnitureSplit {
  /** The pages' body Markdown, furniture removed; the same length as the input, an untouched page the same string. */
  pages: string[];
  /** The lines removed, in page order, top edge before bottom edge. */
  lines: PageFurnitureLine[];
}

export interface PageFurnitureSplitOptions {
  /** Lines a page may lose at most (both edges together); a page's budget can be smaller (lines another source holds). */
  maxLinesPerPage?: number | ((page: number) => number);
  /** Lines the whole document may lose at most. */
  maxLines?: number;
  margins?: readonly MarginHint[];
}

/** Non-empty lines at each edge that may be furniture. */
const EDGE_LINES = 3;
/** Longer lines are body text: never sliced, matched or stripped (bounds every regex below to short input). */
export const MAX_LINE_CHARS = 360;
const MAX_PLAIN_CHARS = 240;
/** A bare page number moves only from a page whose remaining body has at least this many letters and digits. */
const MIN_BODY_KEY_CHARS_FOR_BARE_NUMBER = 80;
/** Running lines: the document needs this many pages, and a line must recur on this many of them... */
const RUNNING_MIN_PAGES = 3;
/** ...and on this share of the pages with text, unless it recurs on at least RUNNING_ALWAYS_PAGES pages. */
const RUNNING_MIN_SHARE = 0.25;
const RUNNING_ALWAYS_PAGES = 5;
/** Running-line keys shorter than this ("Notes", "Inc") are too generic to call furniture by repetition. */
const RUNNING_MIN_KEY_CHARS = 6;
/** Running headers and footers are short; a longer line repeated at a page edge is repeated body text (a form's clause). */
const RUNNING_MAX_CHARS = 100;
/** A number that advances with the page and has no page word beside it stays within this many of the page number. */
const MAX_ADVANCING_OFFSET = 10;
/** As many lines a page as structured extraction's furniture context shows: a moved line it could not show is lost. */
const DEFAULT_MAX_LINES_PER_PAGE = MAX_FURNITURE_CONTEXT_LINES_PER_PAGE;
/** A single page's body may hold this many form feeds (read as line breaks); more, and the split declines. */
const MAX_SINGLE_PAGE_FORM_FEEDS = 16;
/** Body-evidence scans read the kept text in chunks this long and stop once they have seen enough. */
const EVIDENCE_CHUNK_CHARS = 4096;

const LABEL_WORDS = "page|pg\\.?|p\\.|pp\\.|pag\\.?|pág\\.?|página|pagina|seite|s\\.|strona|str\\.|sida|side|sivu|blz\\.?|oldal|стр\\.?|страница";
const PAGE_LABEL = new RegExp(`^(?:${LABEL_WORDS})\\s*\\d{1,4}(?:\\s*(?:of|von|de|di|z|av|af|из|sur|/)\\s*\\d{1,4})?$`, "iu");
const DASHED_NUMBER = /^[-–—]\s*\d{1,4}\s*[-–—]$/u;
const BARE_NUMBER = /^\d{1,4}$/u;
const BARE_ROMAN = /^[ivxlc]{1,7}$/u;
/** A short footer that ends in a page label: "Schedule A (Form 990) 2022 Page 2". */
const TRAILING_PAGE_LABEL = /^[^.!?]{1,100}\s(?:page|página|pagina|seite|strona|sida)\s+\d{1,4}(?:\s+(?:of|de|di|von|z)\s+\d{1,4})?$/iu;
/** A reference to another page in running text ("see page 4", "continued on page 2"), never furniture. */
const PAGE_REFERENCE = /\b(?:see|on|to|from|in|at|continued|cont\.|turn|this|that|next|previous|each|per|every)\s+(?:the\s+|this\s+|that\s+|next\s+|previous\s+)?(?:page|página|pagina|seite)\b/iu;
/** A page word on a running line: its advancing number is the page's. */
const PAGE_WORD = /(?:^|[^\p{L}])(?:page|pg|pp?\.|pag|pág|página|pagina|seite|strona|str\.|sida|sivu|blz|oldal|стр|страница)(?![\p{L}])/iu;
/** Identifier labels: a number beside one is a document's own sequence (order, invoice, case), never the page's. */
const ID_LABEL = /(?:^|[^\p{L}])(?:invoice|inv|order|po|p\.o\.|ref|reference|id|no|nr|number|num|receipt|account|acct|case|ticket|item|sku|serial|lot|batch|shipment|manifest|claim|policy|contract|bill|statement|record|file)(?![\p{L}])|#|№/iu;
/** Bottom-edge footnotes and table notes that must never be stripped as margin furniture. */
const FOOTNOTE_OR_NOTE = /^(?:(?:\d{1,3}|[†‡§*#])\s+\p{L}|(?:note|notes|source|sources|footnote|legend)\s*[:.])/iu;

const ATTRIBUTION_ANY_EDGE: readonly RegExp[] = [
  /^downloaded (?:from|by|on|at)\b/iu,
  /(?:^|[\s([\-–—])downloaded from\s+(?:https?:\/\/|www\.|[a-z0-9.-]+\.[a-z]{2,}(?:\/|\b)).{0,140}\b(?:on|at)\s+\d/iu,
  /^(?:please )?cite this (?:article|paper|chapter|document|publication)\b/iu,
  /\b(?:please )?cite this (?:article|paper|chapter|document|publication)\s+(?:as|in press as)\b/iu,
  /^(?:e-?|print |online |digital )?issn\b/iu,
  /^isbn\b/iu,
  /^\[?single[- ]user licen[cs]e only\.?(?:\s+copying and networking prohibited\.?)?\]?$/iu,
  /\bauthor manuscript\b.{0,40}\bavailable in pmc\b/iu,
  /^patent application publication\b[^\n]{0,80}\bsheet\s+\d{1,4}\s+of\s+\d{1,4}(?:\s+us\s+(?:19|20)\d{2}\/\d{6,8}\s+[a-z]\d)?$/iu,
  /^us\s+(?:19|20)\d{2}\/\d{6,8}\s+[a-z]\d(?:\s*\(\d{2}\))?$/iu,
  /^dieses dokument ist nur für den persönlichen gebrauch(?:\s+bestimmt)?\.?$/iu,
  /^ce document est réservé à un usage personnel(?:\s+(?:uniquement|seulement))?\.?$/iu,
  /^\[\s*doi\s*:\s*10\.\d{4,9}\/\S+\s*\]$/iu,
];
const INTERIOR_WATERMARK = /^\[?(?:downloaded from\s+(?:https?:\/\/|www\.|[a-z0-9.-]+\.[a-z]{2,}(?:\/|\b))[^\n]{0,140}\b(?:on|at)\s+\d[^\n]{0,80}|single[- ]user licen[cs]e only\.?(?:\s+copying and networking prohibited\.?)?)\]?$/iu;
/** Bottom edge only: alone at a page's top these are as often a citation or a cover line as furniture. */
const ATTRIBUTION_BOTTOM: readonly RegExp[] = [
  /^(?:[A-Z]{2,10}\s+)?(?:vol\.?|volume)\s*\d{1,4}\s*[,.;•·]?\s*(?:no\.?|nr\.?|num\.?|number|issue|iss\.?)\s*\d{1,4}(?:\s*[,.;•·(]\s*(?:(?:19|20)\d{2}|[A-Za-z]{3,9}\.?\s+(?:19|20)\d{2})\)?)?$/iu,
  /^v\.\s*\d{1,4}\s*,\s*n\.\s*\d{1,4}\s*\((?:19|20)\d{2}\)$/iu,
  /^\[?(?:doi\s*:?\s*|https?:\/\/(?:dx\.)?doi\.org\/)10\.\d{4,9}\/\S+\]?$/iu,
  /\ball rights reserved\.?$/iu,
];
/**
 * A copyright notice: "Copyright" followed by a year (or "by"), "(c)" followed by a year or "All rights reserved", or any
 * line opening with "©". An enumerated clause ("(c) The buyer shall...", "(c) By signing, ...") or a section that merely
 * says "Copyright." does not match; a "(c)" year line also needs no running prose after it.
 */
const COPYRIGHT_NOTICE = /^copyright\b\s*(?:©|\(c\))?\s*(?:(?:19|20)\d{2}|by\b)/iu;
const PAREN_C_NOTICE = /^\(c\)\s*(?:((?:19|20)\d{2}(?:\s*[-–,]\s*(?:19|20)\d{2})*)(?![\p{L}\p{N}])(.*)|all rights reserved\b.*)$/iu;

/** Whether the host splits page furniture out of the body Markdown: off unless DOCSLURP_PAGE_FURNITURE_SPLIT is `on` (opt-in
 * until validated on the evaluation corpora), and only while furniture context is on (DOCSLURP_DOPPLER_FURNITURE), since
 * that is what keeps the removed lines readable. */
export function pageFurnitureSplitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.DOCSLURP_PAGE_FURNITURE_SPLIT?.trim().toLowerCase();
  return (value === "on" || value === "1" || value === "true") && dopplerFurnitureRequested(env);
}

/** One line of a page: `start` to `end` (exclusive, before its newline). */
interface Span {
  start: number;
  end: number;
}

interface Candidate extends Span {
  /** The trimmed line; null when it is longer than {@link MAX_LINE_CHARS} (body text, never sliced or parsed). */
  raw: string | null;
  /** Starts with four spaces or a tab: indented code. */
  indented: boolean;
}

function isSpaceCode(code: number): boolean {
  return code <= 32 || code === 0xa0 || code === 0xfeff || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000;
}

function isBlank(text: string, span: Span): boolean {
  for (let i = span.start; i < span.end; i++) if (!isSpaceCode(text.charCodeAt(i))) return false;
  return true;
}

/** The page's lines from `from` towards the bottom (`step` 1, `from` a line start) or the top (`step` -1, `from` a line end). */
function* linesFrom(text: string, from: number, step: 1 | -1): Generator<Span> {
  if (step === 1) {
    for (let start = from; start <= text.length;) {
      const nl = text.indexOf("\n", start);
      const end = nl === -1 ? text.length : nl;
      yield { start, end };
      if (nl === -1) return;
      start = nl + 1;
    }
    return;
  }
  for (let end = from; end >= 0;) {
    const nl = end === 0 ? -1 : text.lastIndexOf("\n", end - 1);
    yield { start: nl + 1, end };
    if (nl === -1) return;
    end = nl;
  }
}

function candidateOf(text: string, span: Span): Candidate {
  // Leading spaces may pad a short line: bound the slice, not the line.
  if (span.end - span.start > MAX_LINE_CHARS * 2) return { ...span, raw: null, indented: false };
  const line = text.slice(span.start, span.end);
  const raw = line.trim();
  return { ...span, raw: raw.length > MAX_LINE_CHARS ? null : raw, indented: /^(?: {4}|\t)/u.test(line) };
}

/** A page's non-empty lines at one edge, outermost first: only those lines are read. */
function edgeCandidates(text: string, edge: DopplerFurnitureEdge): Candidate[] {
  const out: Candidate[] = [];
  for (const span of linesFrom(text, edge === "top" ? 0 : text.length, edge === "top" ? 1 : -1)) {
    if (isBlank(text, span)) continue;
    out.push(candidateOf(text, span));
    if (out.length >= EDGE_LINES) break;
  }
  return out;
}

const STRUCTURAL_START = /^(?:#{1,6}(?:\s|$)|[|<>]|!\[|\$\$|\\\[|\\\(|```|~~~)/u;
const LIST_ITEM = /^(?:[-*+•]|\d{1,9}[.)])(?:\s|$)/u;
const INLINE_MATH = /\$[^$]{1,200}\$/u;
const PIPE_TABLE_SEP = /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/u;

/** Linearly replace `[label](url)` Markdown links with `label` on short bounded lines. */
function unwrapMarkdownLinks(raw: string): string {
  if (!raw.includes("](")) return raw;
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const mid = raw.indexOf("](", pos);
    if (mid === -1) { out += raw.slice(pos); break; }
    const open = raw.lastIndexOf("[", mid - 1);
    if (open < pos || raw.indexOf("]", open + 1) !== mid) {
      out += raw.slice(pos, mid + 2);
      pos = mid + 2;
      continue;
    }
    const close = raw.indexOf(")", mid + 2);
    if (close === -1) { out += raw.slice(pos); break; }
    out += raw.slice(pos, open) + raw.slice(open + 1, mid);
    pos = close + 1;
  }
  return out;
}

/** Whether a line containing `|` is part of a real Markdown pipe table (outer pipe or adjacent pipe/separator row). */
function isPipeTableLine(text: string, candidate: Candidate): boolean {
  const line = candidate.raw;
  if (!line || !line.includes("|")) return false;
  if (line.startsWith("|") || PIPE_TABLE_SEP.test(line)) return true;
  for (const step of [-1, 1] as const) {
    const from = step === 1 ? candidate.end + 1 : candidate.start - 1;
    if (from < 0 || from > text.length) continue;
    for (const span of linesFrom(text, from, step)) {
      if (isBlank(text, span)) continue;
      const neighbor = candidateOf(text, span).raw;
      if (neighbor !== null && (neighbor.includes("|") || PIPE_TABLE_SEP.test(neighbor))) return true;
      break;
    }
  }
  return false;
}

/** Body content that never moves, whatever its text: checked before any furniture rule. */
function isStructural(candidate: Candidate): boolean {
  const line = candidate.raw;
  if (line === null || candidate.indented) return true;
  if (STRUCTURAL_START.test(line)) return true;
  // A table row, with or without outer pipes ("Product | Quantity"), or its delimiter row.
  if (line.includes("|")) return true;
  // A Markdown link or reference ("[ISBN 123](https://...)"): its target is content a plain line cannot carry.
  if (line.includes("](") || line.includes("][") || /^\[[^\]]{1,200}\]:/u.test(line)) return true;
  if (INLINE_MATH.test(line)) return true;
  // A list item ("- 42", "* note", "1. Scope"), unless the whole line is a dashed page number ("- 12 -").
  return LIST_ITEM.test(line) && !DASHED_NUMBER.test(line);
}

/**
 * Whether a line that failed `isBodyLine` due to a sub-heading (`##`..`######`), an auto-linked URL (`[...](...)`),
 * an isolated visual `|` divider (not a real pipe table), or a horizontal rule separated by a blank line (`Header\n\n---`)
 * may still be checked strictly against physical Doppler margin hints (never level-1 `# ` titles, never adjacent Setext
 * headings `Heading\n---`, never real pipe tables, code, or math).
 */
function marginBypassPlain(text: string, candidate: Candidate): { plain: string; isSubHeading: boolean } | null {
  const line = candidate.raw;
  if (line === null || candidate.indented || isAdjacentSetextHeading(text, candidate)) return null;
  if (/^(?:[|<>]|!\[|\$\$|\\\[|\\\(|```|~~~)/u.test(line)) return null;
  if (line.includes("|") && isPipeTableLine(text, candidate)) return null;
  if (INLINE_MATH.test(line) || (LIST_ITEM.test(line) && !DASHED_NUMBER.test(line))) return null;
  // Level-1 `# ` headings are document titles and stay unconditionally protected.
  if (/^#(?:\s|$)/u.test(line)) return null;
  const isSubHeading = /^#{2,6}\s+/u.test(line);
  const hasLink = line.includes("](");
  const hasIsolatedPipe = line.includes("|");
  const separatedRule = !isStructural(candidate) && isSetextHeading(text, candidate);
  if (!isSubHeading && !hasLink && !hasIsolatedPipe && !separatedRule) return null;
  const stripped = isSubHeading ? line.replace(/^#{2,6}\s+/u, "") : line;
  const unwrapped = unwrapMarkdownLinks(stripped);
  const plain = plainOf(unwrapped);
  return plain ? { plain, isSubHeading } : null;
}

/**
 * Whether `text[span]` is a Setext underline (up to three spaces, a run of `=` or `-`, trailing spaces or tabs), however
 * long: read character by character, never sliced, so a 201-character rule still underlines its heading.
 */
function isSetextUnderline(text: string, span: Span): boolean {
  let at = span.start;
  while (at < span.end && at - span.start < 4 && text.charCodeAt(at) === 0x20) at++;
  if (at - span.start > 3 || at >= span.end) return false;
  const mark = text.charCodeAt(at);
  if (mark !== 0x3d && mark !== 0x2d) return false;
  while (at < span.end && text.charCodeAt(at) === mark) at++;
  for (; at < span.end; at++) {
    const code = text.charCodeAt(at);
    if (code !== 0x20 && code !== 0x09) return false;
  }
  return true;
}

/** Whether the immediately next line (no blank line between) underlines the candidate as a CommonMark Setext heading. */
function isAdjacentSetextHeading(text: string, candidate: Candidate): boolean {
  if (candidate.end >= text.length) return false;
  for (const span of linesFrom(text, candidate.end + 1, 1)) {
    return isSetextUnderline(text, span);
  }
  return false;
}

/** Whether the next non-blank line below the candidate underlines it as a Setext heading ("Page 1" over "------"). */
function isSetextHeading(text: string, candidate: Candidate): boolean {
  if (candidate.end >= text.length) return false;
  for (const span of linesFrom(text, candidate.end + 1, 1)) {
    if (isBlank(text, span)) continue;
    return isSetextUnderline(text, span);
  }
  return false;
}

/** Body content at an edge: structural Markdown or a Setext heading's text. */
function isBodyLine(text: string, candidate: Candidate): boolean {
  return isStructural(candidate) || isSetextHeading(text, candidate);
}

function isHeadingLine(line: string): boolean {
  return /^#{1,6}(?:\s|$)/u.test(line);
}

/** The line as printed: emphasis and list markers removed. Only ever called on a line of at most MAX_LINE_CHARS. */
function plainOf(raw: string): string {
  if (raw.length > MAX_LINE_CHARS) return "";
  const cleaned = raw.replace(/\u00ad/gu, "-").replace(/\uf6d9/gu, "©");
  const plain = stripMarkdownMarkers(cleaned).replace(/\s+/gu, " ").trim();
  return plain.length > MAX_PLAIN_CHARS ? "" : plain;
}

function romanValue(token: string): number | null {
  const values: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
  let total = 0;
  for (let i = 0; i < token.length; i++) {
    const value = values[token[i]!]!;
    const next = values[token[i + 1] ?? ""] ?? 0;
    total += value < next ? -value : value;
  }
  // Canonical numerals only ("iiii" and "vx" are words or noise).
  const canonical = [[100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]] as const;
  let rest = total;
  let out = "";
  for (const [value, glyph] of canonical) while (rest >= value) { out += glyph; rest -= value; }
  return out === token && total >= 1 && total <= 60 ? total : null;
}

/** A printed page label alone on its line; `bare` when it is only a number or a numeral, which needs more evidence. */
function pageLabelKind(plain: string): "labelled" | "bare" | null {
  if (PAGE_LABEL.test(plain) || DASHED_NUMBER.test(plain)) return "labelled";
  // "Order 901 Page 1" is the order's line (one order a page), not the page's footer.
  if (TRAILING_PAGE_LABEL.test(plain) && !PAGE_REFERENCE.test(plain) && !ID_LABEL.test(plain)) return "labelled";
  // "1/2" or "3 of 40" without a page word is a fraction, a ratio or a count: never a page label.
  if (BARE_NUMBER.test(plain)) {
    const value = Number.parseInt(plain, 10);
    // A four-digit value in this range reads as a year (a date field), not a page.
    return value >= 1 && !/^0/u.test(plain) && !(value >= 1800 && value <= 2100) ? "bare" : null;
  }
  // One-letter numerals ("i", "v", "x") are as often a check mark or a list marker.
  if (plain.length >= 2 && BARE_ROMAN.test(plain) && romanValue(plain) !== null) return "bare";
  return null;
}

function isCopyrightNotice(plain: string): boolean {
  // The © glyph opens nothing but a notice.
  if (/^©\s*\S/u.test(plain)) return true;
  if (COPYRIGHT_NOTICE.test(plain)) return true;
  // "(c) 2026 MVIDIA Corporation" and "(c) All rights reserved" are notices; "(c) 2000 units shall ship..." and
  // "(c) By signing, MVIDIA agrees..." are a contract's clause (c).
  const match = PAREN_C_NOTICE.exec(plain);
  if (!match) return false;
  return match[1] === undefined || !/(?:^|\s)\p{Ll}{4,}/u.test(match[2]!);
}

function isAttribution(plain: string, edge: DopplerFurnitureEdge): boolean {
  if (ATTRIBUTION_ANY_EDGE.some((rule) => rule.test(plain))) return true;
  return edge === "bottom" && (isCopyrightNotice(plain) || ATTRIBUTION_BOTTOM.some((rule) => rule.test(plain)));
}

/** The running-line key of an edge line: its letters and digits, each number replaced by `#`, with the numbers found. */
function runningKey(plain: string): { key: string; numbers: number[] } {
  const numbers = (plain.match(/\d{1,6}/gu) ?? []).map((n) => Number.parseInt(n, 10));
  return { key: furnitureKey(plain.replace(/\d+/gu, "#")).replace(/#/gu, "") + "#".repeat(numbers.length), numbers };
}

/**
 * Whether a line's numbers may advance with the page: never beside an identifier label (order, invoice, case numbers
 * advance with the page in a batch of one document a page, and are the content, page word or not: "Order 902 Page 2");
 * otherwise beside a page word always, and without one only within a few pages of the page number.
 */
function mayAdvanceWithPage(plain: string, offsets: readonly number[]): boolean {
  if (ID_LABEL.test(plain)) return false;
  if (PAGE_WORD.test(plain)) return true;
  return offsets.every((offset) => Math.abs(offset) <= MAX_ADVANCING_OFFSET);
}

interface RunningKeys {
  keys: Record<DopplerFurnitureEdge, Set<string>>;
  /** For each exact key, the first page (1-based) it was seen on at that edge: that occurrence stays in the body. */
  firstPage: Record<DopplerFurnitureEdge, Map<string, number>>;
}

const BACKTICK = 0x60;
const TILDE = 0x7e;
const DOLLAR = 0x24;
/**
 * The block open after a line: 0 for none, {@link OPEN_MATH} for a `$$` display-math block, or a code fence as its
 * character times 2^16 plus its length (a fence closes only on a line of the same character at least that long).
 */
const OPEN_MATH = -1;
const MAX_FENCE_LENGTH = 0xffff;

/** Whether `text[from, end)` holds a `$$` delimiter. */
function hasDisplayMathDelimiter(text: string, from: number, end: number): boolean {
  for (let i = from; i + 1 < end; i++) if (text.charCodeAt(i) === DOLLAR && text.charCodeAt(i + 1) === DOLLAR) return true;
  return false;
}

/** The open block after the line `text[start, end)`, given the one open before it. Reads the line once; allocates nothing. */
function openBlockAfterLine(text: string, start: number, end: number, open: number): number {
  // Inside display math only another `$$` matters; a fence line there is math.
  if (open === OPEN_MATH) return hasDisplayMathDelimiter(text, start, end) ? 0 : OPEN_MATH;
  let at = start;
  while (at < end && at - start < 4 && text.charCodeAt(at) === 0x20) at++;
  // Four spaces of indent: indented code (or a fence's content), never a delimiter.
  if (at - start > 3) return open;
  const code = at < end ? text.charCodeAt(at) : -1;
  let run = at;
  if (code === BACKTICK || code === TILDE) while (run < end && text.charCodeAt(run) === code) run++;
  const length = run - at;
  if (open !== 0) {
    // Inside a fence: only a run of its character at least as long as the opening, with nothing after it, closes it.
    if (code !== Math.floor(open / 0x10000) || length < open % 0x10000) return open;
    for (let i = run; i < end; i++) if (!isSpaceCode(text.charCodeAt(i))) return open;
    return 0;
  }
  if (length >= 3) {
    // A backtick fence's info string has no backtick ("```js```" is inline code, not a fence).
    if (code === BACKTICK) for (let i = run; i < end; i++) if (text.charCodeAt(i) === BACKTICK) return 0;
    return code * 0x10000 + Math.min(length, MAX_FENCE_LENGTH);
  }
  // "$$" opens display math unless the same line closes it ("$$x = 42$$").
  if (code === DOLLAR && at + 1 < end && text.charCodeAt(at + 1) === DOLLAR) return hasDisplayMathDelimiter(text, at + 2, end) ? 0 : OPEN_MATH;
  return 0;
}

/**
 * Per page, whether a code fence or a display-math block is open at its top and at its bottom (bit 1 and bit 2). Scans
 * line by line with indexOf (LF, CRLF and CR-only line endings alike): no match arrays and no per-line strings, however
 * many fence lines a page holds.
 */
function openBlockState(pages: readonly string[]): Uint8Array {
  const state = new Uint8Array(pages.length);
  let open = 0;
  pages.forEach((text, index) => {
    const startOpen = open !== 0;
    if (open !== 0 || text.includes("```") || text.includes("~~~") || text.includes("$$")) {
      // "\n", "\r\n" and a lone "\r" each end a line. The next of each is cached, so every character is read once.
      let nextLf = text.indexOf("\n");
      let nextCr = text.indexOf("\r");
      for (let start = 0; ;) {
        if (nextLf !== -1 && nextLf < start) nextLf = text.indexOf("\n", start);
        if (nextCr !== -1 && nextCr < start) nextCr = text.indexOf("\r", start);
        const end = nextLf === -1 ? (nextCr === -1 ? text.length : nextCr) : nextCr === -1 ? nextLf : Math.min(nextLf, nextCr);
        open = openBlockAfterLine(text, start, end, open);
        if (end >= text.length) break;
        start = end + (text.charCodeAt(end) === 0x0d && text.charCodeAt(end + 1) === 0x0a ? 2 : 1);
      }
    }
    state[index] = (startOpen ? 1 : 0) | (open !== 0 ? 2 : 0);
  });
  return state;
}

function edgeOpen(fences: Uint8Array, index: number, edge: DopplerFurnitureEdge): boolean {
  return (fences[index]! & (edge === "top" ? 1 : 2)) !== 0;
}

/**
 * Pass one. Running lines: per edge, the keys that recur often enough, exactly or as a number that advances with the page
 * (its value minus the page number is the same on most of the pages that carry it). Reads only each page's edge lines.
 */
function runningKeys(pages: readonly string[], fences: Uint8Array): RunningKeys {
  const result: RunningKeys = { keys: { top: new Set(), bottom: new Set() }, firstPage: { top: new Map(), bottom: new Map() } };
  let pagesWithText = 0;
  for (const text of pages) if (/\S/u.test(text)) pagesWithText++;
  if (pagesWithText < RUNNING_MIN_PAGES) return result;
  const needed = Math.max(RUNNING_MIN_PAGES, Math.min(RUNNING_ALWAYS_PAGES, Math.ceil(pagesWithText * RUNNING_MIN_SHARE)));
  for (const edge of ["top", "bottom"] as const) {
    const exact = new Map<string, number>();
    const numbered = new Map<string, Map<string, number>>();
    const first = result.firstPage[edge];
    pages.forEach((text, index) => {
      if (edgeOpen(fences, index, edge)) return;
      const seen = new Set<string>();
      for (const candidate of edgeCandidates(text, edge)) {
        if (isBodyLine(text, candidate)) continue;
        const plain = plainOf(candidate.raw!);
        if (plain.length > RUNNING_MAX_CHARS || repeatsAsBody(plain)) continue;
        const key = furnitureKey(plain);
        if (key.length < RUNNING_MIN_KEY_CHARS || seen.has(key)) continue;
        seen.add(key);
        exact.set(key, (exact.get(key) ?? 0) + 1);
        if (!first.has(key)) first.set(key, index + 1);
        const running = runningKey(plain);
        // A number that follows the page: the same offset from the page number for each of the line's numbers.
        if (running.numbers.length >= 1 && running.numbers.length <= 2 && running.key.replace(/#/gu, "").length >= RUNNING_MIN_KEY_CHARS - 2) {
          const offsets = running.numbers.map((n) => n - (index + 1));
          if (!mayAdvanceWithPage(plain, offsets)) continue;
          const joined = offsets.join(",");
          const byOffset = numbered.get(running.key) ?? new Map<string, number>();
          byOffset.set(joined, (byOffset.get(joined) ?? 0) + 1);
          numbered.set(running.key, byOffset);
        }
      }
    });
    for (const [key, count] of exact) if (count >= needed) result.keys[edge].add(`=${key}`);
    // Keys that never recurred need no first page.
    for (const key of [...first.keys()]) if (!result.keys[edge].has(`=${key}`)) first.delete(key);
    for (const [key, byOffset] of numbered) {
      // Only the page-following part of the number counts; another number on the line must stay fixed ("Form 990 (2022)").
      for (const [offsets, count] of byOffset) {
        if (count >= needed) result.keys[edge].add(`#${key}@${offsets}`);
      }
    }
  }
  return result;
}

/** An enumerated clause opener: "(c) ", "(12) ", "(iv) ". */
const ENUMERATED_CLAUSE = /^\([a-z0-9]{1,6}\)\s/iu;
/** A sentence: it ends in sentence punctuation and carries several lowercase words. */
const SENTENCE_END = /[.!?;]["'’”)]?$/u;

/**
 * Whether a line is body text even when it repeats at the same edge: an enumerated clause ("(c) By signing, ..."), a bare
 * fraction ("125/250") or a sentence. Forms and batches repeat their clauses and figures page after page; a running header
 * or footer is a title, never a clause.
 */
function repeatsAsBody(plain: string): boolean {
  if (ENUMERATED_CLAUSE.test(plain) || FRACTION.test(plain)) return true;
  if (!SENTENCE_END.test(plain)) return false;
  let lowercaseWords = 0;
  for (const word of plain.split(" ", 40)) if (/^\p{Ll}{3,}/u.test(word) && ++lowercaseWords >= 3) return true;
  return false;
}

function isRunning(plain: string, edge: DopplerFurnitureEdge, page: number, running: RunningKeys): boolean {
  const set = running.keys[edge];
  if (!set.size || plain.length > RUNNING_MAX_CHARS || repeatsAsBody(plain)) return false;
  const exactKey = furnitureKey(plain);
  if (set.has(`=${exactKey}`)) return running.firstPage[edge].get(exactKey) !== page;
  const parts = runningKey(plain);
  if (!parts.numbers.length) return false;
  const offsets = parts.numbers.map((n) => n - page);
  return mayAdvanceWithPage(plain, offsets) && set.has(`#${parts.key}@${offsets.join(",")}`);
}

interface Removal extends Span {
  line: PageFurnitureLine;
  bare: boolean;
  marginConfirmed?: boolean;
}

/**
 * Whether the page's text outside `removed` has at least `minChars` letters and digits (and a letter, when `needLetter`).
 * Reads chunk by chunk and stops as soon as it has seen enough.
 */
function keptBodyHas(text: string, removed: readonly Span[], minChars: number, needLetter: boolean): boolean {
  const sorted = [...removed].sort((a, b) => a.start - b.start);
  let chars = 0;
  let letter = !needLetter;
  let pos = 0;
  const scan = (from: number, to: number): boolean => {
    for (let at = from; at < to; at += EVIDENCE_CHUNK_CHARS) {
      const key = furnitureKey(text.slice(at, Math.min(to, at + EVIDENCE_CHUNK_CHARS)));
      chars += key.length;
      if (!letter && /\p{L}/u.test(key)) letter = true;
      if (chars >= minChars && letter) return true;
    }
    return false;
  };
  for (const span of sorted) {
    if (scan(pos, span.start)) return true;
    pos = Math.max(pos, span.end);
  }
  return scan(pos, text.length);
}

const VALUE_LABEL = /(?:[:=–-]|\b(?:total|subtotal|sum|amount|balance|due|qty|quantity|count|no\.?|nr\.?|number|price|tax|vat|fee|score|grade|age|year|items?|units?|pcs)\.?)$/iu;
const FIGURE = /^[-+(]?[$€£¥]?\s*\d[\d.,\s]*%?\)?$/u;
const FRACTION = /^\d{1,6}\s*\/\s*\d{1,6}$/u;

function isFigure(plain: string): boolean {
  return plain.length <= 40 && (FIGURE.test(plain) || FRACTION.test(plain));
}

/**
 * Whether a bare number is content: the nearest line inward is a label ("Total:", "Units") or a heading below a number at
 * the top (the chapter's number); or either neighbouring line is another figure (a column of figures), a provisional
 * removal included, so two numbers side by side ("42" above "73") keep each other.
 */
function bareNumberIsValue(text: string, number: Removal, removed: ReadonlyMap<number, Removal>): boolean {
  const inward: 1 | -1 = number.line.edge === "top" ? 1 : -1;
  const next = (span: Span, step: 1 | -1) => linesFrom(text, step === 1 ? span.end + 1 : span.start - 1, step);
  // Outward: only an adjacent figure counts (a label sits inward of its value).
  if (number.line.edge === "top" ? number.start > 0 : number.end < text.length) {
    for (const span of next(number, -inward as 1 | -1)) {
      if (isBlank(text, span)) continue;
      const line = candidateOf(text, span).raw;
      if (line !== null && isFigure(plainOf(line))) return true;
      break;
    }
  }
  if (number.line.edge === "top" ? number.end >= text.length : number.start === 0) return false;
  for (const span of next(number, inward)) {
    if (isBlank(text, span)) continue;
    const line = candidateOf(text, span).raw;
    // A long line is body prose: not a label, not a figure.
    if (line === null) return false;
    const plain = plainOf(line);
    if (isFigure(plain)) return true;
    // Other furniture between the number and the body (a running footer) is skipped.
    if (removed.has(span.start)) continue;
    // A number set just above a heading is that heading's chapter or section number, unless Doppler's
    // physical margin geometry explicitly confirmed it sits in the top margin band.
    if (number.line.edge === "top" && isHeadingLine(line) && !number.marginConfirmed) return true;
    return plain.length <= 40 && VALUE_LABEL.test(plain);
  }
  return false;
}

/** The page with `spans` (whole lines) cut out, blank lines trimmed from both ends. */
function cutLines(text: string, spans: readonly Span[]): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let pos = 0;
  for (const span of sorted) {
    parts.push(text.slice(pos, span.start));
    pos = span.end < text.length ? span.end + 1 : span.end;
  }
  parts.push(text.slice(pos));
  const cut = parts.join("");
  const bounds = blankLineBounds(cut);
  return cut.slice(bounds.start, bounds.end);
}

/** Where the first non-blank line starts and the last one ends. */
function blankLineBounds(text: string): Span {
  let start = text.length;
  for (const span of linesFrom(text, 0, 1)) if (!isBlank(text, span)) { start = span.start; break; }
  let end = start;
  for (const span of linesFrom(text, text.length, -1)) {
    if (span.end <= start) break;
    if (!isBlank(text, span)) { end = span.end; break; }
  }
  return { start, end };
}

/**
 * Split each page's furniture from its body. `pages` are page-separated Markdown pages (one entry per page, 1-based page
 * numbers by position). Pass one reads each page's edge lines only; pass two handles one page at a time. Untouched pages
 * come back as the same string; a changed page keeps the blank lines around its body as they were.
 */
export function splitPageFurniture(pages: readonly string[], options: PageFurnitureSplitOptions = {}): PageFurnitureSplit {
  const normalized = (text: string) => (text.includes("\r") ? text.replace(/\r\n?/gu, "\n") : text);
  const fences = openBlockState(pages);
  const running = runningKeys(pages.map(normalized), fences);
  const perPage = options.maxLinesPerPage ?? DEFAULT_MAX_LINES_PER_PAGE;
  let budget = Math.max(0, options.maxLines ?? Number.POSITIVE_INFINITY);
  // A single page cannot establish repetition. Require isolated, small line(s) near the physical edge
  // whose furnitureKey covers 100% of the candidate line (zero leftover body characters), while protecting
  // identifiers, footnotes, legal clauses, figures (except bare page numbers) and prose sentences.
  const margins = pages.length === 1
    ? (options.margins ?? []).slice(0, MAX_FURNITURE_LINES_PER_PAGE).map((m) => ({ m, key: furnitureKey(m.text.normalize("NFKC")) }))
    : [];
  function isQualifiedMargin(m: MarginHint, edge: DopplerFurnitureEdge, maxSizeOverride?: number): boolean {
    if (m.page !== 1 || m.edge !== edge) return false;
    const inPrimary = edge === "top" ? m.y1 <= 0.1 : m.y0 >= 0.9;
    const inExtended = edge === "top" ? m.y1 <= 0.12 : m.y0 >= 0.88;
    if (inPrimary) {
      const cap = maxSizeOverride ?? 1.1;
      return m.sizeRatio <= cap && (m.ruleSep || m.gapRatio >= 1.1);
    }
    if (inExtended) {
      const cap = Math.min(maxSizeOverride ?? 1.0, 1.0);
      return m.sizeRatio <= cap && (m.ruleSep || m.gapRatio >= 1.5);
    }
    return false;
  }
  function isProtectedFromMarginStrip(plain: string, edge: DopplerFurnitureEdge, allowBareNumber: boolean): boolean {
    if (VALUE_LABEL.test(plain) || ID_LABEL.test(plain)) return true;
    if (/\b\d{1,4}\s+(?:of|de|di|von|sur|z)\s+\d{1,4}\b/iu.test(plain) && !PAGE_WORD.test(plain)) return true;
    if (isFigure(plain) && !(allowBareNumber && pageLabelKind(plain) === "bare")) return true;
    if (edge === "bottom" && FOOTNOTE_OR_NOTE.test(plain)) return true;
    if (ENUMERATED_CLAUSE.test(plain)) return true;
    if (!isAttribution(plain, edge) && repeatsAsBody(plain)) return true;
    return false;
  }
  function consumeMarginCover(
    plain: string,
    edge: DopplerFurnitureEdge,
    opts: { allowBareNumber?: boolean; maxSizeRatio?: number } = {},
  ): boolean {
    if (!margins.length || isProtectedFromMarginStrip(plain, edge, opts.allowBareNumber === true)) return false;
    const targetKey = furnitureKey(plain);
    if (!targetKey) return false;
    const pool: Array<{ idx: number; key: string }> = [];
    for (let idx = 0; idx < margins.length; idx += 1) {
      const entry = margins[idx]!;
      if (!isQualifiedMargin(entry.m, edge, opts.maxSizeRatio)) continue;
      const mKey = entry.key;
      if (!mKey) continue;
      if (mKey === targetKey) {
        margins.splice(idx, 1);
        return true;
      }
      if (mKey.length < targetKey.length && targetKey.includes(mKey)) {
        pool.push({ idx, key: mKey });
      }
    }
    if (pool.length < 2) return false;
    // Quick length upper-bound: at most 4 hints may participate, so reject immediately if the top 4 cannot reach targetKey.
    const maxCover = pool.map((item) => item.key.length).sort((a, b) => b - a).slice(0, 4).reduce((sum, n) => sum + n, 0);
    if (maxCover < targetKey.length) return false;
    // Bounded exact-cover DFS (at most 8 hints/page, depth <= 4) with per-depth key dedup and (offset, mask) memoization
    // so repeated identical hints stay O(1) instead of exploring permutations.
    const used: number[] = [];
    const failedStates = new Set<number>();
    const dfs = (offset: number, depth: number, mask: number): boolean => {
      if (offset === targetKey.length) return used.length >= 2;
      if (depth >= 4) return false;
      const stateKey = (offset << 8) | mask;
      if (failedStates.has(stateKey)) return false;
      const triedKeys = new Set<string>();
      for (let pi = 0; pi < pool.length; pi += 1) {
        const bit = 1 << pi;
        if ((mask & bit) !== 0) continue;
        const item = pool[pi]!;
        if (triedKeys.has(item.key)) continue;
        triedKeys.add(item.key);
        if (!targetKey.startsWith(item.key, offset)) continue;
        used.push(item.idx);
        if (dfs(offset + item.key.length, depth + 1, mask | bit)) return true;
        used.pop();
      }
      failedStates.add(stateKey);
      return false;
    };
    if (!dfs(0, 0, 0)) return false;
    for (const idx of [...used].sort((a, b) => b - a)) margins.splice(idx, 1);
    return true;
  }
  const outPages: string[] = [];
  const outLines: PageFurnitureLine[] = [];

  pages.forEach((original, index) => {
    const page = index + 1;
    const pageBudget = Math.max(0, Math.min(budget, typeof perPage === "function" ? perPage(page) : perPage));
    if (pageBudget <= 0) { outPages.push(original); return; }
    const text = normalized(original);
    const removed = new Map<number, Removal>();
    for (const edge of ["top", "bottom"] as const) {
      if (edgeOpen(fences, index, edge)) continue;
      // Outermost first; the first body line stops the edge.
      for (const candidate of edgeCandidates(text, edge)) {
        if (removed.has(candidate.start)) break;
        if (isBodyLine(text, candidate)) {
          // Only allow sub-headings (`##`..`######`, sizeRatio <= 1.0) or auto-linked lines when backed by a physical MarginHint.
          const bypass = margins.length ? marginBypassPlain(text, candidate) : null;
          if (!bypass || !consumeMarginCover(bypass.plain, edge, { maxSizeRatio: bypass.isSubHeading ? 1.0 : undefined })) break;
          removed.set(candidate.start, {
            start: candidate.start, end: candidate.end,
            line: { page, edge, text: bypass.plain, kind: "margin" }, bare: false, marginConfirmed: true,
          });
          continue;
        }
        const plain = plainOf(candidate.raw!);
        if (furnitureKey(plain).length === 0) break;
        const label = pageLabelKind(plain);
        let marginConfirmed = false;
        let kind: PageFurnitureKind | null = null;
        if (label) {
          kind = "page-number";
          if (label === "bare" && margins.length) {
            marginConfirmed = consumeMarginCover(plain, edge, { allowBareNumber: true });
          }
        } else if (isAttribution(plain, edge)) {
          kind = "attribution";
        } else if (isRunning(plain, edge, page, running)) {
          kind = "running";
        } else if (consumeMarginCover(plain, edge)) {
          kind = "margin";
          marginConfirmed = true;
        }
        if (!kind) break;
        removed.set(candidate.start, { start: candidate.start, end: candidate.end, line: { page, edge, text: plain, kind }, bare: label === "bare", marginConfirmed });
      }
    }
    // Interior scan for unconsumed single-page margin hints (2-column split headers/footers) and standalone publisher download watermarks.
    // Fast pre-check guarantees zero extra scanning on multi-page docs without watermarks; skip if a cross-page fence/math block is open.
    const hasInteriorWatermarkCandidate = text.length <= 64_000 && /(?:downloaded from|single[- ]user licen)/i.test(text);
    if ((fences[index]! & 1) === 0 && ((margins.length > 0 && pages.length === 1 && text.length <= 64_000) || hasInteriorWatermarkCandidate)) {
      let openBlock = 0;
      let tableDepth = 0;
      for (const span of linesFrom(text, 0, 1)) {
        const lineLen = span.end - span.start;
        if (lineLen > 0) {
          // Track table boundaries on every line regardless of length (`text` is already bounded to 64 KiB above).
          const lineSlice = text.slice(span.start, span.end);
          const opens = (lineSlice.match(/<table\b/gi) ?? []).length;
          const closes = (lineSlice.match(/<\/table>/gi) ?? []).length;
          const prevOpen = openBlock;
          openBlock = openBlockAfterLine(text, span.start, span.end, openBlock);
          if (prevOpen !== 0 || openBlock !== 0 || tableDepth > 0 || opens > 0) {
            tableDepth = Math.max(0, tableDepth + opens - closes);
            continue;
          }
        }
        if (removed.has(span.start) || isBlank(text, span)) continue;
        if (removed.size >= pageBudget) break;
        const candidate = candidateOf(text, span);
        if (candidate.raw === null || candidate.indented) continue;
        if (hasInteriorWatermarkCandidate && !isBodyLine(text, candidate)) {
          const rawPlain = plainOf(candidate.raw);
          if (rawPlain && INTERIOR_WATERMARK.test(rawPlain)) {
            removed.set(span.start, { start: span.start, end: span.end, line: { page, edge: "bottom", text: rawPlain, kind: "attribution" }, bare: false });
            continue;
          }
        }
        if (margins.length > 0 && pages.length === 1) {
          const unwrapped = unwrapMarkdownLinks(candidate.raw);
          if (isBodyLine(text, { ...candidate, raw: unwrapped })) continue;
          const plain = plainOf(unwrapped);
          if (!plain) continue;
          for (const edge of ["top", "bottom"] as const) {
            if (!margins.some((entry) => entry.m.edge === edge)) continue;
            if (consumeMarginCover(plain, edge, { maxSizeRatio: 1.0 })) {
              removed.set(span.start, { start: span.start, end: span.end, line: { page, edge, text: plain, kind: "margin" }, bare: false, marginConfirmed: true });
              break;
            }
          }
        }
      }
    }
    if ([...removed.values()].some((item) => item.line.kind === "margin") &&
        !keptBodyHas(text, [...removed.values()], MIN_BODY_KEY_CHARS_FOR_BARE_NUMBER, true)) {
      for (const [start, item] of removed) if (item.line.kind === "margin") removed.delete(start);
    }
    const bare = [...removed.values()].filter((removal) => removal.bare);
    if (bare.length) {
      // Bare numbers need a real body around them; without one they may be the content (a list of figures, a total).
      const thinBody = !keptBodyHas(text, [...removed.values()], MIN_BODY_KEY_CHARS_FOR_BARE_NUMBER, true);
      const protectedStarts = bare.filter((removal) => thinBody || bareNumberIsValue(text, removal, removed)).map((removal) => removal.start);
      for (const start of protectedStarts) removed.delete(start);
    }
    // Never more than the page's budget (outermost lines first), and never an emptied page.
    const chosen = [...removed.values()].slice(0, pageBudget);
    if (!chosen.length || !keptBodyHas(text, chosen, 1, false)) {
      outPages.push(original);
      return;
    }
    budget -= chosen.length;
    // The blank lines around the page's body stay as they were (page breaks as the reader wrote them).
    const bounds = blankLineBounds(text);
    outPages.push(`${text.slice(0, bounds.start)}${cutLines(text, chosen)}${text.slice(bounds.end)}`);
    const ordered = [...chosen].sort((a, b) => (a.line.edge === b.line.edge ? a.start - b.start : a.line.edge === "top" ? -1 : 1));
    for (const { line } of ordered) outLines.push(line);
  });

  return { pages: outPages, lines: outLines };
}

/**
 * Split furniture from form-feed page-separated Markdown of `pageCount` pages. Returns null (nothing to do) when the text
 * does not split into exactly `pageCount` pages, since a page number then cannot be trusted, or when no line moved.
 * Pages are joined back with form feeds, as the readers write them. Reads at most `pageCount` form feeds: what follows
 * the last page is kept as it was when blank (trailing form feeds) and declines the split otherwise, never split apart.
 */
export function splitMarkdownPageFurniture(
  markdown: string,
  pageCount: number,
  options: PageFurnitureSplitOptions = {},
): { markdown: string; lines: PageFurnitureLine[] } | null {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) return null;
  const unified = markdown.includes("\r") ? markdown.replace(/\r\n/gu, "\n") : markdown;
  if (!/\S/u.test(unified)) return null;
  const pages: string[] = [];
  let tail = "";
  if (pageCount === 1) {
    if (!unified.includes("\f")) {
      pages.push(unified);
    } else {
      // Trailing blank text (form feeds included) is kept as it was, like the blank pages past a multi-page count.
      let end = unified.length;
      while (end > 0 && isSpaceCode(unified.charCodeAt(end - 1))) end--;
      tail = unified.slice(end);
      const body = unified.slice(0, end);
      // A form feed inside the one page reads as a line break; past a few of them the page count is not to be trusted.
      let feeds = 0;
      for (let at = body.indexOf("\f"); at !== -1; at = body.indexOf("\f", at + 1)) {
        if (++feeds > MAX_SINGLE_PAGE_FORM_FEEDS) return null;
      }
      pages.push(feeds ? body.replace(/\f/gu, "\n") : body);
    }
  } else {
    let start = 0;
    while (pages.length < pageCount) {
      const ff = unified.indexOf("\f", start);
      if (ff === -1) {
        // Fewer pages than the count.
        if (pages.length < pageCount - 1) return null;
        pages.push(unified.slice(start));
        break;
      }
      pages.push(unified.slice(start, ff));
      start = ff + 1;
      // Past the page count only blank pages may follow (what splitTextIntoPagesStrict tolerates); kept as they were.
      if (pages.length === pageCount) {
        tail = unified.slice(ff);
        if (/\S/u.test(tail)) return null;
      }
    }
  }
  const split = splitPageFurniture(pages, options);
  if (!split.lines.length) return null;
  return { markdown: split.pages.join("\f") + tail, lines: split.lines };
}

/**
 * The removed lines merged into a furniture document (`doppler-furniture/1`, what `furniture.jsonl` stores): `base`'s
 * lines first, then the split's. Null when the file could not hold every moved line (a page past the context's line cap,
 * the document past its line cap, or the serialized stream past {@link dopplerFurnitureByteBudget}): a moved line is
 * never dropped, so the caller keeps the body as it was.
 */
export function mergeSplitFurniture(
  base: DopplerFurnitureDocument | undefined,
  lines: readonly PageFurnitureLine[],
  pageCount: number,
): DopplerFurnitureDocument | null {
  const merged = [...(base?.lines ?? [])];
  const perPage = new Map<number, number>();
  for (const line of merged) perPage.set(line.page, (perPage.get(line.page) ?? 0) + 1);
  for (const line of lines) {
    const count = perPage.get(line.page) ?? 0;
    if (count >= Math.min(MAX_FURNITURE_LINES_PER_PAGE, MAX_FURNITURE_CONTEXT_LINES_PER_PAGE) || merged.length >= MAX_FURNITURE_LINES) return null;
    perPage.set(line.page, count + 1);
    merged.push({ page: line.page, edge: line.edge, text: line.text });
  }
  merged.sort((a, b) => a.page - b.page);
  const document: DopplerFurnitureDocument = {
    lines: merged,
    truncated: base?.truncated ?? false,
    linesDropped: base?.linesDropped ?? 0,
    complete: true,
    ...(base?.margins ? { margins: base.margins } : {}),
    ...(base?.marginsTruncated !== undefined ? { marginsTruncated: base.marginsTruncated } : {}),
  };
  return furnitureFitsByteBudget(document, pageCount) ? document : null;
}

/** Whether the serialized stream (exact UTF-8 bytes) fits the byte budget the reader enforces for `pageCount` pages. */
export function furnitureFitsByteBudget(document: DopplerFurnitureDocument, pageCount: number): boolean {
  return Buffer.byteLength(dopplerFurnitureJsonl(document), "utf8") <= dopplerFurnitureByteBudget(pageCount);
}

/** Lines a split may move from each page: what the furniture context can still show for it after another source's lines. */
export function furnitureBudgetByPage(base: DopplerFurnitureDocument | undefined): (page: number) => number {
  const used = new Map<number, number>();
  for (const line of base?.lines ?? []) used.set(line.page, (used.get(line.page) ?? 0) + 1);
  const cap = Math.min(DEFAULT_MAX_LINES_PER_PAGE, MAX_FURNITURE_LINES_PER_PAGE);
  return (page) => Math.max(0, cap - (used.get(page) ?? 0));
}

/** Total lines a split may still remove, under the furniture file's document cap. */
export function furnitureBudgetTotal(base: DopplerFurnitureDocument | undefined): number {
  return Math.max(0, MAX_FURNITURE_LINES - (base?.lines.length ?? 0));
}
