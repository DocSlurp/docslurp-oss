import { recoverRowRun, splitProseTail, shiftedFigures } from "../lib/native-row-run.js";
import { preserveNativeLabels } from "../lib/native-table-labels.js";
/**
 * HTML tables in vision-model page transcriptions: read in the parser VM, validated and rendered on the host.
 *
 * The page transcription prompts let a model write a table with merged cells or a multi-row header as an HTML `<table>`.
 * Model output is untrusted (the page image can carry instructions), so its HTML is parsed only by the VM guest
 * (`vision-tables-guest.ts`, parse5) in the service profile. The host never tokenizes, entity-decodes or builds a tree
 * from model text: it checks the guest's typed result (contiguous offsets into the page, integer spans, bounded
 * strings, and no table-family tag start anywhere in a verbatim `keep` segment, Markdown code included), then renders
 * each table itself from that data:
 *
 * - elements `table`, `thead`, `tbody`, `tr`, `th`, `td` only, attributes `rowspan`/`colspan` only;
 * - cell text with controls, lone surrogates and noncharacters removed, whitespace collapsed, `& < > "` escaped;
 * - geometry checked on the typed grid: a rectangle whose spans never overlap and at most MAX_COLUMNS wide. Overlapping
 *   spans fall back to plain cells in the affected section when widths agree. Short rows are padded and a grid
 *   wider than MAX_COLUMNS becomes plain text lines;
 * - a table larger than the app renderer accepts (RENDER_MAX_CHARS characters / RENDER_MAX_TAGS tags) becomes a GFM
 *   pipe table, so every kept table renders.
 * Text never leaves an HTML block as Markdown syntax or raw HTML: GFM cells, text outside cells, raw regions and
 * plain-text fallbacks go through escapeMarkdownText (`& < >` as entities, other punctuation backslash-escaped), so a
 * cell's `[x](url)`, `**b**`, `` `c` ``, `<b>`, `<https://…>`, `#`, `>`, `-` or `1.` stays text.
 * (GFM's autolink literals are the one exception a renderer applies after escapes: a bare `https://…`, `www.…` or
 * `name@host.tld` in a GFM cell is still linked, as it is anywhere else in page text; only those schemes can form.)
 * No text is ever dropped: a region the guest could not rebuild without truncating or dropping something (`raw`, with a
 * reason) is kept as its own source, escaped the same way, and counted in `stats.rawRegions` / `stats.rawReasons`.
 * Everything outside a table region is copied verbatim except table-family tags: a stray one, or one inside Markdown
 * code or a pipe-table row, is escaped (`&lt;`). There is no code exemption: whether text is code depends on the whole
 * stored document (an earlier page can leave a fence or a `<pre>` HTML block open), so the host never trusts a per-page
 * claim that a table tag is inert (council round 4 M1). A code sample that shows table markup reads `&lt;table>`.
 *
 * Fail closed: if the VM path is unavailable or its result is invalid, the page's table tags are escaped (the model's
 * text is kept, as text). The service profile never falls back to parsing on the host.
 *
 * Only tables are rebuilt. Raw HTML outside a table in model output is passed through as written, exactly as before
 * this pass existed: its safety rests on every consumer's own allow-list (the app renders Markdown with `skipHtml` and
 * rebuilds tables from its own parse5 allow-list; artifacts are served as text/markdown or under `default-src 'none'`;
 * the SDK widget uses textContent). Do not describe or rely on this pass as a general HTML sanitizer.
 */
import { formatLogError } from "@docslurp/shared/error-details";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readGuestResultText } from "../lib/guest-result.js";

import { escapeMarkdownCellText } from "@docslurp/shared";

import { corroborateTableIdentifiers } from "../lib/table-region-identifiers.js";
import { alignHeaderSpans, joinSymbolColumns, repairTableStructure, splitSideBySideTables, type TableStructureRepair } from "../lib/table-structure-repair.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import type { CommandRunner } from "../tools/runner.js";
import { resolveScriptsDir } from "../tools/scripts-dir.js";
import {
  readVisionTablesBatch,
  visionTableShapesBatch,
  VISION_TABLE_MAX_CELLS,
  VISION_TABLE_MAX_PAGE_CHARS,
  VISION_TABLE_MAX_EXTRA,
  VISION_TABLE_MAX_PAGES,
  VISION_TABLE_MAX_REGION_CHARS,
  VISION_TABLE_MAX_REGION_RESULT_BYTES,
  VISION_TABLE_MAX_ROWS,
  VISION_TABLE_RAW_REASONS,
  VISION_TABLE_MAX_SPAN,
  VISION_TABLE_MAX_TEXT_CHARS,
  type VisionTableCell,
  type VisionTablePageResult,
  type VisionTableRawReason,
  type VisionTableRow,
  type VisionTableShape,
} from "./vision-tables-guest.js";
import { GUEST_NODE_FLAGS } from "../sandbox/guest-node-flags.js";

export const MAX_COLUMNS = 100;
/** The app's chat/inspector/embed table renderer refuses a table above either bound (chat-html-tables.ts). */
export const RENDER_MAX_CHARS = 524_288;
export const RENDER_MAX_TAGS = 24_576;
/** Grid slots a table's spans may cover before its spans are dropped (bounds host geometry work). */
const MAX_SLOTS = 200_000;
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 64 * 1024 * 1024;

// End of text delimits a tag name too: a page ending `<table` becomes a live tag once pages are joined (`\f` in the
// stored artifact, a blank line in exports) and the next page supplies its attributes (council round 5 M2).
const HAS_TABLE_MARKUP = /<\/?(?:table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col)(?:[\s/>]|$)/i;
const TABLE_FAMILY = /<(\/?(?:table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col)(?=[\s/>]|$))/gi;
/**
 * DocSlurp's reserved comment markers (`<!-- docslurp:visual … -->`, chart-export/markdown.ts) in model text, broken the
 * way the export's own backstop breaks them: text projections strip markers, so one inside a tag name would re-join it
 * after this check (council round 5 M3). Only the export, after this step, writes real markers.
 * Linear: the optional slash owns the blanks after it, so no two blank runs are adjacent.
 */
const RESERVED_MARKER = /<!--(?=[ \t]*(?:\/[ \t]*)?docslurp:)/gi;
export const neutralizeReservedMarkers = (text: string) => /docslurp:/i.test(text) ? text.replace(RESERVED_MARKER, "<!\u200b--") : text;

/** Fail-closed fallback: every table-family tag's `<` escaped, so the model's table renders as text. */
export function escapeVisionTableTags(text: string): string {
  return text.replace(TABLE_FAMILY, "&lt;$1");
}

export const escapeHtmlText = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Text that renders as itself in CommonMark/GFM: `& < >` become entities (so no raw HTML reaches the stored Markdown, even
 * for an API, MCP or export reader that never parses Markdown) and every other ASCII punctuation character is
 * backslash-escaped (CommonMark allows escaping any of them), so no link, image, emphasis, code span, raw HTML, autolink,
 * entity, heading, quote, list marker, thematic break, table pipe or `$` math delimiter can form. Letters, digits, spaces
 * and newlines are kept.
 */
export const escapeMarkdownText = escapeMarkdownCellText;

/** Controls (C0, DEL, C1), lone surrogates and noncharacters out; whitespace collapsed. */
export function cleanCellText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}]/gu, " ").replace(/\s+/g, " ").trim();
}

