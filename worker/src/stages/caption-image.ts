import { formatLogError } from "@docslurp/shared/error-details";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PAGE_RASTER_ROUTING, type BBox } from "@docslurp/shared";

import type { PageImage } from "../chart-export/stage.js";
import { dopplerPageFactsLowConfidence, type Box, type DopplerPageFacts } from "../lib/doppler-page-facts.js";
import { mixedRasterPixelCrop } from "../lib/mixed-raster-region.js";
import { readPngFileFacts } from "../lib/page-image-evidence.js";
import type { PageLayoutFacts } from "../lib/page-layout-facts.js";
import { modelImageTarget } from "../lib/raster-fit.js";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import isolatedImage from "../tools/isolated-image.js";

export type CaptionVisualKind = "table" | "diagram" | "photo" | "decoration" | "unknown";

interface Frame {
  widthPt: number;
  heightPt: number;
}

interface CaptionImageEvidence {
  facts?: DopplerPageFacts | null;
  layout?: PageLayoutFacts | null;
  /** Explicit page reads and pages with authored descriptions keep their full context. */
  preserveContext?: boolean;
}

interface CaptionImagePlan {
  kinds: readonly CaptionVisualKind[];
  region: (Frame & { bbox: BBox }) | null;
  skip: boolean;
  longEdge: number;
}

interface CaptionImageOptions extends CaptionImageEvidence {
  maxLongEdge?: number;
  widthPx?: number | null;
  heightPx?: number | null;
  signal?: AbortSignal;
}

interface PreparedCaptionImage {
  /** A derived image has its own release callback. The caller still owns the original. */
  image: PageImage;
  kinds: readonly CaptionVisualKind[];
  cropped: boolean;
  resized: boolean;
  skip: boolean;
}

const PHOTO_LONG_EDGE = 1200;
const DETAIL_LONG_EDGE = 1800;
const TABLE_OR_SCAN_LONG_EDGE = 2200;

function cropFrame(facts: DopplerPageFacts | null, layout?: PageLayoutFacts | null): Frame | null {
  const geometry = facts?.geometry;
  if (!geometry || geometry.rotation !== 0 || geometry.userUnit !== 1 || geometry.rasterCropFrameUnknown ||
      !Number.isFinite(geometry.widthPt) || !Number.isFinite(geometry.heightPt) ||
      geometry.widthPt <= 0 || geometry.heightPt <= 0 || geometry.cropBox || geometry.mediaBox) return null;
  if (layout && ((layout.widthPt != null && Math.abs(layout.widthPt - geometry.widthPt) > 0.1) ||
      (layout.heightPt != null && Math.abs(layout.heightPt - geometry.heightPt) > 0.1))) return null;
  return { widthPt: geometry.widthPt, heightPt: geometry.heightPt };
}

function boxInFrame(box: Box, frame: Frame): boolean {
  const [left, top, right, bottom] = box;
  return box.every(Number.isFinite) && left >= 0 && top >= 0 &&
    right <= frame.widthPt && bottom <= frame.heightPt && right > left && bottom > top;
}

function unionOf(boxes: readonly Box[], frame: Frame): BBox | null {
  if (boxes.length === 0 || boxes.some((box) => !boxInFrame(box, frame))) return null;
  const left = Math.min(...boxes.map((box) => box[0]));
  const top = Math.min(...boxes.map((box) => box[1]));
  const right = Math.max(...boxes.map((box) => box[2]));
  const bottom = Math.max(...boxes.map((box) => box[3]));
  // Leave room for labels, leaders and source captions beyond the painted object.
  const padding = Math.max(24, 0.08 * Math.max(right - left, bottom - top));
  const x = Math.max(0, left - padding);
  const y = Math.max(0, top - padding);
  const width = Math.min(frame.widthPt, right + padding) - x;
  const height = Math.min(frame.heightPt, bottom + padding) - y;
  return width * height <= 0.75 * frame.widthPt * frame.heightPt ? { x, y, width, height } : null;
}

