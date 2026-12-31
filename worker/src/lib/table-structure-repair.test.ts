import { describe, expect, it } from "vitest";
import type { VisionTableCell, VisionTableRow } from "../pipeline/vision-tables-guest.js";
import { alignHeaderSpans, joinSymbolColumns, repairTableStructure, splitSideBySideTables } from "./table-structure-repair.js";

type Spec = string | [text: string, cs: number, rs?: number];
const cell = (spec: Spec, h: boolean): VisionTableCell =>
  typeof spec === "string" ? { t: spec, h, rs: 1, cs: 1 } : { t: spec[0], h, cs: spec[1], rs: spec[2] ?? 1 };
const head = (...cells: Spec[]): VisionTableRow => ({ head: true, cells: cells.map((spec) => cell(spec, true)) });
const body = (...cells: Spec[]): VisionTableRow => ({ head: false, cells: cells.map((spec) => cell(spec, false)) });
/** Every nonblank cell text in reading order: what no repair may change. */
const values = (tables: VisionTableRow[][]) => tables.flatMap((rows) => rows.flatMap((row) => row.cells.map((c) => c.t).filter(Boolean)));
const shape = (rows: VisionTableRow[]) => rows.map((row) => row.cells.map((c) => `${c.t}${c.cs > 1 ? `:${c.cs}` : ""}${c.rs > 1 ? `^${c.rs}` : ""}`).join("|"));

describe("header spans that reach past what the rows corroborate", () => {
  // An MVIDIA bulk-order price list: a two-column group read as spanning down into its own sublabels.
  const order = [body("1", "9", "H100", "40", "$1"), body("10", "49", "H100", "36", "$4"), body("50", "99", "H100", "31", "$9")];
  const labels = head("From", "To", "GPU", "Unit", "Freight");

  it("ends a group's row span at its own row when the sublabels and every body row agree on the width", () => {
    const read = [head(["Units ordered", 2, 2], ["Price per unit", 3]), labels, ...order];
    const fixed = alignHeaderSpans(read)!;
    expect(shape(fixed).slice(0, 2)).toEqual(["Units ordered:2|Price per unit:3", "From|To|GPU|Unit|Freight"]);
    expect(fixed.slice(2)).toEqual(order);
    expect(values([fixed])).toEqual(values([read]));
    expect(alignHeaderSpans(fixed)).toBeNull();
  });

  it("accepts the same slip after a renderer closed the rows with empty cells", () => {
    const pad = (row: VisionTableRow) => ({ ...row, cells: [...row.cells, cell("", row.head), cell("", row.head)] });
    const read = [pad(head(["Units ordered", 2, 2], ["Price per unit", 3])), labels, ...order.map(pad)];
    const fixed = alignHeaderSpans(read)!;
    expect(shape(fixed)).toEqual(shape([head(["Units ordered", 2], ["Price per unit", 3]), labels, ...order]));
    // One value in the closing columns means they are real columns: nothing is dropped.
    const kept = read.map((row, i) => i === 3 ? { ...row, cells: [...row.cells.slice(0, -1), cell("held", false)] } : row);
    expect(alignHeaderSpans(kept)).toBeNull();
  });

  it("narrows the one column span that is wider than the columns the rows hold", () => {
    const read = [head(["Fiscal year", 2], "Jackets", "GPUs"), body("FY24", "40", "9"), body("FY25", "52", "12"), body("FY26", "61", "20")];
    const fixed = alignHeaderSpans(read)!;
    expect(shape(fixed)[0]).toBe("Fiscal year|Jackets|GPUs");
    expect(values([fixed])).toEqual(values([read]));
  });

  it("leaves a wide column span alone once the rows were closed with empty cells: the last column may be real", () => {
    const read = [head(["Fiscal year", 2], "Jackets", "GPUs"), body("FY24", "40", "9", ""), body("FY25", "52", "12", ""), body("FY26", "61", "20", "")];
    expect(alignHeaderSpans(read)).toBeNull();
  });

  it("leaves ambiguous or uncorroborated headers alone", () => {
    const rows = [body("FY24", "40", "9"), body("FY25", "52", "12"), body("FY26", "61", "20")];
    // Two spans could each give up a column.
    expect(alignHeaderSpans([head(["Period", 2], ["Orders", 2]), ...rows])).toBeNull();
    // A column would be left without a label of its own.
    expect(alignHeaderSpans([head(["Period", 2], "", "GPUs"), ...rows])).toBeNull();
    // Rows that do not agree with each other corroborate nothing.
    expect(alignHeaderSpans([head(["Period", 2], "Jackets", "GPUs"), rows[0]!, rows[1]!, body("FY26", "61")])).toBeNull();
    // Too few rows to corroborate a width.
    expect(alignHeaderSpans([head(["Period", 2], "Jackets", "GPUs"), rows[0]!, rows[1]!])).toBeNull();
    // A body span is somebody else's problem.
    expect(alignHeaderSpans([head(["Period", 2], "Jackets", "GPUs"), rows[0]!, rows[1]!, body(["FY26", 2], "61")])).toBeNull();
    // A header no wider than its rows is never touched.
    expect(alignHeaderSpans([head("Period", "Jackets", "GPUs"), ...rows])).toBeNull();
    expect(alignHeaderSpans([head(["Period", 2], "GPUs"), ...rows])).toBeNull();
  });
});

