import { formatLogError } from "@docslurp/shared/error-details";
import type { PdfRasterCache } from "../pipeline/pdf-asset-cache.js";
import { SpendCheckUnavailableError } from "../db/spend-check.js";
import { RunPolicyError } from "../lib/document-failure.js";
import { UnfundedPagesError } from "../pipeline/page-basis.js";
import { OcrRefusedError } from "./mode.js";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";

/**
 * Keep the normal render when it fits. For a noisy PNG, batch only the misses into one smaller VM render.
 * Use a deterministic edge for the retry so cached-only replay can find the exact same rendition. Budget
 * three bytes per RGB pixel plus PNG overhead and rounding, then still check the actual encoded length.
 */
export async function renderReaderRasters(
  rasters: Pick<PdfRasterCache, "renderSelectedPages">,
  args: Parameters<PdfRasterCache["renderSelectedPages"]>[0] & { maxLongEdgePx: number },
  maxBytes: number,
) {
  const first = await rasters.renderSelectedPages(args);
  const edge = Math.max(256, Math.min(Math.floor(args.maxLongEdgePx * 0.8), Math.floor(Math.sqrt(maxBytes / 3.1))));
  if (edge >= args.maxLongEdgePx) return first;
  const wanted = new Set(args.pageNumbers);
  const misses = first.filter(page => !page.customerOriginal && page.mimeType === "image/png" &&
    page.sizeBytes > maxBytes && wanted.has(page.pageNumber));
  if (!misses.length) return first;
  try {
    const smaller = await rasters.renderSelectedPages({
      ...args, pageNumbers: misses.map(page => page.pageNumber), maxLongEdgePx: edge,
    });
    const fitted = new Map(smaller.filter(page => !page.customerOriginal && page.mimeType === "image/png" &&
      page.sizeBytes > 0 && page.sizeBytes <= maxBytes).map(page => [page.pageNumber, page]));
    const oversized = new Set(misses);
    return first.map(page => oversized.has(page) ? fitted.get(page.pageNumber) ?? page : page);
  } catch (error) {
    rethrowIfTeardown(error);
    if (args.signal?.aborted || error instanceof SpendCheckUnavailableError || error instanceof UnfundedPagesError
        || error instanceof RunPolicyError || error instanceof OcrRefusedError) throw error;
    console.warn(`[reader-raster] smaller render failed pages=${misses.length} edge=${edge} maxBytes=${maxBytes}`, formatLogError(error));
    return first;
  }
}
