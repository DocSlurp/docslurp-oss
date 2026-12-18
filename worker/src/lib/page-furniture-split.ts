import { furnitureKey, MAX_FURNITURE_CONTEXT_LINES_PER_PAGE, stripMarkdownMarkers } from "./page-furniture-context.js";
import {
  dopplerFurnitureByteBudget, dopplerFurnitureJsonl, dopplerFurnitureRequested, MAX_FURNITURE_LINES, MAX_FURNITURE_LINES_PER_PAGE,
  type DopplerFurnitureDocument, type DopplerFurnitureEdge,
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
 *   without outer pipes), list items, block quotes, HTML, images, links, inline and block math, indented code and fenced
 *   code (a fence left open across a page break protects the next page's top too).
 * - Each rule is precise rather than broad, since a moved line leaves the body (it stays in the metadata):
 *   - `page-number`: a printed page label alone on its line ("Page 3 of 40", "- 12 -", "p. 7"); a bare number or numeral
 *     ("12", "iv", "3/40") needs a page with a real body, never sits under a label or beside another figure, and an
 *     "N/M" label needs a plausible page total.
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

export type PageFurnitureKind = "page-number" | "running" | "attribution";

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
}

/** Non-empty lines at each edge that may be furniture. */
const EDGE_LINES = 3;
/** Longer lines are body text: never sliced, matched or stripped (bounds every regex below to short input). */
export const MAX_LINE_CHARS = 200;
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
/** Body-evidence scans read the kept text in chunks this long and stop once they have seen enough. */
const EVIDENCE_CHUNK_CHARS = 4096;

const LABEL_WORDS = "page|pg\\.?|p\\.|pp\\.|pag\\.?|pág\\.?|página|pagina|seite|s\\.|strona|str\\.|sida|side|sivu|blz\\.?|oldal|стр\\.?|страница";
const PAGE_LABEL = new RegExp(`^(?:${LABEL_WORDS})\\s*\\d{1,4}(?:\\s*(?:of|von|de|di|z|av|af|из|sur|/)\\s*\\d{1,4})?$`, "iu");
const DASHED_NUMBER = /^[-–—]\s*\d{1,4}\s*[-–—]$/u;
/** "3/40" or "3 of 40": a page label only with a plausible total, and as ambiguous as a bare number ("1/2" is a half). */
const NUMBER_OF_NUMBER = /^(\d{1,4})\s*(?:\/|of)\s*(\d{1,4})$/iu;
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

const ATTRIBUTION_ANY_EDGE: readonly RegExp[] = [
  /^downloaded (?:from|by|on|at)\b/iu,
  /^(?:please )?cite this (?:article|paper|chapter|document|publication)\b/iu,
  /^(?:e-?|print |online |digital )?issn\b/iu,
  /^isbn\b/iu,
  /\bsingle[- ]user licen[cs]e only\b/iu,
  /\bauthor manuscript\b.{0,40}\bavailable in pmc\b/iu,
];
/** Bottom edge only: alone at a page's top these are as often a citation or a cover line as furniture. */
const ATTRIBUTION_BOTTOM: readonly RegExp[] = [
  /^(?:vol\.?|volume)\s*\d{1,4}\s*[,.;]?\s*(?:no\.?|nr\.?|num\.?|number|issue|iss\.?)\s*\d{1,4}\b/iu,
  /^(?:doi\s*:?\s*|https?:\/\/(?:dx\.)?doi\.org\/)10\.\d{4,9}\/\S+$/iu,
  /\ball rights reserved\.?$/iu,
];
/**
 * A copyright notice: "(c)" or "Copyright" followed by a year (or "by"), or any line opening with "©". An enumerated clause ("(c) The buyer
 * shall...") or a section that merely says "Copyright." does not match; a "(c)" line also needs no running prose after it.
 */
