import { describe, expect, it } from "vitest";

import { parseDopplerPageFacts } from "./doppler-page-facts.js";
import { pageLayoutFactsFromDopplerFacts, withScanLayerFacts } from "./page-evidence-doppler.js";
import { parsePageLayoutFacts } from "./page-layout-facts.js";
import { docLine, jsonl, scanPage, textPage } from "../test/doppler-page-facts-fixture.js";
import { AUTO_OCR_LAYER_RESCAN_SIGNAL, autoOcrLayerRescanCandidate, autoOcrLayerScanReaderEnabled, isOcrLayerScan, OCR_LAYER_SCAN_SIGNAL, smartestOcrLayerPageReads } from "./ocr-layer-page-reader.js";

const image = (coverage: number | null) => ({ bbox: null, coverage, widthPx: 2000, heightPx: 3000, bitsPerComponent: 8, colorSpace: "rgb", encoding: "jpx", ppi: [300, 300], bytesPerPixel: null }) as any;

describe("isOcrLayerScan", () => {
  it("is an invisible layer over a page-sized image", () => {
    expect(isOcrLayerScan({ textLayer: "invisible", invisibleWords: 412, images: [image(0.97)] })).toBe(true);
  });

  it("is never a visible or mixed layer, a partial image, or unknown facts", () => {
    expect(isOcrLayerScan({ textLayer: "visible", invisibleWords: 0, images: [image(0.97)] })).toBe(false);
    expect(isOcrLayerScan({ textLayer: "mixed", invisibleWords: 40, images: [image(0.97)] })).toBe(false);
    expect(isOcrLayerScan({ textLayer: "invisible", invisibleWords: 40, images: [image(0.5)] })).toBe(false);
    expect(isOcrLayerScan({ textLayer: "invisible", invisibleWords: 40, images: null })).toBe(false);
    expect(isOcrLayerScan({ textLayer: "invisible", invisibleWords: 0, images: [image(0.97)] })).toBe(false);
    expect(isOcrLayerScan({ textLayer: null, images: [image(0.97)] })).toBe(false);
    expect(isOcrLayerScan(undefined)).toBe(false);
  });

  it("reads the page-level largest-image share when the facts list no placements (production's routing facts)", () => {
    expect(isOcrLayerScan({ textLayer: "invisible", invisibleWords: 420, images: null, largestImageCoverage: 1 })).toBe(true);
    expect(isOcrLayerScan({ textLayer: "invisible", invisibleWords: 420, images: null, largestImageCoverage: 0.4 })).toBe(false);
    expect(isOcrLayerScan({ textLayer: "visible", invisibleWords: 0, images: null, largestImageCoverage: 1 })).toBe(false);
  });

  it("finds a layered scan in Doppler routing facts (no item list), and no text page", () => {
    const { items: _items, ...images } = scanPage(2).images as Record<string, unknown>;
    const routingScan = { ...scanPage(2, { images }), geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1 } };
    const parsed = parseDopplerPageFacts(jsonl([docLine(), textPage(1), routingScan]), { pageCount: 2 });
    if (!parsed.ok) throw new Error(parsed.reason);
    const layout = pageLayoutFactsFromDopplerFacts(parsed.facts);
    expect(layout.get(2)?.images).toBeNull();
    expect(isOcrLayerScan(layout.get(2))).toBe(true);
    expect(isOcrLayerScan(layout.get(1))).toBe(false);
    // Kept through the stored layout form.
    expect(isOcrLayerScan(parsePageLayoutFacts({ version: "pdf-layout-facts@1", pages: [{ ...layout.get(2), pageNumber: 2, known: true }] }).get(2))).toBe(true);
    for (const bad of [1.5, -0.1, Number.NaN, "1"]) {
      const stored = parsePageLayoutFacts({ version: "pdf-layout-facts@1", pages: [{ ...layout.get(2), largestImageCoverage: bad, pageNumber: 2, known: true }] }).get(2);
      expect(stored?.largestImageCoverage).toBeUndefined();
      expect(isOcrLayerScan(stored)).toBe(false);
    }
    expect(isOcrLayerScan(parsePageLayoutFacts({ version: "pdf-layout-facts@1", pages: [{ ...layout.get(2), textLayer: "mixed", pageNumber: 2, known: true }] }).get(2))).toBe(false);
  });

  it("fills missing scan-layer facts from Doppler facts in batch layout payloads without overwriting existing fields or trusting failed pages", () => {
    const { items: _items, ...images } = scanPage(2).images as Record<string, unknown>;
    const routingScan = { ...scanPage(2, { images }), geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1 } };
    const failedScan = { ...scanPage(3, { images }), failed: true, geometry: { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1 } };
    const parsed = parseDopplerPageFacts(jsonl([docLine(), textPage(1), routingScan, failedScan]), { pageCount: 3 });
    if (!parsed.ok) throw new Error(parsed.reason);
    // Batch layout walker emitted textLayer/invisibleWords but omitted largestImageCoverage (and images: []).
    const batchLayout = new Map([
      [1, { words: 200, tables: [], images: [], grids: [], tableCoverage: 0, textLayer: "visible" as const, invisibleWords: 0 }],
      [2, { words: 420, tables: [], images: [], grids: [], tableCoverage: 0, textLayer: "invisible" as const, invisibleWords: 420 }],
      [3, { words: 420, tables: [], images: [], grids: [], tableCoverage: 0, textLayer: "invisible" as const, invisibleWords: 420 }],
    ]);
    expect(isOcrLayerScan(batchLayout.get(2))).toBe(false);
    const enriched = withScanLayerFacts(batchLayout, parsed.facts);
    expect(enriched.get(2)?.largestImageCoverage).toBeGreaterThanOrEqual(0.85);
    expect(isOcrLayerScan(enriched.get(2))).toBe(true);
    expect(isOcrLayerScan(enriched.get(1))).toBe(false);
    // Failed pages stay untouched (fail-closed).
    expect(enriched.get(3)?.largestImageCoverage).toBeUndefined();
    expect(isOcrLayerScan(enriched.get(3))).toBe(false);
  });
});

