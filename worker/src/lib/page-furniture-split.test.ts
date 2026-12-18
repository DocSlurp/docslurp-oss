import { describe, expect, it } from "vitest";
import { splitTextIntoPagesStrict } from "@docslurp/shared";
import { buildCanonicalDocumentFromMarkdown } from "./canonical-document.js";
import { MAX_FURNITURE_LINES_PER_PAGE, dopplerFurnitureJsonl, parseDopplerFurniture, type DopplerFurnitureDocument } from "./doppler-furniture.js";
import { droppedPageFurniture, furnitureContextForWindow } from "./page-furniture-context.js";
import {
  furnitureBudgetByPage, furnitureBudgetTotal, mergeSplitFurniture, pageFurnitureSplitEnabled, splitMarkdownPageFurniture,
  splitPageFurniture,
} from "./page-furniture-split.js";

const BODY = [
  "MVIDIA ships H-class accelerators to approved distributors only. Each pallet carries a manifest, a commercial invoice",
  "and the export classification for every board on it.",
].join(" ");

function handbookPage(page: number, body = BODY): string {
  return [
    "MVIDIA Employee Handbook — Export Controls",
    "",
    `## Section ${page}`,
    "",
    body,
    "",
    `${page}`,
  ].join("\n");
}

describe("splitPageFurniture: running headers and page numbers across pages", () => {
  it("moves a header repeated at the top of every page and the printed page numbers, keeping the body", () => {
    const pages = Array.from({ length: 6 }, (_, i) => handbookPage(i + 1));
    const split = splitPageFurniture(pages);
    for (const [index, page] of split.pages.entries()) {
      expect(page).not.toContain("Employee Handbook");
      expect(page.split("\n").at(-1)).toBe(BODY);
      expect(page).toContain(`## Section ${index + 1}`);
    }
    expect(split.lines.filter((line) => line.kind === "running")).toHaveLength(6);
    expect(split.lines.filter((line) => line.kind === "page-number").map((line) => line.text)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(split.lines.every((line) => (line.kind === "running") === (line.edge === "top"))).toBe(true);
  });

  it("moves a running footer whose number advances with the page", () => {
    const pages = Array.from({ length: 5 }, (_, i) => `${BODY}\n\nMVIDIA Leather Jacket Catalogue · page ${i + 11}`);
    const split = splitPageFurniture(pages);
    expect(split.pages.every((page) => page === BODY)).toBe(true);
    expect(split.lines.map((line) => line.edge)).toEqual(["bottom", "bottom", "bottom", "bottom", "bottom"]);
  });

  it("keeps a numbered line whose number does not follow the page (a value, not a page label)", () => {
    const values = [4100, 220, 9, 31, 870];
    const pages = values.map((value) => `${BODY}\n\nMVIDIA bulk GPU units on this pallet ${value}`);
    const split = splitPageFurniture(pages);
    expect(split.lines).toEqual([]);
    expect(split.pages).toEqual(pages);
  });

  it("keeps a heading that every page repeats: it is the document's structure", () => {
    const pages = Array.from({ length: 5 }, () => `# MVIDIA Purchase Order\n\n${BODY}`);
    expect(splitPageFurniture(pages).lines).toEqual([]);
  });

  it("keeps an edge line that recurs on too few pages to be a running header", () => {
    const pages = Array.from({ length: 12 }, (_, i) => (i < 2 ? `Shipping manifest continued\n\n${BODY}` : BODY));
    expect(splitPageFurniture(pages).lines).toEqual([]);
  });

  it("needs three pages before repetition alone moves a line", () => {
    const pages = [`MVIDIA Export Desk\n\n${BODY}`, `MVIDIA Export Desk\n\n${BODY}`];
    expect(splitPageFurniture(pages).lines).toEqual([]);
  });
});

describe("splitPageFurniture: single pages", () => {
  it("moves explicit pagination and download furniture at the edges", () => {
    const page = [
      "Downloaded from export-desk.example.com at 09:14 on Monday 7 December 2026",
      "",
      BODY,
      "",
      "Page 3 of 40",
    ].join("\n");
    const split = splitPageFurniture([page]);
    expect(split.pages).toEqual([BODY]);
    expect(split.lines.map((line) => [line.edge, line.kind])).toEqual([["top", "attribution"], ["bottom", "page-number"]]);
  });

  it("moves attribution a reader set as a heading or a link, as plain text", () => {
    const page = [
      BODY,
      "",
      "### Please cite this article as: MVIDIA Compliance, Export Quarterly (2026), [https://doi.org/10.5555/mvidia.42](https://doi.org/10.5555/mvidia.42)",
    ].join("\n");
    const split = splitPageFurniture([page]);
    expect(split.pages).toEqual([BODY]);
    expect(split.lines[0]?.text).toBe("Please cite this article as: MVIDIA Compliance, Export Quarterly (2026), https://doi.org/10.5555/mvidia.42");
  });

  it("moves a copyright footer only from the bottom edge", () => {
    const bottom = splitPageFurniture([`${BODY}\n\n© 2026 MVIDIA Corporation. All rights reserved.`]);
    expect(bottom.pages).toEqual([BODY]);
    const top = splitPageFurniture([`© 2026 MVIDIA Corporation\n\n${BODY}`]);
    expect(top.lines).toEqual([]);
  });

  it("moves a form footer that ends in its page label, but never a reference to another page", () => {
    expect(splitPageFurniture([`${BODY}\n\nMVIDIA Form EX-7 (2026) Page 2`]).pages).toEqual([BODY]);
    const reference = `${BODY}\n\nDeclared values are listed on page 4`;
    expect(splitPageFurniture([reference]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nSee page 4`]).lines).toEqual([]);
  });

  it("moves a bare page number from a page with a real body", () => {
    const split = splitPageFurniture([`${BODY}\n\n143`]);
    expect(split.pages).toEqual([BODY]);
    expect(split.lines).toEqual([{ page: 1, edge: "bottom", text: "143", kind: "page-number" }]);
    expect(splitPageFurniture([`xii\n\n${BODY}`]).lines.map((line) => line.text)).toEqual(["xii"]);
  });

  it("keeps bare numbers that are values: under a label, in a column of figures, a year, a thin page", () => {
    expect(splitPageFurniture([`${BODY}\n\nTotal jackets due:\n\n42`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nGPU units ordered\n\n1,200\n\n42`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\n2026`]).lines).toEqual([]);
    expect(splitPageFurniture(["Pallet count\n\n7"]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nx`]).lines).toEqual([]);
    // A chapter number set above its heading.
    expect(splitPageFurniture([`4\n\n## Export classifications\n\n${BODY}`]).lines).toEqual([]);
  });
});

