import { FULL_PAGE_SCAN_SIGNAL } from "../lib/scan-vision-model.js";
import { BLANK_PAGE_SIGNAL, DRAWN_CONTENT_SIGNAL, GARBLED_TEXT_LAYER_SIGNAL, TEXT_LAYER_DISAGREES_SIGNAL, type AdaptivePageRoutingEntry } from "@docslurp/shared";
import { describe, expect, it } from "vitest";

import type { PageImageEvidence } from "../lib/page-image-evidence.js";
import { FRAGMENTARY_OCR_LAYER_REASON } from "../lib/doppler-page-facts-evidence.js";
import { FRAGMENTARY_OCR_LAYER_SIGNAL, buildAdaptiveRoutingDecisionSurface, classifyAdaptivePage, pageReadReason, parsePageLayoutFacts, summarizeRoutingDecisions } from "./classify-route.js";

const page = (pageNumber: number, ocrDecision?: { authorized: boolean; signals: string[] }) =>
  ({ pageNumber, ocrDecision: ocrDecision && { confidence: 0.9, ...ocrDecision } }) as unknown as AdaptivePageRoutingEntry;
const evidence = (pageNumber: number, extra: Partial<PageImageEvidence> = {}): PageImageEvidence =>
  ({ pageNumber, wordCount: 0, imageCount: 0, imageCoverage: 0, largestImageCoverage: 0, ...extra });

describe("whole-page scan evidence", () => {
  const scan = (extra: Partial<PageImageEvidence>) => buildAdaptiveRoutingDecisionSurface({
    documentId: "doc", filename: "doc.pdf", text: "", pageCount: 1,
    evidence: { source: "canonical-document", artifactUri: "s3://example" }, routingV2: true,
    pageImageEvidence: new Map([[1, evidence(1, extra)]]),
  }).pages[0];

  it("marks a known page-sized raster with no visible text", () => {
    expect(scan({ imageCount: 1, largestImageCoverage: 0.95 }).signals).toContain(FULL_PAGE_SCAN_SIGNAL);
    expect(scan({ imageCount: 1, largestImageCoverage: 0.95, wordCount: 20 }).signals).not.toContain(FULL_PAGE_SCAN_SIGNAL);
    expect(scan({ imageCount: 1, largestImageCoverage: 0.3 }).signals).not.toContain(FULL_PAGE_SCAN_SIGNAL);
    expect(scan({ imageCount: 1, largestImageCoverage: 0.95, imagesKnown: false }).signals).not.toContain(FULL_PAGE_SCAN_SIGNAL);
  });

  it("marks a scan whose OCR layer reads as fragments, so its OCR read turns the page upright first", () => {
    const layer = (reasons: string[]) => scan({ wordCount: 300, imageCount: 1, largestImageCoverage: 1,
      textLayer: { verdict: "garbled", reasons, source: "extracted" } });
    expect(layer([FRAGMENTARY_OCR_LAYER_REASON]).signals).toContain(FRAGMENTARY_OCR_LAYER_SIGNAL);
    // A garbled font map is not a turned scan: its read keeps the mixed-PDF shape.
    expect(layer(["unmapped-glyphs"]).signals).not.toContain(FRAGMENTARY_OCR_LAYER_SIGNAL);
    expect(scan({ wordCount: 300, imageCount: 1, largestImageCoverage: 1 }).signals).not.toContain(FRAGMENTARY_OCR_LAYER_SIGNAL);
  });
});

