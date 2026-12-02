import { PAGE_RASTER_ROUTING, scanLikeImage, type BBox, type AdaptivePageRoutingEntry } from "@docslurp/shared";
import type { PdfPageSize } from "../pipeline/pdf-page-sizes.js";
import type { PageLayoutFacts } from "./page-layout-facts.js";

export const MIXED_RASTER_REGION_SIGNAL = "mixed-raster-region";
export const MAX_MIXED_RASTER_REGIONS = 4;

export function mixedRasterRegionsEnabled(env = process.env): boolean {
  return env.DOCSLURP_MIXED_RASTER_REGIONS === "on";
}

/** A single conservative candidate per page from the extractor's existing placement evidence. */
type RasterRegion = NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>;

export function discoverMixedRasterRegion(layout: PageLayoutFacts): RasterRegion | null {
  const { widthPt, heightPt } = layout;
  if (layout.rasterCropFrame !== true || !widthPt || !heightPt || (layout.words ?? 0) <= PAGE_RASTER_ROUTING.stampTextMaxWords ||
      layout.textLayer === "invisible" || layout.textLayer === "mixed") return null;

  let best: BBox | null = null;
  for (const image of layout.images ?? []) {
    if (!image.bbox || image.repeated || (image.cropWordsInside ?? image.wordsInside) !== 0 ||
        (image.coverage ?? 0) < 0.04 || (image.coverage ?? 1) >= 0.8) continue;
    const [x, y, right, bottom] = image.bbox;
    if (x < 0 || y < 0 || right > widthPt || bottom > heightPt || right <= x || bottom <= y) continue;
    const width = right - x;
    const height = bottom - y;
    const coverage = width * height / (widthPt * heightPt);
    if (coverage < 0.04 || coverage >= 0.8) continue;
    const scanLike = coverage >= 0.1 && scanLikeImage(image)
      && Math.min(image.widthPx, image.heightPx) >= PAGE_RASTER_ROUTING.mixedScanMinShortSidePx;
    // Short lossless strips can carry several rows without filling much of a page.
    const wideInset = image.encoding === "image" && width >= widthPt / 3 && width >= 2 * height
      && image.widthPx >= 350 && image.heightPx >= 110;
    if (!scanLike && !wideInset) continue;
    if (!best || width * height > best.width * best.height) best = { x, y, width, height };
  }
  return best ? { bbox: best, widthPt, heightPt } : null;
}

/** Map the displayed CropBox to the actual bounded raster, including renderer downscaling. */
export function mixedRasterPixelCrop(region: RasterRegion, pageSize: PdfPageSize, width: number, height: number) {
  const { bbox } = region;
  const { widthPt, heightPt, rotate } = pageSize;
  // The classifier accepts only unrotated frames. pdfinfo and placement facts round points independently.
  if (rotate !== 0 || ![widthPt, heightPt, region.widthPt, region.heightPt, bbox.x, bbox.y, bbox.width, bbox.height].every(Number.isFinite) ||
      Math.abs(region.widthPt - widthPt) > 0.1 || Math.abs(region.heightPt - heightPt) > 0.1) return null;
  const scaleX = width / widthPt;
  const scaleY = height / heightPt;
  if (!(width > 0 && height > 0 && scaleX > 0 && scaleY > 0) ||
      Math.abs(height - heightPt * scaleX) > 2 || Math.abs(width - widthPt * scaleY) > 2 ||
      bbox.x < 0 || bbox.y < 0 || bbox.x + bbox.width > widthPt || bbox.y + bbox.height > heightPt ||
      bbox.width <= 0 || bbox.height <= 0) return null;
  const left = Math.floor(bbox.x * scaleX);
  const top = Math.floor(bbox.y * scaleY);
  const right = Math.min(width, Math.ceil((bbox.x + bbox.width) * scaleX));
  const bottom = Math.min(height, Math.ceil((bbox.y + bbox.height) * scaleY));
  return { left, top, width: right - left, height: bottom - top };
}