describe("splitPageFurniture: body content never moves", () => {
  it("never moves a line from inside the body, whatever it says", () => {
    const page = [BODY, "", "Page 3 of 40", "", BODY].join("\n");
    expect(splitPageFurniture([page]).lines).toEqual([]);
  });

  it("stops at the first body line at each edge", () => {
    const page = ["MVIDIA ships leather jackets in bulk.", "", "Page 9", "", BODY].join("\n");
    expect(splitPageFurniture([page]).lines).toEqual([]);
  });

  it("never moves table rows, HTML, images, math or code at an edge", () => {
    for (const edge of ["| 12 |", "<table><tr><td>12</td></tr></table>", "![12](figure.png)", "$$12$$", "```"]) {
      expect(splitPageFurniture([`${BODY}\n\n${edge}`]).lines).toEqual([]);
      expect(splitPageFurniture([`${edge}\n\n${BODY}`]).lines).toEqual([]);
    }
  });

  it("never empties a page", () => {
    expect(splitPageFurniture(["Page 3 of 40"]).pages).toEqual(["Page 3 of 40"]);
    const pages = Array.from({ length: 4 }, () => "MVIDIA Export Desk Bulletin");
    const split = splitPageFurniture(pages);
    expect(split.pages).toEqual(pages);
    expect(split.lines).toEqual([]);
  });

  it("loses no text: every original line is in the body or in the furniture", () => {
    const pages = Array.from({ length: 5 }, (_, i) => [
      "Downloaded from export-desk.example.com on 7 December 2026",
      "MVIDIA Employee Handbook — Export Controls",
      `# Chapter ${i + 1}: Shipping H-class boards`,
      BODY,
      "| SKU | Units |",
      "| --- | --- |",
      `| H-${i} | ${i * 100} |`,
      "Questions go to the export desk.",
      `- ${i + 1} -`,
    ].join("\n"));
    const split = splitPageFurniture(pages);
    pages.forEach((page, index) => {
      const removed = split.lines.filter((line) => line.page === index + 1).map((line) => line.text);
      const kept = split.pages[index]!.split("\n").filter((line) => line.trim());
      expect([...removed, ...kept].sort()).toEqual(page.split("\n").filter((line) => line.trim()).sort());
      expect(kept).toContain(BODY);
      expect(kept).toContain(`# Chapter ${index + 1}: Shipping H-class boards`);
    });
    expect(split.lines.map((line) => line.kind)).not.toContain(undefined);
  });

  it("respects a per-page and a document budget", () => {
    const pages = Array.from({ length: 3 }, (_, i) => `Downloaded from export-desk.example.com on 7 December 2026\n\n${BODY}\n\nPage ${i + 1} of 3`);
    expect(splitPageFurniture(pages, { maxLinesPerPage: 1 }).lines).toHaveLength(3);
    expect(splitPageFurniture(pages, { maxLinesPerPage: (page) => (page === 2 ? 0 : 2) }).lines.map((line) => line.page)).toEqual([1, 1, 3, 3]);
    expect(splitPageFurniture(pages, { maxLines: 2 }).lines).toHaveLength(2);
  });
});