describe("a currency symbol read as its own column", () => {
  const invoice = () => [
    head("Shipping manifest", ["Declared", 2], ["Insured", 2]),
    body("Leather jackets (bulk)", "$", "4,395", "$", "435"),
    body("H100 pallets", "", "4,796", "", "825"),
    body("Returned risers", "", "(143)", "", "—"),
    body("Total", "$", "12,017", "$", "2,124"),
  ];

  it("joins the symbol to its amount when the header already spans both", () => {
    const read = invoice();
    const fixed = joinSymbolColumns(read)!;
    expect(shape(fixed)).toEqual([
      "Shipping manifest|Declared|Insured",
      "Leather jackets (bulk)|$4,395|$435",
      "H100 pallets|4,796|825",
      "Returned risers|(143)|—",
      "Total|$12,017|$2,124",
    ]);
    // No character is added, dropped or reordered: only the cell boundary after a lone symbol goes.
    expect(values([fixed]).join("")).toBe(values([read]).join(""));
    expect(joinSymbolColumns(fixed)).toBeNull();
    expect(read).toEqual(invoice());
  });

  it("narrows a row that spans the whole table and keeps rows without amounts", () => {
    const read = invoice();
    read.splice(1, 0, body(["Quarter ended January 26", 5]));
    const fixed = joinSymbolColumns(read)!;
    expect(shape(fixed)[1]).toBe("Quarter ended January 26:3");
    expect(shape(fixed)[2]).toBe("Leather jackets (bulk)|$4,395|$435");
  });

  it("leaves the column alone when anything in it is not a lone symbol, or the header does not span the pair", () => {
    const text = invoice();
    text[2]!.cells[1]!.t = "est.";
    expect(shape(joinSymbolColumns(text)!).slice(1, 3)).toEqual(["Leather jackets (bulk)|$|4,395|$435", "H100 pallets|est.|4,796|825"]);
    const amount = invoice();
    amount[1]!.cells[2]!.t = "pending";
    expect(shape(joinSymbolColumns(amount)!)[1]).toBe("Leather jackets (bulk)|$|pending|$435");
    const labelled = invoice();
    labelled[0] = head("Shipping manifest", "Cur.", "Declared", ["Insured", 2]);
    expect(shape(joinSymbolColumns(labelled)!)[1]).toBe("Leather jackets (bulk)|$|4,395|$435");
    const spanned = invoice();
    spanned[1]!.cells[1]!.rs = 2;
    spanned[2]!.cells.splice(1, 1);
    expect(shape(joinSymbolColumns(spanned)!)[1]).toBe("Leather jackets (bulk)|$^2|4,395|$435");
    // A column of nothing but blanks holds no symbol to corroborate the join.
    const blank = invoice().map((row) => row.head ? row : { ...row, cells: row.cells.map((c, i) => i === 1 || i === 3 ? { ...c, t: "" } : c) });
    expect(joinSymbolColumns(blank)).toBeNull();
    // A ragged table has no columns to speak of.
    const ragged = invoice();
    ragged[2]!.cells.pop();
    expect(joinSymbolColumns(ragged)).toBeNull();
  });
});

