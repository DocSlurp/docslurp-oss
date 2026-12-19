/**
 * Strict, bounded reader for Doppler's removed running headers and footers (`doppler-furniture/1`, `pdftomarkdown
 * --furniture-out`): JSON lines, one `header` line, one `line` line per removed line (`page`, `edge` top or bottom, `text`),
 * and a closing `end` line. The lines `pdftomarkdown` took out of the Markdown as page furniture, kept so structured
 * extraction can still read a value printed only there (a form number in a running header).
 *
 * Rules:
 * - Untrusted guest output, document text included. Parsed once on the host, by this reader only: a string or bytes within a
 *   byte budget that grows with the host's page count, ASCII only (the contract escapes everything else), at most
 *   {@link MAX_FURNITURE_LINES_PER_PAGE} lines a page, {@link MAX_FURNITURE_TEXT_CHARS} characters a line and
 *   {@link MAX_FURNITURE_LINES} lines a document, pages within the host's own count. A broken header refuses the stream;
 *   a malformed or excess line is dropped and counted, never repaired.
 * - Removed lines are context only. Optional single-page margin hints require independent body and exact-text checks. Structured extraction appends what it keeps between markers as
 *   untrusted content (lib/page-furniture-context.ts).
 * - Never stored as the guest wrote it: {@link dopplerFurnitureJsonl} re-serializes what the reader kept.
 */

export const DOPPLER_FURNITURE_SCHEMA = "doppler-furniture/1";
export const MAX_FURNITURE_LINES_PER_PAGE = 8;
export const MAX_FURNITURE_TEXT_CHARS = 512;
export const MAX_FURNITURE_LINES = 20_000;
/** Absolute byte ceiling of one document's stream: the provider's own cap (12 MiB); real running headers are short. */
export const MAX_FURNITURE_BYTES = 12 * 1024 * 1024;
/** Bytes of one line at most: the text, escaped to six characters a character in the worst case, plus the keys. */
const MAX_LINE_BYTES = MAX_FURNITURE_TEXT_CHARS * 6 + 128;
/** Lines the reader looks at, valid or not: padding cannot buy parse time beyond this. */
const MAX_STREAM_LINES = MAX_FURNITURE_LINES * 2 + 16;

export type DopplerFurnitureEdge = "top" | "bottom";

export interface DopplerFurnitureLine {
  page: number;
  edge: DopplerFurnitureEdge;
  text: string;
}

export interface MarginHint extends DopplerFurnitureLine {
  y0: number;
  y1: number;
  sizeRatio: number;
  gapRatio: number;
  ruleSep: boolean;
}

export interface DopplerFurnitureDocument {
  /** Kept in the body unless independently matched by the opt-in splitter. */
  margins?: MarginHint[];
  marginsTruncated?: boolean;
  /** Kept lines in stream order (page order as Doppler writes them). */
  lines: DopplerFurnitureLine[];
  /** Doppler hit one of its own caps (the `end` line's `truncated`), or this reader dropped lines past its caps. */
  truncated: boolean;
  /** Lines the reader dropped: malformed, outside the page count, over a cap, or after the end line. */
  linesDropped: number;
  /** The stream had its `end` line. */
  complete: boolean;
}

export type DopplerFurnitureRefusal = "unsupported-input" | "oversized" | "non-ascii" | "too-many-lines" | "header";

/** The byte budget of a document's stream: every page at its line cap, under an absolute ceiling. */
export function dopplerFurnitureByteBudget(pageCount: number): number {
  const lines = Math.min(MAX_FURNITURE_LINES, Math.max(1, pageCount) * MAX_FURNITURE_LINES_PER_PAGE);
  return Math.min(MAX_FURNITURE_BYTES, 4096 + (lines + (pageCount === 1 ? MAX_FURNITURE_LINES_PER_PAGE : 0)) * MAX_LINE_BYTES);
}

