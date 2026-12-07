import { describe, expect, it } from "vitest";

import { parseDopplerPageFacts } from "./doppler-page-facts.js";
import { pageLayoutFactsFromDopplerFacts } from "./page-evidence-doppler.js";
import { parsePageLayoutFacts } from "./page-layout-facts.js";
import { docLine, jsonl, scanPage, textPage } from "../test/doppler-page-facts-fixture.js";
import { isOcrLayerScan, OCR_LAYER_SCAN_SIGNAL, smartestOcrLayerPageReads } from "./ocr-layer-page-reader.js";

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