export interface VisionTableStats {
  /** `tables` counts the tables rendered: a read split into the tables printed side by side counts each of them. */
  pages: number; tables: number; spansDropped: number; gfm: number; textFallback: number; escapedPages: number;
  /** Regions kept as their own escaped source because a rebuild would have cut text, by reason. */
  rawRegions: number; rawReasons: Partial<Record<VisionTableRawReason, number>>;
  vmMs: number; vmCalls: number;
  /** Empty cells filled from the page's text layer (fillCoveredCells): text the image does not show, such as under a box. */
  coveredCellsFilled?: number;
  /** Structure repairs the rows themselves corroborated (lib/table-structure-repair.ts): spans, symbol columns, splits. */
  structureRepairs?: number;
  /** The same repairs by kind; the counts add up to `structureRepairs`. */
  structureRepairKinds?: Partial<Record<TableStructureRepair, number>>;
}
const STRUCTURE_REPAIR_KINDS: readonly TableStructureRepair[] = ["header-span", "symbol-column", "side-by-side"];
/** Structure repair counts for a log line (counts only, never cell text): `structureRepairs=3 header-span=1 symbol-column=2 side-by-side=0`. */
export function formatStructureRepairs(stats: Pick<VisionTableStats, "structureRepairs" | "structureRepairKinds">): string {
  return [`structureRepairs=${stats.structureRepairs ?? 0}`, ...STRUCTURE_REPAIR_KINDS.map((kind) => `${kind}=${stats.structureRepairKinds?.[kind] ?? 0}`)].join(" ");
}
const emptyStats = (): VisionTableStats => ({ pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 });
const RAW_REASONS = new Set<string>(VISION_TABLE_RAW_REASONS);

class InvalidResult extends Error {}
const isInt = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const isText = (value: unknown): value is string => typeof value === "string" && value.length <= VISION_TABLE_MAX_TEXT_CHARS;

function validRows(rows: unknown): VisionTableRow[] {
  if (!Array.isArray(rows) || rows.length > VISION_TABLE_MAX_ROWS) throw new InvalidResult("rows");
  let cells = 0;
  for (const row of rows as Array<Partial<VisionTableRow>>) {
    if (!row || typeof row.head !== "boolean" || !Array.isArray(row.cells)) throw new InvalidResult("row");
    cells += row.cells.length;
    if (cells > VISION_TABLE_MAX_CELLS) throw new InvalidResult("cells");
    for (const cell of row.cells as Array<Partial<VisionTableCell>>) {
      if (!cell || typeof cell.h !== "boolean" || !isInt(cell.rs, 1, VISION_TABLE_MAX_SPAN) || !isInt(cell.cs, 1, VISION_TABLE_MAX_SPAN) || !isText(cell.t)) throw new InvalidResult("cell");
    }
  }
  return rows as VisionTableRow[];
}

// ── Covered cells: text the page's text layer holds and its image does not show ──

/** A filled value is at most this long: a cell's value, never a paragraph. */
const COVERED_CELL_MAX_CHARS = 160;
/** At most this many text-layer lines are compared (a page's worth); later ones are not. */
const COVERED_CELL_MAX_LINES = 2_000;
/** Text-layer characters compared per page at most: hidden text cannot make the comparison slow. */
const COVERED_CELL_MAX_LAYER_CHARS = 200_000;
/** A line longer than this is prose, never a table row with one covered cell. */
const COVERED_CELL_MAX_LINE_CHARS = 400;
const WORD = /[\p{L}\p{N}]+/gu;
const LETTER = /\p{L}/gu;
const flat = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim();
const words = (value: string) => value.toLowerCase().match(WORD) ?? [];

/**
 * A text-layer line as plain words: list, heading and table-row punctuation dropped (a Markdown pipe row reads as its cells),
 * emphasis markers dropped only at word edges (`snake_case_id` keeps its underscores) and Markdown escapes undone.
 */
function layerLine(line: string): string {
  return flat(line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)/, "")
    .replace(/(?:^|\s)\|(?=\s|$)/g, " ")
    .replace(/(^|\s)[*_`]+|(?<!\\)[*_`]+(?=\s|$)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1"));
}

/** A page's text layer prepared once for every table on it: each kept line with its lower-case form (same length). */
export interface CoveredTextLayer { lines: ReadonlyArray<{ line: string; lower: string }> }

export function prepareCoveredTextLayer(textLayer: string): CoveredTextLayer | null {
  const lines: Array<{ line: string; lower: string }> = [];
  let chars = 0;
  for (const raw of textLayer.split("\n", COVERED_CELL_MAX_LINES)) {
    chars += raw.length;
    if (chars > COVERED_CELL_MAX_LAYER_CHARS) break;
    if (raw.length > COVERED_CELL_MAX_LINE_CHARS) continue;
    const line = layerLine(raw);
    const lower = line.toLowerCase();
    // A line whose lower case changes length (such as "İ") cannot be sliced by the lower-case anchors: it is skipped.
    if (line && lower.length === line.length) lines.push({ line, lower });
  }
  return lines.length ? { lines } : null;
}

/** An anchor that cannot match by accident: at least two words, or one word of four letters or more. */
function strongAnchor(anchor: string): boolean {
  return words(anchor).length >= 2 || (anchor.match(LETTER)?.length ?? 0) >= 4;
}

/**
 * Fills a read table's empty cell from the page's text layer, when the image did not show what the layer holds (a value
 * under a drawn box: content under a cosmetic cover is shown). A body row qualifies when exactly one of its cells is empty (no
 * span) and the others are not; its value is what remains of the one text-layer line that starts with the row's cells before
 * the empty one and ends with those after it. The leading cells must form a strong anchor (a first-column empty cell needs
 * strong trailing cells), and header rows never fill. It is filled only when that value is short, is not on the read page
 * already, and at least half its words appear nowhere on the read page: a value the image showed elsewhere, or prose the read
 * also holds, is never moved into the table. Ambiguous rows (several lines match with different values) stay empty.
 * Works on the guest's typed cells: the host never parses model markup.
 */
export function fillCoveredCells(
  rows: VisionTableRow[], textLayer: string | CoveredTextLayer | null, readPage: string,
): { rows: VisionTableRow[]; filled: number } {
  const layer = typeof textLayer === "string" ? prepareCoveredTextLayer(textLayer) : textLayer;
  if (!layer) return { rows, filled: 0 };
  const pageFlat = flat(readPage).toLowerCase();
  const pageWords = new Set(words(flat(readPage)));
  let filled = 0;
  const out = rows.map((row) => {
    // A header row (every filled cell a header) never fills: an empty corner cell is a layout gap, not a covered value.
    if (row.head || row.cells.length < 2 || row.cells.every((cell) => cell.h || !flat(cell.t))) return row;
    const empty = row.cells.flatMap((cell, index) => (flat(cell.t) ? [] : [index]));
    if (empty.length !== 1) return row;
    const at = empty[0]!;
    if (row.cells[at]!.rs !== 1 || row.cells[at]!.cs !== 1) return row;
    const before = flat(row.cells.slice(0, at).map((cell) => cell.t).join(" ")).toLowerCase();
    const after = flat(row.cells.slice(at + 1).map((cell) => cell.t).join(" ")).toLowerCase();
    if (before ? !strongAnchor(before) : !strongAnchor(after)) return row;
    const values = new Set<string>();
    for (const { line, lower } of layer.lines) {
      if (lower.length > before.length + after.length + COVERED_CELL_MAX_CHARS + 2) continue;
      if (before && !lower.startsWith(`${before} `)) continue;
      if (after && !lower.endsWith(` ${after}`)) continue;
      const value = line.slice(before.length, line.length - after.length).trim();
      if (value) values.add(value);
      if (values.size > 1) return row;
    }
    if (values.size !== 1) return row;
    const value = [...values][0]!;
    const valueWords = words(value);
    if (!valueWords.length || value.length > COVERED_CELL_MAX_CHARS || pageFlat.includes(value.toLowerCase())) return row;
    if (valueWords.filter((word) => !pageWords.has(word)).length * 2 < valueWords.length) return row;
    filled += 1;
    return { ...row, cells: row.cells.map((cell, index) => (index === at ? { ...cell, t: value } : cell)) };
  });
  return { rows: filled ? out : rows, filled };
}

interface Placed { row: number; col: number; rs: number; cs: number; cell: VisionTableCell }
interface Grid { width: number; placed: Placed[]; spansDropped: boolean }