describe("smartestOcrLayerPageReads", () => {
  const page = (pageNumber: number, signals: string[], authorized = false) => ({ pageNumber, signals, ocrDecision: { authorized, confidence: 0.9, signals: [] } });
  const pages = [page(3, [OCR_LAYER_SCAN_SIGNAL]), page(1, [OCR_LAYER_SCAN_SIGNAL]), page(2, []), page(4, [OCR_LAYER_SCAN_SIGNAL], true), page(5, [OCR_LAYER_SCAN_SIGNAL]), page(9, [OCR_LAYER_SCAN_SIGNAL])];

  it("selects marked pages no read was authorized for, in order, within the page count, minus excluded pages", () => {
    expect(smartestOcrLayerPageReads(pages, { pageCount: 6, exclude: new Set([5]), env: {} })).toEqual([1, 3]);
  });

  it("honours the per-document cap and the off switch", () => {
    expect(smartestOcrLayerPageReads(pages, { env: { DOCSLURP_SMARTEST_OCR_LAYER_VISION_MAX_PAGES: "2" } })).toEqual([1, 3]);
    expect(smartestOcrLayerPageReads(pages, { env: { DOCSLURP_SMARTEST_OCR_LAYER_VISION_MAX_PAGES: "0" } })).toEqual([]);
    expect(smartestOcrLayerPageReads(pages, { env: { DOCSLURP_SMARTEST_OCR_LAYER_VISION: "off" } })).toEqual([]);
  });

  it("reads a mistyped switch as off, and is not switched by the table vision setting", () => {
    expect(smartestOcrLayerPageReads(pages, { env: { DOCSLURP_SMARTEST_OCR_LAYER_VISION: "disabled" } })).toEqual([]);
    expect(smartestOcrLayerPageReads(pages, { env: { DOCSLURP_SMARTEST_TABLE_VISION: "off" } })).toEqual([1, 3, 5, 9]);
  });

  it("leaves table pages to the table page reader's selection and cap", () => {
    const table = { ...page(2, [OCR_LAYER_SCAN_SIGNAL]), route: "table-heavy" as const };
    expect(smartestOcrLayerPageReads([page(1, [OCR_LAYER_SCAN_SIGNAL]), table], { env: {} })).toEqual([1]);
  });
});