const COPYRIGHT_NOTICE = /^(copyright\b\s*(?:©|\(c\))?|©|\(c\))\s*((?:19|20)\d{2}(?:\s*[-–,]\s*(?:19|20)\d{2})*|by\b)(.*)$/iu;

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
const FENCE_LINE = /^ {0,3}(?:```|~~~)/gmu;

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

function isHeadingLine(line: string): boolean {
  return /^#{1,6}(?:\s|$)/u.test(line);
}

/** The line as printed: emphasis and list markers removed. Only ever called on a line of at most MAX_LINE_CHARS. */
function plainOf(raw: string): string {
  if (raw.length > MAX_LINE_CHARS) return "";
  return stripMarkdownMarkers(raw).replace(/\s+/gu, " ").trim();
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

/**
 * A printed page label alone on its line; `bare` when it is only a number, a numeral or "N/M", which needs more evidence.
 * `page` is the line's 1-based page and `pageCount` the document's.
 */
function pageLabelKind(plain: string, page: number, pageCount: number): "labelled" | "bare" | null {
  if (PAGE_LABEL.test(plain) || DASHED_NUMBER.test(plain)) return "labelled";
  if (TRAILING_PAGE_LABEL.test(plain) && !PAGE_REFERENCE.test(plain)) return "labelled";
  const ofTotal = NUMBER_OF_NUMBER.exec(plain);
  if (ofTotal) {
    const n = Number.parseInt(ofTotal[1]!, 10);
    const m = Number.parseInt(ofTotal[2]!, 10);
    // A page total that fits this document, and a page number near this page; otherwise a fraction, a ratio or a count.
    return n >= 1 && m >= n && m <= Math.max(1, pageCount) * 2 && Math.abs(n - page) <= MAX_ADVANCING_OFFSET ? "bare" : null;
  }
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
  const match = COPYRIGHT_NOTICE.exec(plain);
  if (!match) return false;
  if (!/^\(c\)$/iu.test(match[1]!)) return true;
  // "(c) 2026 MVIDIA Corporation" is a notice; "(c) 2000 units shall ship..." is a contract's clause (c).
  const rest = match[3]!;
  return match[2]!.toLowerCase() === "by" || !/(?:^|\s)\p{Ll}{4,}/u.test(rest);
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
 * Whether a line's numbers may advance with the page: beside a page word always; otherwise only within a few pages of the
 * page number and never beside an identifier label (order, invoice, case numbers advance with the page in a batch of one
 * document a page, and are the content).
 */
function mayAdvanceWithPage(plain: string, offsets: readonly number[]): boolean {
  if (PAGE_WORD.test(plain)) return true;
  return offsets.every((offset) => Math.abs(offset) <= MAX_ADVANCING_OFFSET) && !ID_LABEL.test(plain);
}

interface RunningKeys {
  keys: Record<DopplerFurnitureEdge, Set<string>>;
  /** For each exact key, the first page (1-based) it was seen on at that edge: that occurrence stays in the body. */
  firstPage: Record<DopplerFurnitureEdge, Map<string, number>>;
}

/** Per page, whether a code fence is open at its top and at its bottom (bit 1 and bit 2). */
function fenceState(pages: readonly string[]): Uint8Array {
  const state = new Uint8Array(pages.length);
  let open = false;
  pages.forEach((text, index) => {
    const startOpen = open;
    const toggles = text.includes("```") || text.includes("~~~") ? (text.match(FENCE_LINE)?.length ?? 0) : 0;
    open = toggles % 2 === 1 ? !open : open;
    state[index] = (startOpen ? 1 : 0) | (open ? 2 : 0);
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
        if (isStructural(candidate)) continue;
        const plain = plainOf(candidate.raw!);
        if (plain.length > RUNNING_MAX_CHARS) continue;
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

function isRunning(plain: string, edge: DopplerFurnitureEdge, page: number, running: RunningKeys): boolean {
  const set = running.keys[edge];
  if (!set.size || plain.length > RUNNING_MAX_CHARS) return false;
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
    // A number set just above a heading is that heading's chapter or section number.
    if (number.line.edge === "top" && isHeadingLine(line)) return true;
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
  const fences = fenceState(pages);
  const running = runningKeys(pages.map(normalized), fences);
  const perPage = options.maxLinesPerPage ?? DEFAULT_MAX_LINES_PER_PAGE;
  let budget = Math.max(0, options.maxLines ?? Number.POSITIVE_INFINITY);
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
        if (removed.has(candidate.start) || isStructural(candidate)) break;
        const plain = plainOf(candidate.raw!);
        if (furnitureKey(plain).length === 0) break;
        const label = pageLabelKind(plain, page, pages.length);
        const kind: PageFurnitureKind | null = label ? "page-number"
          : isAttribution(plain, edge) ? "attribution"
          : isRunning(plain, edge, page, running) ? "running"
          : null;
        if (!kind) break;
        removed.set(candidate.start, { start: candidate.start, end: candidate.end, line: { page, edge, text: plain, kind }, bare: label === "bare" });
      }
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
 * Pages are joined back with form feeds, as the readers write them.
 */
export function splitMarkdownPageFurniture(
  markdown: string,
  pageCount: number,
  options: PageFurnitureSplitOptions = {},
): { markdown: string; lines: PageFurnitureLine[] } | null {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) return null;
  const unified = markdown.includes("\r") ? markdown.replace(/\r\n/gu, "\n") : markdown;
  if (!/\S/u.test(unified)) return null;
  const parts = pageCount === 1 ? [unified.replace(/\f/gu, "\n")] : unified.split("\f");
  // Trailing empty parts past the page count are what splitTextIntoPagesStrict tolerates; keep them as they were.
  let significant = parts.length;
  while (significant > pageCount && !/\S/u.test(parts[significant - 1]!)) significant--;
  if (significant !== pageCount) return null;
  const split = splitPageFurniture(parts.slice(0, significant), options);
  if (!split.lines.length) return null;
  return { markdown: [...split.pages, ...parts.slice(significant)].join("\f"), lines: split.lines };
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
  const document: DopplerFurnitureDocument = { lines: merged, truncated: base?.truncated ?? false, linesDropped: base?.linesDropped ?? 0, complete: true };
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