/** Occupied-slot placement of one section; null when spans overlap or the grid is too wide or too large. */
function place(rows: VisionTableRow[], spans: boolean): { width: number; placed: Placed[]; filled: number[] } | null {
  const occupied: Array<Set<number>> = rows.map(() => new Set());
  const placed: Placed[] = [];
  let width = 0;
  let slots = 0;
  for (let r = 0; r < rows.length; r++) {
    let col = 0;
    for (const cell of rows[r]!.cells) {
      while (occupied[r]!.has(col)) col += 1;
      const rs = spans ? Math.min(cell.rs, rows.length - r) : 1;
      const cs = spans ? cell.cs : 1;
      if (col + cs > MAX_COLUMNS) return null;
      slots += rs * cs;
      if (slots > MAX_SLOTS) return null;
      for (let rr = r; rr < r + rs; rr++) for (let cc = col; cc < col + cs; cc++) {
        if (occupied[rr]!.has(cc)) return null;
        occupied[rr]!.add(cc);
      }
      placed.push({ row: r, col, rs, cs, cell });
      col += cs;
      width = Math.max(width, col);
    }
  }
  return { width, placed, filled: occupied.map((set) => set.size) };
}

/**
 * Header and body cannot span into one another. If only one section has overlapping spans, keep the other
 * section intact when its complete rows agree with the repaired width. Otherwise use the plain grid fallback.
 */
function buildGrid(sections: VisionTableRow[][]): (Grid & { sections: Placed[][]; padded: VisionTableRow[][] }) | null {
  const original = sections.map(rows => place(rows, true));
  for (const preserve of [true, false]) {
    const placedSections = sections.map((rows, i) => preserve && original[i] ? original[i] : place(rows, false));
    if (placedSections.some(p => !p)) return null;
    const width = Math.max(0, ...placedSections.map(p => p!.width));
    const dropped = !preserve || original.some(p => !p);
    if (preserve && dropped && placedSections.some(p => p!.width !== width || p!.filled.some(n => n !== width))) continue;

    let addedBlanks = false;
    const padded = sections.map((rows, s) => rows.map((row, r) => {
      const missing = width - placedSections[s]!.filled[r]!;
      const cells = preserve && original[s] ? row.cells : row.cells.map(c => ({ ...c, rs: 1, cs: 1 }));
      if (!missing) return cells === row.cells ? row : { head: row.head, cells };
      addedBlanks = true;
      const blanks = Array.from({ length: missing }, () => ({ h: row.head, rs: 1, cs: 1, t: "" }));
      return { head: row.head, cells: [...cells, ...blanks] };
    }));
    const final = addedBlanks ? padded.map((rows) => place(rows, true)) : placedSections;
    if (final.some((p, i) => p === null || (padded[i]!.length > 0 && (p.width !== width || p.filled.some((n) => n !== width))))) continue;
    return { width, placed: final.flatMap((p) => p!.placed), sections: final.map((p) => p!.placed), padded, spansDropped: dropped };
  }
  return null;
}

function renderHtml(sections: Placed[][], rowCounts?: number[]): string | null {
  const parts = ["<table>\n"];
  let remaining = RENDER_MAX_CHARS - "<table>\n</table>".length;
  let tags = 2;
  for (const [index, placed] of sections.entries()) {
    if (!placed.length) continue;
    const tag = index === 0 ? "thead" : "tbody";
    const rowCount = rowCounts?.[index];
    if (rowCount !== undefined) {
      remaining -= `<${tag}>\n</${tag}>\n`.length + rowCount * "<tr></tr>\n".length;
      tags += 2 + 2 * rowCount + 2 * placed.length;
      if (remaining < 0 || tags > RENDER_MAX_TAGS) return null;
    }

    const rows: string[][] = Array.from({ length: rowCount ?? 0 }, () => []);
    for (const { row, rs, cs, cell } of placed) {
      const cellTag = cell.h ? "th" : "td";
      const html = `<${cellTag}${rs > 1 ? ` rowspan="${rs}"` : ""}${cs > 1 ? ` colspan="${cs}"` : ""}>${escapeHtmlText(cleanCellText(cell.t))}</${cellTag}>`;
      if (rowCount !== undefined) {
        remaining -= html.length;
        if (remaining < 0) return null;
      }
      (rows[row] ??= []).push(html);
    }
    parts.push(`<${tag}>\n`);
    for (const cells of rows) parts.push(`<tr>${(cells ?? []).join("")}</tr>\n`);
    parts.push(`</${tag}>\n`);
  }
  parts.push("</table>");
  return parts.join("");
}

const gfmCell = (text: string) => escapeMarkdownText(cleanCellText(text));
/** Text outside an HTML block: whitespace-collapsed, then inert Markdown. */
const inertText = (text: string) => escapeMarkdownText(cleanCellText(text));

function renderGfm(width: number, sections: Placed[][], rowCounts: number[]): string {
  const lines: string[] = [];
  let offset = 0;
  const grid: string[][] = [];
  sections.forEach((placed, s) => {
    for (let r = 0; r < rowCounts[s]!; r++) grid.push(Array.from({ length: width }, () => ""));
    for (const p of placed) grid[offset + p.row]![p.col] = gfmCell(p.cell.t);
    offset += rowCounts[s]!;
  });
  grid.forEach((row, index) => {
    lines.push(`| ${row.join(" | ")} |`);
    if (index === 0) lines.push(`|${" --- |".repeat(width)}`);
  });
  return lines.join("\n");
}

/**
 * Keep explicit covered rows only when the unmodified table forms a complete rectangle and fits the renderer's
 * RENDER_MAX_CHARS and RENDER_MAX_TAGS bounds. Larger ordinary tables use the established repair/GFM fallback.
 */
function renderExactTable(rows: VisionTableRow[]): string | null {
  const rendered = renderSections(rows, false);
  return "markup" in rendered ? rendered.markup : null;
}

/**
 * A region table's rows as markup: exactly as read when every row of both sections fills the same width, else with the
 * header slips a read makes repaired (repairRegionRows, then alignHeaderSpans unless `alignSpans` is off) when that makes it exact. With
 * `padShortRows`, a table still uneven has its short rows closed with empty cells at their end (renderSections). The
 * refusal is the as-read one.
 */
function renderRegionTable(rows: VisionTableRow[], padShortRows: boolean, alignSpans = true):
  { rows: VisionTableRow[]; markup: string; padded: boolean; repaired?: true } | { refused: RegionTableRefusal } {
  const exact = renderSections(rows, false);
  if (!("refused" in exact)) return exact;
  const repaired = repairRegionRows(rows);
  if (repaired) {
    const rendered = renderSections(repaired, false);
    if (!("refused" in rendered)) return { ...rendered, repaired: true };
  }
  // A header span past the width every body row agrees on is shortened before any row is closed with empty cells.
  for (const candidate of !alignSpans ? [] : repaired ? [repaired, rows] : [rows]) {
    const aligned = alignHeaderSpans(candidate);
    if (!aligned) continue;
    const rendered = renderSections(aligned, false);
    if (!("refused" in rendered)) return { ...rendered, repaired: true };
  }
  if (!padShortRows) return exact;
  if (repaired) {
    const rendered = renderSections(repaired, true);
    if (!("refused" in rendered)) return { ...rendered, repaired: true };
  }
  const padded = renderSections(rows, true);
  return "refused" in padded ? exact : padded;
}

/** At most this many short rows are tried in one table (repairRegionRows); past them the table is left as read. */
const REPAIR_MAX_ROWS = 16;
/** Tables past this many slots are never repaired: the repairs re-place the table, and a refusal is safe. */
const REPAIR_MAX_SLOTS = 4000;

const isBlankCell = (cell: VisionTableRow["cells"][number]) => !cell.t.trim();

/**
 * A region table's rows with the header slips a vision read makes repaired, or null when none applies. A repair moves a
 * header label to where the read's own spans put it, or drops an empty cell; a data row is never moved. Applied only to
 * a table that does not render as read:
 * - Rows of header cells right after the header join it while a header cell's row span reaches them (a sub-header
 *   row the read put in the body).
 * - A header cell's row span past the end of the header ends there (the body row below holds its own cell).
 * - A row wider than most rows loses empty cells at its end, down to that width.
 * - A header row short of the table's width: the leftmost single-column header or blank cells ending on the row above span one more
 *   row when that exactly fills the gap and puts every label of the row under a header spanning several columns (a
 *   corner the read gave one row span too few).
 * - A header row of numbers (years) one cell short, over a body whose first column holds no numbers: an empty header
 *   cell starts it (the corner the read left out).
 */
