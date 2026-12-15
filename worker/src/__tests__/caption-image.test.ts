import { describe, expect, it, vi } from "vitest";
import type { DopplerImageItem, DopplerPageFacts, DopplerVectorFacts } from "../lib/doppler-page-facts.js";
import type { PageLayoutFacts } from "../lib/page-layout-facts.js";
import { planCaptionImage, prepareCaptionImage } from "../stages/caption-image.js";

const codec = vi.hoisted(() => ({
  extract: vi.fn(),
  resize: vi.fn(),
  png: vi.fn(),
  toFile: vi.fn(),
  open: vi.fn(),
}));

const vmOnlyParsing = vi.hoisted(() => vi.fn(() => true));
vi.mock("../lib/vm-only-parsing.js", () => ({ vmOnlyParsing }));
vi.mock("../tools/isolated-image.js", () => ({ default: codec.open }));
codec.open.mockReturnValue(codec);
codec.png.mockReturnValue(codec);

const vectors: DopplerVectorFacts = {
  paths: 0, filled: 0, stroked: 0, coverage: 0, hRules: 0, vRules: 0, ruleGridScore: 0, shadings: 0, patterns: 0,
  clips: 0, figureClusters: 0, clusters: [], clustersTruncated: false, grids: [], gridsTruncated: false, limitHit: false,
};

function photo(overrides: Partial<DopplerImageItem> = {}): DopplerImageItem {
  return {
    index: 0, bbox: [150, 180, 520, 500], coverage: 0.24, px: [1024, 780], dpi: [160, 160], filter: "dct",
    bpc: 8, colorSpace: "rgb", imageMask: false, softMask: false, mask: false, decode: false, inline: false,
    copy: "jpeg", visibleWordsInside: 0, ...overrides,
  };
}

function page(items: DopplerImageItem[] = [], overrides: Partial<DopplerPageFacts> = {}): DopplerPageFacts {
  return {
    page: 1, geometry: { widthPt: 600, heightPt: 800, userUnit: 1, rotation: 0 }, parseWarnings: [],
    unusualFeatures: [], images: {
      imageCount: items.length, imageCoverage: 0.3, largestImageCoverage: 0.3, fullPageImage: false,
      scan: "none", items, itemsTruncated: false, truncated: false,
    },
    text: {
      charCount: 42, visibleCharCount: 42, invisibleCharCount: 0, wordCount: 35, visibleWordCount: 35,
      invisibleWordCount: 0, textLayer: "visible", textCoverage: 0.02,
    },
    vectors,
    ...overrides,
  };
}

