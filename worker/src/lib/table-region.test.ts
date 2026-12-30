import { describe, expect, it, vi } from "vitest";

import { readCompleted } from "../pipeline/usage-ledger.js";

import type { DopplerPageFacts } from "./doppler-page-facts.js";
import type { PageLayoutFacts } from "./page-layout-facts.js";
import {
  discoverTableRegion, leakedTextTableRegion, maxTableRegions, ocrTextHasTableRun, pageHoldsAnyTable, pageHoldsTable, readTableRegionReads, regionReadTables,
  autoImageTableReadsEnabled, autoTableReadLongEdge, AUTO_TABLE_READ_LONG_EDGE, ocrRulingsSuggestTable, RULED_PAGE_MIN_RULES, wholePageTableRegion,
  placeFlattenedTables, reconcileTextLayerTables, readAutoTextTableReads, replaceFlattenedRows, replaceTextLayerTables, scanTableRegion, selectBornDigitalTableRegion, tableRegionReadsAllowed,
  TABLE_REGION_SIGNAL, textTableRegion, uncroppableTableRegion, untrustedTextTables, imageScanTableRegion, isWholeFrameRegion, tableRegionDocument,
} from "./table-region.js";
import { imageTableRegionLayout } from "../stages/extract-markdown.js";
import { normalizePipelineFeatures } from "@docslurp/shared";
import { buildAdaptiveRoutingDecisionSurface, selectLegacyVisionPages } from "../stages/classify-route.js";

/** A text page of facts: an unrotated letter page, 40 visible words, no images, no rules. */
function facts(over: Partial<DopplerPageFacts> = {}): DopplerPageFacts {
  return {
    page: 1,
    geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1 },
    images: { imageCount: 0, imageCoverage: 0, largestImageCoverage: 0, fullPageImage: false, scan: "none", items: [], truncated: false },
    vectors: { paths: 0, filled: 0, stroked: 0, coverage: 0, hRules: 0, vRules: 0, ruleGridScore: 0, shadings: 0, patterns: 0, clips: 0,
      figureClusters: 0, clusters: [], clustersTruncated: false, grids: [], gridsTruncated: false, limitHit: false },
    tableFlags: [],
    tableLayout: { ruledGrids: 0, whitespaceTables: 0, shadedRowTables: 0, rasterTableLike: 0, outlinedTextGrids: 0, mathGrids: 0 },
    parseWarnings: [], unusualFeatures: [],
    ...over,
  } as DopplerPageFacts;
}

const inset = {
  index: 1, bbox: [150, 140, 460, 240] as [number, number, number, number], coverage: 0.06, px: [414, 130] as [number, number],
  dpi: [100, 100] as [number, number], filter: "flate" as const, bpc: 8, colorSpace: "rgb" as const, imageMask: false, softMask: false,
  mask: false, decode: false, inline: false, copy: "decode" as const, visibleWordsInside: 0, invisibleWordsInside: 0,
};
const grid = { bbox: [160, 140, 450, 230] as [number, number, number, number], rows: 6, columns: 1, coverage: 0.05, hRules: 7, vRules: 6, outerSides: 4, connected: true };
const glyphs = { bbox: [170, 150, 240, 160] as [number, number, number, number], paths: 40, curves: 600, segments: 650 };

describe("table regions from page facts", () => {
  it("reads a raster table inset, grown by the margin", () => {
    const region = discoverTableRegion(facts({
      tableFlags: ["raster-table-like"],
      images: { ...facts().images!, imageCount: 1, items: [inset] },
    }));
    expect(region).toEqual({ bbox: { x: 144, y: 134, width: 322, height: 112 }, widthPt: 612, heightPt: 792, kind: "table", source: "raster" });
  });

  it("skips raster insets that are the page, an icon, or already hold text-layer words", () => {
    for (const item of [{ ...inset, coverage: 0.9 }, { ...inset, coverage: 0.005 }, { ...inset, visibleWordsInside: 4 }]) {
      expect(discoverTableRegion(facts({ tableFlags: ["raster-table-like"], images: { ...facts().images!, items: [item] } }))).toBeNull();
    }
  });

  it("reads an outlined grid Doppler flags, and one it does not flag when glyph clusters fill a ruled frame", () => {
    const vectors = { ...facts().vectors!, grids: [grid], clusters: [glyphs] };
    expect(discoverTableRegion(facts({ tableFlags: ["outlined-text-grid"], vectors }))?.source).toBe("outlined");
    expect(discoverTableRegion(facts({ vectors }))?.source).toBe("grid");
  });

  it("leaves tables the text layer holds, one-way rules and empty frames alone", () => {
    const vectors = { ...facts().vectors!, grids: [grid], clusters: [glyphs] };
    // The text layer holds a ruled table: the grid is that table.
    expect(discoverTableRegion(facts({ tableFlags: ["rule-grid"], tableLayout: { ...facts().tableLayout, ruledGrids: 1 }, vectors }))).toBeNull();
    // Horizontal rules only (a form's lines, booktabs): not a two-way grid.
    expect(discoverTableRegion(facts({ vectors: { ...vectors, grids: [{ ...grid, vRules: 0 }] } }))).toBeNull();
    // A ruled frame with nothing drawn in it.
    expect(discoverTableRegion(facts({ vectors: { ...vectors, clusters: [] } }))).toBeNull();
    // Unknown table layout: never guessed as "no text-layer table".
    expect(discoverTableRegion(facts({ vectors, tableLayout: undefined }))).toBeNull();
  });

  it("refuses frames a crop cannot trust and scanned pages", () => {
    const flagged = { tableFlags: ["raster-table-like" as const], images: { ...facts().images!, items: [inset] } };
    expect(discoverTableRegion(facts({ ...flagged, geometry: { widthPt: 612, heightPt: 792, rotation: 90, userUnit: 1 } }))).toBeNull();
    expect(discoverTableRegion(facts({ ...flagged, geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1, cropBox: [10, 10, 600, 780] } }))).toBeNull();
    expect(discoverTableRegion(facts({ ...flagged, geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1, rasterCropFrameUnknown: true } }))).toBeNull();
    expect(discoverTableRegion(facts({ ...flagged, images: { ...flagged.images, scan: "single" } }))).toBeNull();
    expect(discoverTableRegion(facts({ ...flagged, failed: true }))).toBeNull();
    expect(discoverTableRegion(facts({ ...flagged, images: undefined }))).toBeNull();
  });

  it("clips a region at the page edge", () => {
    const edge = { ...inset, bbox: [0, 0, 300, 100] as [number, number, number, number] };
    expect(discoverTableRegion(facts({ tableFlags: ["raster-table-like"], images: { ...facts().images!, items: [edge] } }))?.bbox)
      .toEqual({ x: 0, y: 0, width: 306, height: 106 });
  });
});