function repairRegionRows(input: VisionTableRow[]): VisionTableRow[] | null {
  const slots = input.reduce((sum, row) => sum + row.cells.reduce((cells, cell) => cells + cell.rs * cell.cs, 0), 0);
  if (slots > REPAIR_MAX_SLOTS) return null;
  let changed = false;
  const rows = input.map((row) => ({ head: row.head, cells: row.cells.map((cell) => ({ ...cell })) }));
  let firstBody = rows.findIndex((row) => !row.head);
  if (firstBody > 0) {
    // A header cell's span still reaching past the header's end says the header goes on.
    const reach = () => Math.max(...rows.slice(0, firstBody).flatMap((row, index) => row.cells.map((cell) => index + cell.rs)));
    while (firstBody < rows.length && reach() > firstBody && rows[firstBody]!.cells.length > 0 && rows[firstBody]!.cells.every((cell) => cell.h)) {
      rows[firstBody]!.head = true;
      firstBody += 1;
      changed = true;
    }
  }
  const sectionsOf = () => {
    const body = rows.findIndex((row) => !row.head);
    return body < 0 ? [rows, [] as VisionTableRow[]] : [rows.slice(0, body), rows.slice(body)];
  };
  // Only the header's: past the body's end, a span may mean the read left out a row.
  const [head, rest] = sectionsOf();
  if (rest!.length) head!.forEach((row, index) => row.cells.forEach((cell) => {
    if (cell.rs > head!.length - index) { cell.rs = head!.length - index; changed = true; }
  }));
  const placeAll = () => sectionsOf().map((section) => place(section, true));
  let placed = placeAll();
  if (placed.some((section) => !section)) return changed ? rows : null;
  // Over-wide rows: trailing empty cells beyond the width most rows fill.
  const filled = placed.flatMap((section) => section!.filled);
  const counts = new Map<number, number>();
  for (const width of filled) counts.set(width, (counts.get(width) ?? 0) + 1);
  const modal = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
  let trimmed = false;
  filled.forEach((width, r) => {
    const cells = rows[r]!.cells;
    let excess = width - modal;
    while (excess > 0 && cells.length > 1) {
      const last = cells.at(-1)!;
      if (!isBlankCell(last) || last.rs !== 1 || last.cs > excess) break;
      cells.pop();
      excess -= last.cs;
      trimmed = true;
    }
  });
  if (trimmed) {
    changed = true;
    placed = placeAll();
    if (placed.some((section) => !section)) return rows;
  }
  const width = Math.max(...placed.map((section) => section!.width));
  const header = sectionsOf()[0]!;
  let current = placed[0]!;
  let tries = 0;
  for (let r = 0; r < header.length; r++) {
    const missing = width - current.filled[r]!;
    if (missing <= 0) continue;
    if (++tries > REPAIR_MAX_ROWS) break;
    const fits = (again: ReturnType<typeof place>) => again !== null && again.width === width && again.filled[r] === width;
    // Leftmost header or blank cells ending on the row above, filling the gap exactly.
    // A column group (colspan) is never extended: its own sub-labels would move under the next group.
    const ending = current.placed.filter((p) => p.row + p.rs === r && p.cs === 1 && (p.cell.h || isBlankCell(p.cell))).sort((a, b) => a.col - b.col);
    let sum = 0;
    let take = 0;
    while (take < ending.length && sum < missing) sum += ending[take++]!.cs;
    if (sum === missing && take > 0) {
      const chosen = ending.slice(0, take);
      for (const p of chosen) p.cell.rs += 1;
      const again = place(header, true);
      if (fits(again) && underGroups(again!.placed, r)) {
        current = again!;
        changed = true;
        continue;
      }
      for (const p of chosen) p.cell.rs -= 1;
    }
    // A header row of numbers missing its corner: an empty header cell starts it.
    const row = header[r]!;
    const body = rows.filter((other) => !other.head && other.cells.length > 0);
    if (missing === 1 && row.cells.length > 0 && NUMERIC_CELL.test(row.cells[0]!.t.trim()) && body.length > 0 &&
        body.every((other) => !NUMERIC_CELL.test(other.cells[0]!.t.trim()))) {
      const before = row.cells;
      row.cells = [{ h: true, rs: 1, cs: 1, t: "" }, ...before];
      const again = place(header, true);
      if (fits(again)) {
        current = again!;
        changed = true;
      } else row.cells = before;
    }
  }
  return changed ? rows : null;
}

/** Every cell of header row `r` lies under one header cell of an earlier row spanning several columns (a column group). */
function underGroups(placed: Placed[], r: number): boolean {
  const groups = placed.filter((p) => p.row < r && p.cs > 1);
  return placed.filter((p) => p.row === r).every((p) => groups.some((g) => g.col <= p.col && p.col + p.cs <= g.col + g.cs));
}

/**
 * Rows as markup. Exact (`padShortRows` false): every row of both sections fills the same width. With `padShortRows`, a
 * row that ends short of the table's width is closed with empty cells at its end, the only change. Spans that overlap, a
 * rowspan past its section and a header row after the body refuse the table, as does a table past the renderer's bounds.
 */
function renderSections(rows: VisionTableRow[], padShortRows: boolean):
  { rows: VisionTableRow[]; markup: string; padded: boolean } | { refused: RegionTableRefusal } {
  const firstBody = rows.findIndex((row) => !row.head);
  let sections = firstBody < 0 ? [rows, []] : [rows.slice(0, firstBody), rows.slice(firstBody)];
  if (!rows.length) return { refused: "empty" };
  if (sections[1]!.some((row) => row.head)) return { refused: "head-after-body" };
  if (sections.some((section) => section.some((row, index) => row.cells.some((cell) => cell.rs > section.length - index)))) {
    return { refused: "rowspan-past-section" };
  }
  let placed = sections.map((section) => place(section, true));
  if (placed.some((section) => !section)) return { refused: "overlapping-spans" };
  const width = Math.max(...placed.map((section) => section!.width));
  if (!width) return { refused: "empty" };
  let padded = false;
  if (placed.some((section) => section!.filled.some((count) => count !== width))) {
    if (!padShortRows) return { refused: "uneven-rows" };
    // Placement fills a row's first free slots, so empty cells appended to a short row close it at the right edge.
    sections = sections.map((section, s) => section.map((row, r) => {
      const missing = width - placed[s]!.filled[r]!;
      // A header row (in thead, or all header cells) is closed with header cells, any other row with data cells.
      const h = row.head || (row.cells.length > 0 && row.cells.every((cell) => cell.h));
      return missing > 0 ? { head: row.head, cells: [...row.cells, ...Array.from({ length: missing }, () => ({ h, rs: 1, cs: 1, t: "" }))] } : row;
    }));
    placed = sections.map((section) => place(section, true));
    if (placed.some((section, s) => !section || (sections[s]!.length > 0 && section.width !== width) || section.filled.some((count) => count !== width))) {
      return { refused: "uneven-rows" };
    }
    padded = true;
  }
  const markup = renderHtml(placed.map((section) => section!.placed), sections.map((section) => section.length));
  return markup === null ? { refused: "too-large" } : { rows: [...sections[0]!, ...sections[1]!], markup, padded };
}

/** At most this many rows are described in a refused table's shape (regionTableShape); the rest are counted. */
const SHAPE_MAX_ROWS = 40;
const NUMERIC_CELL = /^[\s$€£¥(+\-−–]*\d[\d.,%\s)]*$/u;

/**
 * A refused region table's shape without its text, for the refusal log: one entry per row, `h` (thead) or `b` (body),
 * each cell `_` (empty), `n` (a number) or `t` (other text), upper case for a header cell, then `:colspan` and `^rowspan`
 * past 1, and `=filled/width` when the row's placed width falls short of the table's.
 */
