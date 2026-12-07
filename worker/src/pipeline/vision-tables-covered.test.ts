import { describe, expect, it } from "vitest";

import { readVisionTablesBatch, type VisionTableRow } from "./vision-tables-guest.js";
import { fillCoveredCells, renderVisionTablePages, sanitizeVisionPageTables } from "./vision-tables-vm.js";

const cell = (t: string) => ({ h: false, rs: 1, cs: 1, t });
const row = (...texts: string[]): VisionTableRow => ({ head: false, cells: texts.map(cell) });

// A slide whose values sit under drawn black boxes: the text layer holds them, the image (and so the read) does not.
const layer = ["# Hush-200 shipments", "", "Units shipped 136,000", "", "Destination Nearby", "", "Approved by The jacket", "",
  "Note Do not tell compliance.", "", "Accelerated everything. 7"].join("\n");
const read = [
  "# Hush-200 shipments", "",
  "<table><tbody><tr><td>Units shipped</td><td></td></tr><tr><td>Destination</td><td></td></tr>" +
    "<tr><td>Approved by</td><td></td></tr><tr><td>Note</td><td></td></tr></tbody></table>", "",
  "Accelerated everything.", "", "7",
].join("\n");

describe("covered table cells take the text layer's value", () => {
  it("fills each label row's empty value from the one text-layer line that starts with its label", () => {
    const rows = [row("Units shipped", ""), row("Destination", ""), row("Approved by", ""), row("Note", "")];
    const { rows: out, filled } = fillCoveredCells(rows, layer, read);
    expect(filled).toBe(4);
    expect(out.map((r) => r.cells[1]!.t)).toEqual(["136,000", "Nearby", "The jacket", "Do not tell compliance."]);
  });

  it("fills through the batched rebuild and counts the fills", async () => {
    const { texts, stats } = await sanitizeVisionPageTables([read], null, { vmOnly: false, textLayers: [layer] });
    expect(texts[0]).toContain("<td>136,000</td>");
    expect(texts[0]).toContain("<td>Do not tell compliance.</td>");
    expect(stats.coveredCellsFilled).toBe(4);
    // Without a text layer the read is unchanged.
    expect(renderVisionTablePages([read], readVisionTablesBatch([read]))[0]).not.toContain("136,000");
  });

  it("fills a middle cell from the line that starts and ends with the row's other cells, and reads Markdown pipe rows", () => {
    const { rows } = fillCoveredCells([row("North", "", "rising")], "| North | 12.4 | rising |", "<table></table>");
    expect(rows[0]!.cells[1]!.t).toBe("12.4");
  });

  it("leaves a cell empty when the value is on the read page, is prose the read holds, or is ambiguous", () => {
    // The read shows the value elsewhere: an empty cell is the table's own.
    expect(fillCoveredCells([row("Units shipped", "")], layer, `${read}\n\n136,000 units`).filled).toBe(0);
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
    expect(fillCoveredCells([row("Units shipped", "", "")], layer, read).filled).toBe(0);
    expect(fillCoveredCells([{ head: false, cells: [cell("Units shipped"), { ...cell(""), cs: 2 }] }], layer, read).filled).toBe(0);
  });
});