function record(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Parse `raw` (a string or bytes), bounded by `pageCount`, the host's own count. Never throws on its input.
 */
export function parseDopplerFurniture(raw: unknown, options: { pageCount: number }):
  | { ok: true; furniture: DopplerFurnitureDocument }
  | { ok: false; reason: DopplerFurnitureRefusal } {
  const pageCount = options.pageCount;
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) return { ok: false, reason: "unsupported-input" };
  const budget = dopplerFurnitureByteBudget(pageCount);
  let text: string;
  if (typeof raw === "string") {
    // A string longer than the budget in UTF-16 units is over it in bytes too.
    if (raw.length > budget) return { ok: false, reason: "oversized" };
    text = raw;
  } else if (raw instanceof Uint8Array) {
    if (raw.byteLength > budget) return { ok: false, reason: "oversized" };
    text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("latin1");
  } else {
    return { ok: false, reason: "unsupported-input" };
  }
  if (text.length > budget) return { ok: false, reason: "oversized" };
  // eslint-disable-next-line no-control-regex
  if (/[^\x09\x0a\x0d\x20-\x7e]/.test(text)) return { ok: false, reason: "non-ascii" };

  const lines: DopplerFurnitureLine[] = [];
  const margins: MarginHint[] = [];
  let marginsTruncated = false;
  const perPage = new Map<number, number>();
  let header = false;
  let complete = false;
  let truncated = false;
  let dropped = 0;
  let seen = 0;
  let start = 0;
  while (start < text.length) {
    let newline = text.indexOf("\n", start);
    if (newline === -1) newline = text.length;
    const raw = text.slice(start, newline);
    start = newline + 1;
    if (++seen > MAX_STREAM_LINES) return { ok: false, reason: "too-many-lines" };
    if (!raw.trim()) continue;
    const value = raw.length <= MAX_LINE_BYTES ? record(raw) : null;
    if (!header) {
      if (!value || value.type !== "header" || value.schema !== DOPPLER_FURNITURE_SCHEMA) return { ok: false, reason: "header" };
      header = true;
      continue;
    }
    if (complete || !value) { dropped++; continue; }
    if (value.type === "end") {
      complete = true;
      if (value.marginsTruncated === true || (margins.length || value.margins !== undefined) &&
          (value.margins !== margins.length || value.marginsTruncated !== false)) marginsTruncated = true;
      if (value.truncated === true) truncated = true;
      continue;
    }
    if (value.type !== "line" && value.type !== "margin") { dropped++; continue; }
    const { page, edge, text: lineText } = value;
    if (!Number.isSafeInteger(page) || (page as number) < 1 || (page as number) > pageCount ||
        (edge !== "top" && edge !== "bottom") || typeof lineText !== "string") {
      dropped++;
      continue;
    }
    // A line that is not well-formed UTF-16 (a lone surrogate) is dropped whole. NFKC folds full-width and other
    // compatibility look-alikes first, so `＜＜＜` cannot dodge the delimiter strip. Then every control, format,
    // surrogate, private-use and unassigned character, plus invisible fillers (combining grapheme joiner, Hangul
    // fillers, braille blank, variation selectors), reads as a space: a model reads what a person cannot see.
    // The context block's delimiters (`<<<`, `>>>`) never pass.
    // In a `u` regex, \p{Cs} matches only an unpaired surrogate.
    const trimmed = !/\p{Cs}/u.test(lineText)
      ? lineText.normalize("NFKC")
        .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu, " ")
        .replace(/<{3,}|>{3,}/g, " ").replace(/\s+/g, " ").trim()
      : "";
    if (!trimmed || trimmed.length > MAX_FURNITURE_TEXT_CHARS) { dropped++; continue; }
    if (value.type === "margin") {
      const { y0, y1, sizeRatio, gapRatio, ruleSep } = value;
      if (pageCount !== 1 || margins.length >= MAX_FURNITURE_LINES_PER_PAGE || trimmed.length > 200 ||
          typeof y0 !== "number" || typeof y1 !== "number" || !(0 <= y0 && y0 < y1 && y1 <= 1) ||
          typeof sizeRatio !== "number" || !(sizeRatio > 0 && sizeRatio <= 1.25) ||
          typeof gapRatio !== "number" || !(gapRatio >= 0 && gapRatio <= 99.9999) || typeof ruleSep !== "boolean") {
        dropped++;
        marginsTruncated = true;
        continue;
      }
      margins.push({ page: 1, edge, text: trimmed, y0, y1, sizeRatio, gapRatio, ruleSep });
      continue;
    }
    const count = perPage.get(page as number) ?? 0;
    if (count >= MAX_FURNITURE_LINES_PER_PAGE || lines.length >= MAX_FURNITURE_LINES) {
      dropped++;
      truncated = true;
      continue;
    }
    perPage.set(page as number, count + 1);
    lines.push({ page: page as number, edge, text: trimmed });
  }
  if (!header) return { ok: false, reason: "header" };
  return { ok: true, furniture: { lines, truncated, linesDropped: dropped, complete,
    ...(margins.length || marginsTruncated ? { margins, marginsTruncated: marginsTruncated || !complete || dropped > 0 } : {}),
  } };
}

/** What the reader kept, as canonical `doppler-furniture/1` lines (ASCII: JSON escapes the rest). */
export function dopplerFurnitureJsonl(furniture: DopplerFurnitureDocument): string {
  const ascii = (value: unknown) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const out = [ascii({ type: "header", schema: DOPPLER_FURNITURE_SCHEMA })];
  for (const line of furniture.lines) out.push(ascii({ type: "line", page: line.page, edge: line.edge, text: line.text }));
  for (const margin of furniture.margins ?? []) out.push(ascii({ type: "margin", ...margin }));
  out.push(ascii({ type: "end", lines: furniture.lines.length, truncated: furniture.truncated,
    ...(furniture.margins ? { margins: furniture.margins.length, marginsTruncated: !!furniture.marginsTruncated } : {}),
  }));
  return out.join("\n") + "\n";
}

/** The lines of each page, in stream order. */
export function dopplerFurnitureByPage(furniture: DopplerFurnitureDocument): Map<number, string[]> {
  const pages = new Map<number, string[]>();
  for (const line of furniture.lines) {
    const list = pages.get(line.page);
    if (list) list.push(line.text);
    else pages.set(line.page, [line.text]);
  }
  return pages;
}

/**
 * Whether to ask the provider for removed headers and footers (`SandboxedPdfJob.furniture`): on unless
 * DOCSLURP_DOPPLER_FURNITURE is `off`. A provider that cannot write them ignores the request.
 */
export function dopplerFurnitureRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DOCSLURP_DOPPLER_FURNITURE?.trim().toLowerCase() !== "off";
}
