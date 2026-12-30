/*
 * When a page is table-heavy (owner rule, 2026-11-05): some table on it has `tableHeavyMinRows` or more rows, or its tables
 * cover at least `tableHeavyMinCoverage` of the visible page. Measured from the extractor's own tables and, for coverage,
 * the layout walker's geometry (worker/scripts/pdf_layout_facts.py `markdown_tables`, `table_box`). Never from words that
 * name a table, and never from document metadata. The offline estimator mirrors this rule.
 */
import { isDevelopmentEnvironment } from "./runtime-environment.js";
export const PAGE_TABLE_ROUTING = {
  tableHeavyMinRows: 5,
  tableHeavyMinCoverage: 0.4,
} as const;

export interface PageTable {
  /** Rows, the separator line excluded. */
  rows: number;
  columns: number;
  /** Share of the visible page the table covers; null when its geometry is unknown. */
  coverage: number | null;
}

/**
 * Longest line read as a table row. Page text is customer text: the row and separator checks below are hand-written and
 * linear (trim, then fixed-shape tests), never regexes with adjacent optional whitespace, which backtrack quadratically on
 * long whitespace lines (council I: 81 s on a 256 KB page of spaces, worse with NBSP or U+3000).
 */
export const TABLE_MAX_LINE_CHARS = 8 * 1024;

/** `| a | b |` (after trimming): the text between the outer pipes, or null when the line is not a pipe row. */
function pipeRowInner(line: string): string | null {
  if (line.length > TABLE_MAX_LINE_CHARS) return null;
  const trimmed = line.trim();
  return trimmed.length >= 2 && trimmed.startsWith("|") && trimmed.endsWith("|") ? trimmed.slice(1, -1) : null;
}

const SEPARATOR_CELL = /^:?-{3,}:?$/;

/** A GFM separator line (`|---|:---:|`, outer pipes optional): every pipe-separated cell, trimmed, is 3+ dashes with optional colons. */
function isSeparatorLine(line: string): boolean {
  if (line.length > TABLE_MAX_LINE_CHARS) return false;
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").every((cell) => SEPARATOR_CELL.test(cell.trim()));
}

/** Blocks of lines separated by blank (whitespace-only) lines, without a regex over the page. */
function blankLineBlocks(page: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of page.split("\n")) {
    if (line.trim()) current.push(line);
    else if (current.length) { blocks.push(current.join("\n")); current = []; }
  }
  if (current.length) blocks.push(current.join("\n"));
  return blocks;
}

const HTML_TABLE_BLOCK = /^\s{0,3}<table(?=\s|>|$)/i;

/**
 * Whether a page holds anything the HTML table scanner would read: an ASCII case-insensitive `<table`. A presence check
 * only (no tag, attribute, entity or structure is read); a page without it has no HTML table, so it never needs the
 * parser VM. The `i` flag without `u` folds ASCII only, like the scanner.
 */
export const hasHtmlTableMarkup = (page: string): boolean => /<table/i.test(page);

/** How many of a page's blank-line blocks start with `<table` (markdownTables' HTML blocks): a presence check per block. */
export function htmlTableBlockCount(page: string): number {
  let count = 0;
  for (const block of blankLineBlocks(page)) if (HTML_TABLE_BLOCK.test(block)) count += 1;
  return count;
}

const ROW_TAG = /<tr[\s>]/gi;
const CELL_TAG = /<t[dh][\s>]/gi;
const countMatches = (text: string, pattern: RegExp) => { let n = 0; pattern.lastIndex = 0; while (pattern.exec(text)) n += 1; return n; };

/**
 * Tag-start counts in a slice of page text: `<tr` openings and `<td`/`<th` openings, the same ASCII case-insensitive
 * patterns the scanner's block counts and element search use. A count of tag starts only (no attribute, nesting or
 * structure is read), so the host can bound a VM scan's row and cell counts without reading HTML.
 */
export function htmlTagStarts(text: string): { rows: number; cells: number } {
  return { rows: countMatches(text, ROW_TAG), cells: countMatches(text, CELL_TAG) };
}

/**
 * For each blank-line block that starts with `<table` (htmlTableBlockCount's blocks): its `<tr` openings, which are
 * exactly scanPageTables' row count for that block, and the `<td`/`<th` openings from its first `<tr` on, whose total
 * bounds the block's column count (at most all of them, at least their average per row).
 */
export function htmlTableBlockTagCounts(page: string): Array<{ rows: number; cellsInRows: number }> {
  const counts: Array<{ rows: number; cellsInRows: number }> = [];
  for (const block of blankLineBlocks(page)) {
    if (!HTML_TABLE_BLOCK.test(block)) continue;
    const firstRow = block.search(/<tr[\s>]/i);
    counts.push({ rows: countMatches(block, ROW_TAG), cellsInRows: firstRow === -1 ? 0 : countMatches(block.slice(firstRow), CELL_TAG) });
  }
  return counts;
}

/**
 * What the HTML table scanner read from one page (scanPageTables). In the service profile it is produced only by the
 * parser-VM guest (worker `table-routing-guest.ts`) and validated by the host before any function below uses it.
 */