export function regionTableShape(rows: VisionTableRow[]): string {
  const firstBody = rows.findIndex((row) => !row.head);
  const sections = firstBody < 0 ? [rows, []] : [rows.slice(0, firstBody), rows.slice(firstBody)];
  const placed = sections.map((section) => place(section, true));
  const width = Math.max(0, ...placed.map((section) => section?.width ?? 0));
  const filled = placed.flatMap((section, s) => section ? section.filled : sections[s]!.map(() => -1));
  const described = rows.slice(0, SHAPE_MAX_ROWS).map((row, r) => {
    const cells = row.cells.map((cell) => {
      const text = cell.t.trim();
      const kind = !text ? "_" : NUMERIC_CELL.test(text) ? "n" : "t";
      return (cell.h ? kind.toUpperCase() : kind) + (cell.cs > 1 ? `:${cell.cs}` : "") + (cell.rs > 1 ? `^${cell.rs}` : "");
    }).join(",");
    const short = filled[r]! >= 0 && filled[r]! !== width ? `=${filled[r]}/${width}` : "";
    return `${row.head ? "h" : "b"}[${cells}]${short}`;
  });
  return `w${width} ${described.join(" ")}${rows.length > SHAPE_MAX_ROWS ? ` +${rows.length - SHAPE_MAX_ROWS}` : ""}`;
}

function renderTable(rows: VisionTableRow[], stats: VisionTableStats): string {
  if (rows.some((row) => row.cells.length === 0)) {
    const exact = renderExactTable(rows);
    if (exact !== null) {
      stats.tables += 1;
      return exact;
    }
  }
  const sections = [rows.filter((r) => r.head && r.cells.length), rows.filter((r) => !r.head && r.cells.length)];
  if (!sections[0]!.length && !sections[1]!.length) return "";
  stats.tables += 1;
  const grid = buildGrid(sections);
  if (!grid) {
    // Wider than any renderer keeps: every cell's text, one row per line.
    stats.textFallback += 1;
    return [...sections[0]!, ...sections[1]!].map((row) => row.cells.map((c) => inertText(c.t)).filter(Boolean).join(" \\| ")).filter(Boolean).join("\n\n");
  }
  if (grid.spansDropped) stats.spansDropped += 1;
  const html = renderHtml(grid.sections);
  if (html !== null && html.length <= RENDER_MAX_CHARS && (html.match(/</g)?.length ?? 0) <= RENDER_MAX_TAGS) return html;
  stats.gfm += 1;
  return renderGfm(grid.width, grid.sections, grid.padded.map((s) => s.length));
}

const LINE_END = new Set(["\n", "\r", "\u2028", "\u2029"]);
/**
 * A raw region's text without the spaces and tabs at the edges of its lines or the newlines at its own edges. One pass:
 * a pattern anchored at the end of a line rescans a long run of blanks inside one from each of its characters.
 */
function trimRawBlock(text: string): string {
  const out: string[] = [];
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && !LINE_END.has(text[i]!)) continue;
    let from = lineStart;
    let to = i;
    while (from < to && (text[from] === " " || text[from] === "\t")) from += 1;
    while (to > from && (text[to - 1] === " " || text[to - 1] === "\t")) to -= 1;
    out.push(text.slice(from, to));
    if (i < text.length) out.push(text[i]!);
    lineStart = i + 1;
  }
  const joined = out.join("");
  let from = 0;
  let to = joined.length;
  while (from < to && joined[from] === "\n") from += 1;
  while (to > from && joined[to - 1] === "\n") to -= 1;
  return joined.slice(from, to);
}

/** Render one page from the guest's result; throws InvalidResult on any contract violation. */
function renderPage(text: string, result: VisionTablePageResult, stats: VisionTableStats, textLayerText?: string | null): string {
  if (result === null) {
    // The guest saw no table markup; the host's own presence check must agree.
    if (HAS_TABLE_MARKUP.test(text)) throw new InvalidResult("missed markup");
    return text;
  }
  if (result === false) { stats.escapedPages += 1; return escapeVisionTableTags(text); }
  if (!Array.isArray(result) || result.length > 2 * text.length + 1) throw new InvalidResult("segments");
  // `keep` copies source verbatim, so it must hold no table-family tag start at all (the same pattern the fallback
  // escapes; one linear regex pass, no HTML or Markdown parsing). A tag in code is escaped by the guest too (`lt`), so a
  // keep over any table tag, in code or not, is a contract violation (fail closed), however well-formed its offsets are.
  const tagStarts: number[] = [];
  let textLayer: CoveredTextLayer | null | undefined;
  for (const match of text.matchAll(TABLE_FAMILY)) tagStarts.push(match.index);
  let nextTag = 0;
  let cursor = 0;
  const out: string[] = [];
  // The last two characters written: a rope's slice would flatten it on every table (quadratic on many tables).
  let tail = "";
  const write = (part: string) => { if (!part) return; out.push(part); tail = part.length >= 2 ? part.slice(-2) : (tail + part).slice(-2); };
  for (const segment of result) {
    if (!segment || !isInt(segment.from, 0, text.length) || segment.from !== cursor || !isInt(segment.to, segment.from + 1, text.length)) throw new InvalidResult("offsets");
    cursor = segment.to;
    while (nextTag < tagStarts.length && tagStarts[nextTag]! < segment.from) nextTag += 1;
    if (segment.k === "keep") {
      if (nextTag < tagStarts.length && tagStarts[nextTag]! < segment.to) throw new InvalidResult("keep holds table markup");
      write(text.slice(segment.from, segment.to));
      continue;
    }
    if (segment.k === "lt") {
      if (segment.to !== segment.from + 1 || text[segment.from] !== "<") throw new InvalidResult("lt");
      write("&lt;");
      continue;
    }
    if ((segment.k !== "table" && segment.k !== "raw") || !/^<table(?:[\s/>]|$)/i.test(text.slice(segment.from, segment.from + 7))) throw new InvalidResult("kind");
    let block: string;
    if (segment.k === "raw") {
      // Kept as its own source, every character, as inert text: a rebuild would have had to cut something.
      if (typeof segment.reason !== "string" || !RAW_REASONS.has(segment.reason)) throw new InvalidResult("raw reason");
      stats.rawRegions += 1;
      stats.rawReasons[segment.reason] = (stats.rawReasons[segment.reason] ?? 0) + 1;
      // Line-edge whitespace goes too, so an indented line cannot become a code block (which would show the escapes).
      block = trimRawBlock(escapeMarkdownText(text.slice(segment.from, segment.to)));
    } else {
      let rows = validRows(segment.rows);
      if (!Array.isArray(segment.extra) || segment.extra.length > VISION_TABLE_MAX_EXTRA || !segment.extra.every(isText)) throw new InvalidResult("extra");
      if (textLayerText) {
        textLayer ??= prepareCoveredTextLayer(textLayerText);
        const covered = fillCoveredCells(rows, textLayer, text);
        rows = covered.rows;
        if (covered.filled) stats.coveredCellsFilled = (stats.coveredCellsFilled ?? 0) + covered.filled;
      }
      // One read table may be several printed side by side: each is rendered as its own table, in reading order.
      const { tables, repairs } = repairTableStructure(rows);
      if (repairs.length) {
        stats.structureRepairs = (stats.structureRepairs ?? 0) + repairs.length;
        const kinds = stats.structureRepairKinds ??= {};
        for (const repair of repairs) kinds[repair] = (kinds[repair] ?? 0) + 1;
      }
      const table = tables.map((part) => renderTable(part, stats)).filter(Boolean).join("\n\n");
      const extra = segment.extra.map(inertText).filter(Boolean).join("\n\n");
      block = [table, extra].filter(Boolean).join("\n\n");
    }
    if (!block) continue;
    // A table is a block: a blank line on each side keeps it and the Markdown around it intact.
    const lead = out.length === 0 || tail === "\n\n" ? "" : tail.endsWith("\n") ? "\n" : "\n\n";
    const rest = text.slice(segment.to, segment.to + 2);
    const trail = segment.to >= text.length || rest.startsWith("\n\n") ? "" : rest.startsWith("\n") ? "\n" : "\n\n";
    write(lead + block + trail);
  }
  if (cursor !== text.length) throw new InvalidResult("coverage");
  return out.join("");
}

