import type { VisionTableCell, VisionTableRow } from "../pipeline/vision-tables-guest.js";

/**
 * Structure repairs for a table a reader transcribed, on the parser VM's typed rows (the host never parses markup).
 *
 * A repair changes where cells sit, never what they say. Each one applies only when the table's own rows corroborate
 * it, and returns null (the rows stay as read) for anything ambiguous:
 *
 * - alignHeaderSpans: one header span reaches past the columns the sublabels and every body row agree on.
 * - joinSymbolColumns: a currency symbol was read as its own column beside its amounts.
 * - splitSideBySideTables: two tables printed side by side were read as one wide table.
 *
 * Invariant, checked before a repair is returned (sameValues): every nonblank cell text survives. Span and split
 * repairs keep each text byte for byte in its own cell. The symbol join keeps every character in reading order and
 * removes one cell boundary, after a lone currency symbol.
 */
type Rows = VisionTableRow[];

export type TableStructureRepair = "header-span" | "symbol-column" | "side-by-side";

const MAX_COLUMNS = 100;
/** Grid slots a table may cover and still be repaired: every repair is linear in them. */
const MAX_SLOTS = 20_000;
/** Header cells tried as the one over-reaching span (each try re-places the header). */
const MAX_HEADER_CELLS = 200;
/** Rows filled in one half only before two halves count as tables of their own. */
const MIN_INDEPENDENT_ROWS = 2;
/** Body rows that must agree before they corroborate a width. */
const MIN_BODY_ROWS = 3;

const blank = (cell: VisionTableCell) => !cell.t.trim();
const plain = (cell: VisionTableCell) => cell.rs === 1 && cell.cs === 1;
const NUMERIC = /^[\s\p{Sc}(+\-−–—]*\d[\d.,%\s)]*$/u;
/** A lone currency symbol, with the letters some carry (US$, HK$). */
const SYMBOL = /^(?:[A-Z]{1,3})?\p{Sc}$/u;
/** A figure is never longer than this: a longer cell is not tried against AMOUNT at all. */
const MAX_AMOUNT_CHARS = 64;
/**
 * What a symbol may be joined to: a figure, or the dash that stands for none. Linear on any input: digit groups are
 * separated by whitespace that only a digit group may follow, and no two whitespace runs are adjacent.
 */
const AMOUNT = /^(?:[(+\-−–—]?\s*\d[\d.,]*(?:\s+[\d.,]+)*(?:\s*[)%])?|[-−–—]+)(?:\s*[¹²³⁴-⁹*†‡]+)?$/u;
const amount = (cell: VisionTableCell) => {
  const text = cell.t.trim();
  return text.length <= MAX_AMOUNT_CHARS && AMOUNT.test(text);
};
const symbol = (cell: VisionTableCell) => {
  const text = cell.t.trim();
  return text.length <= 8 && SYMBOL.test(text);
};

interface Slot { cell: VisionTableCell; row: number; col: number }
interface Layout { width: number; filled: number[]; cover: Array<Array<Slot | undefined>> }

/** Occupied-slot placement of one section's rows; null when spans overlap, leave their section or the grid is too wide. */
function place(rows: Rows): Layout | null {
  const cover: Array<Array<Slot | undefined>> = rows.map(() => []);
  let width = 0;
  for (let r = 0; r < rows.length; r++) {
    let col = 0;
    for (const cell of rows[r]!.cells) {
      while (cover[r]![col]) col += 1;
      if (col + cell.cs > MAX_COLUMNS || r + cell.rs > rows.length) return null;
      const slot = { cell, row: r, col };
      for (let rr = r; rr < r + cell.rs; rr++) for (let cc = col; cc < col + cell.cs; cc++) {
        if (cover[rr]![cc]) return null;
        cover[rr]![cc] = slot;
      }
      col += cell.cs;
      width = Math.max(width, col);
    }
  }
  const filled = cover.map((row) => { let n = 0; for (const slot of row) if (slot) n += 1; return n; });
  return { width, filled, cover };
}

const slots = (rows: Rows) => rows.reduce((sum, row) => sum + row.cells.reduce((n, cell) => n + cell.rs * cell.cs, 0), 0);
const copy = (rows: Rows): Rows => rows.map((row) => ({ head: row.head, cells: row.cells.map((cell) => ({ ...cell })) }));
const texts = (tables: Rows[]) => tables.flatMap((rows) => rows.flatMap((row) => row.cells.flatMap((cell) => (blank(cell) ? [] : [cell.t]))));

