import { describe, expect, it } from "vitest";
import type { PageLayoutImage } from "@docslurp/shared";
import { discoverMixedRasterRegion, mixedRasterPixelCrop } from "./mixed-raster-region.js";
import type { PageLayoutFacts } from "./page-layout-facts.js";
import { buildAdaptiveRoutingDecisionSurface, selectLegacyVisionPages } from "../stages/classify-route.js";

const image: PageLayoutImage = {
  bbox: [50, 200, 550, 500], coverage: 0.3125, widthPx: 1000, heightPx: 600,
  bitsPerComponent: 8, encoding: "image", colorSpace: "rgb", ppi: [144, 144],
  bytesPerPixel: 0.07, repeated: false, wordsInside: 0,
};
const page: PageLayoutFacts = {
  images: [image], words: 21, widthPt: 600, heightPt: 800, rasterCropFrame: true,
  tables: [], grids: [], tableCoverage: 0, textLayer: "visible",
};
const prose = "The report shows recent test readings. Its summary explains how the team collected these readings with a calibrated instrument near the site.";

describe("mixed PDF raster regions", () => {
  it("keeps matched native, embedded and full scan routes distinct", () => {
    const surface = buildAdaptiveRoutingDecisionSurface({
      documentId: "sample", filename: "sample.pdf", pageCount: 3,
      text: `${prose}\f${prose}\f`,
      evidence: { source: "canonical-document", artifactUri: "s3://fixture/sample" },
      routingV2: true, mixedRasterRegions: true,
      pageLayout: new Map([
        [1, { ...page, images: [] }],
        [2, page],
        [3, { ...page, words: 0, textLayer: "none", images: [{ ...image, coverage: 1, bbox: [0, 0, 600, 800] }] }],
      ]),
      pageImageEvidence: new Map([[3, {
        pageNumber: 3, wordCount: 0, imageCount: 1, imageCoverage: 1, largestImageCoverage: 1,
      }]]),
    });
    expect(surface.pages.map(({ mixedRasterRegion }) => mixedRasterRegion?.bbox ?? null))
      .toEqual([null, { x: 50, y: 200, width: 500, height: 300 }, null]);
    expect(selectLegacyVisionPages(surface.pages, { routingV2: true })).toEqual([3]);
  });

  it.each([
    { repeated: true },
    { wordsInside: 1 },
    { wordsInside: null },
    { bbox: [-20, 200, 550, 500] },
    { widthPx: 20 },
    { bytesPerPixel: 0.5 },
    { coverage: 1 },
  ] satisfies Partial<PageLayoutImage>[])("refuses weak, overlapping or out-of-bounds placements (%j)", (override) => {
    expect(discoverMixedRasterRegion({ ...page, images: [{ ...image, ...override }] })).toBeNull();
  });

  it("discovers a short, readable lossless inset", () => {
    expect(discoverMixedRasterRegion({
      ...page, images: [{ ...image, bbox: [100, 200, 430, 290], coverage: 0.06,
        widthPx: 420, heightPx: 125, bytesPerPixel: 0.3 }],
    })?.bbox).toEqual({ x: 100, y: 200, width: 330, height: 90 });
  });

  it("scales to a bounded raster and refuses mismatched page geometry", () => {
    const region = discoverMixedRasterRegion(page)!;
    const trusted = { widthPt: 600, heightPt: 800, rotate: 0 as const };
    expect(mixedRasterPixelCrop(region, trusted, 900, 1200)).toEqual({ left: 75, top: 300, width: 750, height: 450 });
    expect(mixedRasterPixelCrop(region, trusted, 1200, 900)).toBeNull();
    // The same aspect ratio cannot establish points without a source-bound measurement.
    expect(mixedRasterPixelCrop(region, { ...trusted, widthPt: 300, heightPt: 400 }, 900, 1200)).toBeNull();
    expect(mixedRasterPixelCrop(region, { ...trusted, rotate: 90 }, 900, 1200)).toBeNull();
    expect(mixedRasterPixelCrop({ ...region, bbox: { ...region.bbox, x: 401 } }, trusted, 900, 1200)).toBeNull();
    // An offset CropBox can have the same aspect ratio as the media box.
    expect(discoverMixedRasterRegion({ ...page, rasterCropFrame: undefined })).toBeNull();
  });

  it("keeps the persisted crop budget bounded and leaves disabled routing unchanged", () => {
    const args = {
      documentId: "sample", filename: "sample.pdf", pageCount: 6, text: Array(6).fill(prose).join("\f"),
      evidence: { source: "canonical-document" as const, artifactUri: "s3://fixture/sample" },
      routingV2: true, pageLayout: new Map(Array.from({ length: 6 }, (_, i) => [i + 1, page])),
    };
    const enabled = buildAdaptiveRoutingDecisionSurface({ ...args, mixedRasterRegions: true });
    expect(enabled.pages.filter((entry) => entry.mixedRasterRegion).map((entry) => entry.pageNumber)).toEqual([1, 2, 3, 4]);
    expect(enabled.pages[4]?.signals).toContain("mixed-raster-region-capped");
    expect(buildAdaptiveRoutingDecisionSurface(args).pages.every((entry) => !entry.mixedRasterRegion)).toBe(true);
  });
});