describe("caption preparation", () => {
  it("pads a localized photo and keeps it at a smaller target than fine detail", () => {
    const photoPlan = planCaptionImage({ facts: page([photo()]) });
    expect(photoPlan).toMatchObject({ kinds: ["photo"], region: { bbox: { x: expect.closeTo(120.4), y: expect.closeTo(150.4), width: expect.closeTo(429.2) } }, skip: false });
    const tablePlan = planCaptionImage({ facts: page([], {
      vectors: { ...vectors, grids: [{ bbox: [80, 100, 500, 450], coverage: 0.3, rows: 5, columns: 4, connected: true }] },
    }) });
    expect(tablePlan).toMatchObject({ kinds: ["table"], region: { bbox: { x: 46.4, y: 66.4 } } });
    expect(tablePlan.longEdge).toBeGreaterThan(photoPlan.longEdge);
    const scan = page([photo()]);
    scan.images!.scan = "single";
    expect(planCaptionImage({ facts: scan })).toMatchObject({ kinds: ["unknown"], region: null, longEdge: tablePlan.longEdge });
  });

  it("keeps detached regions and reserves detail for a diagram", () => {
    const facts = page([photo({ bbox: [80, 400, 350, 550] })], {
      vectors: { ...vectors, paths: 8, figureClusters: 1, clusters: [{ bbox: [110, 170, 400, 320], paths: 8, segments: 18, curves: 3 }] },
    });
    expect(planCaptionImage({ facts })).toMatchObject({
      kinds: ["diagram", "unknown"], region: { bbox: { x: expect.closeTo(49.6), y: expect.closeTo(139.6), width: expect.closeTo(380.8), height: expect.closeTo(440.8) } },
    });
  });

  it("keeps the whole page for incomplete, suspect, rotated and explicit reads", () => {
    const facts = page([photo()]);
    expect(planCaptionImage({ facts, preserveContext: true })).toMatchObject({ region: null, skip: false });
    expect(planCaptionImage({ facts: { ...facts, parseWarnings: ["xref-repaired-earlier"] } })).toMatchObject({ region: null, skip: false });
    expect(planCaptionImage({ facts: { ...facts, geometry: { ...facts.geometry!, rotation: 90 } } })).toMatchObject({ region: null, skip: false });
    expect(planCaptionImage({ facts: { ...facts, images: { ...facts.images!, imageCount: 2, itemsTruncated: true } } }))
      .toMatchObject({ region: null, skip: false });
    expect(planCaptionImage({ facts: page([photo({ bbox: [-100, 40, 200, 400] })]) })).toMatchObject({ region: null, skip: false });
  });

  it("skips only corroborated repeated edge decoration and preserves explicitly described pages", () => {
    const bbox = [20, 15, 65, 50] as const;
    const item = photo({ bbox: [...bbox] });
    const facts = page([item]);
    const layout: PageLayoutFacts = {
      rasterCropFrame: true, widthPt: 600, heightPt: 800, words: 35, tables: [], grids: [], tableCoverage: 0,
      images: [{
        bbox: [...bbox], coverage: 0.003, widthPx: 140, heightPx: 110, bitsPerComponent: 8, colorSpace: "rgb",
        encoding: "jpeg", ppi: [144, 144], bytesPerPixel: null, repeated: true, wordsInside: 0,
      }],
    };
    expect(planCaptionImage({ facts, layout })).toMatchObject({ kinds: ["decoration"], region: null, skip: true });
    expect(planCaptionImage({ facts, layout, preserveContext: true }).skip).toBe(false);
    expect(planCaptionImage({ facts }).skip).toBe(false);
    expect(planCaptionImage({ layout }).skip).toBe(false);
  });

  it("applies crop and downscale to a single isolated codec invocation", async () => {
    codec.open.mockClear();
    codec.extract.mockClear();
    codec.resize.mockClear();
    const image = { path: "render.webp", mimeType: "image/webp", dpi: 144, release: vi.fn() };
    const result = await prepareCaptionImage(image, { facts: page([photo()]), widthPx: 1200, heightPx: 1600, maxLongEdge: 600 });
    expect(result).toMatchObject({ cropped: true, resized: true, image: { mimeType: "image/png", dpi: null } });
    expect(codec.open).toHaveBeenCalledOnce();
    expect(codec.extract).toHaveBeenCalledWith({ left: 240, top: 300, width: 860, height: 760 });
    expect(codec.resize).toHaveBeenCalledWith({ width: 600, height: 600, fit: "inside", withoutEnlargement: true });
    expect(result.image.path).not.toBe(image.path);
    expect(image.release).not.toHaveBeenCalled();
    await result.image.release();
  });

  it("keeps more scan detail without placements and drops a crop when the renderer frame disagrees", async () => {
    codec.extract.mockClear();
    codec.resize.mockClear();
    const image = { path: "render.webp", mimeType: "image/webp", release: vi.fn() };
    const scan = await prepareCaptionImage(image, { layout: {
      images: null, tables: null, grids: null, words: 0, tableCoverage: null, largestImageCoverage: 1,
    }, widthPx: 2100, heightPx: 2800 });
    expect(scan).toMatchObject({ cropped: false, resized: true });
    expect(codec.resize).toHaveBeenCalledWith(expect.objectContaining({ width: 2200, height: 2200 }));
    await scan.image.release();

    codec.resize.mockClear();
    const mismatch = await prepareCaptionImage(image, { facts: page([photo()]), widthPx: 1200, heightPx: 1200 });
    expect(mismatch.image).toBe(image);
    expect(codec.extract).not.toHaveBeenCalled();
    expect(codec.resize).not.toHaveBeenCalled();
  });

  it("keeps the original without decoding uploaded images and falls back only to the existing raster if the codec fails", async () => {
    codec.open.mockClear();
    const original = { path: "upload.webp", mimeType: "image/webp", release: vi.fn(), customerOriginal: true };
    const options = { facts: page([photo()]), widthPx: 1200, heightPx: 1600 };
    expect(await prepareCaptionImage(original, options)).toMatchObject({ image: original, cropped: false, resized: false, skip: false });
    expect(codec.open).not.toHaveBeenCalled();
    const image = { ...original, customerOriginal: false };
    vmOnlyParsing.mockReturnValueOnce(false);
    expect((await prepareCaptionImage(image, options)).image).toBe(image);
    expect(codec.open).not.toHaveBeenCalled();
    codec.toFile.mockRejectedValueOnce(new Error("unavailable"));
    expect(await prepareCaptionImage(image, options)).toMatchObject({ image, cropped: false, resized: false, skip: false });
  });
});
