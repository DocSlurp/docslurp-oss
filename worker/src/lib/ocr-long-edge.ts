import { PAGE_READ_LONG_EDGE_PX } from "@docslurp/shared";

/** Default long-edge cap (pixels): PP-OCRv6 small holds ~1.4-1.7 GB RSS per call at full A4 resolution. */
export const OCR_DEFAULT_MAX_LONG_EDGE = PAGE_READ_LONG_EDGE_PX;

/**
 * Long-edge cap for OCR input (`DOCSLURP_OCR_MAX_LONG_EDGE`, 640 to 4000). Also the read cap a page's billed area is
 * measured at (uploaded image frames and rendered PDF pages alike). A leaf module, so the raster cache can read it without
 * importing the OCR engine.
 */
export function ocrMaxLongEdge(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.DOCSLURP_OCR_MAX_LONG_EDGE?.trim());
  return Number.isInteger(parsed) && parsed >= 640 && parsed <= 4000 ? parsed : OCR_DEFAULT_MAX_LONG_EDGE;
}
