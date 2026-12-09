/** Exact bounded rendering. The worker rechecks the DPI against the quality's policy. */
export type PageRenderQuality = "reader" | "export";
export type PageRenderDpi = 120 | 250;
export interface RenderDocumentPageInput {
  documentId: string;
  runId: string;
  pageNumber: number;
  quality?: PageRenderQuality;
  /** Server-approved policy snapshot; never an arbitrary renderer setting. */
  dpi?: PageRenderDpi;
}
export const PAGE_RENDER_WORKFLOW = "renderDocumentPage";
export const DEFAULT_PAGE_RENDER_TASK_QUEUE = "docslurp-page-render";
/** Reader pages render at 120 DPI; an explicit export is sharper. The same for every organization. */
export function pageRenderDpi(quality: PageRenderQuality): PageRenderDpi {
  return quality === "export" ? 250 : 120;
}
export function pageRenderCapabilities() {
  return { sharperImage: true, exportDpi: pageRenderDpi("export") };
}
export function pageRenderWorkflowId(input: RenderDocumentPageInput): string {
  return `page-render:v3:${input.runId}:${input.documentId}:${input.pageNumber}:${input.quality ?? "reader"}:${input.dpi ?? 120}dpi`;
}
export function pageRenderSlot(documentId: string, pageNumber: number, quality: PageRenderQuality = "reader", dpi: PageRenderDpi = 120): string {
  return `${documentId}:raster-v3-${quality}-${dpi}dpi-page-${pageNumber}`;
}

/**
 * The model's lossy page render (the vision reader's JPEG or PNG at the model target), recorded apart from the published
 * page image so it never replaces it. A reader-only fallback: never exported, never preferred over `page-N`.
 */
export function modelPageRenderSlot(documentId: string, pageNumber: number): string {
  return `${documentId}:vision-page-${pageNumber}`;
}

/**
 * One page's image slots in the order every reader picks them: preview listings, the SDK helper, a direct page-image read
 * and readiness checks. The published lossless page image first, then the reader render that also writes it, and the
 * model's render last, so a page whose only image is the model's still shows (behind the same page-image and PII gates).
 */
export function pageImageSlotsInPrecedence(documentId: string, pageNumber: number): string[] {
  return [`${documentId}:page-${pageNumber}`, pageRenderSlot(documentId, pageNumber, "reader", 120), modelPageRenderSlot(documentId, pageNumber)];
}

/** A page-image slot's place in `pageImageSlotsInPrecedence`: 0 the published image, 1 any other page image, 2 the model's render. */
export function pageImageSlotRank(slot: string): 0 | 1 | 2 {
  if (/(?:^|:)page-[1-9][0-9]{0,8}$/.test(slot)) return 0;
  return /(?:^|:)vision-page-[1-9][0-9]{0,8}$/.test(slot) ? 2 : 1;
}