/** Validate and render every page; a page whose result breaks the contract is escaped instead (fail closed). */
export function renderVisionTablePages(
  texts: string[], results: unknown, stats: VisionTableStats = emptyStats(), textLayers?: ReadonlyArray<string | null | undefined>,
): string[] {
  if (!Array.isArray(results) || results.length !== texts.length) throw new InvalidResult("batch");
  return texts.map((text, index) => {
    try {
      return renderPage(text, results[index] as VisionTablePageResult, stats, textLayers?.[index]);
    } catch (error) {
      if (!(error instanceof InvalidResult)) throw error;
      console.error(`[vision-tables] invalid guest result page-index=${index} reason=${formatLogError(error)}; table tags escaped`);
      stats.escapedPages += 1;
      return escapeVisionTableTags(text);
    }
  });
}

async function runGuest(pages: string[], runner: Pick<CommandRunner, "run">, signal?: AbortSignal, strictRegion = false, mode: "tables" | "shape" = "tables"): Promise<unknown[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "docslurp-vision-tables-"));
  try {
    const input = path.join(dir, "pages.json"), output = path.join(dir, "tables.json");
    await writeFile(input, JSON.stringify(pages), { mode: 0o600 });
    const bounded = strictRegion || mode === "shape";
    const maxResultBytes = bounded ? VISION_TABLE_MAX_REGION_RESULT_BYTES : MAX_RESULT_BYTES;
    const flag = mode === "shape" ? ["--shape"] : strictRegion ? ["--strict-region"] : [];
    await runner.run({
      binary: "node",
      args: [...GUEST_NODE_FLAGS, path.join(resolveScriptsDir(), "vision-tables.mjs"), input, output, ...flag],
      available: true,
      readOnlyInputs: true,
      timeoutMs: 60_000,
      ...(bounded ? { maxOutputBytes: maxResultBytes } : {}),
    }, signal);
    const parsed = JSON.parse(await readGuestResultText(output, maxResultBytes, () => new Error("vision table result exceeds limit"))) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== pages.length) throw new Error("invalid vision table result");
    return parsed;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const SHAPE_KEYS = ["tables", "raw", "spanCells", "multiHeader", "ragged"] as const;

/** A guest shape result checked field by field: bounded integers only, nothing else kept. */
function validShape(value: unknown): VisionTableShape {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidResult("shape");
  const shape = {} as VisionTableShape;
  for (const key of SHAPE_KEYS) {
    const n = (value as Record<string, unknown>)[key];
    if (!isInt(n, 0, VISION_TABLE_MAX_CELLS)) throw new InvalidResult(`shape ${key}`);
    shape[key] = n;
  }
  return shape;
}

/**
 * The table shape of one page transcription (lib/table-escalation.ts): counts the parser VM computed from its own parse
 * (vision-tables-guest.ts visionTableShape). The host only checks for table markup (the same presence pattern the table
 * pass uses) and validates the integers it gets back. `shape` is null when the page holds no table markup (no VM call).
 * Throws when the VM is unavailable or its result is invalid: the caller then keeps the page's read (fail closed: a missing
 * check never escalates). Outside the service profile the same guest code runs in-process.
 */
export async function readVisionTableShape(
  text: string,
  runner: Pick<CommandRunner, "run"> | null | undefined,
  options: { signal?: AbortSignal; vmOnly?: boolean } = {},
): Promise<{ shape: VisionTableShape | null; vmMs: number }> {
  options.signal?.throwIfAborted();
  if (!HAS_TABLE_MARKUP.test(text)) return { shape: null, vmMs: 0 };
  if (text.length > VISION_TABLE_MAX_PAGE_CHARS) throw new Error("page exceeds parse limit");
  const vmOnly = options.vmOnly ?? vmOnlyParsing();
  if (!vmOnly) {
    const [result] = visionTableShapesBatch([text]);
    if (result === false || result === undefined) throw new Error("vision table shape unreadable");
    return { shape: result === null ? null : validShape(result), vmMs: 0 };
  }
  if (!runner) throw new Error("parser VM unavailable");
  const started = Date.now();
  const [result] = await runGuest([text], runner, options.signal, false, "shape");
  options.signal?.throwIfAborted();
  const vmMs = Date.now() - started;
  // The guest saw no table where the host's presence check did: inconsistent, never trusted.
  if (result === null) throw new InvalidResult("missed markup");
  if (result === false) throw new Error("vision table shape unreadable");
  return { shape: validShape(result), vmMs };
}

/** Why readVisionRegionTable kept no table. */
export type RegionTableRefusal =
  | "too-long" | "not-one-table" | "not-only-a-table" | "invalid-rows" | "empty" | "head-after-body"
  | "rowspan-past-section" | "overlapping-spans" | "uneven-rows" | "too-large";

export interface VisionRegionTable {
  rows: VisionTableRow[];
  /** An allow-listed HTML table rendered from the validated rows. */
  markup: string;
  /** Short rows were closed with empty cells (`padShortRows`); `rows` are the padded rows. */
  padded?: true;
  /** Header or continuation geometry was repaired; `rows` are the repaired rows. */
  repaired?: true;
}

/** Reconcile independent text evidence across the validated tables from one region read. */
export function preserveTableRegionIdentifiers(pageText: string, tables: readonly VisionRegionTable[]): VisionRegionTable[] {
  const revised = corroborateTableIdentifiers(pageText, tables.map((table) => table.rows));
  return tables.map((table, index) => {
    const rows = revised[index]!;
    if (rows === table.rows) return table;
    const rendered = renderSections(rows, false);
    return "refused" in rendered ? table : { ...table, rows: rendered.rows, markup: rendered.markup };
  });
}

/** Cheap envelope check only. The parser VM decides whether the response really is one table. */
export function isStandaloneVisionTable(text: string): boolean {
  const trimmed = text.trim();
  return /^<table(?=[\s>])/i.test(trimmed) && /<\/table\s*>$/i.test(trimmed);
}

/**
 * A continuation at a page break can lose a blank before or after its sole prose cell.
 * Use the same page's independently parsed grid only when the next row anchors the
 * alignment. Never infer a value or copy text from the reference.
 */
function continuationRepair(rows: VisionTableRow[]): ((source: VisionTableRow[][]) => VisionTableRow[] | null) | null {
  const width = rows[0]?.cells.length ?? 0;
  if (!rows[0]?.head || rows.length < 3 || width < 2 || width * rows.length > REPAIR_MAX_SLOTS ||
      rows.some((row, i) => row.head !== (i === 0) || row.cells.length !== width - Number(i === 1) ||
        row.cells.some(cell => cell.rs !== 1 || cell.cs !== 1))) return null;
  const short = rows[1]!;
  const filled = short.cells.filter(cell => !isBlankCell(cell));
  const prose = filled[0];
  if (filled.length !== 1 || !prose || prose.h || !prose.t.includes(" ") || !/\p{L}/u.test(prose.t)) return null;
  const anchor = rows[2]!.cells;
  if (anchor.filter(cell => !isBlankCell(cell)).length < 2) return null;
  return grids => {
    // Native extraction can fragment one grid. Require the complete header and
    // all subsequent values in order, including any rows from later fragments.
    const source = grids.flat();
    const i = source.length - rows.length + 1;
    if (i < 0 || i >= grids[0]!.length - 1 || source.length * width > REPAIR_MAX_SLOTS ||
        source.some(row => row.cells.length > width || row.cells.some(c => c.cs !== 1 || c.rs !== 1))) return null;
    const matches = source.flatMap(row => row.cells.filter(cell => cell.t === prose.t));
    const col = source[i]!.cells.findIndex(cell => cell.t === prose.t);
    if (matches.length !== 1 || col < 0 || source[i]!.cells.length !== width) return null;
    const header = source.slice(0, i + 1);
    if (!rows[0]!.cells.every((cell, j) => header.map((row, k) =>
        k === i && j === col ? "" : row.cells[j]?.t).filter(Boolean).join(" ") === cell.t)) return null;
    if (!rows.slice(2).every((row, k) => row.cells.every((cell, j) =>
        cell.t === (source[i + 1 + k]!.cells[j]?.t ?? "")))) return null;
    const at = short.cells.indexOf(prose);
    if (col !== at && col !== at + 1) return null;
    const cells = short.cells.slice();
    cells.splice(col === at ? cells.length : at, 0, { t: "", h: false, rs: 1, cs: 1 });
    return rows.map((row, j) => j === 1 ? { ...row, cells } : row);
  };
}

