import { splitTextIntoPagesStrict, type CanonicalDocument } from "@docslurp/shared";

/**
 * Page furniture (running headers, footers, page numbers) that a page's final read left out of the document text.
 *
 * Vision page reads omit running headers and footers so they do not repeat in every page's Markdown and chunk. Some of
 * that text still carries values a structured-extraction schema asks for (a form number, an invoice reference printed
 * only in the footer). The structured-extract stage reads the dropped lines from the canonical document as it stood
 * before vision reconciliation, and passes them to the model as page context next to the Markdown. The Markdown is
 * unchanged.
 */

/** Lines at each end of a page that may be furniture. */
const EDGE_LINES = 3;
const MAX_LINE_CHARS = 200;
const MAX_LINES_PER_PAGE = 4;
/**
 * A line counts as dropped only when most of its words are missing from the final page: a body line read again with
 * different formatting (LaTeX against Unicode math, bold, reflowed punctuation) still shares its words. Measured on 360
 * olmOCR page pairs (furniture-keeping read against #666's read): at 0.6 the kept lines are mostly running titles, author
 * lines, stamps and letterheads; a looser cutoff kept body equations.
 */
const MAX_WORD_COVERAGE = 0.6;
/** A cap on the context one model read gets, whatever the page count. */
export const MAX_FURNITURE_CHARS_PER_WINDOW = 4_000;

/** Letters and digits only, case-folded: formatting, punctuation and spacing differences between reads do not count. */
export function furnitureKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Words of two or more letters, and numbers. */
function furnitureWords(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}]{2,}|\p{N}+/gu) ?? [];
}

/** Each wanted page's lines in reading order, from one pass over the blocks (documents can have thousands of pages). */
function linesByPage(document: CanonicalDocument, pages: ReadonlySet<number>): Map<number, string[]> {
  const blocks = new Map<number, CanonicalDocument["blocks"]>();
  for (const block of document.blocks) {
    if (block.pageNumber === null || !pages.has(block.pageNumber)) continue;
    const list = blocks.get(block.pageNumber);
    if (list) list.push(block);
    else blocks.set(block.pageNumber, [block]);
  }
  const result = new Map<number, string[]>();
  for (const [pageNumber, list] of blocks) {
    result.set(pageNumber, list
      .sort((a, b) => a.order - b.order)
      .flatMap((block) => block.text.split("\n"))
      .map((line) => line.trim())
      .filter(Boolean));
  }
  return result;
}

interface PageText {
  key: string;
  words: Set<string>;
}

function pageText(text: string): PageText {
  return { key: furnitureKey(text), words: new Set(furnitureWords(text)) };
}

function isCandidateLine(line: string): boolean {
  if (line.length > MAX_LINE_CHARS) return false;
  // Table rows, images and HTML belong to the page body, not its furniture.
  if (line.startsWith("|") || line.startsWith("![") || line.startsWith("<") || line.startsWith("$$")) return false;
  return furnitureKey(line).length >= 3;
}

/**
 * For each changed page, the edge lines of the source (pre-reconciliation) page whose text is missing from the final
 * page. A page whose final text has no page-numbered blocks is compared with the whole final document instead, which
 * can only keep fewer lines.
 */
