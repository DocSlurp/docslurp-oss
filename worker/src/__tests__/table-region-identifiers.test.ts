import { describe, expect, it } from "vitest";
import { preserveTableRegionIdentifiers, type VisionRegionTable } from "../pipeline/vision-tables-vm.js";

const reference = "MV2026031700010049";
const doubled = "MV20260317000010049";
const line = (id: string) => "03/17 MVIDIA GPU shipment " + id + " (31,570.85) 19,212.16";
const grid = (id: string, amount = "(31,570.85)"): VisionRegionTable => ({
  rows: [{ head: false, cells: ["03/17", "MVIDIA GPU shipment", id, amount, "19,212.16"]
    .map((t) => ({ t, h: false, rs: 1, cs: 1 })) }],
  markup: "original",
});

describe("preserveTableRegionIdentifiers", () => {
  it("preserves a corroborated OCR identifier in the rows and rendered table", () => {
    const read = grid(doubled);
    const [revised] = preserveTableRegionIdentifiers("Transaction detail\n" + line(reference), [read]);
    expect(revised?.rows).toEqual(grid(reference).rows);
    expect(revised?.markup).toContain("<td>" + reference + "</td>");
    expect(read.rows).toEqual(grid(doubled).rows);
  });

  it("does not combine identifiers corroborated by different source rows", () => {
    const other = doubled.replace("MV", "PO");
    const read = grid(doubled);
    read.rows[0]!.cells.push({ t: other, h: false, rs: 1, cs: 1 });
    const source = line(reference) + " " + other + "\n" + line(doubled) + " " + reference.replace("MV", "PO");
    expect(preserveTableRegionIdentifiers(source, [read])[0]).toBe(read);
  });

  it("also preserves a repeated digit omitted by the reader", () => {
    const source = "<tr><td>03/17</td><td>MVIDIA GPU shipment</td><td>" + doubled
      + "</td><td>(31,570.85)</td><td>19,212.16</td></tr>";
    expect(preserveTableRegionIdentifiers(source, [grid(reference)])[0]?.rows).toEqual(grid(doubled).rows);
  });

  it("accepts padded digit strings corroborated by a pipe table line", () => {
    const source = "| 03/17 | MVIDIA GPU shipment | 001577823649 | (31,570.85) | 19,212.16 |";
    const [revised] = preserveTableRegionIdentifiers(source, [grid("0015777823649")]);
    expect(revised?.rows).toEqual(grid("001577823649").rows);
  });

  it("keeps the read when multiple evidence lines or validated tables share the same context", () => {
    const read = grid(doubled);
    const other = grid(reference);
    expect(preserveTableRegionIdentifiers(line(reference) + "\n" + line(doubled), [read])[0]).toBe(read);
    expect(preserveTableRegionIdentifiers(line(reference) + "\n" + line(reference), [read])[0]).toBe(read);
    const [first, second] = preserveTableRegionIdentifiers(line(reference), [read, other]);
    expect(first).toBe(read);
    expect(second).toBe(other);
  });

  it.each([
    ["(31,570.85)", "31,570.85"],
    ["-31,570.85", "+31,570.85"],
    ["−31,570.85", "31,570.85"],
    ["$31,570.85", "€31,570.85"],
    ["31,570.85 €", "31,570.85 $"],
  ])("keeps the read when the source amount %s differs from %s", (sourceAmount, readAmount) => {
    const read = grid(doubled, readAmount);
    const source = line(reference).replace("(31,570.85)", sourceAmount);
    expect(preserveTableRegionIdentifiers(source, [read])[0]).toBe(read);
  });

  it("keeps the read when a corroborating amount differs or the cell change is not a repeated digit", () => {
    const differentAmount = grid(doubled, "(31,570.86)");
    expect(preserveTableRegionIdentifiers(line(reference), [differentAmount])[0]).toBe(differentAmount);
    const changed = grid("MV2026031700010059");
    expect(preserveTableRegionIdentifiers(line(reference), [changed])[0]).toBe(changed);
    const quantity = grid("1234506789990");
    expect(preserveTableRegionIdentifiers(line("123450678990"), [quantity])[0]).toBe(quantity);
  });
  it("corrects a shared substitution across distinct padded identifiers in one grid", () => {
    const first = grid("001578823649");
    const second = grid("001578823651", "(19,570.85)");
    const source = line("001577823649") + "\n" + line("001577823651").replace("31,570.85", "19,570.85");
    const read = { ...first, rows: [...first.rows, ...second.rows] };
    const [revised] = preserveTableRegionIdentifiers(source, [read]);
    expect(revised?.rows.map((row) => row.cells[2]?.t)).toEqual(["001577823649", "001577823651"]);
    expect(preserveTableRegionIdentifiers(source, [first, second])).toEqual([first, second]);
    expect(preserveTableRegionIdentifiers(source, [first])[0]).toBe(first);
  });

  it("requires the same substitution, distinct identifiers, and agreement on signs", () => {
    const first = grid("001578823649");
    const source = line("001577823649");
    const read = (id: string) => ({ ...first, rows: [...first.rows, ...grid(id, "(19,570.85)").rows] });
    const secondLine = (id: string, amount = "(19,570.85)") => "\n" + line(id).replace("(31,570.85)", amount);
    for (const [table, evidence] of [
      [read("001578823651"), source + secondLine("001576823651")],
      [read("001578823649"), source + secondLine("001577823649")],
      [read("001578823651"), source + secondLine("001577823651", "19,570.85")],
    ] as const) {
      expect(preserveTableRegionIdentifiers(evidence, [table])[0]).toBe(table);
    }
  });

  it("keeps padded identifiers when source evidence substitutes a letter", () => {
    const first = grid("001578823649");
    const second = grid("001578823651", "(19,570.85)");
    const read = { ...first, rows: [...first.rows, ...second.rows] };
    const source = line("00157A823649") + "\n" + line("00157A823651").replace("31,570.85", "19,570.85");
    expect(preserveTableRegionIdentifiers(source, [read])[0]).toBe(read);
  });

  it("distinguishes angle-bracketed text in plain source, pipe tables, and validated cells", () => {
    const read = grid(doubled);
    const plainSource = line(reference);
    const pipes = "| 03/17 | MVIDIA GPU shipment <pending> | " + reference + " | (31,570.85) | 19,212.16 |";
    expect(preserveTableRegionIdentifiers(plainSource.replace("shipment", "shipment <pending>"), [read])[0]).toBe(read);
    expect(preserveTableRegionIdentifiers(pipes, [read])[0]).toBe(read);
    read.rows[0]!.cells[1]!.t += " <pending>";
    expect(preserveTableRegionIdentifiers(plainSource, [read])[0]).toBe(read);
    expect(preserveTableRegionIdentifiers(pipes, [read])[0]?.rows[0]?.cells[2]?.t).toBe(reference);
  });

  it("restores spaced decimal grouping only with a unique matching source row", () => {
    const read = grid(reference, "(31, 570.85)");
    const source = line(reference);
    expect(preserveTableRegionIdentifiers(source, [read])[0]?.rows).toEqual(grid(reference).rows);
    expect(preserveTableRegionIdentifiers(source + "\n" + source, [read])[0]).toBe(read);
    expect(preserveTableRegionIdentifiers(source.replace("(31,570.85)", "31,570.85"), [read])[0]).toBe(read);
    const malformed = grid(reference, "(3, 15, 70.85)");
    expect(preserveTableRegionIdentifiers(source, [malformed])[0]).toBe(malformed);
  });

  it("restores a consistently omitted digit alongside decimal grouping across distinct rows", () => {
    const first = grid("001578236493", "(31, 570.85)");
    const second = grid("001578236514", "(19 570.85)");
    const secondSource = line("0015798236514").replace("31,570.85", "19,570.85");
    const source = line("0015798236493") + "\n" + secondSource;
    const read = { ...first, rows: [...first.rows, ...second.rows] };
    const [revised] = preserveTableRegionIdentifiers(source, [read]);
    expect(revised?.rows.map((row) => row.cells.slice(2, 4).map((cell) => cell.t))).toEqual([
      ["0015798236493", "(31,570.85)"],
      ["0015798236514", "(19,570.85)"],
    ]);
    expect(preserveTableRegionIdentifiers(source, [first, second])).toEqual([first, second]);
  });

});
