import { describe, expect, it } from "vitest";

import { readVisionTablesBatch, type VisionTableRow } from "./vision-tables-guest.js";
import { fillCoveredCells, renderVisionTablePages, sanitizeVisionPageTables } from "./vision-tables-vm.js";

const cell = (t: string) => ({ h: false, rs: 1, cs: 1, t });
const row = (...texts: string[]): VisionTableRow => ({ head: false, cells: texts.map(cell) });

// A slide whose values sit under drawn black boxes: the text layer holds them, the image (and so the read) does not.
const layer = ["# Warehouse summary", "", "Pallets received 4,210", "", "Dock Bay 7", "", "Signed by A. Rivera", "",
  "Remarks Two crates were damaged in transit.", "", "Quarterly report 7"].join("\n");
const read = [
  "# Warehouse summary", "",
  "<table><tbody><tr><td>Pallets received</td><td></td></tr><tr><td>Dock</td><td></td></tr>" +
    "<tr><td>Signed by</td><td></td></tr><tr><td>Remarks</td><td></td></tr></tbody></table>", "",
  "Quarterly report", "", "7",
].join("\n");

describe("covered table cells take the text layer's value", () => {
  it("fills each label row's empty value from the one text-layer line that starts with its label", () => {
    const rows = [row("Pallets received", ""), row("Dock", ""), row("Signed by", ""), row("Remarks", "")];
    const { rows: out, filled } = fillCoveredCells(rows, layer, read);
    expect(filled).toBe(4);
    expect(out.map((r) => r.cells[1]!.t)).toEqual(["4,210", "Bay 7", "A. Rivera", "Two crates were damaged in transit."]);
  });

  it("fills through the batched rebuild and counts the fills", async () => {
    const { texts, stats } = await sanitizeVisionPageTables([read], null, { vmOnly: false, textLayers: [layer] });
    expect(texts[0]).toContain("<td>4,210</td>");
    expect(texts[0]).toContain("<td>Two crates were damaged in transit.</td>");
    expect(stats.coveredCellsFilled).toBe(4);
    // Without a text layer the read is unchanged.
    expect(renderVisionTablePages([read], readVisionTablesBatch([read]))[0]).not.toContain("4,210");
  });

  it("fills a middle cell from the line that starts and ends with the row's other cells, and reads Markdown pipe rows", () => {
    const { rows } = fillCoveredCells([row("North", "", "rising")], "| North | 12.4 | rising |", "<table></table>");
    expect(rows[0]!.cells[1]!.t).toBe("12.4");
  });

  it("leaves a cell empty when the value is on the read page, is prose the read holds, or is ambiguous", () => {
    // The read shows the value elsewhere: an empty cell is the table's own.
    expect(fillCoveredCells([row("Pallets received", "")], layer, `${read}\n\n4,210 units`).filled).toBe(0);
    // A prose line that starts with the label and that the read holds.
    const prose = "Total revenue grew in every region this year.";
    expect(fillCoveredCells([row("Total", "")], prose, `<table></table>\n\n${prose}`).filled).toBe(0);
    // Two lines start with the label and leave different values.
    expect(fillCoveredCells([row("Total", "")], "Total 12\nTotal 14", "<table></table>").filled).toBe(0);
    // A long remainder is a paragraph, not a cell.
    expect(fillCoveredCells([row("Notes", "")], `Notes ${"lorem ipsum dolor ".repeat(20)}`, "<table></table>").filled).toBe(0);
  });

  it("fills only rows with exactly one empty, unspanned cell beside non-empty ones", () => {
    expect(fillCoveredCells([row("", "")], "anything 1", "<table></table>").filled).toBe(0);
    expect(fillCoveredCells([row("Pallets received", "", "")], layer, read).filled).toBe(0);
    expect(fillCoveredCells([{ head: false, cells: [cell("Pallets received"), { ...cell(""), cs: 2 }] }], layer, read).filled).toBe(0);
  });

  it("needs a strong anchor and never fills a header row", () => {
    // A short leading anchor ("5") or a lone trailing number matches unrelated lines.
    expect(fillCoveredCells([row("", "5")], "Chapter 5", "<table></table>").filled).toBe(0);
    expect(fillCoveredCells([row("Q1", "")], "Q1 forecast unchanged", "<table></table>").filled).toBe(0);
    // An empty corner cell beside header cells is layout, not a covered value.
    const head = { head: false, cells: [cell(""), { ...cell("2023"), h: true }, { ...cell("2024"), h: true }] };
    expect(fillCoveredCells([head], "Net sales, $m 2023 2024", "<table></table>").filled).toBe(0);
    expect(fillCoveredCells([{ head: true, cells: [cell("Region"), cell("")] }], "Region North", "<table></table>").filled).toBe(0);
    // A strong trailing anchor still fills a first-column cell.
    expect(fillCoveredCells([row("", "approved by finance")], "Budget line approved by finance", "<table></table>").rows[0]!.cells[0]!.t)
      .toBe("Budget line");
  });

  it("keeps a value's inner punctuation and compares the read page normalised", () => {
    expect(fillCoveredCells([row("Field name", "")], "Field name snake_case_id", "<table></table>").rows[0]!.cells[1]!.t).toBe("snake_case_id");
    expect(fillCoveredCells([row("Field name", "")], "**Field name** \\*starred\\*", "<table></table>").rows[0]!.cells[1]!.t).toBe("*starred*");
    // The read shows the value with a ligature: it is already on the page, so the cell stays empty.
    expect(fillCoveredCells([row("Department", "")], "Department finance", "<table></table>\n\n\ufb01nance").filled).toBe(0);
    // A line whose lower case changes length cannot be cut by the anchors: skipped rather than cut wrong.
    expect(fillCoveredCells([row("İİ Label", "")], "İİ Label value", "<table></table>").filled).toBe(0);
  });

  it("stays fast on a hostile text layer", () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => row(`Label number ${i}`, ""));
    const hostile = Array.from({ length: 2_000 }, (_, i) => `Label number ${i} ${"x".repeat(5_000)}`).join("\n");
    const started = performance.now();
    expect(fillCoveredCells(rows, hostile, "<table></table>").filled).toBe(0);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