describe("splitMarkdownPageFurniture", () => {
  const pages = Array.from({ length: 4 }, (_, i) => handbookPage(i + 1));
  const markdown = pages.join("\n\f\n");

  it("keeps the page count and the page of every body block, so citations still point at the source page", () => {
    const split = splitMarkdownPageFurniture(markdown, 4)!;
    expect(split).not.toBeNull();
    expect(splitTextIntoPagesStrict(split.markdown, 4)).toHaveLength(4);
    const before = buildCanonicalDocumentFromMarkdown({ documentId: "doc", text: markdown, pageCount: 4, extractor: "test" });
    const after = buildCanonicalDocumentFromMarkdown({ documentId: "doc", text: split.markdown, pageCount: 4, extractor: "test" });
    const pageOf = (doc: typeof before, text: string) => doc.blocks.filter((block) => block.text.includes(text)).map((block) => block.pageNumber);
    for (let page = 1; page <= 4; page++) {
      expect(pageOf(after, `Section ${page}`)).toEqual(pageOf(before, `Section ${page}`));
      expect(pageOf(after, `Section ${page}`)).toEqual([page]);
    }
    expect(after.blocks.some((block) => block.text.includes("Employee Handbook"))).toBe(false);
    expect(split.lines.filter((line) => line.kind === "page-number").map((line) => [line.page, line.text])).toEqual([[1, "1"], [2, "2"], [3, "3"], [4, "4"]]);
  });

  it("does nothing when the text does not split into the page count, or when nothing moves", () => {
    expect(splitMarkdownPageFurniture(markdown, 3)).toBeNull();
    expect(splitMarkdownPageFurniture(markdown, 0)).toBeNull();
    expect(splitMarkdownPageFurniture(BODY, 1)).toBeNull();
    expect(splitMarkdownPageFurniture("", 1)).toBeNull();
  });

  it("keeps untouched pages byte for byte", () => {
    const mixed = [`${BODY}\n\nPage 1 of 2`, `  ${BODY}  \n`].join("\f");
    const split = splitMarkdownPageFurniture(mixed, 2)!;
    expect(split.markdown).toBe([BODY, `  ${BODY}  \n`].join("\f"));
  });
});