/**
 * Rebuild a single table from a region transcription, refusing lossy geometry or surrounding prose. A table that does not
 * render as read first has the header slips a read makes repaired (repairRegionRows: a sub-header row in the body, a
 * corner cell one row span short, empty cells past the table's width), never moving a data row. With `padShortRows`,
 * a table whose rows end at different widths (a header cell's colspan one short, a row that left out its trailing blank
 * cells: about two in three of the Auto table reads this refused on 2026-12-09) is kept with those rows closed by empty
 * cells at their end (renderRegionTable); every other refusal stays.
 */
export async function readVisionRegionTable(
  transcription: string,
  runner: Pick<CommandRunner, "run">,
  signal?: AbortSignal,
  options: {
    padShortRows?: boolean;
    /** Same-page text-layer grid, only consulted for ambiguous continuation geometry. */
    sourceTables?: () => string[];
    /**
     * Repair structure the read's own rows corroborate (lib/table-structure-repair.ts): a header span past the width
     * the body rows agree on is shortened (alignHeaderSpans) and a currency symbol read as its own column is joined
     * to its amounts (joinSymbolColumns). On by default; off where the read is next compared cell by cell with the
     * page's own text-layer table and may replace it: such a read is kept or refused exactly as it was read.
     */
    structureRepairs?: boolean;
    /** @deprecated Use `structureRepairs`: `false` turns every structure repair off, not the symbol join alone. */
    joinSymbolColumns?: boolean;
    /** Called once when no table is kept: the reason and, for a table whose rows were read, its shape (regionTableShape). */
    onRefused?: (refusal: { reason: RegionTableRefusal; shape?: string }) => void;
  } = {},
): Promise<VisionRegionTable | null> {
  signal?.throwIfAborted();
  const refuse = (reason: RegionTableRefusal, shape?: string): null => {
    options.onRefused?.(shape === undefined ? { reason } : { reason, shape });
    return null;
  };
  if (transcription.length > VISION_TABLE_MAX_REGION_CHARS) return refuse("too-long");
  const text = neutralizeReservedMarkers(transcription.trim());
  if (!isStandaloneVisionTable(text)) return refuse("not-one-table");
  const [result] = await runGuest([text], runner, signal, true);
  signal?.throwIfAborted();
  if (!Array.isArray(result) || result.length !== 1) return refuse("not-one-table");
  const segment = result[0];
  if (segment?.k !== "table" || segment.from !== 0 || segment.to !== text.length ||
      !Array.isArray(segment.extra) || segment.extra.length !== 0) return refuse("not-only-a-table");

  try {
    const rows = validRows(segment.rows).map(({ head, cells }) => ({
      head,
      cells: cells.map(({ h, rs, cs, t }) => ({ h, rs, cs, t: cleanCellText(t) })),
    }));
    const structureRepairs = options.structureRepairs !== false && options.joinSymbolColumns !== false;
    const rendered = renderRegionTable(rows, options.padShortRows === true, structureRepairs);
    if ("refused" in rendered && rendered.refused === "uneven-rows" && options.sourceTables) {
      const align = continuationRepair(rows);
      const sources = align ? options.sourceTables() : [];
      if (align && sources.length > 0 && sources.length <= 4 &&
          sources.reduce((n, s) => n + s.length, 0) <= VISION_TABLE_MAX_REGION_CHARS) {
        const inputs = sources.map(s => neutralizeReservedMarkers(s.trim()));
        const parsed = await runGuest(inputs, runner, signal, true);
        signal?.throwIfAborted();
        const grids = inputs.map((input, i) => {
          const parts = parsed[i];
          const table = Array.isArray(parts) && parts.length === 1 ? parts[0] : null;
          if (table?.k !== "table" || table.from !== 0 || table.to !== input.length ||
              !Array.isArray(table.extra) || table.extra.length) throw new InvalidResult("source table");
          return validRows(table.rows).map(row => ({ head: row.head, cells: row.cells.map(cell =>
            ({ ...cell, t: cleanCellText(cell.t) })) }));
        });
        const aligned = align(grids);
        if (aligned) {
          const exact = renderSections(aligned, false);
          if (!("refused" in exact)) return { rows: exact.rows, markup: exact.markup, repaired: true };
        }
      }
    }
    if ("refused" in rendered) return refuse(rendered.refused, regionTableShape(rows));
    const joined = structureRepairs ? joinSymbolColumns(rendered.rows) : null;
    const rejoined = joined ? renderSections(joined, false) : null;
    if (rejoined && !("refused" in rejoined)) {
      return { rows: rejoined.rows, markup: rejoined.markup, ...(rendered.padded ? { padded: true as const } : {}), repaired: true };
    }
    return {
      rows: rendered.rows, markup: rendered.markup,
      ...(rendered.padded ? { padded: true as const } : {}), ...(rendered.repaired ? { repaired: true as const } : {}),
    };
  } catch (error) {
    if (!(error instanceof InvalidResult)) throw error;
    console.error("[vision-tables] invalid region table rows; table refused", formatLogError(error));
    return refuse("invalid-rows");
  }
}

/**
 * A region table that is several tables printed side by side (splitSideBySideTables), each as a table of its own, in
 * reading order; null for one table. A page read renders such a read as its parts, so a caller asking whether the page
 * already holds a region's table compares part by part: the whole wide table matches none of them well enough.
 */
export function regionTableParts(rows: VisionTableRow[]): VisionRegionTable[] | null {
  const split = splitSideBySideTables(rows);
  if (!split) return null;
  const parts: VisionRegionTable[] = [];
  for (const part of split) {
    const rendered = renderSections(part, false);
    if ("refused" in rendered) return null;
    parts.push({ rows: rendered.rows, markup: rendered.markup });
  }
  return parts;
}

export function recoverNativeRuns(native: string[], reads: VisionRegionTable[], validated: Map<string, VisionTableRow[]>, checkOnly = false): VisionRegionTable[] {
  if (native.length > 8 || reads.length > 8 || native.join("").length > 200_000) return reads;
  const results: VisionRegionTable[][] = [];
  for (const read of reads) {
    for (const markup of native) {
      const source = validated.get(markup);
      if (!source) continue;
      if (shiftedFigures(source, read.rows)) return [];
      if (checkOnly) continue;
      const groups = recoverRowRun(source, read.rows);
      if (!groups || (groups.length > 1 && native.length !== 1 && groups[1] !== read.rows)) continue;
      if (reads.length > 1) {
        if (reads.length !== 2 || reads[0] !== read || groups.length < 2 || native.length !== 1) continue;
        const tail = groups.at(-1)!;
        const split = splitProseTail(tail, reads[1]!.rows);
        if (split) groups.splice(-1, 1, ...split);
        else {
          // A summary already preserved in the trailing rows may be omitted
          // only if all of its tokens occur in order there.
          const words = (rows: VisionTableRow[]) => rows.flatMap(r => r.cells.flatMap(c => c.t.split(/\s+/).filter(Boolean)));
          const expected = words(reads[1]!.rows);
          let i = 0;
          for (const word of words(tail)) if (word === expected[i]) i++;
          // Each amount must already occupy a separate native cell on the
          // same row as its label. Packed item text is not a summary.
          const nativeAmounts = new Map<string, Set<string>>();
          for (const row of tail) {
            const line = words([row]).join(" ");
            const last = row.cells.filter(c => c.t).at(-1)?.t;
            if (!last) continue;
            const lines = nativeAmounts.get(last) ?? new Set<string>();
            lines.add(line);
            nativeAmounts.set(last, lines);
          }
          const amountRows = reads[1]!.rows.every(r => r.cells.length === 2 &&
            /\b(?:tax(?:able)?|(?:sub)?total|balance|freight|discount|shipping|vat)\b/i.test(r.cells[0]!.t) &&
            [...(nativeAmounts.get(r.cells[1]!.t) ?? [])].some(line => line.endsWith(words([r]).join(" "))) &&
            /^[-+]?\p{Sc}\d[\d,.]*$/u.test(r.cells[1]!.t));
          if (!amountRows || !reads[1]!.rows.some(r => !r.head && /\b(?:sub)?total\b/i.test(r.cells[0]?.t ?? "")) || reads[1]!.rows.length > 16 || !expected.some(w => /\p{Sc}/u.test(w)) || !expected.length || i !== expected.length || expected.length * 2 >= words(tail).length) continue;
        }
      }
      const result: VisionRegionTable[] = [];
      for (const group of groups) {
        const rendered = renderSections(group, false);
        if ("refused" in rendered) return reads;
        result.push({ rows: rendered.rows, markup: rendered.markup });
      }
      results.push(result);
    }
  }
  return results.length === 1 && (reads.length === 1 || native.length === 1) ? results[0]! : reads;
}