describe("scanned pages", () => {
  const flattened = [
    "Quarterly volumes by plant",
    "Plant Q1 Q2 Q3 Q4",
    "North 1,200 1,340 1,410 1,520",
    "Regional totals",
    "South 980 1,020 1,100 1,190",
    "West 760 820 870 905",
    "Volumes rose at every plant.",
  ].join("\n");

  it("reads flattened rows of figures as a table, prose with a few numbers as none", () => {
    expect(ocrTextHasTableRun(flattened)).toBe(true);
    expect(ocrTextHasTableRun("In 2024 the plant shipped 1,200 units and 3 trucks.\nShipping resumed on 4 May.\nThe team thanks everyone.")).toBe(false);
    expect(ocrTextHasTableRun("Dear customer,\n\nThank you for your order of 12 March.\nYour parcel left our depot today.\nIt should arrive within 3 days.\nKind regards,\nThe shipping team")).toBe(false);
  });

  it("makes the whole scanned page a table region only from OCR text that reads like a table", () => {
    const scan = facts({ images: { ...facts().images!, scan: "single", items: [{ ...inset, bbox: [0, 0, 612, 792], coverage: 1 }] } });
    expect(scanTableRegion(scan, flattened)).toEqual({ bbox: { x: 0, y: 0, width: 612, height: 792 }, widthPt: 612, heightPt: 792, kind: "table", source: "scan" });
    expect(scanTableRegion(scan, "A letter with no figures at all.")).toBeNull();
    expect(scanTableRegion(facts(), flattened)).toBeNull();
    expect(scanTableRegion(undefined, flattened)).toBeNull();
  });

  it("makes a scanned page a table region when the OCR boundary counted table rulings on it", () => {
    const scan = facts({ images: { ...facts().images!, scan: "single", items: [{ ...inset, bbox: [0, 0, 612, 792], coverage: 1 }] } });
    const prose = "A letter with no figures at all.";
    expect(scanTableRegion(scan, prose, { horizontal: 2, vertical: 0 })?.source).toBe("scan");
    expect(scanTableRegion(scan, prose, { horizontal: 0, vertical: 3 })?.source).toBe("scan");
    expect(scanTableRegion(scan, prose, { horizontal: 1, vertical: 1 })).toBeNull();
    expect(scanTableRegion(scan, prose, undefined)).toBeNull();
    // Rulings never make a born-digital page (no scan) a scan region.
    expect(scanTableRegion(facts(), prose, { horizontal: 9, vertical: 9 })).toBeNull();
    expect(ocrRulingsSuggestTable({ horizontal: Number.NaN, vertical: 1 })).toBe(false);
    expect(ocrRulingsSuggestTable({ horizontal: RULED_PAGE_MIN_RULES, vertical: 0 })).toBe(true);
  });

  it("renders Auto's whole-page table reads at the configured long edge", () => {
    expect(autoTableReadLongEdge({})).toBe(AUTO_TABLE_READ_LONG_EDGE);
    expect(autoTableReadLongEdge({ DOCSLURP_AUTO_TABLE_READ_LONG_EDGE: "1200" })).toBe(1200);
    expect(autoTableReadLongEdge({ DOCSLURP_AUTO_TABLE_READ_LONG_EDGE: "off" })).toBeUndefined();
    expect(autoTableReadLongEdge({ DOCSLURP_AUTO_TABLE_READ_LONG_EDGE: "0" })).toBeUndefined();
    for (const bad of ["255", "4001", "12.5", "big"]) expect(autoTableReadLongEdge({ DOCSLURP_AUTO_TABLE_READ_LONG_EDGE: bad }), bad).toBe(AUTO_TABLE_READ_LONG_EDGE);
    expect(wholePageTableRegion({ kind: "table", source: "scan" })).toBe(true);
    expect(wholePageTableRegion({ kind: "table", source: "text" })).toBe(true);
    expect(wholePageTableRegion({ kind: "table", source: "raster" })).toBe(false);
    expect(wholePageTableRegion({ kind: "figure", source: "scan" })).toBe(false);
  });

  it("turns an uploaded image's compact table read on only with DOCSLURP_AUTO_IMAGE_TABLE_READS=on", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(autoImageTableReadsEnabled({})).toBe(false);
    expect(autoImageTableReadsEnabled({ DOCSLURP_AUTO_IMAGE_TABLE_READS: "off" })).toBe(false);
    expect(autoImageTableReadsEnabled({ DOCSLURP_AUTO_IMAGE_TABLE_READS: " ON " })).toBe(true);
    for (const other of ["1", "true", "yes"]) expect(autoImageTableReadsEnabled({ DOCSLURP_AUTO_IMAGE_TABLE_READS: other }), other).toBe(false);
  });

  it("makes an uploaded image's whole frame a table region only from OCR text that reads like a table", () => {
    const region = imageScanTableRegion(flattened)!;
    expect(region).toMatchObject({ kind: "table", source: "scan" });
    expect(isWholeFrameRegion(region)).toBe(true);
    expect(isWholeFrameRegion({ ...region, bbox: { ...region.bbox, x: 10 } })).toBe(false);
    expect(imageScanTableRegion("A letter with no figures at all.")).toBeNull();
    // OCR text that already holds a table needs no region read.
    expect(imageScanTableRegion(`${flattened}\n\n| A | B |\n| --- | --- |\n| 1 | 2 |`)).toBeNull();
    expect(tableRegionDocument("image/jpeg")).toBe(true);
    expect(tableRegionDocument("image/png")).toBe(true);
    // WebP may be animated: its OCR and the read could see different frames.
    expect(tableRegionDocument("image/webp")).toBe(false);
    expect(tableRegionDocument("application/pdf")).toBe(true);
    // A TIFF can hold several frames; a GIF or HEIC is not read as uploaded.
    expect(tableRegionDocument("image/tiff")).toBe(false);
    expect(tableRegionDocument("image/heic")).toBe(false);
    expect(tableRegionDocument(null)).toBe(false);
  });

  it("requires numeric columns before rereading a table-aware image transcription", () => {
    const rules = { horizontal: 12, vertical: 0 };
    for (const text of [
      "Inventory\nunlit   dark\nunused   spare",
      "1. Export rules 12\n2. Shipments 15\n3. Leather jackets 19",
      "We sold 8 GPUs in 2 days.\nWe sold 9 GPUs in 3 days.\nWe sold 7 GPUs in 4 days.",
    ]) {
      expect(imageScanTableRegion(text, rules, true)).toBeNull();
      expect(imageScanTableRegion(text, rules)).not.toBeNull();
    }
    const withStatus = "Port GPUs Jackets Status\nOakland 12 20 Held\nTacoma 6 11 Sent\nBoston 14 7 Held";
    expect(imageScanTableRegion(withStatus, { horizontal: 5, vertical: 4 }, true)?.kind).toBe("table");
    const manifest = "Port GPUs Jackets\nOakland 12 20\nTacoma 6 11\nBoston 14 7";
    expect(imageScanTableRegion(manifest, undefined, true)?.kind).toBe("table");
    expect(imageScanTableRegion("<table><tr><td>GPU</td></tr></table>\n" + manifest, rules, true)).toBeNull();
  });

  it("gives an image a table region only in a run that reads no page with a vision model, with table region reads on", () => {
    const run = (pipeline: Record<string, unknown>) => ({ run: { pipeline: normalizePipelineFeatures(pipeline) } }) as never;
    const auto = { visionFallback: true, ladder: { maxRung: "ocr" } };
    const doc = { id: "doc", pageCount: 1 };
    try {
      vi.stubEnv("DOCSLURP_TABLE_REGION_READS", "on");
      expect(imageTableRegionLayout(run(auto), doc, flattened)?.get(1)?.mixedRasterRegion).toEqual(imageScanTableRegion(flattened));
      expect(imageTableRegionLayout(run(auto), doc, "Just a caption.")).toBeNull();
      const ruled = { horizontal: 8, vertical: 0 };
      expect(imageTableRegionLayout(run(auto), doc, "MVIDIA jacket index", ruled, true)).toBeNull();
      expect(imageTableRegionLayout(run(auto), doc, "MVIDIA jacket index", ruled)?.has(1)).toBe(true);
      // Several frames (a TIFF): no single frame to read whole.
      expect(imageTableRegionLayout(run(auto), { id: "doc", pageCount: 2 }, flattened)).toBeNull();
      expect(imageTableRegionLayout(run(auto), doc, `${flattened}\f${flattened}`)).toBeNull();
      // Smartest reads the image whole with vision; no fallback, no region reads, or a Fastest run without them: no region.
      expect(imageTableRegionLayout(run({ visionFallback: true, ladder: { maxRung: "intelligent" } }), doc, flattened)).toBeNull();
      expect(imageTableRegionLayout(run({ ...auto, visionFallback: false }), doc, flattened)).toBeNull();
      vi.stubEnv("DOCSLURP_TABLE_REGION_READS", "smartest");
      expect(imageTableRegionLayout(run(auto), doc, flattened)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("puts the table in place of the flattened rows and keeps the rest of the OCR text", () => {
    const table = "<table><tr><th>Plant</th><th>Q1</th><th>Q2</th><th>Q3</th><th>Q4</th></tr><tr><td>North</td><td>1,200</td><td>1,340</td><td>1,410</td><td>1,520</td></tr>" +
      "<tr><td>South</td><td>980</td><td>1,020</td><td>1,100</td><td>1,190</td></tr><tr><td>West</td><td>760</td><td>820</td><td>870</td><td>905</td></tr></table>";
    const out = replaceFlattenedRows(flattened, table);
    expect(out).toContain("Quarterly volumes by plant");
    expect(out).toContain("Volumes rose at every plant.");
    expect(out).not.toContain("North 1,200");
    expect(out.indexOf(table)).toBeLessThan(out.indexOf("Volumes rose"));
    expect(out.indexOf(table)).toBeGreaterThan(out.indexOf("Quarterly"));
    expect(replaceFlattenedRows("Only prose here.", table)).toBe(`Only prose here.\n\n${table}\n`);
    expect(placeFlattenedTables("Only prose here.", table).placed).toBe(false);
    expect(placeFlattenedTables(flattened, table).placed).toBe(true);
    // A row repeated away from the table's place stays on the page beside the table: not placed.
    expect(placeFlattenedTables(`${flattened}\n\nAppendix\n\nWest 760 820`, table).placed).toBe(false);
    // A misread copy of a row (one of its two tokens differs) is still a duplicate beside the table.
    expect(placeFlattenedTables(`${flattened}\n\nWest7 905`, table).placed).toBe(false);
  });

  it("removes only the one run of flattened rows: matching lines elsewhere on the page stay", () => {
    const table = "<table><tr><th>Item</th><th>Qty</th><th>Total</th></tr><tr><td>Bolts</td><td>2</td><td>1,200</td></tr>" +
      "<tr><td>Nuts</td><td>1</td><td>980</td></tr><tr><td>Total</td><td>3</td><td>2,180</td></tr></table>";
    const page = "Invoice 2 Total\nShipped to the main office.\n\nItem Qty Total\nBolts 2 1,200\nNuts 1 980\nTotal 3 2,180\n\n" +
      "Thank you for your order.\nPage 1 Total 2";
    const out = replaceFlattenedRows(page, table);
    expect(out).toContain("Invoice 2 Total");
    expect(out).toContain("Page 1 Total 2");
    expect(out).toContain("Thank you for your order.");
    expect(out).not.toContain("Bolts 2 1,200");
    expect(out.indexOf(table)).toBeGreaterThan(out.indexOf("Shipped"));
  });
});

describe("placing a read", () => {
  const table = "<table><tr><th>Region</th><th>Q1</th></tr><tr><td>North America</td><td>12,480</td></tr><tr><td>Europe</td><td>9,870</td></tr></table>";

  it("keeps the HTML tables of a read; an empty response, prose or a pipe table is none", () => {
    expect(regionReadTables(`\`\`\`html\n${table}\n\`\`\``)).toEqual([table]);
    expect(regionReadTables("Empty response.")).toEqual([]);
    expect(regionReadTables("This image is a diagram, not a table.")).toEqual([]);
    expect(regionReadTables("| a | b |\n| --- | --- |\n| 1 | 2 |")).toEqual([]);
    expect(regionReadTables("")).toEqual([]);
    expect(regionReadTables("<tables>no</tables>")).toEqual([]);
    // Each table on its own, the note between them dropped; a read keeps at most eight.
    expect(regionReadTables(`${table}\nA note between.\n${table}`)).toEqual([table, table]);
    expect(regionReadTables(table.repeat(12))).toHaveLength(8);
  });

  it("keeps two similar tables' values on a scanned page, and never removes a figure no table holds", () => {
    const a = "<table><tr><th>Region</th><th>2023</th><th>2024</th></tr><tr><td>North</td><td>1</td><td>2</td></tr><tr><td>South</td><td>3</td><td>4</td></tr></table>";
    const b = "<table><tr><th>Region</th><th>2023</th><th>2024</th></tr><tr><td>North</td><td>2</td><td>1</td></tr><tr><td>South</td><td>4</td><td>3</td></tr></table>";
    const page = "Table 1\nRegion 2023 2024\nNorth 1 2\nSouth 3 4\nTable 2 shows\nRegion 2023 2024\nNorth 2 1\nSouth 4 3";
    const both = replaceFlattenedRows(page, [a, b]);
    expect(both).toContain(a);
    expect(both).toContain(b);
    const one = replaceFlattenedRows(page, [a]);
    expect(one).toContain(a);
    // A figure only the OCR text holds (a misread, or a cell the read left out) keeps that line; the table still takes the
    // place of the other rows, instead of following the whole OCR text and repeating every row.
    const missing = placeFlattenedTables("Region 2023 2024\nNorth 1 2\nSouth 3 4 7", a);
    expect(missing.text).toContain("South 3 4 7");
    expect(missing.text).not.toContain("North 1 2");
    expect(missing.text.indexOf(a)).toBeLessThan(missing.text.indexOf("South 3 4 7"));
    expect(missing.text.split(a)).toHaveLength(2);
    // The kept line is a near copy of a row, so the table is not reported placed (an uploaded image's read is dropped).
    expect(missing.placed).toBe(false);
  });

  it("places a Chinese table in its flattened rows, though no line has spaces between words", () => {
    const zh = "<table><tr><th>分行</th><th>地址</th><th>電話</th></tr><tr><td>紹興分行</td><td>人民西路289號</td><td>85123456</td></tr><tr><td>寧波分行</td><td>中山東路100號</td><td>87654321</td></tr></table>";
    const page = "本行分支機構一覽\n分行 地址 電話\n紹興分行 人民西路289號 85123456\n寧波分行 中山東路100號 87654321\n以上資料截至年底。";
    const placed = placeFlattenedTables(page, zh);
    expect(placed.placed).toBe(true);
    expect(placed.text).toContain("本行分支機構一覽");
    expect(placed.text).toContain("以上資料截至年底。");
    expect(placed.text).not.toContain("紹興分行 人民西路289號");
    expect(placed.text.indexOf("本行分支機構一覽")).toBeLessThan(placed.text.indexOf(zh));
    expect(placed.text.indexOf(zh)).toBeLessThan(placed.text.indexOf("以上資料截至年底。"));
    // OCR joining two cells of a row into one run still matches it.
    const joined = placeFlattenedTables("紹興分行人民西路289號 85123456\n寧波分行中山東路100號 87654321", zh);
    expect(joined.placed).toBe(true);
    expect(joined.text.trim()).toBe(zh);
    // A paragraph whose last line quotes a cell stays whole, though the caption between it and the rows matches the header.
    const quoted = "<table><tr><th>平台</th><th>措施</th></tr><tr><td>抖音</td><td>帮助商家学会如何用数据工具做好一场大促</td></tr><tr><td>京东</td><td>智能供应链系统每天给出决策信息</td></tr></table>";
    const prose = "抖音推出积分挑战赛，帮助商\n家学会如何用数据工具做好一场大促\n\n表8：平台措施\n平台 措施\n抖音 帮助商家学会如何用数据工具做好一场大促\n京东 智能供应链系统每天给出决策信息";
    const kept = placeFlattenedTables(prose, quoted);
    expect(kept.text).toContain("帮助商\n家学会如何用数据工具做好一场大促");
    expect(kept.text).not.toContain("京东 智能供应链系统");
    expect(kept.text.split(quoted)).toHaveLength(2);
    // A Chinese paragraph sharing a few characters with the table stays.
    expect(replaceFlattenedRows("本行於紹興設有分行，服務當地客戶。\n紹興分行 人民西路289號 85123456", zh)).toContain("本行於紹興設有分行");
  });

  it("stays linear on hostile page text and read output", () => {
    const started = performance.now();
    const hostile = ["<table ".repeat(40_000), "a<".repeat(80_000), `<table>${"x".repeat(280_000)}`, "| a".repeat(80_000)];
    for (const text of hostile) {
      pageHoldsTable(text, table);
      regionReadTables(text);
      replaceFlattenedRows(text, table);
      pageHoldsAnyTable(text);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("compares a large read with many page tables in bounded time", () => {
    const bigRead = `<table>${"<tr><td>cell value 12.5</td></tr>".repeat(2_500)}</table>`;
    const pages = ["<table></table>".repeat(13_000), "| a | b |\n| - | - |\n\n".repeat(22_000)];
    const started = performance.now();
    for (const page of pages) expect(pageHoldsTable(page, bigRead)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it("charges nothing for a read the page discards", () => {
    expect(readCompleted({ outcome: "discarded" })).toBe(false);
    expect(readCompleted({ outcome: "completed" })).toBe(true);
  });

  it("recognizes a table the page already holds, in HTML or as a pipe table", () => {
    expect(pageHoldsTable(`Intro\n\n${table}`, table)).toBe(true);
    expect(pageHoldsTable("| Region | Q1 |\n| --- | --- |\n| North America | 12,480 |\n| Europe | 9,870 |", table)).toBe(true);
    expect(pageHoldsTable("Revenue rose in every region this year.", table)).toBe(false);
    expect(pageHoldsTable("| Name | Phone |\n| --- | --- |\n| Ada | 555 |", table)).toBe(false);
    expect(pageHoldsAnyTable(`x\n${table}`)).toBe(true);
    expect(pageHoldsAnyTable("| a | b |\n| --- | --- |")).toBe(true);
    expect(pageHoldsAnyTable("plain | text")).toBe(false);
  });
});

describe("which runs read table regions", () => {
  const smartest = { quality: "auto" as const, ladder: { maxRung: "intelligent" as const } };
  const fastest = { quality: "auto" as const, ladder: { maxRung: "ocr" as const } };

  it("reads in Smartest by default, in Fastest only when on, never in Fast", () => {
    expect(readTableRegionReads({})).toBe("smartest");
    expect(tableRegionReadsAllowed(smartest, {})).toBe(true);
    expect(tableRegionReadsAllowed(fastest, {})).toBe(false);
    expect(tableRegionReadsAllowed(fastest, { DOCSLURP_TABLE_REGION_READS: "on" })).toBe(true);
    expect(tableRegionReadsAllowed({ quality: "auto" }, {})).toBe(false);
    expect(tableRegionReadsAllowed({ quality: "fast" }, {})).toBe(false);
    expect(tableRegionReadsAllowed({ quality: "auto", ladder: { maxRung: "fast" } }, {})).toBe(false);
  });

  it("follows the setting, and fails closed under share caps", () => {
    expect(tableRegionReadsAllowed(fastest, { DOCSLURP_TABLE_REGION_READS: "smartest" })).toBe(false);
    expect(tableRegionReadsAllowed(smartest, { DOCSLURP_TABLE_REGION_READS: "smartest" })).toBe(true);
    expect(tableRegionReadsAllowed(smartest, { DOCSLURP_TABLE_REGION_READS: "off" })).toBe(false);
    expect(tableRegionReadsAllowed(smartest, { DOCSLURP_TABLE_REGION_MAX_PAGES: "0" })).toBe(false);
    expect(tableRegionReadsAllowed({ ...fastest, ladder: { maxRung: "ocr", maxEscalationShare: { aboveFast: 0.5 } } }, { DOCSLURP_TABLE_REGION_READS: "on" })).toBe(false);
    expect(tableRegionReadsAllowed({ ...smartest, ladder: { maxRung: "intelligent", maxEscalationShare: { aboveOcr: 0.2 } } }, {})).toBe(false);
    expect(maxTableRegions({})).toBe(25);
    expect(maxTableRegions({ DOCSLURP_TABLE_REGION_MAX_PAGES: "5" })).toBe(5);
    expect(maxTableRegions({ DOCSLURP_TABLE_REGION_MAX_PAGES: "100000" })).toBe(200);
    expect(maxTableRegions({ DOCSLURP_TABLE_REGION_MAX_PAGES: "-1" })).toBe(25);
  });
});

describe("classify-route with table regions", () => {
  const prose = "The report shows recent readings. Its summary explains how the team collected them with a calibrated instrument near the site.";
  const region = { bbox: { x: 144, y: 134, width: 322, height: 112 }, widthPt: 612, heightPt: 792, kind: "table" as const, source: "raster" as const };
  const layout: PageLayoutFacts = { images: [], tables: [], grids: [], words: 21, tableCoverage: 0, widthPt: 612, heightPt: 792, textLayer: "visible", mixedRasterRegion: region };
  const args = (pages: number, tableRegions: boolean) => ({
    documentId: "sample", filename: "sample.pdf", pageCount: pages, text: Array(pages).fill(prose).join("\f"),
    evidence: { source: "canonical-document" as const, artifactUri: "s3://fixture/sample" },
    routingV2: true, tableRegions, pageLayout: new Map(Array.from({ length: pages }, (_, i) => [i + 1, layout])),
  });

  it("keeps the region on the page as a scoped read, never a whole-page read", () => {
    const surface = buildAdaptiveRoutingDecisionSurface(args(1, true));
    expect(surface.pages[0]?.mixedRasterRegion).toEqual(region);
    expect(surface.pages[0]?.signals).toEqual(expect.arrayContaining([TABLE_REGION_SIGNAL, "table-region:raster"]));
    expect(surface.pages[0]?.ocrDecision?.authorized).toBe(false);
    expect(selectLegacyVisionPages(surface.pages, { routingV2: true })).toEqual([]);
  });

  it("drops table regions when the run does not read them, and caps them per document", () => {
    expect(buildAdaptiveRoutingDecisionSurface(args(1, false)).pages[0]?.mixedRasterRegion).toBeUndefined();
    const previous = process.env.DOCSLURP_TABLE_REGION_MAX_PAGES;
    process.env.DOCSLURP_TABLE_REGION_MAX_PAGES = "2";
    try {
      const surface = buildAdaptiveRoutingDecisionSurface(args(3, true));
      expect(surface.pages.filter((page) => page.mixedRasterRegion).map((page) => page.pageNumber)).toEqual([1, 2]);
      expect(surface.pages[2]?.signals).toContain("table-region-capped");
    } finally {
      if (previous === undefined) delete process.env.DOCSLURP_TABLE_REGION_MAX_PAGES;
      else process.env.DOCSLURP_TABLE_REGION_MAX_PAGES = previous;
    }
  });
});

describe("born-digital text-layer tables (Auto)", () => {
  const whole = { bbox: { x: 0, y: 0, width: 612, height: 792 }, widthPt: 612, heightPt: 792, kind: "table", source: "text" };

  it("reads the whole page of a text page whose text layer holds a table", () => {
    for (const key of ["ruledGrids", "whitespaceTables", "shadedRowTables"] as const) {
      expect(textTableRegion(facts({ tableLayout: { ...facts().tableLayout, [key]: 1 } }))).toEqual(whole);
    }
  });

  it("follows Doppler's own count of tables it does not trust when it states one", () => {
    expect(untrustedTextTables(facts({ tableLayout: { ...facts().tableLayout, whitespaceTables: 2, untrustedTables: 0 } }))).toBe(0);
    expect(textTableRegion(facts({ tableLayout: { ...facts().tableLayout, whitespaceTables: 2, untrustedTables: 0 } }))).toBeNull();
    expect(textTableRegion(facts({ tableLayout: { ...facts().tableLayout, ruledGrids: 1, untrustedTables: 1 } }))).toEqual(whole);
  });

  it("leaves pages with no text-layer table, unknown layout, scans and missing geometry alone, while allowing rotated/cropped whole-page frames", () => {
    expect(textTableRegion(facts())).toBeNull();
    expect(textTableRegion(facts({ tableLayout: undefined }))).toBeNull();
    const table = { tableLayout: { ...facts().tableLayout, whitespaceTables: 1 } };
    expect(textTableRegion(facts({ ...table, images: { ...facts().images!, scan: "single" } }))).toBeNull();
    expect(textTableRegion(facts({ ...table, images: undefined }))).toBeNull();
    expect(textTableRegion(facts({ ...table, failed: true }))).toBeNull();
    expect(textTableRegion(facts({ ...table, geometry: undefined }))).toBeNull();
    // Whole-page table reads do not crop coordinates, so rotated and CropBox pages are valid.
    expect(textTableRegion(facts({ ...table, geometry: { widthPt: 612, heightPt: 792, rotation: 90, userUnit: 1 } }))).toEqual(whole);
    expect(textTableRegion(facts({ ...table, geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1, cropBox: [10, 10, 600, 780] } }))).toEqual(whole);
  });

  it("is on unless DOCSLURP_AUTO_TEXT_TABLE_READS turns it off", () => {
    expect(readAutoTextTableReads({})).toBe(true);
    expect(readAutoTextTableReads({ DOCSLURP_AUTO_TEXT_TABLE_READS: "off" })).toBe(false);
    expect(readAutoTextTableReads({ DOCSLURP_AUTO_TEXT_TABLE_READS: "bogus" })).toBe(true);
  });

  const read = "<table><tr><th>Customer</th><th>Q1</th><th>Q2</th></tr><tr><td>North</td><td>1,200</td><td>1,340</td></tr>" +
    "<tr><td>South</td><td>980</td><td>1,010</td></tr></table>";

  it("puts the read's table in place of the text-layer tables it covers, split ones included", () => {
    const page = "Intro line.\n\n<table><tr><td>Customer</td><td>Q1</td><td>Q2</td></tr><tr><td>North</td><td>1,200</td><td>1,340</td></tr></table>\n\n" +
      "South Q1\n\n<table><tr><td>South</td><td>980</td><td>1,010</td></tr></table>\n\nClosing note.";
    const out = replaceTextLayerTables(page, [read]);
    expect(out).toContain(read);
    expect(out.match(/<table/g)?.length).toBe(1);
    expect(out.indexOf("Intro line.")).toBeLessThan(out.indexOf(read));
    expect(out).toContain("Closing note.");
  });

  it("keeps a text-layer table the read does not cover", () => {
    const other = "<table><tr><td>Plant</td><td>Tons</td></tr><tr><td>East</td><td>77</td></tr></table>";
    const page = `<table><tr><td>Customer</td><td>Q1</td><td>Q2</td></tr><tr><td>North</td><td>1,200</td><td>1,340</td></tr><tr><td>South</td><td>980</td><td>1,010</td></tr></table>\n\n${other}`;
    const out = replaceTextLayerTables(page, [read]);
    expect(out).toContain(read);
    expect(out).toContain(other);
  });

  it("replaces flattened rows when the text layer printed the table as lines", () => {
    const page = "Sales\nCustomer Q1 Q2\nNorth 1,200 1,340\nSouth 980 1,010\nEnd.";
    const out = replaceTextLayerTables(page, [read]);
    expect(out).toContain(read);
    expect(out).not.toContain("North 1,200 1,340");
    expect(out).toContain("End.");
  });

  it("returns the page unchanged for a read with no table", () => {
    expect(replaceTextLayerTables("Text only.", [])).toBe("Text only.");
  });

  it("detects leaked born-digital tables only with Doppler table evidence and replaces single noisy tables at 0.65 without letting two unrelated reads jointly delete a third table", () => {
    const flattened = "Quarterly GPU Allocation\nRegion Q1 Q2 Q3\nNorth 100 120 140\nSouth 80 90 110\nWest 70 75 85\nSummary.";
    // Without Doppler table flags, flattened numeric text (e.g. a TOC or index) does NOT trigger leakedTextTableRegion.
    expect(leakedTextTableRegion(facts(), flattened)).toBeNull();
    // With weak Doppler flag + numeric-tail rows, or strong Doppler flag, it triggers.
    expect(leakedTextTableRegion(facts({ tableFlags: ["whitespace"] }), flattened)).toEqual(whole);
    expect(leakedTextTableRegion(facts({ tableFlags: ["whitespace"] }), "Chapter 1 Overview\nChapter 2 Rules\nChapter 3 Exports")).toBeNull();
    expect(leakedTextTableRegion(facts({ tableFlags: ["booktabs"] }), "<table><tr><td>A</td><td>1</td></tr></table>")).toBeNull();
    expect(leakedTextTableRegion(facts({ tableFlags: ["booktabs"] }), "Short table title without markup")).toEqual(whole);

    const noisyNative = "<table><tr><td>Customer</td><td>Q1</td><td>Q2</td><td>Notes</td></tr>" +
      "<tr><td>North</td><td>1,200</td><td>1,340</td><td>extra1</td></tr>" +
      "<tr><td>South</td><td>980</td><td>1,010</td><td>extra2</td></tr></table>";
    const replaced = replaceTextLayerTables(`Intro\n\n${noisyNative}\n\nOutro`, [read]);
    expect(replaced).toContain(read);
    expect(replaced.match(/<table/g)?.length).toBe(1);

    // Two unrelated returned tables jointly covering >= 80% of a third native table (4/5 tokens) must NOT delete it.
    const tA = "<table><tr><td>Alpha</td><td>100</td><td>200</td></tr><tr><td>Beta</td><td>300</td><td>400</td></tr></table>";
    const tB = "<table><tr><td>Gamma</td><td>500</td><td>600</td></tr><tr><td>Delta</td><td>700</td><td>800</td></tr></table>";
    const thirdNative = "<table><tr><td>Alpha</td><td>100</td><td>Gamma</td><td>500</td><td>UniqueRow</td></tr></table>";
    const multiOut = replaceTextLayerTables(`${tA}\n\n${thirdNative}\n\n${tB}`, [tA, tB]);
    expect(multiOut).toContain("UniqueRow");

    // One returned table (or duplicate returned tables) matching Table 1 must NOT also delete a distinct Table 2.
    const dupLike = "<table><tr><td>Customer</td><td>Q1</td><td>Q2</td></tr><tr><td>North</td><td>1,200</td><td>999</td></tr></table>";
    const twoSimilarOut = replaceTextLayerTables(`${read}\n\nBetween.\n\n${dupLike}`, [read]);
    expect(twoSimilarOut).toContain("999");
    const dupReadsOut = replaceTextLayerTables(`${read}\n\nBetween.\n\n<table><tr><td>Customer</td><td>Q1</td><td>Q2</td><td>North</td><td>Special</td></tr></table>`, [read, read]);
    expect(dupReadsOut).toContain("Special");
  });

  it("drops the text layer's leftovers of a replaced table: split header lines above, a totals line below", () => {
    const vote = "<table><tr><th>No.</th><th>Political party</th><th>Provisional registration result on 7 March</th>" +
      "<th>29 April the number</th><th>Change</th></tr><tr><td>1</td><td>Party A</td><td>41,000</td><td>42,000</td><td>+1,000</td></tr>" +
      "<tr><td>*Total</td><td></td><td>84,208</td><td>86,092</td><td>+1,884*</td></tr></table>";
    const page = "Table 3. Registered members by party\n\nNo. Political party Provisional registration\nresult on 7 March 29 April the number\n\n" +
      "<table><tr><td>1</td><td>Party A</td><td>41,000</td><td>42,000</td><td>+1,000</td></tr></table>\n\n*Total 84,208 86,092 +1,884*\n\n" +
      "Membership rose in every district.";
    const out = replaceTextLayerTables(page, [vote]);
    expect(out).toContain(vote);
    expect(out).toContain("Table 3. Registered members by party");
    expect(out).not.toContain("No. Political party Provisional registration");
    expect(out).not.toContain("result on 7 March 29 April");
    expect(out).not.toContain("*Total 84,208");
    expect(out).toContain("Membership rose in every district.");
  });

  it("drops a wrapped cell's continuation left after the table, and keeps prose that repeats a cell's words", () => {
    const rules = "<table><tr><th>Asset</th><th>Rule</th></tr><tr><td>Land</td><td>Approval needed for property that contains or " +
      "borders large rivers</td></tr></table>";
    const page = "<table><tr><td>Asset</td><td>Rule</td></tr><tr><td>Land</td><td>Approval needed for</td></tr></table>\n" +
      "property that contains or borders large rivers\nLand approval is needed for every purchase.";
    const out = replaceTextLayerTables(page, [rules]);
    expect(out).not.toContain("property that contains or borders large rivers\n");
    expect(out).toContain("Land approval is needed for every purchase.");
  });

  it("puts each read table where its own text-layer table was, keeping the prose between them in order", () => {
    const second = "<table><tr><td>Plant</td><td>Tons</td></tr><tr><td>East</td><td>77</td></tr><tr><td>West</td><td>81</td></tr></table>";
    const page = "<table><tr><td>Customer</td><td>Q1</td><td>Q2</td></tr><tr><td>North</td><td>1,200</td><td>1,340</td></tr>" +
      "<tr><td>South</td><td>980</td><td>1,010</td></tr></table>\n\nOutput by plant follows.\n\n" +
      "<table><tr><td>Plant</td><td>Tons</td></tr><tr><td>East</td><td>77</td></tr><tr><td>West</td><td>81</td></tr></table>";
    const out = replaceTextLayerTables(page, [read, second]);
    expect(out.indexOf(read)).toBeLessThan(out.indexOf("Output by plant follows."));
    expect(out.indexOf("Output by plant follows.")).toBeLessThan(out.indexOf(second));
  });

  it("stops leftover trimming at the first line that stays", () => {
    const page = "Customer Q1 Q2\nAn unrelated sentence here.\nNorth 1,200 1,340\n" +
      "<table><tr><td>South</td><td>980</td><td>1,010</td></tr></table>";
    const out = replaceTextLayerTables(page, [read]);
    expect(out).not.toContain("North 1,200 1,340");
    expect(out).toContain("An unrelated sentence here.");
    // Past the line that stays, a leftover-looking line is kept.
    expect(out).toContain("Customer Q1 Q2");
  });
});

describe("native table reconciliation safeguards", () => {
  const table = (rows: string[]) => "<table>\n<tbody>\n" + rows.map(label =>
    `<tr><td>${label}</td><td></td></tr>`).join("\n") + "\n</tbody>\n</table>";
  const labels = Array.from({ length: 12 }, (_, n) => `MVIDIA shipment ${n + 1}`);

  it("keeps dotted entry lines on a blank form when a read strips them", () => {
    const form = table(labels.map(label => label + " . . . . . . ."));
    expect(replaceTextLayerTables(form, table(labels))).toBe(form);
    const compact = form.replaceAll("\n", "");
    expect(replaceTextLayerTables(compact, table(labels))).toBe(compact);
    const optional = compact.replaceAll("</tr>", "");
    expect(replaceTextLayerTables(optional, table(labels))).toBe(optional);
  });

  it("keeps an independent correction alongside a rejected form read", () => {
    const form = table(labels.map(label => label + " . . . . . . ."));
    const second = table(["Jackets for export", "Port of Seattle", "Units 100"]);
    const corrected = second.replace("100", "101");
    const output = replaceTextLayerTables(form + "\n\n" + second, [table(labels), corrected]);
    expect(output).toContain(form);
    expect(output).toContain(corrected);
    expect(output).not.toContain(second);
  });

  it("preserves both forms when each loses half the page's leaders", () => {
    const first = labels.slice(0, 6);
    const second = ["North", "South", "East", "West", "Central", "Overseas"];
    const forms = [first, second].map(group => table(group.map(label => label + " . . . . . . .")));
    const units = table(["Jackets for export", "Port of Seattle", "Units 100"]);
    const corrected = units.replace("100", "101");
    const output = replaceTextLayerTables([...forms, units].join("\n\n"), [table(first), table(second), corrected]);
    for (const form of forms) expect(output).toContain(form);
    expect(output).toContain(corrected);
    expect(output).not.toContain(units);
  });

  it("rejects a read that repeats a long native section", () => {
    const native = table(labels);
    expect(replaceTextLayerTables(native, table([...labels, ...labels]))).toBe(native);
  });

  it("protects numbered compact blanks while allowing currency before populated amounts", () => {
    const compact = table(labels.map((label, n) => n + " " + label + " ......1a[ ]")).replaceAll("\n", "");
    expect(replaceTextLayerTables(compact, table(labels))).toBe(compact);
    const optional = compact.replaceAll("</tr>", "");
    expect(replaceTextLayerTables(optional, table(labels))).toBe(optional);
    for (const value of ["USD 42000", "US$ 42,000", "Active", "Exempt", "N/A"]) {
      const populated = table(labels.map(label => label + " ...... " + value));
      const repaired = table(labels.map(label => label + " " + value));
      expect(replaceTextLayerTables(populated, repaired)).toContain(repaired);
    }
  });

  it("does not append or overwrite a grid with only one of its parts", () => {
    const part = table(labels);
    const original = table([...labels, "Other orders", "Balance 123"]);
    expect(replaceTextLayerTables(original, part)).toBe(original);
  });

  it("restores three related grids and both native headings", () => {
    const groups = ["Jackets by region 300", "Shipment total USD 4200", "MVIDIA inventory remaining 300"];
    const native = table([groups[0]!, "Shipping costs", groups[1]!, "Remaining inventory", groups[2]!]);
    const parts = groups.map((label) => table([label]));
    expect(replaceTextLayerTables(native, parts).trim()).toBe(
      [parts[0], "Shipping costs", parts[1], "Remaining inventory", parts[2]].join("\n\n"));
  });

  it("binds balanced halves to their own grid before an overlapping summary", () => {
    const first = "A B C D E";
    const second = "F G H I J";
    const summary = table(["A B F G"]);
    const page = table([first, "Orders by city", second]) + "\n\nSummary\n\n" + summary;
    const output = replaceTextLayerTables(page, [table([first]), table([second]), summary]);
    expect(output.trim()).toBe([table([first]), "Orders by city", table([second]), "Summary", summary].join("\n\n"));
    const expanded = table(["A B F G C"]);
    const revised = replaceTextLayerTables(page, [table([first]), table([second]), expanded]);
    expect(revised.trim()).toBe([table([first]), "Orders by city", table([second]), "Summary", expanded].join("\n\n"));
  });

  it("anchors the last grid even when the preceding heading repeats its words", () => {
    const first = "MVIDIA shipment totals 4200";
    const last = "Denver regional shipment inventory";
    const original = table([first, last, last]);
    expect(replaceTextLayerTables(original, [table([first]), table([last])]).trim())
      .toBe([table([first]), last, table([last])].join("\n\n"));
  });

  it.each(["MVIDIA Denver Jackets 300 USD", "MVIDIA Denver Jackets"])(
    "keeps an overlapping independent summary under its own heading (%s)", (label) => {
      const first = "MVIDIA Denver Jackets 300 USD";
      const last = "MVIDIA Boston Jackets 500 USD";
      const summary = table([label.length === first.length ? label + " Total" : label + " 300"]);
      const page = table([first, "Orders by city", last]) + "\n\nSummary\n\n" + table([label]);
      expect(replaceTextLayerTables(page, [table([first]), table([last]), summary]).trim())
        .toBe([table([first]), "Orders by city", table([last]), "Summary", summary].join("\n\n"));
    },
  );

  it("accepts a populated statement with leaders removed and a restored repeated currency column", () => {
    const native = table(labels.map((label, n) => label + " . . . . . . " + (42000 + n) + " USD"));
    const repaired = table(labels.map((label, n) => label + " " + (42000 + n) + " USD USD"));
    expect(replaceTextLayerTables(native, repaired)).toContain(repaired);
  });

  it("places two exact parts after a separate summary without dropping the intervening heading", () => {
    const summary = table(["MVIDIA GPU inventory", "Available 100"]);
    const first = labels.map(label => label + " leather jackets awaiting inspection");
    const second = ["GPU deliveries by port", "Oakland confirmed", "Houston confirmed"];
    const page = summary + "\n\nManifest details\n\n" + table([...first, "Orders by city", ...second]);
    const output = replaceTextLayerTables(page, [summary, table(first), table(second)]);
    expect(output).toContain([table(first), "Orders by city", table(second)].join("\n\n"));
    expect(output.indexOf("Manifest details")).toBeLessThan(output.indexOf(table(first)));
  });

  it("retains a legitimately expanded grid with distinct new content", () => {
    const native = table(labels);
    const expanded = table([...labels, "Leather jackets awaiting inspection"]);
    expect(replaceTextLayerTables(native, expanded)).toContain(expanded);
  });

  it("handles parenthesized stat cells in ocrTextHasTableRun, trims multi-row leftover flattened lines, and falls back to whole-page reads for rotated/cropped raster tables", () => {
    const stats = [
      "Cohort Export Summary",
      "Denver (107; 16.3%) (204; 31.1%)",
      "Austin (88; 13.4%) (190; 29.0%)",
      "Boston (64; 9.8%) (142; 21.7%)",
    ].join("\n");
    expect(ocrTextHasTableRun(stats)).toBe(true);
    // Unparenthesized semicolons in prose must not count as tabular stat cells.
    expect(ocrTextHasTableRun([
      "MVIDIA shipped 201; 202 remained on hold.",
      "MVIDIA shipped 203; 204 remained on hold.",
      "MVIDIA shipped 205; 206 remained on hold.",
    ].join("\n"))).toBe(false);

    // More than 3 duplicated flattened invoice lines below a covered native table are trimmed when 100% covered,
    // while any extended line carrying an unmatched prose word ("Denver") is never deleted.
    const rows = Array.from({ length: 8 }, (_, i) => `Rack ${i + 1} H100 ${100 + i} USD`);
    const native = table(rows.slice(0, 2)) + "\n" + rows.slice(2).join("\n") + "\n\nApproved by MVIDIA Export Control.";
    const repaired = table(rows);
    const merged = replaceTextLayerTables(native, repaired);
    expect(merged).toContain(repaired);
    expect(merged).toContain("Approved by MVIDIA Export Control.");
    expect(merged).not.toContain("\nRack 8 H100 107 USD");

    const proseGuardNative = table(rows.slice(0, 2)) + "\n" + rows.slice(2, 5).join("\n") + "\nMVIDIA ships only after Denver inspection.";
    const proseGuardRepaired = table([...rows.slice(0, 5), "MVIDIA ships only after inspection."]);
    expect(replaceTextLayerTables(proseGuardNative, proseGuardRepaired)).toContain("MVIDIA ships only after Denver inspection.");

    // Rotated or cropped raster/outlined table pages return null from discoverTableRegion but get a whole-page fallback from uncroppableTableRegion.
    const flagged = { tableFlags: ["raster-table-like" as const], images: { ...facts().images!, items: [inset] } };
    expect(uncroppableTableRegion(facts(flagged))).toBeNull();
    const rotated = facts({ ...flagged, geometry: { widthPt: 612, heightPt: 792, rotation: 90, userUnit: 1 } });
    expect(discoverTableRegion(rotated)).toBeNull();
    expect(uncroppableTableRegion(rotated)).toEqual({
      bbox: { x: 0, y: 0, width: 612, height: 792 }, widthPt: 612, heightPt: 792, kind: "table", source: "text",
    });
    const cropped = facts({ ...flagged, geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1, cropBox: [10, 10, 600, 780] } });
    expect(discoverTableRegion(cropped)).toBeNull();
    expect(uncroppableTableRegion(cropped)?.source).toBe("text");
    expect(uncroppableTableRegion(facts({ ...flagged, geometry: { widthPt: 612, heightPt: 792, rotation: 90, userUnit: 1 }, images: { ...flagged.images, scan: "single" } }))).toBeNull();
    // With textTables=false (Smartest / DOCSLURP_AUTO_TEXT_TABLE_READS=off), uncroppable whole-page fallback runs
    // only when aligned page text confirms no native table is already present.
    expect(selectBornDigitalTableRegion(rotated, "MVIDIA rotated prose only.", { textTables: false, aligned: true })?.source).toBe("text");
    expect(selectBornDigitalTableRegion(rotated, "<table><tr><td>SKU</td><td>Qty</td></tr></table>", { textTables: false, aligned: true })).toBeNull();
    expect(selectBornDigitalTableRegion(rotated, "", { textTables: false, aligned: false })).toBeNull();
    expect(selectBornDigitalTableRegion(rotated, "<table><tr><td>SKU</td><td>Qty</td></tr></table>", { textTables: true, aligned: true })?.source).toBe("text");
  });
});

describe("native table barriers", () => {
  const fragment = "<table><tr><td>GPU</td><td>East</td><td>4050</td><td>600</td></tr></table>";
  const grid = "İ\n<table>\n<thead>\n<tr><th>Model</th><th>Location</th><th>Code</th><th>Quantity</th></tr>\n</thead>\n<tbody>\n" +
    fragment.slice(7,-8) + "\n<tr><td>Jacket</td><td>West</td><td>4060</td><td>300</td></tr>\n</tbody>\n</table>";
  it("never inserts a partial read within an existing grid", () => {
    expect(replaceTextLayerTables(grid, [fragment])).toBe(grid);
    for (const reads of [[grid.slice(2), fragment], [fragment, grid.slice(2)]]) {
      expect(reconcileTextLayerTables(grid, reads).kept).not.toContain(fragment);
      expect(replaceTextLayerTables(grid, reads).trim().replace(/\n+/g, "\n")).toBe(grid);
    }
    expect(placeFlattenedTables(grid, [fragment]).text).toContain(grid);
  });
  it("still replaces unrelated flat rows after a grid", () => {
    const extra = "<table><tr><td>South</td><td>Shipment</td><td>8</td><td>900</td></tr></table>";
    const text = replaceTextLayerTables(grid + "\n\nSouth Shipment 8 900", [extra]);
    expect(text).toContain(grid);
    expect(text).toContain(extra);
    expect(text).not.toContain("South Shipment 8 900");
    for (const pair of [[fragment, extra], [extra, fragment]]) {
      expect(reconcileTextLayerTables(grid + "\n\nSouth Shipment 8 900", pair)).toEqual({ text, kept: [extra] });
    }
  });
});

it("does not spend duplicated amounts on a missing manifest and total", () => {
  const row = (value: string) => "<tr><td>" + value + "</td></tr>";
  const items = Array.from({ length: 15 }, (_, i) => row("GPU" + i + " East" + i + " " + (200+i) + " " + (400+i)));
  const grid = "<table>" + row("MVIDIA Manifest ID PO9001") + items.join("") + row("Total due USD 9800") + "</table>";
  const partial = "<table>" + items.join("") + items.at(-1) + "</table>";
  const other = "<table>" + row("Jackets 700") + "</table>";
  for (const page of [grid, grid + "\n\n" + other]) {
    expect(replaceTextLayerTables(page, [partial])).toBe(page);
  }
});

it.each(["Preliminary", "2025", "MVIDIA"])("retains an adjacent note with an unmatched qualifier %s", qualifier => {
  const native = "<table><tr><td>GPU</td><td>40</td></tr><tr><td>Jacket</td><td>20</td></tr></table>";
  const read = native.replace("<table>", "<table><tr><th>MVIDIA shipping</th><th>manifest totals</th></tr>");
  const note = qualifier + " MVIDIA shipping manifest totals";
  const result = replaceTextLayerTables(note + "\n" + native, read);
  expect(result).toContain(note);
  expect(result).toContain(read);
});

it("counts a repeated visible URL once and preserves a different destination", () => {
  const grid = "<table><tr><td>Jackets</td><td>200</td></tr></table>";
  const read = grid.replace("Jackets", "MVIDIA shipping https://example.org Jackets");
  const page = "MVIDIA shipping [https://example.org](https://example.org/)\n\n" + grid;
  expect(replaceTextLayerTables(page, [read])).not.toContain("[https");
  expect(replaceTextLayerTables(page.replace("org/)", "org/other)"), [read])).toContain("org/other)");
});