export interface HtmlTableScan {
  /** Every `<table>…</table>` element, left to right, not overlapping: its span and its rows' cell texts. */
  tables: ScannedHtmlTable[];
  /** Row and column counts of each blank-line block that starts with `<table`, in block order (htmlTableBlockCount). */
  blocks: Array<{ rows: number; columns: number }>;
}
export interface ScannedHtmlTable {
  start: number;
  end: number;
  /** Cell texts (entities decoded, `<br>` as a space, whitespace collapsed), one array per `<tr>`. */
  rows: string[][];
  /** False when a cell spans rows or columns or holds markup other than text. */
  simple: boolean;
}

let tableScanGuest = false;
/** Called only by the parser-VM guest's entry script: this process is the VM guest and may scan HTML tables. */
export function enterTableScanGuest(): void {
  tableScanGuest = true;
}

/**
 * The HTML table scanner reads customer and model text (Doppler passes PDF prose through `--html` unescaped; vision
 * models write tables as HTML). Outside development (the VM-only floor, runtime-environment.ts) it runs only in the parser
 * VM; on the host it refuses loudly (fail closed) rather than parse.
 */
function assertTableScanAllowed(): void {
  if (tableScanGuest) return;
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  if (!isDevelopmentEnvironment(env)) {
    throw new Error("refusing to scan HTML tables on the host in the service profile; use the parser VM (table-routing guest)");
  }
}

/**
 * Tables in one page's Markdown: GFM pipe tables (a block of two or more pipe rows, the separator not counted) and HTML
 * tables (`<tr>` rows). Mirrors `markdown_tables` in pdf_layout_facts.py. The HTML blocks' counts come from `scan` (the
 * parser VM's reading of this page); without one they are scanned here, which the service profile refuses on the host.
 * `scan: null` (the VM could not read the page) counts no HTML table.
 */
export function markdownTables(page: string, scan?: HtmlTableScan | null): Array<{ rows: number; columns: number }> {
  const tables: Array<{ rows: number; columns: number }> = [];
  const blocks = scan === undefined ? (hasHtmlTableMarkup(page) ? scanPageTables(page).blocks : []) : scan?.blocks ?? null;
  let htmlBlock = 0;
  for (const block of blankLineBlocks(page)) {
    if (HTML_TABLE_BLOCK.test(block)) {
      const counts = blocks?.[htmlBlock++];
      if (counts && counts.rows > 0) tables.push({ rows: counts.rows, columns: counts.columns });
      continue;
    }
    const lines = block.split("\n").filter((line) => line.trim());
    const pipe = lines.filter((line) => pipeRowInner(line) !== null && !isSeparatorLine(line));
    if (pipe.length >= 2 && pipe.length >= lines.length - 1) {
      tables.push({ rows: pipe.length, columns: Math.max(...pipe.map((line) => pipeRowInner(line)!.split("|").length)) });
    }
  }
  return tables;
}

/**
 * Whether a page's tables make it table-heavy: any table of `tableHeavyMinRows` rows, or tables covering the share.
 * `coverage` is the union of the page's table boxes (extracted tables and ruled grids, overlaps counted once) when known;
 * without it the tables' own known coverage is summed.
 */
export function isTableHeavy(tables: readonly PageTable[], coverage: number | null = null, routing: typeof PAGE_TABLE_ROUTING = PAGE_TABLE_ROUTING): boolean {
  if (tables.some((table) => table.rows >= routing.tableHeavyMinRows)) return true;
  const covered = coverage ?? tables.reduce((sum, table) => sum + (table.coverage ?? 0), 0);
  return covered >= routing.tableHeavyMinCoverage;
}

// ---- Born-digital tables: repair what Doppler gets structurally wrong, escalate what stays unreliable -------------------

/** A GFM pipe table in one page's Markdown: its line span and its rows' cells (the separator line excluded). */
interface PipeTable { start: number; end: number; header: string[]; body: string[][] }

const NUMERIC_CELL = /^[-+(]?[$€£¥]?\d[\d,.:/%)]*$/;
const BULLET_CELL = /^(?:[-•*·▪◦–]|\d{1,2}[.)])$/;

function cells(line: string): string[] {
  return pipeRowInner(line)!.split("|").map((cell) => cell.trim());
}

function pipeTables(lines: string[]): PipeTable[] {
  const tables: PipeTable[] = [];
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (pipeRowInner(lines[i]!) === null || !isSeparatorLine(lines[i + 1]!)) continue;
    let end = i + 2;
    while (end < lines.length && pipeRowInner(lines[end]!) !== null && !isSeparatorLine(lines[end]!)) end += 1;
    tables.push({ start: i, end, header: cells(lines[i]!), body: lines.slice(i + 2, end).map(cells) });
    i = end - 1;
  }
  return tables;
}

const row = (values: string[]) => `| ${values.join(" | ")} |`;

/**
 * A two-line header Doppler split: group labels over empty cells in the header row (`| | Revenue | | Margin | |`), the
 * sub-labels as the first body row, numbers below. Null when the table is not that shape.
 */
function mergedTwoLineHeader(table: Pick<PipeTable, "header" | "body">): string[] | null {
  const [labels, ...data] = table.body;
  const width = table.header.length;
  if (!labels || data.length < 2 || labels.length !== width || table.body.some((cells) => cells.length !== width)) return null;
  const emptyHeader = table.header.filter((cell) => !cell).length;
  if (emptyHeader === 0 || emptyHeader === width) return null;
  if (labels.slice(1).some((cell) => !cell || NUMERIC_CELL.test(cell))) return null;
  if (data.filter((cells) => cells.slice(1).some((cell) => NUMERIC_CELL.test(cell))).length < Math.ceil(data.length / 2)) return null;
  let group = "";
  return table.header.map((cell, index) => {
    if (cell) group = cell;
    else if (index === 0) group = "";
    return [index === 0 ? cell : group, labels[index]].filter(Boolean).join(" ");
  });
}