/** The repaired tables hold exactly the nonblank texts read (`joined`: the same characters in order, cell boundaries aside). */
function sameValues(before: Rows, after: Rows[], joined = false): boolean {
  const a = texts([before]);
  const b = texts(after);
  if (joined) return a.join("").replace(/\s+/g, "") === b.join("").replace(/\s+/g, "");
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const text of a) counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const text of b) {
    const left = counts.get(text);
    if (!left) return false;
    counts.set(text, left - 1);
  }
  return true;
}

/** Header rows (a leading run) and body rows; null when a header row follows a body row or either is missing. */
function sections(rows: Rows): { head: Rows; body: Rows } | null {
  const firstBody = rows.findIndex((row) => !row.head);
  if (firstBody < 1 || rows.slice(firstBody).some((row) => row.head)) return null;
  return { head: rows.slice(0, firstBody), body: rows.slice(firstBody) };
}

/**
 * One header span reaches past the columns the table holds: a group cell read as spanning down into its own sublabels
 * (which pushes them sideways), or a column span one too wide. The header then places wider than the body, and a
 * renderer can only close every body row with empty cells, under the wrong labels.
 *
 * The span is shortened only when the rows themselves settle it:
 * - at least MIN_BODY_ROWS body rows, all plain cells, all the same width, with a value somewhere in the last column;
 * - exactly one header cell whose span, shortened (a column span by the excess, or a row span to its own row), makes
 *   every header row fill exactly that width;
 * - after that, every column sits under a nonblank single-column label of its own.
 * Two candidate spans, a column left unlabelled or uneven body rows leave the table as read. (One reading stays
 * indistinguishable and is resolved towards the span: a table whose last labelled column is empty in every row, read
 * with that cell left out of every row. A single value there makes the rows uneven, and the table is left as read.)
 *
 * A table whose rows were already closed with empty cells (it was rendered before) qualifies only for the row-span
 * slip, when the closing columns are empty in every row and exactly as wide as the group: sublabels sitting over
 * columns with no value at all, beside a group with none, is not a reading of any real table. A column span over
 * closed rows is left alone, since the empty last column may be a real one.
 */
export function alignHeaderSpans(rows: Rows): Rows | null {
  const parts = sections(rows);
  if (!parts || parts.body.length < MIN_BODY_ROWS) return null;
  const { body } = parts;
  const read = body[0]!.cells.length;
  if (read < 2 || read > MAX_COLUMNS || !body.every((row) => row.cells.length === read && row.cells.every(plain))) return null;
  let closing = 0;
  while (closing < read - 1 && body.every((row) => blank(row.cells[read - 1 - closing]!))) closing += 1;
  const width = read - closing;
  if (width < 2 || body.every((row) => blank(row.cells[width - 1]!))) return null;
  // Closing cells at the end of a header row are padding, as they are in the body.
  const head = copy(parts.head).map((row) => {
    let drop = 0;
    while (drop < closing && drop < row.cells.length - 1 && blank(row.cells.at(-1 - drop)!) && plain(row.cells.at(-1 - drop)!)) drop += 1;
    return drop ? { head: row.head, cells: row.cells.slice(0, -drop) } : row;
  });
  const cells = head.flatMap((row) => row.cells);
  if (cells.length > MAX_HEADER_CELLS) return null;
  const placed = place(head);
  if (!placed || placed.width <= width || (closing && placed.width !== read)) return null;
  const excess = placed.width - width;
  const fits = () => {
    const again = place(head);
    if (!again || again.width !== width || again.filled.some((count) => count !== width)) return false;
    // Every column ends under a label of its own.
    return again.cover.at(-1)!.every((slot) => slot !== undefined && slot.cell.cs === 1 && !blank(slot.cell));
  };
  const candidates: Array<{ cell: VisionTableCell; rs: number; cs: number }> = [];
  for (const cell of cells) {
    if (blank(cell)) continue;
    const { rs, cs } = cell;
    if (!closing && cs > excess) {
      cell.cs = cs - excess;
      if (fits()) candidates.push({ cell, rs, cs: cell.cs });
      cell.cs = cs;
    }
    if (rs > 1 && cs === excess) {
      cell.rs = 1;
      if (fits()) candidates.push({ cell, rs: 1, cs });
      cell.rs = rs;
    }
    if (candidates.length > 1) return null;
  }
  const only = candidates[0];
  if (!only) return null;
  only.cell.rs = only.rs;
  only.cell.cs = only.cs;
  const out = [...head, ...(closing ? body.map((row) => ({ head: row.head, cells: row.cells.slice(0, width) })) : body)];
  return sameValues(rows, [out]) ? out : null;
}