describe("routing decision stats", () => {
  it("names why a page was read", () => {
    expect(pageReadReason(["ocr-authorized:raster-page-without-text"])).toBe("raster");
    expect(pageReadReason([GARBLED_TEXT_LAYER_SIGNAL])).toBe("garbled");
    expect(pageReadReason([TEXT_LAYER_DISAGREES_SIGNAL])).toBe("garbled");
    expect(pageReadReason([DRAWN_CONTENT_SIGNAL])).toBe("drawn");
    expect(pageReadReason(["ocr-authorized:structured-text-yield-deficit", "text-yield:expected-chars=9"])).toBe("yield-deficit");
    expect(pageReadReason(["something-else"])).toBe("other");
  });

  it("counts reads by reason, blank pages, repeated-image pages, text-layer verdicts and measured pages", () => {
    const pages = [
      page(1, { authorized: true, signals: ["ocr-authorized:raster-page-without-text"] }),
      page(2, { authorized: true, signals: [GARBLED_TEXT_LAYER_SIGNAL] }),
      page(3, { authorized: true, signals: [DRAWN_CONTENT_SIGNAL] }),
      page(4, { authorized: false, signals: [BLANK_PAGE_SIGNAL] }),
      page(5, { authorized: false, signals: ["ocr-not-authorized"] }),
      page(6),
    ];
    const images = new Map<number, PageImageEvidence>([
      [1, evidence(1)],
      [2, evidence(2, { textLayer: { verdict: "garbled", reasons: [], source: "text-layer" } })],
      [4, evidence(4, { repeatedImageCount: 2, textLayer: { verdict: "ok", reasons: [], source: "text-layer" } })],
      [5, evidence(5, { textLayer: { verdict: "suspect", reasons: [], source: "text-layer", matchesOcr: false } })],
      [6, evidence(6, { textLayer: { verdict: "suspect", reasons: [], source: "text-layer", matchesOcr: null } })],
    ]);
    expect(summarizeRoutingDecisions(pages, { intakePageCount: 7, measuredPages: 5, imageEvidence: images })).toEqual({
      intakePages: 7,
      measuredPages: 5,
      pagesRead: 3,
      pagesReadByReason: { raster: 1, garbled: 1, drawn: 1, "yield-deficit": 0, encoding: 0, other: 0 },
      blankPages: 1,
      repeatedImagePages: 1,
      textLayerVerdicts: { garbled: 1, ok: 1, suspect: 2 },
      textLayerOcrChecked: 1,
      textLayerOcrDisagrees: 1,
    });
  });

  it("reports zeros without page evidence", () => {
    expect(summarizeRoutingDecisions([], { intakePageCount: 3, measuredPages: 0 })).toMatchObject({
      pagesRead: 0, blankPages: 0, repeatedImagePages: 0, textLayerVerdicts: {}, measuredPages: 0, intakePages: 3,
    });
  });
});

describe("layout-preserving text (pdftotext -layout)", () => {
  // A layout extractor keeps columns as runs of spaces: an indented schedule is laid out, not nested code.
  it("does not read column-aligned, indented rows as source code", () => {
    const text = [
      "Shipping schedule",
      "Orders ship from the north depot for every region listed below.",
      "  Route A        Monday         Harbor gate        09:00",
      "  Route B        Wednesday      Rail yard          11:30",
      "  Route C        Friday         Airport cargo      14:15",
      "Return the signed manifest to the dispatcher.",
    ].join("\n");
    const page = classifyAdaptivePage(1, text);
    expect(page.route).not.toBe("code-heavy");
    expect(page.signals).not.toContain("code:indentation");
  });

  it("still reads indented source code as code", () => {
    const text = [
      "Example listing",
      "export function total(items) {",
      "  const sum = items.reduce((acc, item) => acc + item.price, 0);",
      "  return sum;",
      "}",
      "import { total } from './total';",
    ].join("\n");
    expect(classifyAdaptivePage(1, text).route).toBe("code-heavy");
  });

  it("reads rows of space-aligned numeric cells as a table", () => {
    const text = [
      "Station readings",
      "Hourly averages per station during the survey week.",
      " Station        Temp C      Humidity      Wind kph",
      " Lakeside       18.2        64            12",
      " Ridge          14.9        71            22",
      " Valley         20.4        58            7",
      " Harbor         17.1        80            15",
      " Summit         11.6        75            31",
    ].join("\n");
    const page = classifyAdaptivePage(1, text);
    expect(page.route).toBe("table-heavy");
    expect(page.extractorHint).toBe("layout-aware");
    // Owner rule (2026-11-05): four rows is a small table in prose, not a table-heavy page.
    expect(classifyAdaptivePage(1, text.split("\n").slice(0, -1).join("\n")).route).not.toBe("table-heavy");
  });

  it("does not read aligned prose columns without numbers as a table", () => {
    const text = [
      "Team roster",
      " Alice          design lead       west office",
      " Bruno          platform          east office",
      " Chen           research          remote",
    ].join("\n");
    expect(classifyAdaptivePage(1, text).route).not.toBe("table-heavy");
  });
});