/** A list Doppler laid out as a table: every row's first cell is a bullet or an item number. */
function isListAsTable(table: Pick<PipeTable, "header" | "body">): boolean {
  const rows = [table.header, ...table.body];
  return rows.length >= 3 && table.header.length >= 2 && rows.every((cells) => BULLET_CELL.test(cells[0] ?? ""));
}

export interface TableRepairs { mergedHeaders: number; listsRestored: number; expandedGroupedColumns?: number; joinedRows?: number; restoredProse?: number }

/**
 * An HTML table in one page's Markdown (Doppler's `--html` output, which the VM guest emits): its character span and its
 * rows' cell texts, the first row as the header. `simple` is false when a cell spans rows or columns or holds markup other
 * than text, which the repairs leave alone (its geometry cannot be read from the row list).
 */
interface HtmlTable { start: number; end: number; header: string[]; body: string[][]; simple: boolean }

/** Pages larger than this skip HTML table repair and are reported unreliable: their text is not scanned for tables. */
export const TABLE_SCAN_MAX_PAGE_CHARS = 256 * 1024;

/** ASCII-only lower case, so indexes stay aligned with the original text (String#toLowerCase can change its length). */
const asciiLower = (value: string) => value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * Elements `<tag ...>inner</tag>` of one of `tags` in `text`, left to right, each closed by the first matching close tag (no
 * nesting). Linear: each search resumes after the previous element, and a tag with no close tag after some position has
 * none after any later one, so it is never searched for again. The page is customer text (Doppler passes PDF prose
 * through `--html` unescaped), so a lazy regex here would be quadratic on `<table>` repeated without a close.
 */
function htmlElements(text: string, tags: readonly string[]): Array<{ tag: string; start: number; end: number; attributes: string; inner: string }> {
  const lower = asciiLower(text);
  const open = new Set(tags);
  const elements: Array<{ tag: string; start: number; end: number; attributes: string; inner: string }> = [];
  let cursor = 0;
  while (open.size > 0) {
    let start = -1, tag = "";
    for (let at = lower.indexOf("<", cursor); at !== -1; at = lower.indexOf("<", at + 1)) {
      const name = [...open].find((candidate) => lower.startsWith(candidate, at + 1));
      const next = name === undefined ? "" : lower[at + 1 + name.length] ?? "";
      if (name !== undefined && (next === ">" || /\s/.test(next))) { start = at; tag = name; break; }
    }
    if (start === -1) break;
    const openEnd = lower.indexOf(">", start);
    if (openEnd === -1) break;
    const close = lower.indexOf(`</${tag}>`, openEnd + 1);
    if (close === -1) { open.delete(tag); cursor = start + 1; continue; }
    const end = close + tag.length + 3;
    elements.push({ tag, start, end, attributes: text.slice(start + 1 + tag.length, openEnd), inner: text.slice(openEnd + 1, close) });
    cursor = end;
  }
  return elements;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", "#39": "'", apos: "'", nbsp: " " };

function htmlText(value: string): string {
  return value.replace(/<br\s*\/?>/gi, " ").replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name: string) => ENTITIES[name]!)
    .replace(/\s+/g, " ").trim();
}

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * HTML cell text (already entity-decoded by the scanner) as inert Markdown text: `& < >` become entities, so no raw HTML
 * reaches the stored Markdown even for a reader that never parses Markdown (API, MCP, export), and every other ASCII
 * punctuation character is backslash-escaped, so no link, image, emphasis, code span, heading, quote or list marker forms.
 */