/**
 * A currency symbol read as a column of its own (`$ | 4,395`), as filings print it: the amount loses its unit and
 * every label sits over two columns. Column `j` is joined into `j + 1` only when, in a table that is a full rectangle:
 * - every cell of column `j` is plain and either empty or a lone currency symbol, at least one being a symbol, and
 *   every symbol sits in a body row beside a plain cell holding a figure (or the dash that stands for none);
 * - every other cell over the column (a header label, a row spanning the table) spans column `j + 1` as well, so no
 *   label is moved off its values;
 * - the symbol cannot belong to the figure on its other side. Where the cell on its left holds a figure too
 *   (`899,00 | € | 3` may be a price with a trailing symbol beside a quantity), the column is joined only when
 *   something else settles the side: a nonblank cell spanning exactly columns `j` and `j + 1` (a label over the pair),
 *   or, in each such row, that figure on the left already taking a symbol of its own from the column before it
 *   (`$ | 4,395 | $ | 435`). An empty header cell over the symbol settles nothing.
 * The symbol is then prefixed to its amount (`$4,395`), the empty cells of the column go, and spanning cells narrow by
 * one. A trailing symbol is never joined to the figure on its left: the column stays as read.
 */
export function joinSymbolColumns(rows: Rows): Rows | null {
  const firstBody = rows.findIndex((row) => !row.head);
  if (firstBody < 0 || rows.slice(firstBody).some((row) => row.head)) return null;
  // Most tables hold no lone symbol at all: they cost one pass over their cells.
  if (!rows.some((row) => !row.head && row.cells.some(symbol)) || slots(rows) > MAX_SLOTS) return null;
  const out = copy(rows);
  const header = place(out.slice(0, firstBody));
  const data = place(out.slice(firstBody));
  if (!header || !data) return null;
  const width = Math.max(header.width, data.width);
  if (width > MAX_COLUMNS || [header, data].some((part) => part.cover.length > 0 && (part.width !== width || part.filled.some((count) => count !== width)))) return null;
  const cover = [...header.cover, ...data.cover] as Slot[][];
  // Left to right: a column's side may be settled by the symbol column two to its left.
  const leading: boolean[] = [];
  for (let col = 0; col + 1 < width; col++) leading[col] = !leading[col - 1] && leadsAmounts(cover, firstBody, col, leading[col - 2] === true);
  if (!leading.includes(true)) return null;
  const narrowed = new Map<VisionTableCell, number>();
  const removed = new Set<VisionTableCell>();
  for (const row of cover) {
    for (let col = 0; col + 1 < width; col++) {
      if (!leading[col]) continue;
      const at = row[col]!;
      const next = row[col + 1]!;
      if (at === next) { narrowed.set(at.cell, (narrowed.get(at.cell) ?? 0) + 1); continue; }
      if (!blank(at.cell)) next.cell.t = at.cell.t.trim() + next.cell.t.trim();
      removed.add(at.cell);
    }
  }
  // A cell spanning rows is met once per row: it narrows once per joined column.
  for (const [cell, times] of narrowed) cell.cs -= times / cell.rs;
  const joined = out.map((row) => ({ head: row.head, cells: row.cells.filter((cell) => !removed.has(cell)) }));
  return sameValues(rows, [joined], true) ? joined : null;
}

/** Column `col` holds nothing but lone symbols that lead the figures in column `col + 1` (joinSymbolColumns). */
function leadsAmounts(cover: Slot[][], firstBody: number, col: number, leftTakesSymbol: boolean): boolean {
  let symbols = 0;
  let labelled = false;
  let settled = true;
  for (let r = 0; r < cover.length; r++) {
    const at = cover[r]![col]!;
    const next = cover[r]![col + 1]!;
    if (at === next) {
      // A label over exactly the pair says the two columns are one.
      if (at.col === col && at.cell.cs === 2 && !blank(at.cell)) labelled = true;
      continue;
    }
    if (!plain(at.cell)) return false;
    if (blank(at.cell)) continue;
    if (r < firstBody || at.cell.h || !symbol(at.cell) || !plain(next.cell) || !amount(next.cell)) return false;
    symbols += 1;
    const left = col > 0 ? cover[r]![col - 1]! : undefined;
    if (!left || !amount(left.cell)) continue;
    // A figure on the left as well: the symbol may trail it, unless that figure takes the symbol before it.
    const before = col > 1 ? cover[r]![col - 2]! : undefined;
    if (!leftTakesSymbol || !before || before === left || !plain(before.cell) || blank(before.cell)) settled = false;
  }
  return symbols > 0 && (settled || labelled);
}