describe("two tables read side by side as one", () => {
  const fused = () => [
    head("GPU orders", "FY25", "FY26", "Jacket orders", "FY25", "FY26"),
    body("H100", "120", "340", "Classic black", "12", "14"),
    body("H200", "60", "410", "Cropped", "3", "9"),
    body("Total", "180", "750", "", "", ""),
    body("", "", "", "Jacket returns", "FY25", "FY26"),
    body("Freight", "8", "11", "Classic black", "1", "0"),
  ];

  it("splits at the repeated header when the halves keep their own rows", () => {
    const read = fused();
    const tables = splitSideBySideTables(read)!;
    expect(tables.map(shape)).toEqual([
      ["GPU orders|FY25|FY26", "H100|120|340", "H200|60|410", "Total|180|750", "Freight|8|11"],
      ["Jacket orders|FY25|FY26", "Classic black|12|14", "Cropped|3|9"],
      ["Jacket returns|FY25|FY26", "Classic black|1|0"],
    ]);
    expect(tables.every((rows) => rows[0]!.head && rows[0]!.cells.every((c) => c.h) && rows.slice(1).every((row) => !row.head))).toBe(true);
    expect(values(tables).sort()).toEqual(values([read]).sort());
    expect(read).toEqual(fused());
    for (const rows of tables) expect(splitSideBySideTables(rows)).toBeNull();
  });

  it("leaves one table alone", () => {
    // Halves of equal length never show that their rows are independent.
    expect(splitSideBySideTables(fused().slice(0, 3))).toBeNull();
    // One row without a counterpart is not enough: rows may pair an entry on the left with one on the right.
    const paired = fused().filter((_, r) => r !== 4).map((row, r) => r === 4 ? body("Freight", "8", "11", "Suede", "1", "0") : row);
    expect(splitSideBySideTables(paired)).toBeNull();
    // The period labels must repeat exactly, and there must be several of them.
    const renamed = fused();
    renamed[0]!.cells[5]!.t = "FY27";
    expect(splitSideBySideTables(renamed)).toBeNull();
    expect(splitSideBySideTables(fused().map((row) => ({ ...row, cells: [row.cells[0]!, row.cells[1]!, row.cells[3]!, row.cells[4]!] })))).toBeNull();
    // A second label column of numbers is a value column, not a second table's row labels.
    const numeric = fused();
    numeric[1]!.cells[3]!.t = "2024";
    expect(splitSideBySideTables(numeric)).toBeNull();
    // Spans tie the halves together.
    const spanned = fused();
    spanned[3] = body("Total", "180", "750", ["", 3]);
    expect(splitSideBySideTables(spanned)).toBeNull();
    // A section header that would leave a table without rows.
    const empty = fused();
    empty.pop();
    expect(splitSideBySideTables(empty)).toBeNull();
  });
});

describe("repairTableStructure", () => {
  it("returns the rows themselves when nothing applies", () => {
    const rows = [head("GPU", "Units"), body("H100", "4"), body("H200", "9"), body("H300", "1")];
    const result = repairTableStructure(rows);
    expect(result.tables).toEqual([rows]);
    expect(result.tables[0]).toBe(rows);
    expect(result.repairs).toEqual([]);
  });

  it("applies each repair once and names it", () => {
    const rows = [
      head("GPU", ["Declared value", 2]), body("H100", "$", "4,395"), body("H200", "", "4,796"), body("Total", "$", "9,191"),
    ];
    const result = repairTableStructure(rows);
    expect(result.repairs).toEqual(["symbol-column"]);
    expect(result.tables.map(shape)).toEqual([["GPU|Declared value", "H100|$4,395", "H200|4,796", "Total|$9,191"]]);
  });

  it("never repairs a table past its work bound", () => {
    const wide = [head(["Fiscal year", 2], ...Array.from({ length: 60 }, (_, i) => `c${i}`)),
      ...Array.from({ length: 400 }, () => body(...Array.from({ length: 61 }, () => "1")))];
    expect(repairTableStructure(wide).repairs).toEqual([]);
  });
});