export function applyNativeLabels(
  page: string, native: string[], reads: VisionRegionTable[], validated: Map<string, VisionTableRow[]>,
): VisionRegionTable[] {
  if (native.length > 8 || page.length > 200_000) return reads;
  const original = new Set(native);
  for (const source of validated.values()) {
    const rendered = renderSections(source, false);
    if (!("refused" in rendered)) original.add(rendered.markup);
  }
  return reads.map(read => {
    if (original.has(read.markup)) return read;
    let corrected: VisionTableRow[] | undefined;
    for (const markup of native) {
      const source = validated.get(markup);
      if (!source) continue;
      const preceding = page.slice(0, page.indexOf(markup)).trimEnd().split("\n").at(-1) ?? "";
      const revised = preserveNativeLabels(read.rows, source, preceding);
      if (revised === read.rows) continue;
      if (corrected) return read;
      corrected = revised;
    }
    if (!corrected) return read;
    const rendered = renderSections(corrected, false);
    return "refused" in rendered ? read : { ...read, rows: rendered.rows, markup: rendered.markup };
  });
}

/** Normalize matching native grids once per distinct serialization, keeping duplicate occurrences.
 * Strict region batches are bounded by input bytes and page count. */
export async function normalizedNativeTables(
  candidates: string[], runner: Pick<CommandRunner, "run">, signal?: AbortSignal,
  validated?: Map<string, VisionTableRow[]>,
): Promise<string[]> {
  const distinct = [...new Set(candidates)];
  const normalized = new Map<string, string>();
  // A strict region has a 512 KiB output budget. Compact markup expands into JSON objects
  // for each cell, so limit the input budget as well and isolate large grids.
  for (let start = 0; start < distinct.length;) {
    const batch: string[] = [];
    let bytes = 0;
    while (start < distinct.length && batch.length < VISION_TABLE_MAX_PAGES) {
      const text = distinct[start]!;
      const size = Buffer.byteLength(text);
      if (batch.length && bytes + size > VISION_TABLE_MAX_REGION_RESULT_BYTES / 20) break;
      batch.push(text);
      bytes += size;
      start++;
    }
    let results: unknown[];
    try {
      results = await runGuest(batch, runner, signal, true);
    } catch (error) {
      signal?.throwIfAborted();
      // This optional comparison must not veto an independently validated table repair.
      if (!(error instanceof Error) || !error.message.includes("vision table result exceeds limit")) throw error;
      console.warn("[vision-tables] native comparison exceeds strict region budget");
      continue;
    }
    signal?.throwIfAborted();
    batch.forEach((text, i) => {
      const parts = results[i];
      const table = Array.isArray(parts) && parts.length === 1 ? parts[0] : null;
      if (table?.k !== "table" || table.from !== 0 || table.to !== text.length ||
          !Array.isArray(table.extra) || table.extra.length) return;
      try {
        const rows = validRows(table.rows).map(row => ({ head: row.head, cells: row.cells.map(cell =>
          ({ ...cell, t: cleanCellText(cell.t) })) }));
        const rendered = renderSections(rows, false);
        if (!("refused" in rendered)) {
          normalized.set(text, rendered.markup);
          validated?.set(text, rendered.rows);
        }
      } catch (error) {
        if (!(error instanceof InvalidResult)) throw error;
      }
    });
  }
  return candidates.flatMap((table) => normalized.get(table) ?? []);
}

/**
 * Rebuild the HTML tables in a document's page transcriptions: all of the document's pages that hold table markup go to
 * the parser VM together (one round trip per MAX_BATCH_BYTES / VISION_TABLE_MAX_PAGES), never one call per page.
 * Outside the service profile the same guest code runs in-process. Never throws for a VM failure: those pages are escaped.
 */
export async function sanitizeVisionPageTables(
  texts: string[],
  runner: Pick<CommandRunner, "run"> | null | undefined,
  options: {
    signal?: AbortSignal; documentId?: string; vmOnly?: boolean;
    /** Each page's text layer (aligned with `texts`): an empty table cell it holds a covered value for is filled (fillCoveredCells). */
    textLayers?: ReadonlyArray<string | null | undefined>;
  } = {},
): Promise<{ texts: string[]; stats: VisionTableStats }> {
  const stats = emptyStats();
  // Counts only: which structure repairs ran on this document's tables, never what the cells hold.
  const done = () => {
    if (stats.structureRepairs) console.log(`[vision-tables] document=${options.documentId ?? "unknown"} ${formatStructureRepairs(stats)}`);
    return { texts: out, stats };
  };
  texts = texts.map(neutralizeReservedMarkers);
  const out = [...texts];
  const work = texts.map((text, index) => ({ text, index })).filter(({ text }) => HAS_TABLE_MARKUP.test(text));
  if (!work.length) return { texts: out, stats };
  stats.pages = work.length;
  const vmOnly = options.vmOnly ?? vmOnlyParsing();
  const fallback = (items: typeof work, reason: string) => {
    console.error(`[vision-tables] document=${options.documentId ?? "unknown"} pages=${items.length} ${reason}; table tags escaped (fail closed)`);
    for (const { text, index } of items) out[index] = escapeVisionTableTags(text);
    stats.escapedPages += items.length;
  };
  // Oversized pages are never parsed anywhere: escaped.
  const oversized = work.filter(({ text }) => text.length > VISION_TABLE_MAX_PAGE_CHARS);
  if (oversized.length) fallback(oversized, "page exceeds parse limit");
  const pending = work.filter(({ text }) => text.length <= VISION_TABLE_MAX_PAGE_CHARS);
  if (!vmOnly) {
    const rendered = renderVisionTablePages(pending.map((p) => p.text), readVisionTablesBatch(pending.map((p) => p.text)), stats,
      pending.map((p) => options.textLayers?.[p.index]));
    pending.forEach(({ index }, i) => { out[index] = rendered[i]!; });
    return done();
  }
  if (!runner) { fallback(pending, "parser VM unavailable"); return { texts: out, stats }; }
  for (let start = 0; start < pending.length;) {
    const batch: typeof pending = [];
    let bytes = 2;
    while (start < pending.length && batch.length < VISION_TABLE_MAX_PAGES) {
      const size = Buffer.byteLength(JSON.stringify(pending[start]!.text)) + 1;
      if (batch.length && bytes + size > MAX_BATCH_BYTES) break;
      batch.push(pending[start]!); bytes += size; start += 1;
    }
    const started = Date.now();
    try {
      const results = await runGuest(batch.map((p) => p.text), runner, options.signal);
      const rendered = renderVisionTablePages(batch.map((p) => p.text), results, stats, batch.map((p) => options.textLayers?.[p.index]));
      batch.forEach(({ index }, i) => { out[index] = rendered[i]!; });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      fallback(batch, `parser VM failed: ${formatLogError(error)}`);
    } finally {
      stats.vmMs += Date.now() - started;
      stats.vmCalls += 1;
    }
  }
  return done();
}