describe("tables in the shapes extraction writes them", () => {
  // preserveTables (the default) turns GFM tables into HTML tables before routing reads the text.
  const htmlTable = (rows: string[][]) =>
    `<table>\n<thead>\n<tr><th>${rows[0]!.join("</th><th>")}</th></tr>\n</thead>\n<tbody>\n${rows.slice(1).map((row) => `<tr><td>${row.join("</td><td>")}</td></tr>`).join("")}\n</tbody>\n</table>`;

  it("reads an HTML table as a table, not as code markup", () => {
    const rows = [["Depot", "Units", "Share"], ["Harbor", "1,204", "31%"], ["Ridge", "980", "25%"], ["Valley", "1,710", "44%"]];
    const text = ["## Quarterly shipments", "", htmlTable([...rows, ["Summit", "640", "16%"]])].join("\n");
    const page = classifyAdaptivePage(1, text);
    expect(page.route).toBe("table-heavy");
    expect(page.signals).not.toContain("code:structure");
    const small = classifyAdaptivePage(1, ["## Quarterly shipments", "", htmlTable(rows)].join("\n"));
    expect(small.route).not.toBe("table-heavy");
    expect(small.signals).not.toContain("code:structure");
  });

  it("reads a GFM pipe table of numbers and percentages as a table, not a formula", () => {
    const text = ["| Station | Temp | Rain |", "| --- | --- | --- |", "| Lakeside | 18.2 | 12% |", "| Ridge | 14.9 | 40% |", "| Valley | 20.4 | 3% |", "| Summit | 11.6 | 22% |"].join("\n");
    expect(classifyAdaptivePage(1, text).route).toBe("table-heavy");
    expect(classifyAdaptivePage(1, text.split("\n").slice(0, -1).join("\n")).route).not.toBe("table-heavy");
    expect(classifyAdaptivePage(1, text.split("\n").slice(0, -1).join("\n")).route).not.toBe("formula-heavy");
  });

  it("still reads real code beside a table as code", () => {
    const text = [htmlTable([["a", "b"], ["1", "2"]]), "export function total(items) {", "  const sum = items.reduce((acc, item) => acc + item, 0);", "  return sum;", "}", "import { total } from './total';"].join("\n");
    expect(classifyAdaptivePage(1, text).route).toBe("code-heavy");
  });
});

describe("layout facts artifact (pdf-layout-facts@1)", () => {
  const image = { bbox: [0, 0, 300, 400], coverage: 0.3, widthPx: 1200, heightPx: 1600, bitsPerComponent: 1, colorSpace: "gray", encoding: "ccitt", ppi: [300, 300], bytesPerPixel: null, repeated: false, wordsInside: 0 };

  it("reads only the walker's version, known pages and well-formed numbers", () => {
    expect(parsePageLayoutFacts({ version: "pdf-layout-facts@2", pages: [{ pageNumber: 1, known: true, images: [image] }] }).size).toBe(0);
    expect(parsePageLayoutFacts(null).size).toBe(0);
    const pages = parsePageLayoutFacts({ version: "pdf-layout-facts@1", pages: [
      { pageNumber: 1, known: false, images: [image] },
      { pageNumber: 0, known: true, images: [image] },
      { pageNumber: 2.5, known: true, images: [image] },
      { pageNumber: 3, known: true, words: 80, images: [{ ...image, bbox: [0, 0, "x", 1], coverage: Number.NaN, wordsInside: "0" }], tables: null },
    ] });
    expect([...pages.keys()]).toEqual([3]);
    // An unplaced image with unknown words inside never authorizes a read.
    expect(pages.get(3)!.images![0]).toMatchObject({ bbox: null, coverage: null, wordsInside: null });
  });

  it("caps images and tables per page", () => {
    const pages = parsePageLayoutFacts({ version: "pdf-layout-facts@1", pages: [{ pageNumber: 1, known: true, images: Array(500).fill(image), tables: Array(500).fill({ rows: 2, columns: 2, coverage: 0.01 }) }] });
    expect(pages.get(1)!.images).toHaveLength(64);
    expect(pages.get(1)!.tables).toHaveLength(64);
  });
});