export function escapeMarkdownCellText(value: string): string {
  return value.replace(/[!-/:-@[-`{-~]/g, (char) => char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : `\\${char}`);
}

/**
 * The HTML table scanner: every table element's span and cell texts (pages up to TABLE_SCAN_MAX_PAGE_CHARS; a larger page
 * is not scanned for them), and markdownTables' HTML block counts (any page). It reads customer and model text, so in the
 * service profile it runs only inside the parser VM (assertTableScanAllowed); the host uses its validated result.
 */
export function scanPageTables(page: string): HtmlTableScan {
  assertTableScanAllowed();
  const tables: ScannedHtmlTable[] = page.length > TABLE_SCAN_MAX_PAGE_CHARS ? [] : htmlElements(page, ["table"]).map((table) => {
    let simple = !/<(?:caption|tfoot)\b/i.test(table.inner);
    const rows = htmlElements(table.inner, ["tr"]).map((row) => htmlElements(row.inner, ["td", "th"]).map((cell) => {
      if (/\b(?:colspan|rowspan)\s*=/i.test(cell.attributes) || /<(?!br\s*\/?>)[a-z]/i.test(cell.inner)) simple = false;
      return htmlText(cell.inner);
    }));
    return { start: table.start, end: table.end, rows, simple };
  });
  const blocks: HtmlTableScan["blocks"] = [];
  for (const block of blankLineBlocks(page)) {
    if (!HTML_TABLE_BLOCK.test(block)) continue;
    const rows = block.split(/<tr[\s>]/i).slice(1);
    let columns = 0;
    for (const row of rows) columns = Math.max(columns, (row.match(/<t[dh][\s>]/gi) ?? []).length);
    blocks.push({ rows: rows.length, columns });
  }
  return { tables, blocks };
}

/** The scanned tables with at least one row, the first row as the header. */
function htmlTables(scanned: readonly ScannedHtmlTable[]): HtmlTable[] {
  return scanned.filter((table) => table.rows.length > 0)
    .map((table) => ({ start: table.start, end: table.end, header: table.rows[0]!, body: table.rows.slice(1), simple: table.simple }));
}

/**
 * The scan a page's table checks use: the caller's (`scanFor`, the parser VM's validated reading; null when it could not
 * read the page), else this process's own scanner, which the service profile refuses on the host. A page without
 * `<table` needs no scan.
 */
export type ScanFor = (page: string, index: number) => HtmlTableScan | null;
const localScan: ScanFor = (page) => scanPageTables(page);
const EMPTY_SCAN: HtmlTableScan = { tables: [], blocks: [] };

const htmlRow = (values: string[], cell: "td" | "th") => `<tr>${values.map((value) => `<${cell}>${escapeHtml(value)}</${cell}>`).join("")}</tr>`;

/**
 * A statistical header collapsed together with its three value columns. Require an explicit sequence of measure names
 * and at least three consecutive matching rows below the header. A prose tail can share the same extracted table;
 * keep its original cells and span the expanded column rather than assigning its text to a particular measure.
 */
function expandGroupedNumericColumn(table: HtmlTable): string | null {
  if (table.header.length < 2 || table.body.length < 3) return null;
  let column = -1;
  let headers: string[] = [];
  for (const [index, cell] of table.header.entries()) {
    const words = cell.split(" ");
    const labels = words.slice(-3);
    if (!/^(?:Q1 Median Q3|Min (?:Mean|Median) Max)$/i.test(labels.join(" "))) continue;
    if (column !== -1) return null;
    column = index;
    const group = words.slice(0, -3).join(" ");
    headers = labels.map((label) => group ? `${group} ${label}` : label);
  }
  if (column === -1) return null;

  const data: string[][] = [];
  const tail: string[][] = [];
  for (const cells of table.body) {
    if (cells.length !== table.header.length) return null;
    const cell = cells[column]!;
    const values = cell.split(" ");
    if (values.length === headers.length && values.every(isLeakNumber) &&
        values.filter((value) => MEASURED_NUMBER.test(value)).length >= 2) {
      if (tail.length) return null;
      data.push([...cells.slice(0, column), ...values, ...cells.slice(column + 1)]);
    } else {
      // A partial numeric row could have a missing or annotated value. Its column alignment is ambiguous.
      if (data.length < 3 || isLeakNumber(values[0]!) ||
          values.filter((word) => /\p{N}/u.test(word)).length >= 2 || !LETTERS.test(cell)) return null;
      tail.push(cells);
    }
  }
  if (data.length < 3) return null;

  const header = [...table.header.slice(0, column), ...headers, ...table.header.slice(column + 1)];
  const body = data.map((cells) => htmlRow(cells, "td"));
  for (const cells of tail) {
    const htmlCells = cells.map((cell, index) =>
      `<td${index === column ? ` colspan="${headers.length}"` : ""}>${escapeHtml(cell)}</td>`);
    body.push(`<tr>${htmlCells.join("")}</tr>`);
  }
  return `<table>\n<thead>\n${htmlRow(header, "th")}\n</thead>\n<tbody>\n${body.join("\n")}\n</tbody>\n</table>`;
}

/** Recover a detached measurement header followed by repeated trial columns.
 * The stub labels are single words on their own line. Only join a displaced
 * dimension when the last column is a rate with a consistent decimal format. */
function trialGrid(raw: string, top: HtmlTable, grid: HtmlTable, lowerBound: number) {
  if (!top.simple || !grid.simple || top.header.length !== 3 || top.body.length !== 2 ||
      grid.body.length < 4 || grid.header.length !== 8 || grid.body.some(row => row.length !== 8) ||
      raw.slice(top.end, grid.start).trim()) return null;
  const sub = grid.header;
  if (sub.slice(0, 3).some(Boolean) || sub[7] || sub[3] !== sub[5] || sub[4] !== sub[6]
      || !/^\p{L}+ 1$/u.test(sub[3]!) || sub[4] !== sub[3]!.slice(0, -1) + "2") return null;
  const labels = raw.slice(Math.max(lowerBound, top.start - 160), top.start).trimEnd().split("\n").at(-1) ?? "";
  if (!/^\p{L}+(?: \p{L}+){2}$/u.test(labels) || labels.length >= 150) return null;
  const start = raw.lastIndexOf(labels, top.start);
  if (start < lowerBound || (start && raw[start - 1] !== "\n")) return null;
  const tiers = [top.header, ...top.body];
  if (tiers.some(row => row.length !== 3) || tiers[2]![2] || !/^\(\p{L}+\/\p{L}+\)$/u.test(tiers[1]![2]!)
      || !tiers[2]!.slice(0, 2).every(unit => /^\(\p{L}+\)$/u.test(unit))) return null;
  const first = grid.body[0]!;
  const split = /^([\p{L} -]+ \d+ ×) (\d+\.\d+)$/u.exec(first[7]!);
  if (!split || !/^\d+$/.test(first[0]!) || !first[1] || grid.body.some(row =>
    !row[2] || !row.slice(3, 7).every(v => /^\d+(?:\.\d+)?$/.test(v)))
    || grid.body.slice(1).some(row => row[0] || row[1] || !/^\d+\.\d+$/.test(row[7]!))) return null;
  const measures = top.header.map((_, col) => tiers.map(row => row[col]).filter(Boolean).join(" "));
  const stubs = labels.split(" ").map(label => `<th rowspan="2">${escapeHtml(label)}</th>`).join("");
  const heads = measures.map((label,i) => `<th ${i === 2 ? 'rowspan' : 'colspan'}="2">${escapeHtml(label)}</th>`).join("");
  const rows = [[split[1] + " " + first[0], ...first.slice(1,7), split[2]!], ...grid.body.slice(1)];
  const text = `<table>\n<thead>\n<tr>${stubs}${heads}</tr>\n${htmlRow(sub.slice(3,7), "th")}\n</thead>\n<tbody>\n${rows.map(row => htmlRow(row, "td")).join("\n")}\n</tbody>\n</table>`;
  return { start, text };
}

// Only join physical lines with independent continuation evidence in multiple columns.
// A missing row label alone is common in legitimate groups of measurements.
function joinWrappedRows({ header, body }: HtmlTable): string[][] | null {
  if (header.length < 3 || body.length < 4 || !header.slice(1).every(Boolean)) return null;
  const rows: string[][] = [];
  let groups = 0;
  let depth = 0;
  for (const cells of body) {
    if (cells.length !== header.length) return null;
    if (cells[0]) {
      rows.push([...cells]);
      depth = 0;
      continue;
    }
    const previous = rows.at(-1);
    // Bound work on the growing strings, even for thousands of tiny physical lines.
    if (!previous || ++depth > 8) return null;
    let unfinished = false;
    let evidence = 0;
    for (let i = 1; i < cells.length; i++) {
      const value = cells[i]!;
      if (!value) continue;
      const before = previous[i]!;
      if (!/^\p{Ll}/u.test(value) || !/\s/u.test(before) || !/\p{L}$/u.test(before)
          || /\p{N}/u.test(value + before)) return null;
      // Lowercase product options can be separate rows. Require a dangling connective too.
      if (/\b(?:the|a|an|of|for|to|and|or|with|from|in|inside|on|by|at)$/i.test(before)
          || /^(?:from|with|of|for|and|or|to)\s/.test(value)) unfinished = true;
      previous[i] = before + " " + value;
      evidence++;
    }
    if (evidence < 2 || !unfinished) return null;
    if (depth === 1) groups++;
  }
  return groups >= 2 ? rows : null;
}

// Sparse margin headings with long paragraphs wrapped onto otherwise unlabelled lines.
function marginProse(table: HtmlTable): string | null {
  const rows = [table.header, ...table.body];
  if (rows.length < 6 || !rows[0]![0] || rows.some(row => row.length !== 2)) return null;
  const lines: string[] = [];
  let headings = 0;
  let wraps = 0;
  let previous = "";
  for (const row of rows) {
    const label = row[0]!;
    const text = row[1]!;
    if (text.split(" ").length < 4 || !/\p{L}/u.test(text)) return null;
    if (label) {
      if (label.length > 60 || !/\p{L}/u.test(label)) return null;
      lines.push(escapeMarkdownCellText(label));
      headings++;
    } else if (/\p{L}$/u.test(previous) && /^\p{Ll}/u.test(text)) wraps++;
    lines.push(escapeMarkdownCellText(text));
    previous = text;
  }
  return headings >= 2 && wraps >= rows.length * 0.6 ? lines.join("\n") : null;
}

/**
 * Structural repairs of a born-digital PDF's tables, from the extractor's own Markdown (no model reads the page): a two-line
 * header Doppler split becomes one header row (`Revenue Q1`, `Revenue Q2`, ...); a bulleted or numbered list it laid out
 * in columns becomes a list again; a collapsed group of statistical columns can expand to its labeled columns.
 * Pages are separated by form feeds and keep their count. Measured structure only.
 */
export function repairMarkdownTables(markdown: string, scanFor: ScanFor = localScan): { markdown: string; repairs: TableRepairs } {
  const repairs: TableRepairs = { mergedHeaders: 0, listsRestored: 0 };
  const pages = markdown.split("\f").map((raw, index) => {
    // An oversized page is left as extracted; tableReliability reports it unreliable.
    if (raw.length > TABLE_SCAN_MAX_PAGE_CHARS) return raw;
    // A page the scanner could not read (scan null: the parser VM was unavailable) gets no HTML repair (fail closed).
    const scan = hasHtmlTableMarkup(raw) ? scanFor(raw, index) : EMPTY_SCAN;
    // HTML tables (Doppler --html, the VM guest's output) get the same repairs as pipe tables, as HTML. One forward pass
    // over the page (tables are in order and do not overlap): never a splice or re-slice per table, which is quadratic
    // on a page of many small tables (council K #1).
    const parts: string[] = [];
    let at = 0;
    const grids = htmlTables(scan?.tables ?? []);
    for (let i = 0; i < grids.length; i++) {
      const table = grids[i]!;
      if (!table.simple) continue;
      const nextGrid = grids[i + 1];
      const trial = nextGrid && trialGrid(raw, table, nextGrid, Math.max(at, grids[i - 1]?.end ?? 0));
      if (trial && nextGrid) {
        parts.push(raw.slice(at, trial.start), trial.text);
        at = nextGrid.end;
        repairs.mergedHeaders++;
        i++;
        continue;
      }
      let replacement: string | null = null;
      if (isListAsTable(table)) {
        replacement = [table.header, ...table.body].map((cells) => {
          const marker = /^\d/.test(cells[0]!) ? `${cells[0]!.replace(/\)$/, ".")} ` : "- ";
          // Cell text came out of HTML (entity-decoded): it is escaped, never written into the Markdown as markup.
          return marker + cells.slice(1).filter(Boolean).map(escapeMarkdownCellText).join(" — ");
        }).join("\n");
        repairs.listsRestored += 1;
      } else {
        const header = mergedTwoLineHeader(table);
        const joined = joinWrappedRows(table);
        const prose = marginProse(table);
        if (prose !== null) {
          replacement = prose;
          repairs.restoredProse = (repairs.restoredProse ?? 0) + 1;
        } else if (joined) {
          replacement = `<table>\n<thead>\n${htmlRow(table.header, "th")}\n</thead>\n<tbody>\n${joined.map(row => htmlRow(row, "td")).join("\n")}\n</tbody>\n</table>`;
          repairs.joinedRows = (repairs.joinedRows ?? 0) + table.body.length - joined.length;
        } else if (header) {
          replacement = `<table>\n<thead>\n${htmlRow(header, "th")}\n</thead>\n<tbody>\n${table.body.slice(1).map((cells) => htmlRow(cells, "td")).join("\n")}\n</tbody>\n</table>`;
          repairs.mergedHeaders += 1;
        } else {
          replacement = expandGroupedNumericColumn(table);
          if (replacement !== null) repairs.expandedGroupedColumns = (repairs.expandedGroupedColumns ?? 0) + 1;
        }
      }
      if (replacement !== null) { parts.push(raw.slice(at, table.start), replacement); at = table.end; }
    }
    parts.push(raw.slice(at));
    const page = parts.join("");
    const source = page.split("\n");
    const lines: string[] = [];
    let next = 0;
    for (const table of pipeTables(source)) {
      let replacement: string[] | null = null;
      if (isListAsTable(table)) {
        replacement = [table.header, ...table.body].map((cells) => {
          const marker = /^\d/.test(cells[0]!) ? `${cells[0]!.replace(/\)$/, ".")} ` : "- ";
          return marker + cells.slice(1).filter(Boolean).join(" — ");
        });
        repairs.listsRestored += 1;
      } else {
        const header = mergedTwoLineHeader(table);
        if (header) {
          replacement = [row(header), row(header.map(() => "---")), ...table.body.slice(1).map(row)];
          repairs.mergedHeaders += 1;
        }
      }
      if (replacement === null) continue;
      for (; next < table.start; next++) lines.push(source[next]!);
      for (const line of replacement) lines.push(line);
      next = table.end;
    }
    for (; next < source.length; next++) lines.push(source[next]!);
    return lines.join("\n");
  });
  return { markdown: pages.join("\f"), repairs };
}

/** tableReliability's reason for a page whose HTML tables the parser VM could not read (unavailable, failed, invalid). */
export const TABLE_HTML_UNSCANNED_SIGNAL = "table:html-unscanned";

/** Body cells empty above this share make a table unreliable (merged or misplaced cells). */
export const TABLE_UNRELIABLE_EMPTY_CELL_SHARE = 0.4;

/**
 * A table that leaked out of the extractor's tables (Doppler cut a borderless table at a gap between row groups, wrote its
 * rows as text, kept only its header, or merged numeric columns into one cell). Each signal is a document class seen in
 * financial, statistical and government tables, measured from the page's own Markdown:
 *
 * - `table:numeric-prose`: at least `numericProseMinLines` consecutive text lines outside every table (blank lines between
 *   them allowed, any other line breaks the run) that each hold at least `numericProseMinNumbers` numeric tokens making up
 *   at least `numericProseMinShare` of the line's tokens, at least `numericProseMinMeasured` of them measured values (a
 *   decimal or thousands separator, a percent or parentheses), beside at least one word (a row label), and that neither
 *   end a sentence nor are list items. Dot leaders do not count as tokens. Phone and fax numbers, chart-axis tick runs and
 *   enumerations (numbers in arithmetic progression: `0 20 40 60`, `1 2 3 4`) never count. Table rows written as text.
 * - `table:header-only`: a table of at most `headerOnlyMaxRows` rows that are all header-like (one header row, or a
 *   two-row header with no body row at all), at least `headerOnlyMinColumns` columns, no cell
 *   mostly made of numbers, no value-like cell (a date or an identifier: digits joined by `/` or `-`, or a run of five or
 *   more digits) and only short cells (at most `headerOnlyMaxCellWords` words), whose body is elsewhere on the page: at
 *   least `numericProseMinLines` number-heavy text lines, or another table with two or more rows of numbers. An empty
 *   form's label row or a feature matrix alone is not one.
 * - `table:merged-numeric-cell`: at least `mergedCellMinCells` cells of one table each holding at least
 *   `mergedCellMinNumbers` numeric tokens that make up at least half their tokens, two of them measured values: columns
 *   collapsed into one (a single such cell, like a coordinate triple, is a value). Phone numbers and digit-per-box form fields are plain digit groups and do not count.
 *
 * These signals qualify any page with a text layer for a model read, table-heavy or not (classify-route), at most
 * tableLeakPageCap(pages) pages per document.
 */
export const TABLE_LEAK = {
  numericProseMinLines: 3,
  numericProseMinNumbers: 4,
  numericProseMinShare: 0.5,
  numericProseMinMeasured: 2,
  headerOnlyMaxRows: 2,
  headerOnlyMinColumns: 3,
  headerOnlyMaxCellWords: 8,
  mergedCellMinNumbers: 3,
  mergedCellMinCells: 2,
} as const;

/**
 * Pages of one document the leak signals may send to a model read: `base` plus `share` of its pages, at most `max`. A leak
 * signal is evidence from the page's own text, which a hostile or unusual document controls, so it can never select every
 * page: a 10-page report gets 3, a 100-page one 8, anything from 340 pages up 20. Real leaks cluster on a document's few
 * statistical tables; the cap keeps the worst case a fixed, small number of Rich reads per document.
 */
export const TABLE_LEAK_PAGE_CAP = { base: 3, share: 0.05, max: 20 } as const;
export function tableLeakPageCap(pageCount: number, cap: typeof TABLE_LEAK_PAGE_CAP = TABLE_LEAK_PAGE_CAP): number {
  return Math.min(cap.max, cap.base + Math.floor(Math.max(0, pageCount) * cap.share));
}

export const TABLE_LEAK_SIGNALS: ReadonlySet<string> = new Set(["table:numeric-prose", "table:header-only", "table:merged-numeric-cell"]);

/**
 * A number as statistical tables print it: optional sign, currency, parentheses, footnote star or percent around digits
 * with separators (`-1,234.5`, `(12)`, `$4.2`, `*–0.5`, `18%`), or a missing-value placeholder (`–`, `—`, `(X)`, `n.a.`).
 */
const LEAK_NUMBER = /^[-+−–—(*$€£¥]{0,3}\d[\d,.]*[)%*]{0,2}$|^[-–—]$|^\(x\)$|^n\.?a\.?$/i;
const isLeakNumber = (token: string) => token.length <= 32 && LEAK_NUMBER.test(token);
const LETTERS = /\p{L}{2,}/u;
const DOT_LEADER = /^[.·…]+$/;
/** Tested on a token's last 64 characters only, so a long token cannot make the unanchored scan quadratic. */
const SENTENCE_END = /\p{Ll}{2,}[.!?]["'”’)]?$/u;
const endsSentence = (token: string) => SENTENCE_END.test(token.length > 64 ? token.slice(-64) : token);
/** A phone or fax number: optional country code, then 3-3-4 or 3-4 digit groups. */
const PHONE = /(?:^|\s)(?:\+?\d{1,3}[\s.-])?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?:\s|$)/;
const LIST_MARKER = /^(?:[-*+•·▪◦–—]|\d{1,3}[.)]|\(?[a-z]\))$/i;
/** A measured value as tables print it: a decimal or thousands separator, a percent, or parentheses (`1,409`, `0.3`, `(12)`). */
const MEASURED_NUMBER = /\d[.,]\d|%|^[-+−–—*$€£¥]{0,3}\(/;
/** A date or identifier (`02/19/2026`, `R-26-018842`, `20211694530`): a value, never a header label. */
const VALUE_TOKEN = /\d[/-]\d|\d{5,}/;

/**
 * The page's lines with every HTML table and pipe-table row replaced by a run break (null); blank lines dropped. Runs of
 * number-heavy lines are counted over this list, so a table between two lines separates them.
 */
function nonTableLines(page: string, htmlTableSpans: readonly ScannedHtmlTable[]): Array<string | null> {
  const parts: string[] = [];
  let at = 0;
  for (const table of htmlTableSpans) { parts.push(page.slice(at, table.start), "\n\u0000\n"); at = table.end; }
  parts.push(page.slice(at));
  const lines: Array<string | null> = [];
  for (const line of parts.join("").split("\n")) {
    if (!line.trim()) continue;
    lines.push(line === "\u0000" || pipeRowInner(line) !== null || isSeparatorLine(line) ? null : line);
  }
  return lines;
}

const numericValue = (token: string) => Number(token.replace(/[^\d.-]/g, "").replace(/(?!^)-/g, ""));

/** Four or more numbers in arithmetic progression: a chart axis's ticks or an enumeration, not a table row. */
function isArithmeticRun(numbers: string[]): boolean {
  if (numbers.length < 4) return false;
  const values = numbers.map(numericValue);
  if (values.some((value) => !Number.isFinite(value))) return false;
  const step = values[1]! - values[0]!;
  return step !== 0 && values.every((value, index) => index === 0 || Math.abs(value - values[index - 1]! - step) < 1e-9);
}

/** A line with the shape of a table row written as text (before the measured-value and pattern exclusions). */
function numericProseTokens(line: string, rules: typeof TABLE_LEAK): string[] | null {
  if (line.length > TABLE_MAX_LINE_CHARS) return null;
  const tokens = line.trim().split(/\s+/).filter((token) => !DOT_LEADER.test(token));
  if (tokens.length === 0 || LIST_MARKER.test(tokens[0]!)) return null;
  const numbers = tokens.filter(isLeakNumber);
  if (numbers.length < rules.numericProseMinNumbers || numbers.length / tokens.length < rules.numericProseMinShare) return null;
  // A row label: without one, a run of numbers is more often a chart's tick labels or an equation than a table row.
  if (!tokens.some((token) => !isLeakNumber(token) && LETTERS.test(token))) return null;
  return endsSentence(tokens[tokens.length - 1]!) ? null : numbers;
}

function isNumericProseLine(line: string, rules: typeof TABLE_LEAK): boolean {
  const numbers = numericProseTokens(line, rules);
  if (!numbers || PHONE.test(line) || isArithmeticRun(numbers)) return false;
  return numbers.filter((token) => MEASURED_NUMBER.test(token)).length >= rules.numericProseMinMeasured;
}

/** Rows of a table with at least two numeric cells. */
const numericRows = (table: { header: string[]; body: string[][] }) =>
  [table.header, ...table.body].filter((cells) => cells.filter((cell) => cell.trim() !== "" && cell.trim().split(/\s+/).every(isLeakNumber)).length >= 2).length;

function leakSignals(page: string, htmlTableSpans: readonly ScannedHtmlTable[], tables: ReadonlyArray<{ header: string[]; body: string[][] }>, rules: typeof TABLE_LEAK): string[] {
  const signals: string[] = [];
  let run = 0;
  let numberHeavyLines = 0;
  for (const line of nonTableLines(page, htmlTableSpans)) {
    if (line !== null && numericProseTokens(line, rules) && !PHONE.test(line)) numberHeavyLines += 1;
    run = line !== null && isNumericProseLine(line, rules) ? run + 1 : 0;
    if (run >= rules.numericProseMinLines && !signals.includes("table:numeric-prose")) signals.push("table:numeric-prose");
    // Both facts the page can give are known: stop scanning (bounded work on long pages).
    if (signals.length && numberHeavyLines >= rules.numericProseMinLines) break;
  }
  const tokens = (cell: string) => cell.split(/\s+/).filter(Boolean);
  const words = (cell: string) => tokens(cell).length;
  for (const table of tables) {
    const rows = [table.header, ...table.body];
    const columns = Math.max(...rows.map((cells) => cells.length));
    // A header with no body row at all, and its body elsewhere on the page: written as number-heavy text, or extracted as
    // a separate table of numbers.
    const bodyElsewhere = numberHeavyLines >= rules.numericProseMinLines || tables.some((other) => other !== table && numericRows(other) >= 2);
    if (rows.length <= rules.headerOnlyMaxRows && bodyElsewhere && columns >= rules.headerOnlyMinColumns &&
        rows.every((cells) => cells.every((cell) => !VALUE_TOKEN.test(cell) && words(cell) <= rules.headerOnlyMaxCellWords &&
          tokens(cell).filter(isLeakNumber).length * 2 <= words(cell) && !isLeakNumber(cell))) &&
        rows.some((cells) => cells.some((cell) => LETTERS.test(cell))) && !signals.includes("table:header-only")) {
      signals.push("table:header-only");
    }
    const mergedCells = rows.reduce((sum, cells) => sum + cells.filter((cell) => {
      const numbers = tokens(cell).filter(isLeakNumber);
      return numbers.length >= rules.mergedCellMinNumbers && numbers.length * 2 >= words(cell) &&
        numbers.filter((token) => MEASURED_NUMBER.test(token)).length >= 2;
    }).length, 0);
    if (mergedCells >= rules.mergedCellMinCells && !signals.includes("table:merged-numeric-cell")) signals.push("table:merged-numeric-cell");
  }
  return signals;
}

/**
 * Why a page's tables (after repairMarkdownTables) cannot be served as extracted: rows with different column counts, most
 * body cells empty, or a table that leaked out of the extracted tables (TABLE_LEAK). Empty when every table looks sound. A
 * page with a text layer is read by a model (classify-route) when it is table-heavy and has any of these, or has a leak
 * signal (TABLE_LEAK_SIGNALS) whether or not it is table-heavy; otherwise Doppler's table is served.
 */
export function tableReliability(page: string, rules: typeof TABLE_LEAK = TABLE_LEAK, scan?: HtmlTableScan | null): string[] {
  // An oversized page is not scanned (customer text; bounded work): its tables are unknown, so it is a model's to read.
  if (page.length > TABLE_SCAN_MAX_PAGE_CHARS) return ["table:oversized-page"];
  const html = !hasHtmlTableMarkup(page) ? EMPTY_SCAN : scan === undefined ? scanPageTables(page) : scan;
  // The parser VM could not read the page's HTML tables: they are unknown, so (like an oversized page) a model's to read.
  if (html === null) return [TABLE_HTML_UNSCANNED_SIGNAL];
  const signals = new Set<string>();
  // A spanning HTML table's row lengths do not show its columns; it is judged only by its empty cells.
  const tables = [...pipeTables(page.split("\n")).map((table) => ({ ...table, simple: true })), ...htmlTables(html.tables)];
  for (const table of tables) {
    if (table.body.length === 0) continue;
    if (table.simple && table.body.some((cells) => cells.length !== table.header.length)) signals.add("table:inconsistent-columns");
    // A blank first cell on a row whose other cells are filled continues a row-spanning cell above (a merged label); it
    // is sound structure, not a missing value, and is not counted.
    const body = table.body.flatMap((cells) => (!cells[0] && cells.slice(1).every(Boolean) ? cells.slice(1) : cells));
    if (body.length > 0 && body.filter((cell) => !cell).length / body.length > TABLE_UNRELIABLE_EMPTY_CELL_SHARE) signals.add("table:mostly-empty-cells");
  }
  for (const signal of leakSignals(page, html.tables, tables, rules)) signals.add(signal);
  return [...signals];
}
