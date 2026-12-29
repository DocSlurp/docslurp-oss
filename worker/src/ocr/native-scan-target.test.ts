import { describe, expect, it } from "vitest";
import { nativeScanTargetLongEdges } from "./auto-pdf-scan.js";
import type { DopplerPageFactsDocument } from "../lib/doppler-page-facts.js";

function docFacts(pages: Array<[number, { widthPt: number; heightPt: number; px?: [number, number]; coverage?: number }]>): DopplerPageFactsDocument {
  return {
    version: "doppler-page-facts/1",
    pageCount: pages.length,
    truncated: false,
    pages: new Map(pages.map(([pageNumber, cfg]) => [pageNumber, {
      pageNumber,
      failed: false,
      geometry: { widthPt: cfg.widthPt, heightPt: cfg.heightPt, rotation: 0, userUnit: 1 },
      images: cfg.px ? {
        imageCount: 1,
        imageCoverage: cfg.coverage ?? 1,
        largestImageCoverage: cfg.coverage ?? 1,
        fullPageImage: true,
        scan: "single",
        items: [{ px: cfg.px, dpi: 300, bbox: [0, 0, cfg.widthPt, cfg.heightPt], coverage: cfg.coverage ?? 1 }],
        itemsTruncated: false,
        truncated: false,
      } : undefined,
    }])),
  } as unknown as DopplerPageFactsDocument;
}

describe("nativeScanTargetLongEdges", () => {
  it("raises target long edge up to maxLongEdgePx for small-box high-DPI scans without upscaling low-res scans or changing normal Letter pages", () => {
    const facts = docFacts([
      // Small physical box (311x195 pt -> 648 px at 150 DPI) containing a 2592x1624 px 600-DPI scan -> boost to 2048.
      [1, { widthPt: 311, heightPt: 195, px: [2592, 1624], coverage: 1 }],
      // Small physical box containing a genuinely low-res 500x320 px scan -> never upscale past native.
      [2, { widthPt: 311, heightPt: 195, px: [500, 320], coverage: 1 }],
      // Small physical box containing a 1200x800 px scan -> cap at native 1200 (not 2048).
      [3, { widthPt: 311, heightPt: 195, px: [1200, 800], coverage: 1 }],
      // Standard 300-DPI Letter (612x792 pt -> 1650 px >= 1400 px threshold) with 2550x3300 scan -> unchanged (omitted).
      [4, { widthPt: 612, heightPt: 792, px: [2550, 3300], coverage: 1 }],
      // Large page (1000x1200 pt -> 2500 px >= 2048) -> unchanged (omitted).
      [5, { widthPt: 1000, heightPt: 1200, px: [3000, 3600], coverage: 1 }],
    ]);
    const targets = nativeScanTargetLongEdges(facts, [1, 2, 3, 4, 5], 2048);
    expect(targets?.get(1)).toBe(2048);
    expect(targets?.has(2)).toBe(false);
    expect(targets?.get(3)).toBe(1200);
    expect(targets?.has(4)).toBe(false);
    expect(targets?.has(5)).toBe(false);
  });
});