function isDecoration(box: Box, frame: Frame, layout?: PageLayoutFacts | null): boolean {
  if (!layout?.rasterCropFrame || !boxInFrame(box, frame)) return false;
  const [left, top, right, bottom] = box;
  const atVerticalEdge = bottom <= 0.12 * frame.heightPt || top >= 0.88 * frame.heightPt;
  const areaShare = (right - left) * (bottom - top) / (frame.widthPt * frame.heightPt);
  return atVerticalEdge && areaShare <= 0.015 && (layout.images ?? []).some((image) =>
    image.repeated && (image.cropWordsInside ?? image.wordsInside) === 0 &&
    image.bbox?.every((coordinate, i) => Math.abs(coordinate - box[i]!) <= 1));
}

export function planCaptionImage({ facts, layout, preserveContext }: CaptionImageEvidence = {}): CaptionImagePlan {
  const page = facts && !facts.failed && !dopplerPageFactsLowConfidence(facts) ? facts : null;
  const frame = cropFrame(page, layout);
  const images = page?.images;
  const vectors = page?.vectors;
  const scan = images?.fullPageImage || (images?.scan !== undefined && images.scan !== "none") ||
    layout?.textLayer === "invisible" || (layout?.largestImageCoverage ?? 0) >= 0.85;
  const grids = (vectors?.grids ?? []).filter((grid) =>
    grid.rows >= 2 && grid.columns >= 2 && grid.connected !== false);
  const ruleTables = vectors?.ruleTables ?? [];
  const tableBoxes = [...grids, ...ruleTables].map((table) => table.bbox);
  const hasTables = tableBoxes.length > 0 || (layout?.tables ?? []).some((table) => table.rows >= 2 && table.columns >= 2) ||
    (layout?.grids ?? []).some((grid) => grid.rows >= 2 && grid.columns >= 2) ||
    (page?.structure?.tables ?? 0) > 0 || Object.values(page?.tableLayout ?? {}).some((count) => count > 0);
  const kinds = new Set<CaptionVisualKind>();
  const boxes: Box[] = [...tableBoxes];
  if (hasTables) kinds.add("table");
  const clusters = vectors?.clusters ?? [];
  if (clusters.some(({ bbox: [x, y, right, bottom], paths }) => paths >= 6 && !tableBoxes.some((table) =>
    x >= table[0] && y >= table[1] && right <= table[2] && bottom <= table[3]))) kinds.add("diagram");
  for (const cluster of clusters) boxes.push(cluster.bbox);

  const placements = images?.items ?? [];
  for (const item of placements) {
    if (item.imageMask) {
      kinds.add("unknown");
      boxes.push(item.bbox);
      continue;
    }
    if (frame && isDecoration(item.bbox, frame, layout)) {
      kinds.add("decoration");
      continue;
    }
    boxes.push(item.bbox);
    const photoLike = item.filter === "dct" && (item.bpc ?? 0) >= 8 && !item.mask && !item.softMask &&
      !scan && tableBoxes.length === 0 && clusters.length === 0 &&
      (item.visibleWordsCentredInside ?? item.visibleWordsInside) === 0;
    kinds.add(photoLike ? "photo" : "unknown");
  }
  if (kinds.size === 0 || scan) kinds.add("unknown");

  // Incomplete placements, drawings, text regions or annotations can hide a second visual outside the crop.
  const imagesComplete = images && !images.truncated && !images.itemsTruncated &&
    images.imageCount === placements.length;
  const vectorsComplete = vectors && !vectors.limitHit && !vectors.clustersTruncated &&
    !vectors.gridsTruncated && !vectors.ruleTablesTruncated && !vectors.shadings && !vectors.patterns &&
    !vectors.unlistedRuledGrids && vectors.figureClusters === clusters.length;
  const placedPaths = clusters.reduce((count, cluster) => count + cluster.paths, 0);
  // A rule count is not a count of independently painted paths. A page with drawing
  // outside its known clusters or a table alone keeps its full raster when uncertain.
  const extraDrawing = vectors && vectors.paths > placedPaths &&
    (tableBoxes.length === 0 || vectors.paths > placedPaths + vectors.hRules + vectors.vRules);
  const unplacedTable = hasTables && (tableBoxes.length === 0 ||
    (page?.structure?.tables ?? 0) > tableBoxes.length || (layout?.tables?.length ?? 0) > tableBoxes.length ||
    !!page?.tableLayout?.untrustedTables || !!page?.tableLayout?.whitespaceTables || !!page?.tableLayout?.shadedRowTables);
  const mayTransform = frame && page?.parseWarnings.length === 0 && !preserveContext && !scan &&
    imagesComplete && vectorsComplete && !extraDrawing && !unplacedTable &&
    !page.forms?.fields && !page.annots?.visibleAppearance && !page.annots?.truncated && !page.structure?.altText;
  const decorativeOnly = kinds.size === 1 && kinds.has("decoration");
  const skip = !!(mayTransform && decorativeOnly && page?.text?.textLayer === "visible" &&
    page.text.visibleWordCount > PAGE_RASTER_ROUTING.stampTextMaxWords);
  const substantialPlacement = frame && boxes.some(([x, y, right, bottom]) =>
    Math.min(right - x, bottom - y) >= 36 &&
    (right - x) * (bottom - y) >= 0.02 * frame.widthPt * frame.heightPt);
  const substantialVisual = tableBoxes.length > 0 || kinds.has("diagram") || placements.some((item) => !item.imageMask);
  const bbox = mayTransform && substantialPlacement && substantialVisual ? unionOf(boxes, frame) : null;
  const onlyPhoto = kinds.has("photo") && [...kinds].every((kind) => kind === "photo" || kind === "decoration");
  const longEdge = scan || hasTables ? TABLE_OR_SCAN_LONG_EDGE : onlyPhoto && bbox ? PHOTO_LONG_EDGE : DETAIL_LONG_EDGE;
  return { kinds: [...kinds], region: bbox && frame ? { ...frame, bbox } : null, skip, longEdge };
}