/**
 * Two tables printed side by side and read as one wide table: each row then ties a line of the left table to an
 * unrelated line of the right one. The table is split down the middle only when:
 * - every cell is plain, every row has the same even number of cells (at least three per half), and the first row is
 *   the only header row;
 * - the first row repeats itself: both halves start with a label of their own and continue with the same two or more
 *   distinct column labels, exactly;
 * - both label columns hold labels, never figures;
 * - the halves keep their own rows: at least MIN_INDEPENDENT_ROWS rows are empty in one half and not in the other (rows
 *   that pair an entry on the left with one on the right, such as fixtures, fill both), and either each half has such
 *   a row, or they are where the shorter table ran out: no row filled in both halves follows one. A half left empty
 *   in some rows of one table (an entry without a counterpart, then a total across both) is not a second table.
 * Within a half, a later row that repeats the column labels under a different first label starts a further table (a
 * second titled block under the first). Rows of a half that are entirely empty were only keeping the other half's place
 * and are left out; every other cell is kept as read. A block that would hold no rows leaves the table as read.
 */
export function splitSideBySideTables(rows: Rows): Rows[] | null {
  const width = rows[0]?.cells.length ?? 0;
  const half = width / 2;
  if (rows.length < 4 || width < 6 || width > MAX_COLUMNS || width % 2 !== 0) return null;
  if (!rows.every((row, index) => row.cells.length === width && row.cells.every(plain) && (index === 0 || !row.head))) return null;
  const label = (cell: VisionTableCell) => cell.t.trim();
  const header = rows[0]!.cells.map(label);
  const labels = header.slice(1, half);
  if (!header[0] || !header[half] || labels.some((text, i) => !text || text !== header[half + 1 + i]) || new Set(labels).size !== labels.length) return null;
  const sides = [0, 1].map((side) => rows.map((row) => row.cells.slice(side * half, (side + 1) * half)));
  const empty = (cells: VisionTableCell[]) => cells.every(blank);
  const alone = [0, 0];
  let pairedAfter = false;
  for (let r = 1; r < rows.length; r++) {
    const filled = sides.map((side) => !empty(side[r]!));
    if (filled[0] && filled[1]) pairedAfter ||= alone[0]! + alone[1]! > 0;
    else if (filled[0] || filled[1]) alone[filled[0] ? 0 : 1]! += 1;
  }
  if (alone[0]! + alone[1]! < MIN_INDEPENDENT_ROWS || (pairedAfter && (!alone[0] || !alone[1]))) return null;
  if (sides.some((side) => side.some((cells, r) => r > 0 && NUMERIC.test(cells[0]!.t)))) return null;
  const tables: Rows[] = [];
  for (const side of sides) {
    let title = "";
    for (const [r, cells] of side.entries()) {
      if (r > 0 && empty(cells)) continue;
      const first = label(cells[0]!);
      const repeats = r === 0 || (first !== "" && first !== title && labels.every((text, i) => label(cells[1 + i]!) === text));
      if (repeats) {
        title = first;
        tables.push([{ head: true, cells: cells.map((cell) => ({ ...cell, h: true })) }]);
      } else tables.at(-1)!.push({ head: false, cells: cells.map((cell) => ({ ...cell })) });
    }
  }
  if (tables.some((table) => table.length < 2)) return null;
  return sameValues(rows, tables) ? tables : null;
}

/** Every structure repair that applies, in order; `tables` is `[rows]` itself when none does. */
export function repairTableStructure(rows: Rows): { tables: Rows[]; repairs: TableStructureRepair[] } {
  const repairs: TableStructureRepair[] = [];
  if (rows.length < 2 || slots(rows) > MAX_SLOTS) return { tables: [rows], repairs };
  let current = rows;
  const aligned = alignHeaderSpans(current);
  if (aligned) { current = aligned; repairs.push("header-span"); }
  const joined = joinSymbolColumns(current);
  if (joined) { current = joined; repairs.push("symbol-column"); }
  const split = splitSideBySideTables(current);
  if (split) repairs.push("side-by-side");
  return { tables: split ?? [current], repairs };
}
