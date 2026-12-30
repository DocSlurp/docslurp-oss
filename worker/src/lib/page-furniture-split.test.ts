import { describe, expect, it, vi } from "vitest";
import { splitTextIntoPagesStrict } from "@docslurp/shared";
import { buildCanonicalDocumentFromMarkdown } from "./canonical-document.js";
import { MAX_FURNITURE_LINES_PER_PAGE, dopplerFurnitureJsonl, parseDopplerFurniture, type DopplerFurnitureDocument } from "./doppler-furniture.js";
import { droppedPageFurniture, furnitureContextForWindow } from "./page-furniture-context.js";
import {
  furnitureBudgetByPage, furnitureBudgetTotal, furnitureFitsByteBudget, mergeSplitFurniture, pageFurnitureSplitEnabled,
  splitMarkdownPageFurniture, splitPageFurniture,
} from "./page-furniture-split.js";

/** Characters the split asks furnitureKey to read: the bounded-work tests count them. */
const keyedChars = vi.hoisted(() => ({ total: 0 }));
vi.mock("./page-furniture-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./page-furniture-context.js")>();
  return { ...actual, furnitureKey: (text: string) => { keyedChars.total += text.length; return actual.furnitureKey(text); } };
});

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
      // The first occurrence stays in the body, so search still finds the running title once.
      if (index === 0) expect(page).toContain("Employee Handbook");
      else expect(page).not.toContain("Employee Handbook");
      expect(page.split("\n").at(-1)).toBe(BODY);
      expect(page).toContain(`## Section ${index + 1}`);
    }
    expect(split.lines.filter((line) => line.kind === "running").map((line) => line.page)).toEqual([2, 3, 4, 5, 6]);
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

  it("moves plain attribution wording, but never one a reader set as a heading or a link", () => {
    const plain = splitPageFurniture([`${BODY}\n\nPlease cite this article as: MVIDIA Compliance, Export Quarterly (2026)`]);
    expect(plain.pages).toEqual([BODY]);
    expect(plain.lines[0]?.kind).toBe("attribution");
    expect(splitPageFurniture([`${BODY}\n\n### Please cite this article as: MVIDIA Compliance, Export Quarterly (2026)`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nPlease cite this article as [Export Quarterly](https://doi.org/10.5555/mvidia.42)`]).lines).toEqual([]);
  });

  it("moves a copyright notice only from the bottom edge", () => {
    for (const notice of [
      "© 2026 MVIDIA Corporation. All rights reserved.", "Copyright © 2026 MVIDIA Corporation", "(c) 2026 MVIDIA Corporation",
      "(c) 2024-2026 MVIDIA Corporation", "(c) All rights reserved.", "Copyright 2026 by MVIDIA Export Desk",
    ]) {
      expect(splitPageFurniture([`${BODY}\n\n${notice}`]).pages, notice).toEqual([BODY]);
    }
    const top = splitPageFurniture([`© 2026 MVIDIA Corporation\n\n${BODY}`]);
    expect(top.lines).toEqual([]);
  });

  it("never moves a contract's enumerated (c) clause, a Copyright clause or a Copyright heading", () => {
    for (const clause of [
      "(c) The buyer shall not re-export H-class boards or leather jackets without MVIDIA's written consent.",
      "(c) 2000 units shall ship by sea freight under the export licence.",
      "(c) Export control classification numbers are listed on the manifest.",
      "(c) By signing, MVIDIA agrees to the export terms.",
      "(c) by signing below, the distributor accepts MVIDIA's leather-jacket allocation.",
      "Copyright. The handbook, including its leather-jacket dress code, remains MVIDIA's property.",
      "## Copyright exceptions",
    ]) {
      expect(splitPageFurniture([`${BODY}\n\n${clause}`]).lines, clause).toEqual([]);
    }
  });

  it("moves a volume line or a bare DOI only from the bottom edge, and a download stamp only when it opens the line", () => {
    expect(splitPageFurniture([`${BODY}\n\nVol. 12, No. 3`]).lines.map((line) => line.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`${BODY}\n\ndoi:10.5555/mvidia.42`]).lines.map((line) => line.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`Vol. 12, No. 3\n\n${BODY}`]).lines).toEqual([]);
    expect(splitPageFurniture([`doi:10.5555/mvidia.42\n\n${BODY}`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nThe pallet list was downloaded from the export portal at 09:14 on Monday`]).lines).toEqual([]);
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

  it("keeps sequential business identifiers that advance with the page: order and invoice numbers", () => {
    const orders = [901, 902, 903].map((order) => `Order ${order}\n\n${BODY}`);
    expect(splitPageFurniture(orders).lines).toEqual([]);
    const invoices = [1001, 1002, 1003].map((invoice) => `${BODY}\n\nInvoice No. ${invoice}`);
    expect(splitPageFurniture(invoices).lines).toEqual([]);
    // Even one invoice a page, numbered with the page.
    const perPage = [1, 2, 3, 4].map((invoice) => `MVIDIA leather jacket invoice ${invoice}\n\n${BODY}`);
    expect(splitPageFurniture(perPage).lines).toEqual([]);
    // An order line that ends in its page label is the order's line, at either edge and as a running line.
    const orderPages = [901, 902, 903].map((order, i) => `Order ${order} Page ${i + 1}\n\n${BODY}`);
    const orderSplit = splitPageFurniture(orderPages);
    expect(orderSplit.lines).toEqual([]);
    expect(orderSplit.pages).toEqual(orderPages);
    const orderFooters = [901, 902, 903].map((order, i) => `${BODY}\n\nOrder ${order} Page ${i + 1}`);
    expect(splitPageFurniture(orderFooters).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nInvoice No. 1001 Page 1 of 3`]).lines).toEqual([]);
  });

  it("keeps the first occurrence of a repeated plain line, so search still finds it", () => {
    const pages = Array.from({ length: 4 }, (_, i) => `Date Description Amount\n\n${BODY} Pallet ${i + 1}.`);
    const split = splitPageFurniture(pages);
    expect(split.pages[0]).toContain("Date Description Amount");
    expect(split.lines.map((line) => [line.page, line.text])).toEqual([[2, "Date Description Amount"], [3, "Date Description Amount"], [4, "Date Description Amount"]]);
  });

  it("keeps consecutive numbers and fractions: each protects the other", () => {
    expect(splitPageFurniture([`${BODY}\n\n42\n\n73`]).lines).toEqual([]);
    expect(splitPageFurniture([`42\n\n73\n\n${BODY}`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\nTotal:\n\n1/2`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\n3/4\n\n12`]).lines).toEqual([]);
    // "N/M" or "N of M" without a page word is a fraction or a count, whatever the page total.
    expect(splitPageFurniture([`${BODY}\n\n7/40`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\n1/1`]).lines).toEqual([]);
    expect(splitPageFurniture([`${BODY}\n\n1 of 2`]).lines).toEqual([]);
    // With a page word it is a page label.
    for (const label of ["Page 1/2", "p. 1/2", "Page 1 of 2"]) {
      expect(splitPageFurniture([`${BODY}\n\n${label}`]).lines.map((line) => line.text), label).toEqual([label]);
    }
  });

  it("never moves a bare fraction under a label: the shipment's share stays in the body", () => {
    const page = `${BODY}\n\nShare of shipment\n1/2`;
    expect(splitPageFurniture([page]).lines).toEqual([]);
    expect(splitMarkdownPageFurniture(page, 1)).toBeNull();
    const pages = [1, 2, 3].map(() => `${BODY}\n\nShare of shipment\n1/2`);
    expect(splitPageFurniture(pages).lines.filter((line) => line.text === "1/2")).toEqual([]);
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

  it("never moves structural Markdown at an edge: tables, lists, headings, HTML, images, links, math or code", () => {
    for (const edge of [
      "| 12 |", "Product | Quantity", "H100 | 42", "--- | ---", "<table><tr><td>12</td></tr></table>", "![12](figure.png)",
      "$$12$$", "$amount = price$", "```", "- 42", "* 42", "1. 42", "> 12", "## 12", "## Copyright exceptions",
      "[ISBN 978-0-00-000000-2](https://example.com/isbn)", "    12",
    ]) {
      expect(splitPageFurniture([`${BODY}\n\n${edge}`]).lines, edge).toEqual([]);
      expect(splitPageFurniture([`${edge}\n\n${BODY}`]).lines, edge).toEqual([]);
    }
    // A running line repeated on every page still never moves as a table row or a list.
    const rows = Array.from({ length: 5 }, () => `${BODY}\n\nProduct | Quantity`);
    expect(splitPageFurniture(rows).lines).toEqual([]);
  });

  it("never moves code inside a fence left open across a page break", () => {
    const pages = [`${BODY}\n\n\`\`\`text\nGPU manifest`, "12\n\nmore manifest lines\n```\n\n" + BODY];
    const split = splitPageFurniture(pages);
    expect(split.lines).toEqual([]);
  });

  it("matches a fence by its character and length: a shorter or other fence inside it does not close it", () => {
    const pages = [
      `${BODY}\n\n\`\`\`\`md\nMVIDIA manifest template:\n\`\`\`\n`,
      `Page 2\n\nSKU H-100 x 40\n\`\`\`\n\`\`\`\`\n\n${BODY}`,
    ];
    expect(splitPageFurniture(pages).lines).toEqual([]);
    const tildes = [`${BODY}\n\n~~~~\n\`\`\`\n~~~\n`, `Page 2\n\n~~~~\n\n${BODY}`];
    expect(splitPageFurniture(tildes).lines).toEqual([]);
    // Once the fence closes with a run as long as its opening, the next page's edges are read again.
    const closed = [`${BODY}\n\n\`\`\`\`md\n\`\`\`\n\`\`\`\`\n\n${BODY}`, `Page 2\n\n${BODY}`];
    expect(splitPageFurniture(closed).lines.map((line) => line.text)).toEqual(["Page 2"]);
  });

  it("never moves a line inside display math left open across a page break", () => {
    const pages = [`${BODY}\n\n$$\n\\text{GPUs per pallet} =`, `42\n$$\n\n${BODY}`];
    expect(splitPageFurniture(pages).lines).toEqual([]);
    // Math closed on its own line leaves the next page's edges readable.
    const closed = [`${BODY}\n\n$$x = 42$$\n\n${BODY}`, `${BODY}\n\n17`];
    expect(splitPageFurniture(closed).lines.map((line) => line.text)).toEqual(["17"]);
    // A "$$" inside a fence opens no math.
    const fenced = [`${BODY}\n\n\`\`\`\n$$\n\`\`\`\n\n${BODY}`, `${BODY}\n\n17`];
    expect(splitPageFurniture(fenced).lines.map((line) => line.text)).toEqual(["17"]);
  });

  it("never moves the text of a Setext heading", () => {
    expect(splitPageFurniture([`Page 1\n------\n\n${BODY}`]).lines).toEqual([]);
    expect(splitPageFurniture([`Page 1\n======\n\n${BODY}`]).lines).toEqual([]);
    expect(splitPageFurniture([`143\n\n---\n\n${BODY}`]).lines).toEqual([]);
    const pages = [1, 2, 3, 4].map((page) => `MVIDIA Export Handbook\n=====================\n\n${BODY} Pallet ${page}.`);
    expect(splitPageFurniture(pages).lines).toEqual([]);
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
    // The running title stays once, on the first page it appears on.
    expect(after.blocks.filter((block) => block.text.includes("Employee Handbook")).map((block) => block.pageNumber)).toEqual([1]);
    expect(split.lines.filter((line) => line.kind === "page-number").map((line) => [line.page, line.text])).toEqual([[1, "1"], [2, "2"], [3, "3"], [4, "4"]]);
  });

  it("does nothing when the text does not split into the page count, or when nothing moves", () => {
    expect(splitMarkdownPageFurniture(markdown, 3)).toBeNull();
    expect(splitMarkdownPageFurniture(markdown, 0)).toBeNull();
    expect(splitMarkdownPageFurniture(BODY, 1)).toBeNull();
    expect(splitMarkdownPageFurniture("", 1)).toBeNull();
  });

  it("keeps trailing blank pages past the count and declines text past it", () => {
    const two = [`${BODY}\n\nPage 1 of 2`, `${BODY}\n\nPage 2 of 2`].join("\f");
    expect(splitMarkdownPageFurniture(`${two}\f\f \f`, 2)!.markdown).toBe(`${BODY}\f${BODY}\f\f \f`);
    expect(splitMarkdownPageFurniture(`${two}\f`, 2)!.markdown).toBe(`${BODY}\f${BODY}\f`);
    expect(splitMarkdownPageFurniture(`${two}\f\fMVIDIA appendix`, 2)).toBeNull();
    expect(splitMarkdownPageFurniture(`${BODY}\n\nPage 1 of 2`, 2)).toBeNull();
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
    const merged = mergeSplitFurniture(doppler, split.lines, 3)!;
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

  it("never removes more than the furniture context can show for a page", () => {
    const full: DopplerFurnitureDocument = {
      lines: Array.from({ length: MAX_FURNITURE_LINES_PER_PAGE }, (_, i) => ({ page: 1, edge: "top" as const, text: `Header ${i}` })),
      truncated: false, linesDropped: 0, complete: true,
    };
    expect(furnitureBudgetByPage(full)(1)).toBe(0);
    expect(furnitureBudgetByPage(undefined)(1)).toBe(4);
    expect(furnitureBudgetByPage({ ...full, lines: full.lines.slice(0, 3) })(1)).toBe(1);
    expect(splitMarkdownPageFurniture(`${BODY}\n\nPage 1 of 1`, 1, { maxLinesPerPage: furnitureBudgetByPage(full) })).toBeNull();
    // A moved line the file cannot keep declines the whole merge: the caller keeps the body as it was.
    expect(mergeSplitFurniture(full, [{ page: 1, edge: "bottom", text: "Page 1 of 1", kind: "page-number" }], 1)).toBeNull();
    // Four lines a page at most, whatever a caller's budget allowed.
    const five = Array.from({ length: 5 }, (_, i) => ({ page: 1, edge: "bottom" as const, text: `Footer ${i}`, kind: "running" as const }));
    expect(mergeSplitFurniture(undefined, five, 1)).toBeNull();
    expect(mergeSplitFurniture(undefined, five.slice(0, 4), 1)?.lines).toHaveLength(4);
  });

  it("declines a merge whose serialized stream would pass the reader's byte budget", () => {
    // Doppler's own lines, as long and as non-ASCII as its reader accepts, fill most of the 12 MiB ceiling.
    const pageCount = 2_000;
    const wide = "\u00e9".repeat(512);
    const base: DopplerFurnitureDocument = {
      lines: Array.from({ length: pageCount * 2 }, (_, i) => ({ page: (i % pageCount) + 1, edge: "top" as const, text: wide })),
      truncated: false, linesDropped: 0, complete: true,
    };
    expect(furnitureFitsByteBudget(base, pageCount)).toBe(true);
    expect(mergeSplitFurniture(base, [], pageCount)).not.toBeNull();
    const moved = Array.from({ length: pageCount }, (_, i) => ({
      page: i + 1, edge: "bottom" as const, text: `${"\u00e8".repeat(60)} Page ${i + 1} of ${pageCount}`, kind: "page-number" as const,
    }));
    expect(mergeSplitFurniture(base, moved, pageCount)).toBeNull();
  });
});

describe("pageFurnitureSplitEnabled", () => {
  it("is off by default, on only when asked, and off whenever furniture context is off", () => {
    expect(pageFurnitureSplitEnabled({})).toBe(false);
    expect(pageFurnitureSplitEnabled({ DOCSLURP_PAGE_FURNITURE_SPLIT: " OFF " })).toBe(false);
    expect(pageFurnitureSplitEnabled({ DOCSLURP_PAGE_FURNITURE_SPLIT: " ON " })).toBe(true);
    expect(pageFurnitureSplitEnabled({ DOCSLURP_PAGE_FURNITURE_SPLIT: "on", DOCSLURP_DOPPLER_FURNITURE: "off" })).toBe(false);
  });
});

describe("bounded work on hostile pages", () => {
  it("handles a 1 MB line of brackets or asterisks at any edge in bounded time", () => {
    const brackets = "[".repeat(1_000_000);
    const stars = "*".repeat(1_000_000);
    const pages = [
      `${brackets}\n\n${BODY}\n\n12`,
      `${BODY}\n\n${brackets}\n\n13`,
      `${stars}\n\n${BODY}\n\n${stars}`,
      `[${"[(".repeat(400_000)}\n\n${BODY}\n\nPage 4 of 4`,
    ];
    const started = performance.now();
    const split = splitPageFurniture(pages);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(200);
    // The long lines stay in the body; a page number under one stays too (the line next to it is no label to read).
    expect(split.pages[1]).toContain(brackets);
    expect(split.lines.find((line) => line.page === 1)?.text).toBe("12");
    expect(split.lines.find((line) => line.page === 4)?.text).toBe("Page 4 of 4");
  });

  it("tracks 4 MiB of fence and math lines without match arrays, in bounded time", () => {
    const matchSpy = vi.spyOn(String.prototype, "match");
    try {
      const fences = "```\n".repeat(1 << 20);
      const math = "$$\n".repeat(1 << 20);
      const pages = [`${BODY}\n\n${fences}${BODY}\n\n12`, `${BODY}\n\n${math}${BODY}\n\n13`, `${BODY}\n\n14`];
      const started = performance.now();
      const split = splitPageFurniture(pages);
      expect(performance.now() - started).toBeLessThan(1_000);
      // An even number of fence and math lines: closed on every page, so the page numbers still move.
      expect(split.lines.map((line) => line.text)).toEqual(["12", "13", "14"]);
      expect(matchSpy.mock.calls.filter(([pattern]) => pattern instanceof RegExp && pattern.global)).toEqual([]);
    } finally {
      matchSpy.mockRestore();
    }
  });

  it("reads at most the page count's form feeds: 1 MiB of trailing form feeds is no array of pages", () => {
    const splitSpy = vi.spyOn(String.prototype, "split");
    try {
      const two = [`${BODY}\n\nPage 1 of 2`, `${BODY}\n\nPage 2 of 2`].join("\f");
      const feeds = "\f".repeat(1 << 20);
      const started = performance.now();
      const split = splitMarkdownPageFurniture(`${two}${feeds}`, 2)!;
      expect(split.markdown).toBe(`${BODY}\f${BODY}${feeds}`);
      expect(splitMarkdownPageFurniture(`${two}${feeds}MVIDIA appendix`, 2)).toBeNull();
      expect(splitMarkdownPageFurniture(`${BODY}\n\n12${feeds}`, 1)).not.toBeNull();
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(splitSpy.mock.calls.filter(([separator]) => (separator as unknown) === "\f")).toEqual([]);
    } finally {
      splitSpy.mockRestore();
    }
  });

  it("reads a single page's form feeds without a global replace: 1 MiB of them is no copy of the page", () => {
    const replaceSpy = vi.spyOn(String.prototype, "replace");
    try {
      const feeds = "\f".repeat(1 << 20);
      const started = performance.now();
      // Trailing form feeds are kept as they were; the page number still moves.
      const trailing = splitMarkdownPageFurniture(`${BODY}\n\nPage 1 of 1${feeds}`, 1)!;
      expect(trailing.markdown).toBe(`${BODY}${feeds}`);
      expect(trailing.lines.map((line) => line.text)).toEqual(["Page 1 of 1"]);
      // Leading or inner form feeds past a few: the page count is not to be trusted, nothing moves.
      expect(splitMarkdownPageFurniture(`${feeds}${BODY}\n\nPage 1 of 1`, 1)).toBeNull();
      expect(splitMarkdownPageFurniture(`${BODY}${feeds}\n\nPage 1 of 1`, 1)).toBeNull();
      expect(splitMarkdownPageFurniture(feeds, 1)).toBeNull();
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(replaceSpy.mock.calls.filter(([pattern]) => pattern instanceof RegExp && pattern.source.includes("\\f"))).toEqual([]);
      // A form feed or two inside the page still reads as a line break, as before.
      expect(splitMarkdownPageFurniture(`MVIDIA Export Desk\f${BODY}\n\nPage 1 of 1`, 1)!.markdown).toBe(`MVIDIA Export Desk\n${BODY}`);
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it("never calls a repeated enumerated clause or a bare fraction running furniture", () => {
    const clause = "(c) By signing, MVIDIA agrees to ship 2,000 jackets.";
    const clauses = [1, 2, 3].map(() => `${BODY}\n\n${clause}`);
    expect(splitPageFurniture(clauses).lines).toEqual([]);
    const fractions = [1, 2, 3].map(() => `${BODY}\n\n125/250`);
    expect(splitPageFurniture(fractions).lines).toEqual([]);
    const sentence = "MVIDIA ships every leather jacket with a signed export form.";
    expect(splitPageFurniture([1, 2, 3].map(() => `${sentence}\n\n${BODY}`)).lines).toEqual([]);
    // A running title still moves.
    expect(splitPageFurniture([1, 2, 3].map(() => `MVIDIA Export Desk Bulletin\n\n${BODY}`)).lines).toHaveLength(2);
  });

  it("reads CR-only line endings in the fence and math scan, and Setext underlines past 200 characters", () => {
    // A display-math block open across a CR-only page break: "42" at page 2's top is math.
    const math = splitPageFurniture([`${BODY}\r\r$$\rx =`, `42\r$$\r\r${BODY}`]);
    expect(math.lines.map((line) => line.text)).not.toContain("42");
    // A four-backtick fence open across a CR-only page break: "Page 2" at page 2's top is code.
    const fence = splitPageFurniture([`${BODY}\r\r\`\`\`\`\rshipment log`, `Page 2\r\`\`\`\`\r\r${BODY}`]);
    expect(fence.lines.map((line) => line.text)).not.toContain("Page 2");
    // A 201-character underline still makes "Page 1" a Setext heading.
    for (const mark of ["-", "="]) {
      expect(splitPageFurniture([`Page 1\n${mark.repeat(201)}\n\n${BODY}`]).lines, mark).toEqual([]);
    }
  });

  it("reads only each page's edges in pass one and stops counting body text once it has enough", () => {
    // 2,000 pages of 40 KB of body each (80 MB of text), a running header and a page number on each.
    const body = `${BODY}\n`.repeat(250);
    const pages = Array.from({ length: 2_000 }, (_, i) => `MVIDIA Export Desk Bulletin\n\n${body}\nPage ${i + 1}`);
    keyedChars.total = 0;
    const split = splitPageFurniture(pages);
    expect(split.lines.filter((line) => line.kind === "page-number")).toHaveLength(2_000);
    expect(split.lines.filter((line) => line.kind === "running")).toHaveLength(1_999);
    // Edge lines plus at most one evidence chunk a page: a small share of the text, never every page in full.
    expect(keyedChars.total).toBeLessThan(pages.length * 10_000);
  });

  it("stops counting a bare number's body evidence at the first chunk that settles it", () => {
    const pages = Array.from({ length: 200 }, (_, i) => `${`${BODY}\n`.repeat(2_000)}\n${i + 21}`);
    keyedChars.total = 0;
    expect(splitPageFurniture(pages).lines).toHaveLength(200);
    expect(keyedChars.total).toBeLessThan(pages.length * 10_000);
  });
});

it("moves only matching single-page margin text and preserves it across batch replay", () => {
  const text = "MVIDIA • Shipping bulletin";
  const body = "The shipment contains three hundred jackets and enough GPUs to heat the warehouse. ".repeat(4);
  const hint = { page: 1, edge: "top" as const, text, y0: .03, y1: .05, sizeRatio: .9, gapRatio: 2, ruleSep: false };
  const raw = dopplerFurnitureJsonl({ lines: [], margins: [hint], complete: true, linesDropped: 0, truncated: false });
  const result = parseDopplerFurniture(raw, { pageCount: 1 });
  if (!result.ok) throw new Error(result.reason);
  expect(result.furniture.lines).toEqual([]);
  expect(result.furniture.margins).toEqual([hint]);
  const input = text + "\n" + body;
  const split = splitPageFurniture([input], { margins: result.furniture.margins! });
  expect(split.pages[0]).toBe(body);
  expect(split.lines[0]?.text).toBe(text);
  for (const change of [{ y1: .2 }, { sizeRatio: 1.2 }, { gapRatio: .2 }, { text: "Other" }]) {
    expect(splitPageFurniture([input], { margins: [{ ...hint, ...change }] }).lines).toEqual([]);
  }
  for (const page of ["# " + input, text + "\nBrief"]) {
    expect(splitPageFurniture([page], { margins: [hint] }).lines).toEqual([]);
  }
  expect(splitPageFurniture([text + "\n" + input], { margins: [hint] }).pages).toEqual([input]);
  for (const value of ["$1,250.00", "Total:"]) {
    expect(splitPageFurniture([value + "\n" + body], { margins: [{ ...hint, text: value }] }).lines).toEqual([]);
  }
  const invalid = parseDopplerFurniture(raw.replace('"y0":0.03', '"y0":true'), { pageCount: 1 });
  expect(invalid.ok && invalid.furniture.marginsTruncated).toBe(true);
});

describe("splitPageFurniture: covering-set margins and safety guards", () => {
  const longBody = "The MVIDIA export compliance desk requires full manifest verification for every GPU pallet and leather jacket order shipped abroad. ".repeat(3);

  it("matches merged multi-box margin hints via exact key cover without ever dropping merged body prose", () => {
    const h1 = { page: 1, edge: "top" as const, text: "42", y0: 0.03, y1: 0.05, sizeRatio: 0.9, gapRatio: 1.8, ruleSep: false };
    const h2 = { page: 1, edge: "top" as const, text: "MVIDIA Export Compliance Manual", y0: 0.03, y1: 0.05, sizeRatio: 0.9, gapRatio: 1.8, ruleSep: false };
    const merged = `42 MVIDIA Export Compliance Manual\n\n${longBody}`;
    const split = splitPageFurniture([merged], { margins: [h1, h2] });
    expect(split.pages[0]).toBe(longBody);
    expect(split.lines).toHaveLength(1);

    const mixedWithBody = `42 MVIDIA Export Compliance Manual The GPU shipment departed.\n\n${longBody}`;
    expect(splitPageFurniture([mixedWithBody], { margins: [h1, h2] }).lines).toEqual([]);
  });

  it("handles margin-backed sub-headings, isolated pipe dividers, bare page numbers, soft hyphens and PUA copyright while protecting titles, footnotes and IDs", () => {
    const topHint = { page: 1, edge: "top" as const, text: "40 | MVIDIA Shipping Digest, 2026", y0: 0.03, y1: 0.06, sizeRatio: 0.9, gapRatio: 1.8, ruleSep: false };
    expect(splitPageFurniture([`40 | MVIDIA Shipping Digest, 2026\n\n${longBody}`], { margins: [topHint] }).pages[0]).toBe(longBody);
    expect(splitPageFurniture([`### 40 | MVIDIA Shipping Digest, 2026\n\n${longBody}`], { margins: [topHint] }).pages[0]).toBe(longBody);
    // Level-1 heading stays protected even with matching margin hint.
    expect(splitPageFurniture([`# 40 | MVIDIA Shipping Digest, 2026\n\n${longBody}`], { margins: [topHint] }).lines).toEqual([]);

    // Margin-confirmed bare number above # Title moves; without margin hint it stays protected as a chapter number.
    const numHint = { page: 1, edge: "top" as const, text: "79", y0: 0.04, y1: 0.06, sizeRatio: 0.9, gapRatio: 1.8, ruleSep: false };
    const numberedTitle = `79\n\n# MVIDIA Leather-Jacket Allocation Rules\n\n${longBody}`;
    expect(splitPageFurniture([numberedTitle], { margins: [numHint] }).lines.map((l) => l.text)).toEqual(["79"]);
    expect(splitPageFurniture([numberedTitle]).lines).toEqual([]);

    // Soft hyphen & Adobe PUA copyright.
    expect(splitPageFurniture([`${longBody}\n\nSingle\u00ADuser license only.`]).pages[0]).toBe(longBody);
    expect(splitPageFurniture([`${longBody}\n\nCopyright \uF6D9 2026 MVIDIA Corporation.`]).pages[0]).toBe(longBody);

    // Negative guards: footnotes, IDs, and body sentences at bottom edge NEVER strip even with matching MarginHint.
    for (const protectedBottom of [
      "1 See Appendix A for customs codes.",
      "† Unaudited shipment figures.",
      "Note: Excludes Cloud region transfers.",
      "Source: MVIDIA Logistics Ledger 2026.",
      "Invoice No. 1001",
    ]) {
      const botHint = { page: 1, edge: "bottom" as const, text: protectedBottom, y0: 0.93, y1: 0.96, sizeRatio: 0.85, gapRatio: 1.8, ruleSep: true };
      expect(splitPageFurniture([`${longBody}\n\n${protectedBottom}`], { margins: [botHint] }).lines, protectedBottom).toEqual([]);
    }
  });

  it("removes interior split-column margin hints and standalone publisher download watermarks while protecting quantities, EULA prose, open fences, and preserving margins", () => {
    const colFooter = { page: 1, edge: "bottom" as const, text: "MVIDIA Export Desk Bulletin", y0: 0.94, y1: 0.96, sizeRatio: 0.85, gapRatio: 1.6, ruleSep: false };
    const twoCol = `${longBody}\n\nMVIDIA Export Desk Bulletin\n\nSecond column body about bulk GPU manifests and customs clearance.`;
    const split = splitPageFurniture([twoCol], { margins: [colFooter] });
    expect(split.lines.map((l) => l.text)).toEqual(["MVIDIA Export Desk Bulletin"]);
    expect(split.pages[0]).not.toContain("MVIDIA Export Desk Bulletin");

    const watermark = `${longBody}\n\n[Downloaded from archive.example.org on 12/29/2026]\n\nContinuation paragraph.`;
    const wSplit = splitPageFurniture([watermark]);
    expect(wSplit.lines).toHaveLength(1);
    expect(wSplit.pages[0]).not.toContain("archive.example.org");

    // Negatives: uncorroborated "N of M" quantity line (even with margin hint), EULA prose (even starting with
    // "Single-user license only ..."), and interior watermark inside an open cross-page fence stay untouched.
    const qtyHint = { page: 1, edge: "bottom" as const, text: "GPU crates cleared 5 of 15", y0: 0.94, y1: 0.96, sizeRatio: 0.85, gapRatio: 1.8, ruleSep: false };
    expect(splitPageFurniture([`${longBody}\n\nGPU crates cleared 5 of 15`], { margins: [qtyHint] }).lines).toEqual([]);
    expect(splitPageFurniture([`${longBody}\n\nThis handbook grants a single-user license only for internal warehouse audits.\n\nMore prose.`]).lines).toEqual([]);
    expect(splitPageFurniture([`${longBody}\n\nSingle-user license only applies to approved internal export compliance officers.\n\nMore prose.`]).lines).toEqual([]);
    expect(splitPageFurniture([`Single-user license only applies to approved internal export compliance officers.\n\n${longBody}`]).lines).toEqual([]);
    expect(splitPageFurniture([`${longBody}\n\nSingle-user license only applies to approved internal export compliance officers.`]).lines).toEqual([]);
    const openFenceWatermark = [`${longBody}\n\n\`\`\`\ncode start`, `[Downloaded from archive.example.org on 12/29/2026]\n\`\`\`\n\n${longBody}`];
    expect(splitPageFurniture(openFenceWatermark).lines).toEqual([]);

    // mergeSplitFurniture preserves margins from base so retries keep single-page hints.
    const merged = mergeSplitFurniture(
      { lines: [], margins: [colFooter], marginsTruncated: false, truncated: false, linesDropped: 0, complete: true },
      [{ page: 1, edge: "bottom", text: "Page 1 of 1", kind: "page-number" }],
      1,
    );
    expect(merged?.margins).toEqual([colFooter]);
    expect(merged?.marginsTruncated).toBe(false);
  });

  it("strips margin-backed headers above a blank-line horizontal rule and international/patent attribution stamps while keeping true Setext headings", () => {
    const headerHint = { page: 1, edge: "top" as const, text: "Export Directory 11", y0: 0.03, y1: 0.06, sizeRatio: 0.9, gapRatio: 1.8, ruleSep: true };
    // Blank line before `---` is a horizontal rule, not a Setext underline: margin-backed header strips cleanly.
    const ruled = splitPageFurniture([`Export Directory 11\n\n---\n\n${longBody}`], { margins: [headerHint] });
    expect(ruled.lines.map((l) => l.text)).toEqual(["Export Directory 11"]);
    // Adjacent `---` with no blank line IS a true Setext heading and stays protected even with a margin hint.
    expect(splitPageFurniture([`Export Directory 11\n---\n\n${longBody}`], { margins: [headerHint] }).lines).toEqual([]);
    // Unhinted bare number above `\n\n---` stays protected.
    expect(splitPageFurniture([`143\n\n---\n\n${longBody}`]).lines).toEqual([]);

    // Patent headers, German/French personal-use watermarks, bracketed DOIs, and journal volume/issue footers.
    expect(splitPageFurniture([`Patent Application Publication Dec. 29, 2026 Sheet 1 of 4\n\n${longBody}`]).lines.map((l) => l.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`US 2026/0123456 A1\n\n${longBody}`]).lines.map((l) => l.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`${longBody}\n\nDieses Dokument ist nur für den persönlichen Gebrauch bestimmt.`]).lines.map((l) => l.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`${longBody}\n\nCe document est réservé à un usage personnel uniquement.`]).lines.map((l) => l.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`[DOI: 10.5555/mvidia.export.2026]\n\n${longBody}`]).lines.map((l) => l.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`${longBody}\n\nMVD Vol. 12 • No. 3`]).lines.map((l) => l.kind)).toEqual(["attribution"]);
    expect(splitPageFurniture([`${longBody}\n\nv. 12, n. 3 (2026)`]).lines.map((l) => l.kind)).toEqual(["attribution"]);

    // Negatives: patent prose sentences, bibliography citations with page ranges, qualified personal-use clauses, and linked watermarks without margins stay untouched.
    expect(splitPageFurniture([`US 2026/0123456 A1 discloses a competing MVIDIA cooling system.\n\n${longBody}`]).lines).toEqual([]);
    expect(splitPageFurniture([`${longBody}\n\nMVD Vol. 12 • No. 3, pp. 24–27`]).lines).toEqual([]);
    expect(splitPageFurniture([`Ce document est réservé à un usage personnel sauf autorisation écrite de MVIDIA.\n\n${longBody}`]).lines).toEqual([]);
    expect(splitPageFurniture([`Dieses Dokument ist nur für den persönlichen Gebrauch außer bei Exportgenehmigung.\n\n${longBody}`]).lines).toEqual([]);
    expect(splitPageFurniture([`[Downloaded from archive.example.org on 12/29/2026](https://archive.example.org/doc)\n\n${longBody}`]).lines).toEqual([]);

    // Adversarial scaling: 8 identical short margin hints over a 60 KiB page stay strictly linear (no permutation blowup).
    const dupHints = Array.from({ length: 8 }, () => ({
      page: 1, edge: "top" as const, text: "a", y0: 0.03, y1: 0.06, sizeRatio: 0.9, gapRatio: 1.8, ruleSep: false,
    }));
    const hostilePage = "aaaaa\n".repeat(10_000);
    const t0 = performance.now();
    expect(splitPageFurniture([hostilePage], { margins: dupHints }).lines).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(300);
  });
});