export async function prepareCaptionImage(
  image: PageImage & { customerOriginal?: boolean },
  options: CaptionImageOptions = {},
): Promise<PreparedCaptionImage> {
  const { signal } = options;
  signal?.throwIfAborted();
  // Uploads, including their fitted JPEGs, remain in the existing model-bound upload path.
  if (image.customerOriginal) return { image, kinds: ["unknown"], cropped: false, resized: false, skip: false };
  const plan = planCaptionImage(options);
  const unchanged = { image, kinds: plan.kinds, cropped: false, resized: false, skip: plan.skip };
  if (plan.skip || !vmOnlyParsing()) return unchanged;

  const maxLongEdge = modelImageTarget(options.maxLongEdge).targetLongEdgePx;
  let output: string | undefined;
  try {
    // PDF raster plans can round a side by one pixel. Use the existing header read
    // for PNG crops so right and bottom edges map to actual pixels.
    const header = image.mimeType === "image/png" && (plan.region || !options.widthPx || !options.heightPx)
      ? await readPngFileFacts(image.path) : null;
    signal?.throwIfAborted();
    const width = header?.widthPx ?? options.widthPx;
    const height = header?.heightPx ?? options.heightPx;
    if (!width || !height || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width < 1 || height < 1 || width * height > 40_000_000) return unchanged;

    const crop = plan.region && mixedRasterPixelCrop(plan.region, { ...plan.region, rotate: 0 }, width, height);
    const plannedEdge = plan.region && !crop ? Math.max(plan.longEdge, DETAIL_LONG_EDGE) : plan.longEdge;
    const target = Math.min(plannedEdge, maxLongEdge);
    const resize = Math.max(crop?.width ?? width, crop?.height ?? height) > target;
    if (!crop && !resize) return unchanged;
    const codec = isolatedImage(image.path, { limitInputPixels: 40_000_000 });
    if (crop) codec.extract(crop);
    if (resize) codec.resize({ width: target, height: target, fit: "inside", withoutEnlargement: true });
    output = `${image.path}.caption-${randomUUID()}.png`;
    await codec.png().toFile(output);
    signal?.throwIfAborted();
    const path = output;
    return { kinds: plan.kinds, skip: false, cropped: !!crop, resized: resize, image: {
      path, mimeType: "image/png", dpi: resize ? null : image.dpi, release: () => rm(path, { force: true }),
    } };
  } catch (error) {
    if (output) await rm(output, { force: true }).catch(() => undefined);
    rethrowIfTeardown(error);
    signal?.throwIfAborted();
    console.warn("[caption-image] optional image preparation failed", formatLogError(error));
    return unchanged;
  }
}