describe("furniture metadata round trip", () => {
  const doppler: DopplerFurnitureDocument = {
    lines: [{ page: 2, edge: "top", text: "MVIDIA Export Quarterly" }],
    truncated: false, linesDropped: 0, complete: true,
  };

  it("merges into the furniture file Doppler writes, within its caps, and reads back for structured extraction", () => {
    const pages = Array.from({ length: 3 }, (_, i) => `${BODY}\n\nPage ${i + 1} of 3`);
    const split = splitMarkdownPageFurniture(pages.join("\f"), 3, { maxLinesPerPage: furnitureBudgetByPage(doppler), maxLines: furnitureBudgetTotal(doppler) })!;
    const merged = mergeSplitFurniture(doppler, split.lines);
    expect(merged.lines.map((line) => [line.page, line.text])).toEqual([[1, "Page 1 of 3"], [2, "MVIDIA Export Quarterly"], [2, "Page 2 of 3"], [3, "Page 3 of 3"]]);
    const parsed = parseDopplerFurniture(dopplerFurnitureJsonl(merged), { pageCount: 3 });
    expect(parsed.ok && parsed.furniture.lines).toEqual(merged.lines);
    // Structured extraction still sees the moved page labels as page context (they are no longer in the final text).
    const finalDoc = buildCanonicalDocumentFromMarkdown({ documentId: "doc", text: split.markdown, pageCount: 3, extractor: "test" });
    const byPage = new Map<number, string[]>();
    for (const line of merged.lines) byPage.set(line.page, [...(byPage.get(line.page) ?? []), line.text]);
    const context = droppedPageFurniture({ source: null, final: finalDoc, pages: [1, 2, 3], fallbackLines: byPage, fallbackMarkdown: false, fallbackExact: true });
    expect(furnitureContextForWindow(context, [2], "m")).toContain("Page 2: Page 2 of 3");
  });

  it("never removes more than the furniture file can hold for a page", () => {
    const full: DopplerFurnitureDocument = {
      lines: Array.from({ length: MAX_FURNITURE_LINES_PER_PAGE }, (_, i) => ({ page: 1, edge: "top" as const, text: `Header ${i}` })),
      truncated: false, linesDropped: 0, complete: true,
    };
    expect(furnitureBudgetByPage(full)(1)).toBe(0);
    expect(splitMarkdownPageFurniture(`${BODY}\n\nPage 1 of 1`, 1, { maxLinesPerPage: furnitureBudgetByPage(full) })).toBeNull();
    const merged = mergeSplitFurniture(full, [{ page: 1, edge: "bottom", text: "Page 1 of 1", kind: "page-number" }]);
    expect(merged.lines).toHaveLength(MAX_FURNITURE_LINES_PER_PAGE);
    expect(merged.truncated).toBe(true);
  });
});

describe("pageFurnitureSplitEnabled", () => {
  it("is on by default and off when either switch is off", () => {
    expect(pageFurnitureSplitEnabled({})).toBe(true);
    expect(pageFurnitureSplitEnabled({ DOCSLURP_PAGE_FURNITURE_SPLIT: " OFF " })).toBe(false);
    expect(pageFurnitureSplitEnabled({ DOCSLURP_DOPPLER_FURNITURE: "off" })).toBe(false);
    expect(pageFurnitureSplitEnabled({ DOCSLURP_PAGE_FURNITURE_SPLIT: "on" })).toBe(true);
  });
});
