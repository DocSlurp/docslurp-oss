import { ladderSkipsOcr } from "@docslurp/shared";
import type { WorkflowState } from "../pipeline/pipeline.js";

/** Only the built-in image description prompt is additive. Structured output,
 * transcription and custom prompts retain their own replacement semantics. */
export function captionVariant(state: WorkflowState) {
  const { vision, outputSchema } = state.run.pipeline;
  if (vision?.prompt !== "image-label" || outputSchema) return undefined;
  // The producer pins new runs. Unversioned histories and tasks retain the original behavior.
  return vision.captionVariant ?? "legacy";
}

export function additiveCaption(state: WorkflowState) {
  const variant = captionVariant(state);
  return variant && variant !== "legacy" ? variant : undefined;
}
// Only Smartest additive PDF captions may share a read with a detected visual table.
// Transcription of scans and replacement of native tables have separate policies.
export function captionTableReads(state: WorkflowState, mimeType: string): boolean {
  return mimeType === "application/pdf" && state.run.pipeline.visionFallback === true &&
    ladderSkipsOcr(state.run.pipeline) && Boolean(additiveCaption(state));
}

export function isCaptionTableRegion(region?: { kind?: string; source?: string }): boolean {
  return region?.kind === "table" && (region.source === "raster" || region.source === "outlined" || region.source === "grid");
}

/**
 * Share of the organization's rolling 24-hour uncharged vision attempt budget (`VISION_ORG_UNCHARGED_LIMIT_CENTS`)
 * that optional additive caption table crops may consume. Leaves 25% reserved headroom for explicitly requested
 * captions and required page reads (refused with non-sticky `org-share-limit`).
 */
export const CAPTION_TABLE_REGION_ORG_SHARE = 0.75;

export const CAPTION_SOURCE_SCAN_PAGES = "caption-source-scan-pages";

/** OCR can make a scan look like a text-only page. Keep its original routing
 * evidence, bounded to real pages and subject to the usual ladder and gates. */
export function captionSourcePages(encoded: string | null | undefined, pageCount: number): number[] {
  if (!encoded || encoded.length > 16 * pageCount + 2) return [];
  try {
    const pages: unknown = JSON.parse(encoded);
    return Array.isArray(pages) && pages.length <= pageCount
      ? pages.filter((n): n is number => Number.isSafeInteger(n) && n >= 1 && n <= pageCount)
      : [];
  } catch {
    return [];
  }
}