describe("autoOcrLayerRescanCandidate", () => {
  const baseEntry = { route: "straightforward-text" as const, signals: [OCR_LAYER_SCAN_SIGNAL], specializedContent: [] as Array<{ kind: "formula" | "source-code" | "chemical-notation"; confidence: number; signals: string[] }> };

  it("keeps clean searchable prose, URLs, emails, legal sections, and ordinary key-value text on the fast text layer", () => {
    const prose = "MVIDIA shipping policies require export clearance before any GPU crate leaves the warehouse. ".repeat(5);
    expect(autoOcrLayerRescanCandidate(baseEntry, prose, null, {})).toBe(false);
    expect(autoOcrLayerScanReaderEnabled({ DOCSLURP_AUTO_OCR_LAYER_SCAN_READER: "off" })).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "x = 2 and y = 4", null, { DOCSLURP_AUTO_OCR_LAYER_SCAN_READER: "off" })).toBe(false);
    expect(AUTO_OCR_LAYER_RESCAN_SIGNAL.length).toBeGreaterThan(0);

    // Negatives: URLs/emails with query params or symbols, legal section references, two key-value pairs, and dated business totals.
    expect(autoOcrLayerRescanCandidate(baseEntry, "Visit https://export.mvidia.example/check?a=1&b=2 or email ops@mvidia.example for details.", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "Sec. 1 Export rules\nSec. 2 Warehouse policy\nArt. 3 Customs review", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "a = 10 and b = 20 in the shipping schedule summary.", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "2026-01-15 Subtotal = 500\n2026-01-16 Shipping = 40", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "A = 2026-01-15\nB = 2026-01-16", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "Lots 10–20 = A.\nLots 21–30 = B.", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "Lot A = 10–20\nLot B = 21–30", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "See (https://export.mvidia.example/check?a=1+2=3) and (https://export.mvidia.example/check?b=4+5=9).", null, {})).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "|SKU|Qty|Price|Total|Tax|Net|Fee|", null, { DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "ocr" })).toBe(false);

    // Adversarial scaling: 64 KiB repeated `@` tokens completes in linear time (< 50 ms).
    const hostileEmail = `${"a@".repeat(30_000)}`;
    const t0 = performance.now();
    expect(autoOcrLayerRescanCandidate(baseEntry, hostileEmail, null, {})).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("flags invisible OCR-layer scans with flattened equations, tables (when tables=reader), or OCR noise for targeted GPU rescan", () => {
    expect(autoOcrLayerRescanCandidate(baseEntry, "Solve x^2 + 3x = 10 and y - 4 = 2 for real roots.", null, {})).toBe(true);
    // Historical typeset minus signs rendered as em/en dashes inside algebra still trigger rescan, while ordinary em-dash prose stays fast.
    expect(autoOcrLayerRescanCandidate(baseEntry, "Compute a — [b — (a — b)] = 0 and x – y = 2 for all scalars.", null, {})).toBe(true);
    expect(autoOcrLayerRescanCandidate(baseEntry, "MVIDIA export manifests — leather jackets — cleared Denver customs on Tuesday.", null, {})).toBe(false);
    // Table-triggered rescan only fires when DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES=reader.
    expect(autoOcrLayerRescanCandidate(baseEntry, "<table><tr><td>SKU</td><td>Qty</td></tr></table>", null, { DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "ocr" })).toBe(false);
    expect(autoOcrLayerRescanCandidate(baseEntry, "<table><tr><td>SKU</td><td>Qty</td></tr></table>", null, { DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "reader" })).toBe(true);
    expect(autoOcrLayerRescanCandidate(baseEntry, "Unit Q1 Q2\nNorth 10 20\nSouth 30 40\nWest 50 60", null, { DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "reader" })).toBe(true);
    expect(autoOcrLayerRescanCandidate(baseEntry, "a!1 b~2 c^3 d£4 e`5 corrupted scan tokens", null, {})).toBe(true);
  });
});
