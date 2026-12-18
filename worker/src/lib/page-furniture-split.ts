import { furnitureKey, stripMarkdownMarkers } from "./page-furniture-context.js";
import { dopplerFurnitureRequested, MAX_FURNITURE_LINES, MAX_FURNITURE_LINES_PER_PAGE, type DopplerFurnitureDocument, type DopplerFurnitureEdge } from "./doppler-furniture.js";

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
 * - Each rule is precise rather than broad, since a moved line leaves the body (it stays in the metadata):
 *   - `page-number`: a printed page label alone on its line ("12", "- 12 -", "Page 3 of 40", "iv"); a bare number needs
 *     a page with a real body, and never leaves a page that would then hold only numbers.
 *   - `attribution`: publisher and download furniture with explicit wording ("Downloaded from ... on ...", "Please cite
 *     this article as", a copyright or "All rights reserved" footer, an ISSN/ISBN line, a journal volume and issue line, a
 *     bare DOI line, a form footer ending in "Page 2").
 *   - `running`: in a document of three or more pages, an edge line that recurs at the same edge on several pages, exactly
 *     or with a number that advances with the page (a running header that carries the page number). Headings never count:
 *     a repeated heading is a document's structure, not furniture.
 * - A page is never emptied: when every line would move, the page keeps them all.
 * - Table rows, HTML, images, math blocks and code fences are body content and never move.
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
  /** The pages' body Markdown, furniture removed; the same length as the input. */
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
const MAX_LINE_CHARS = 200;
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
const DEFAULT_MAX_LINES_PER_PAGE = 6;

const LABEL_WORDS = "page|pg\\.?|p\\.|pp\\.|pag\\.?|pág\\.?|página|pagina|seite|s\\.|strona|str\\.|sida|side|sivu|blz\\.?|oldal|стр\\.?|страница";
const PAGE_LABEL = new RegExp(`^(?:${LABEL_WORDS})\\s*\\d{1,4}(?:\\s*(?:of|von|de|di|z|av|af|из|sur|/)\\s*\\d{1,4})?$`, "iu");
const DASHED_NUMBER = /^[-–—]\s*\d{1,4}\s*[-–—]$/u;
const NUMBER_OF_NUMBER = /^\d{1,4}\s*(?:\/|of)\s*\d{1,4}$/iu;
const BARE_NUMBER = /^\d{1,4}$/u;
const BARE_ROMAN = /^[ivxlc]{1,7}$/u;
/** A short footer that ends in a page label: "Schedule A (Form 990) 2022 Page 2". */
const TRAILING_PAGE_LABEL = /^[^.!?]{1,100}\s(?:page|página|pagina|seite|strona|sida)\s+\d{1,4}(?:\s+(?:of|de|di|von|z)\s+\d{1,4})?$/iu;
/** A reference to another page in running text ("see page 4", "continued on page 2"), never furniture. */
const PAGE_REFERENCE = /\b(?:see|on|to|from|in|at|continued|cont\.|turn|this|that|next|previous|each|per|every)\s+(?:the\s+|this\s+|that\s+|next\s+|previous\s+)?(?:page|página|pagina|seite)\b/iu;

const ATTRIBUTION_ANY_EDGE: readonly RegExp[] = [
  /^downloaded (?:from|by|on|at)\b/iu,
  /\bdownloaded from\b.{1,160}\b(?:on|at)\b/iu,
  /^(?:please )?cite this (?:article|paper|chapter|document|publication)\b/iu,
  /^(?:e-?|print |online |digital )?issn\b/iu,
  /^isbn\b/iu,
  /^(?:vol\.?|volume)\s*\d{1,4}\s*[,.;]?\s*(?:no\.?|nr\.?|num\.?|number|issue|iss\.?)\s*\d{1,4}\b/iu,
  /^(?:doi\s*:?\s*|https?:\/\/(?:dx\.)?doi\.org\/)10\.\d{4,9}\/\S+$/iu,
  /\bsingle[- ]user licen[cs]e only\b/iu,
  /\bauthor manuscript\b.{0,40}\bavailable in pmc\b/iu,
];
const ATTRIBUTION_BOTTOM: readonly RegExp[] = [
  /^(?:©|\(c\)\s|copyright\b)/iu,
  /\ball rights reserved\.?$/iu,
];

/** Whether the host splits page furniture out of the body Markdown: on unless DOCSLURP_PAGE_FURNITURE_SPLIT is `off`, and
 * only while furniture context is on (DOCSLURP_DOPPLER_FURNITURE), since that is what keeps the removed lines readable. */
export function pageFurnitureSplitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DOCSLURP_PAGE_FURNITURE_SPLIT?.trim().toLowerCase() !== "off" && dopplerFurnitureRequested(env);
}