export function droppedPageFurniture(args: {
  source: CanonicalDocument;
  final: CanonicalDocument;
  pages: readonly number[];
  /**
   * Lines of a page as an earlier read saw it, for pages the source document has no text for: an image-only page read by
   * vision without a text read before it has an empty source page, while the first pass's OCR still printed its header.
   */
  fallbackLines?: ReadonlyMap<number, readonly string[]>;
}): Map<number, string[]> {
  const result = new Map<number, string[]>();
  const pages = new Set(args.pages.filter((page) => Number.isInteger(page) && page > 0));
  if (!pages.size) return result;
  // A page the final document withholds for PII is never given back as furniture.
  for (const block of args.final.blocks) {
    if (block.pageNumber !== null && (block.metadata as { piiWithheld?: unknown } | null)?.piiWithheld === true) pages.delete(block.pageNumber);
  }
  if (!pages.size) return result;
  const sourceLines = linesByPage(args.source, pages);
  const finalLines = linesByPage(args.final, pages);
  let wholeFinal: PageText | null = null;
  for (const pageNumber of [...pages].sort((a, b) => a - b)) {
    const own = sourceLines.get(pageNumber);
    const lines = own?.length ? own : [...(args.fallbackLines?.get(pageNumber) ?? [])];
    if (!lines.length) continue;
    const ownFinal = finalLines.get(pageNumber);
    const final = ownFinal?.length
      ? pageText(ownFinal.join("\n"))
      : (wholeFinal ??= pageText(args.final.blocks.map((block) => block.text).join("\n")));
    const finalKey = final.key;
    const finalWords = final.words;
    const edges = lines.length <= EDGE_LINES * 2
      ? lines.map((line, index) => ({ line, index }))
      : [...lines.slice(0, EDGE_LINES).map((line, index) => ({ line, index })),
        ...lines.slice(-EDGE_LINES).map((line, offset) => ({ line, index: lines.length - EDGE_LINES + offset }))];
    const kept: string[] = [];
    const seen = new Set<string>();
    for (const { line } of edges) {
      if (kept.length >= MAX_LINES_PER_PAGE) break;
      if (!isCandidateLine(line)) continue;
      const key = furnitureKey(line);
      if (seen.has(key) || finalKey.includes(key)) continue;
      const words = furnitureWords(line);
      if (!words.length || words.filter((word) => finalWords.has(word)).length / words.length >= MAX_WORD_COVERAGE) continue;
      seen.add(key);
      kept.push(line);
    }
    if (kept.length) result.set(pageNumber, kept);
  }
  return result;
}

/**
 * The context block appended to one model read: the furniture of the pages the read covers (every page when the read
 * has no page numbers), capped at {@link MAX_FURNITURE_CHARS_PER_WINDOW}, between markers that carry `marker`. The
 * caller explains the block in the trusted part of the prompt. Empty when there is none.
 */
export function furnitureContextForWindow(furniture: ReadonlyMap<number, readonly string[]>, windowPages: readonly number[], marker: string): string {
  if (!furniture.size) return "";
  const pages = windowPages.length ? windowPages : [...furniture.keys()].sort((a, b) => a - b);
  const lines: string[] = [];
  let chars = 0;
  outer: for (const pageNumber of pages) {
    for (const line of furniture.get(pageNumber) ?? []) {
      const entry = `Page ${pageNumber}: ${line}`;
      if (chars + entry.length > MAX_FURNITURE_CHARS_PER_WINDOW) break outer;
      lines.push(entry);
      chars += entry.length + 1;
    }
  }
  if (!lines.length) return "";
  return [`<<<page-furniture ${marker}>>>`, ...lines, `<<<end page-furniture ${marker}>>>`].join("\n");
}

/** The pages whose furniture lines contain `snippet` (letters and digits compared, as in {@link furnitureKey}). */
export function furniturePagesOf(furniture: ReadonlyMap<number, readonly string[]>, snippet: string): number[] {
  const key = furnitureKey(snippet);
  // Short snippets ("Inc", "2026") match too much to name a page.
  if (key.length < 6) return [];
  return [...furniture].filter(([, lines]) => lines.some((line) => furnitureKey(line).includes(key))).map(([page]) => page).sort((a, b) => a - b);
}

/** Each page's non-empty, trimmed lines from page-separated (form feed) Markdown; empty when the pages do not split. */
export function pageLinesFromMarkdown(markdown: string, pageCount: number): Map<number, string[]> {
  const pages = splitTextIntoPagesStrict(markdown, pageCount);
  const result = new Map<number, string[]>();
  pages?.forEach((text, index) => {
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length) result.set(index + 1, lines);
  });
  return result;
}