interface Candidate {
  index: number;
  plain: string;
}

/** Body content that never moves, whatever its text. */
function isStructuralLine(line: string): boolean {
  return line.startsWith("|") || line.startsWith("![") || line.startsWith("<") || line.startsWith("$$") ||
    line.startsWith("```") || line.startsWith("~~~") || line.startsWith("\\[");
}

function isHeading(line: string): boolean {
  return /^#{1,6}\s/u.test(line);
}

/** The line as printed: heading markers, emphasis and link targets removed (`[text](url)` reads as its text). */
function plainOf(line: string): string {
  const unlinked = line.replace(/!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/gu, "$1");
  return stripMarkdownMarkers(unlinked.replace(/^#{1,6}\s+/u, "")).replace(/\s+/gu, " ").trim();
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

/** A printed page label alone on its line; `bare` when it is only a number or numeral, which needs more evidence. */
function pageLabelKind(plain: string): "labelled" | "bare" | null {
  if (PAGE_LABEL.test(plain) || DASHED_NUMBER.test(plain) || NUMBER_OF_NUMBER.test(plain)) return "labelled";
  if (TRAILING_PAGE_LABEL.test(plain) && !PAGE_REFERENCE.test(plain)) return "labelled";
  if (BARE_NUMBER.test(plain)) {
    const value = Number.parseInt(plain, 10);
    // A four-digit value in this range reads as a year (a date field), not a page.
    return value >= 1 && !/^0/u.test(plain) && !(value >= 1800 && value <= 2100) ? "bare" : null;
  }
  // One-letter numerals ("i", "v", "x") are as often a check mark or a list marker.
  if (plain.length >= 2 && BARE_ROMAN.test(plain) && romanValue(plain) !== null) return "bare";
  return null;
}

function isAttribution(plain: string, edge: DopplerFurnitureEdge): boolean {
  if (ATTRIBUTION_ANY_EDGE.some((rule) => rule.test(plain))) return true;
  return edge === "bottom" && ATTRIBUTION_BOTTOM.some((rule) => rule.test(plain));
}

/** Indices of a page's non-empty lines at one edge, outermost first. */
function edgeCandidates(lines: readonly string[], edge: DopplerFurnitureEdge): Candidate[] {
  const out: Candidate[] = [];
  const step = edge === "top" ? 1 : -1;
  for (let i = edge === "top" ? 0 : lines.length - 1; i >= 0 && i < lines.length && out.length < EDGE_LINES; i += step) {
    const line = lines[i]!.trim();
    if (!line) continue;
    out.push({ index: i, plain: line });
  }
  return out;
}

/** The running-line key of an edge line: its letters and digits, each number replaced by `#`, with the numbers found. */
function runningKey(plain: string): { key: string; numbers: number[] } {
  const numbers = (plain.match(/\d{1,6}/gu) ?? []).map((n) => Number.parseInt(n, 10));
  return { key: furnitureKey(plain.replace(/\d+/gu, "#")).replace(/#/gu, "") + "#".repeat(numbers.length), numbers };
}

/**
 * Running lines: per edge, the keys that recur often enough, exactly or as a number that advances with the page (its
 * value minus the page number is the same on most of the pages that carry it).
 */
function runningKeys(pages: ReadonlyArray<readonly string[]>): Record<DopplerFurnitureEdge, Set<string>> {
  const result: Record<DopplerFurnitureEdge, Set<string>> = { top: new Set(), bottom: new Set() };
  const pagesWithText = pages.filter((lines) => lines.some((line) => line.trim())).length;
  if (pagesWithText < RUNNING_MIN_PAGES) return result;
  const needed = Math.max(RUNNING_MIN_PAGES, Math.min(RUNNING_ALWAYS_PAGES, Math.ceil(pagesWithText * RUNNING_MIN_SHARE)));
  for (const edge of ["top", "bottom"] as const) {
    const exact = new Map<string, number>();
    const numbered = new Map<string, Map<string, number>>();
    pages.forEach((lines, index) => {
      const seen = new Set<string>();
      for (const { plain: raw } of edgeCandidates(lines, edge)) {
        if (isStructuralLine(raw) || isHeading(raw)) continue;
        const plain = plainOf(raw);
        if (plain.length > RUNNING_MAX_CHARS) continue;
        const key = furnitureKey(plain);
        if (key.length < RUNNING_MIN_KEY_CHARS || seen.has(key)) continue;
        seen.add(key);
        exact.set(key, (exact.get(key) ?? 0) + 1);
        const running = runningKey(plain);
        // A number that follows the page: the same offset from the page number for each of the line's numbers.
        if (running.numbers.length >= 1 && running.numbers.length <= 2 && running.key.replace(/#/gu, "").length >= RUNNING_MIN_KEY_CHARS - 2) {
          const offsets = running.numbers.map((n) => n - (index + 1)).join(",");
          const byOffset = numbered.get(running.key) ?? new Map<string, number>();
          byOffset.set(offsets, (byOffset.get(offsets) ?? 0) + 1);
          numbered.set(running.key, byOffset);
        }
      }
    });
    for (const [key, count] of exact) if (count >= needed) result[edge].add(`=${key}`);
    for (const [key, byOffset] of numbered) {
      // Only the page-following part of the number counts; another number on the line must stay fixed ("Form 990 (2022)").
      for (const [offsets, count] of byOffset) {
        if (count >= needed) result[edge].add(`#${key}@${offsets}`);
      }
    }
  }
  return result;
}

function isRunning(plain: string, edge: DopplerFurnitureEdge, page: number, keys: Record<DopplerFurnitureEdge, Set<string>>): boolean {
  const set = keys[edge];
  if (!set.size || plain.length > RUNNING_MAX_CHARS) return false;
  if (set.has(`=${furnitureKey(plain)}`)) return true;
  const running = runningKey(plain);
  if (!running.numbers.length) return false;
  return set.has(`#${running.key}@${running.numbers.map((n) => n - page).join(",")}`);
}

/**
 * Split each page's furniture from its body. `pages` are page-separated Markdown pages (one entry per page, 1-based page
 * numbers by position). Pure and linear in the text: safe for documents of tens of thousands of pages.
 */
export function splitPageFurniture(pages: readonly string[], options: PageFurnitureSplitOptions = {}): PageFurnitureSplit {
  const pageLines = pages.map((page) => page.replace(/\r\n/gu, "\n").split("\n"));
  const keys = runningKeys(pageLines);
  const perPage = options.maxLinesPerPage ?? DEFAULT_MAX_LINES_PER_PAGE;
  let budget = Math.max(0, options.maxLines ?? Number.POSITIVE_INFINITY);
  const outPages: string[] = [];
  const outLines: PageFurnitureLine[] = [];

  pageLines.forEach((lines, index) => {
    const page = index + 1;
    const pageBudget = Math.max(0, Math.min(budget, typeof perPage === "function" ? perPage(page) : perPage));
    const removed = new Map<number, PageFurnitureLine>();
    if (pageBudget > 0) {
      for (const edge of ["top", "bottom"] as const) {
        // Outermost first; the first body line stops the edge.
        for (const candidate of edgeCandidates(lines, edge)) {
          if (removed.has(candidate.index)) break;
          const raw = candidate.plain;
          if (raw.length > MAX_LINE_CHARS || isStructuralLine(raw)) break;
          const plain = plainOf(raw);
          if (furnitureKey(plain).length === 0) break;
          // Explicit publisher wording moves even when a reader set it as a heading; a page label or a repeated line
          // set as a heading is the document's structure.
          const heading = isHeading(raw);
          const kind: PageFurnitureKind | null = !heading && pageLabelKind(plain) ? "page-number"
            : isAttribution(plain, edge) ? "attribution"
            : !heading && isRunning(plain, edge, page, keys) ? "running"
            : null;
          if (!kind) break;
          removed.set(candidate.index, { page, edge, text: plain, kind });
        }
      }
    }
    if (removed.size) {
      const kept = lines.filter((_, i) => !removed.has(i));
      const keptKey = furnitureKey(kept.join("\n"));
      const keptHasLetters = /\p{L}/u.test(keptKey);
      // Bare numbers need a real body around them; without one they may be the content (a list of figures, a total).
      const thinBody = keptKey.length < MIN_BODY_KEY_CHARS_FOR_BARE_NUMBER || !keptHasLetters;
      for (const [i, line] of removed) {
        if (line.kind !== "page-number" || pageLabelKind(line.text) !== "bare") continue;
        // A number under a label ("Total", "Amount due:") or in a column of figures is that label's value.
        if (thinBody || valueOfNeighbour(lines, i, line.edge, removed)) removed.delete(i);
      }
    }
    // Never more than the page's budget (outermost lines first), and never an emptied page.
    const chosen = [...removed.entries()].slice(0, pageBudget);
    const chosenIndexes = new Set(chosen.map(([i]) => i));
    const remaining = lines.filter((_, i) => !chosenIndexes.has(i));
    if (!chosen.length || !remaining.some((line) => furnitureKey(line).length > 0)) {
      outPages.push(pages[index]!);
      return;
    }
    budget -= chosen.length;
    outPages.push(trimBlankEdges(remaining).join("\n"));
    const ordered = chosen.map(([i, line]) => ({ i, line }))
      .sort((a, b) => (a.line.edge === b.line.edge ? a.i - b.i : a.line.edge === "top" ? -1 : 1));
    for (const { line } of ordered) outLines.push(line);
  });

  return { pages: outPages, lines: outLines };
}

const VALUE_LABEL = /(?:[:=–-]|\b(?:total|subtotal|sum|amount|balance|due|qty|quantity|count|no\.?|nr\.?|number|price|tax|vat|fee|score|grade|age|year|items?|units?|pcs)\.?)$/iu;
const FIGURE = /^[-+(]?[$€£¥]?\s*\d[\d.,\s]*%?\)?$/u;

/**
 * Whether the nearest body line inward of a bare number at index `i` says the number is content: a short line ending in
 * ":" or a word such as "Total" (the number is its value), another number (a column of figures), or, below a number at the
 * top, a heading (the number is the chapter's).
 */
function valueOfNeighbour(lines: readonly string[], i: number, edge: DopplerFurnitureEdge, removed: ReadonlyMap<number, unknown>): boolean {
  const step = edge === "bottom" ? -1 : 1;
  for (let j = i + step; j >= 0 && j < lines.length; j += step) {
    const line = lines[j]!.trim();
    if (!line || removed.has(j)) continue;
    // A number set just above a heading is that heading's chapter or section number.
    if (edge === "top" && isHeading(line)) return true;
    const plain = plainOf(line);
    if (FIGURE.test(plain)) return true;
    return plain.length <= 40 && VALUE_LABEL.test(plain);
  }
  return false;
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  return lines.slice(start, end);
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
  const unified = markdown.replace(/\r\n/gu, "\n");
  if (!unified.trim()) return null;
  const parts = pageCount === 1 ? [unified.replace(/\f/gu, "\n")] : unified.split("\f");
  // Trailing empty parts past the page count are what splitTextIntoPagesStrict tolerates; keep them as they were.
  const significant = [...parts];
  while (significant.length > pageCount && !significant[significant.length - 1]!.trim()) significant.pop();
  if (significant.length !== pageCount) return null;
  const split = splitPageFurniture(significant.map((part) => part.trim()), options);
  if (!split.lines.length) return null;
  const rebuilt = significant.map((part, index) => {
    const trimmedOriginal = part.trim();
    if (split.pages[index] === trimmedOriginal) return part;
    // Keep the page's own leading and trailing whitespace around the new body, so page breaks stay as written.
    const lead = part.slice(0, part.length - part.trimStart().length);
    const trail = part.slice(part.trimEnd().length);
    return `${lead}${split.pages[index]}${trail}`;
  });
  return { markdown: [...rebuilt, ...parts.slice(significant.length)].join("\f"), lines: split.lines };
}

/**
 * The removed lines merged into a furniture document (`doppler-furniture/1`, what `furniture.jsonl` stores): `base`'s
 * lines first, then the split's, each page under the reader's per-page cap and the document under its total cap.
 */
export function mergeSplitFurniture(base: DopplerFurnitureDocument | undefined, lines: readonly PageFurnitureLine[]): DopplerFurnitureDocument {
  const merged = [...(base?.lines ?? [])];
  const perPage = new Map<number, number>();
  for (const line of merged) perPage.set(line.page, (perPage.get(line.page) ?? 0) + 1);
  let truncated = base?.truncated ?? false;
  for (const line of lines) {
    const count = perPage.get(line.page) ?? 0;
    if (count >= MAX_FURNITURE_LINES_PER_PAGE || merged.length >= MAX_FURNITURE_LINES) { truncated = true; continue; }
    perPage.set(line.page, count + 1);
    merged.push({ page: line.page, edge: line.edge, text: line.text });
  }
  merged.sort((a, b) => a.page - b.page);
  return { lines: merged, truncated, linesDropped: base?.linesDropped ?? 0, complete: true };
}

/** Lines another source already holds for each page, so a split never removes more than the furniture file can keep. */
export function furnitureBudgetByPage(base: DopplerFurnitureDocument | undefined): (page: number) => number {
  const used = new Map<number, number>();
  for (const line of base?.lines ?? []) used.set(line.page, (used.get(line.page) ?? 0) + 1);
  return (page) => Math.max(0, Math.min(DEFAULT_MAX_LINES_PER_PAGE, MAX_FURNITURE_LINES_PER_PAGE - (used.get(page) ?? 0)));
}

/** Total lines a split may still remove, under the furniture file's document cap. */
export function furnitureBudgetTotal(base: DopplerFurnitureDocument | undefined): number {
  return Math.max(0, MAX_FURNITURE_LINES - (base?.lines.length ?? 0));
}
