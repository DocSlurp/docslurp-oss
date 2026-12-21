import type { Document } from "../models.js";
import { resolveOcrMode } from "../ocr/mode.js";
import { detectMemoryLimitBytes } from "./adaptive-tuning.js";
import type { DocumentLane } from "./checkpoints.js";
import type { WorkflowState } from "./pipeline.js";
import { remoteImageConcurrency } from "./remote-image-concurrency.js";

/** Worker memory one waiting image may need: its rendered page, buffered to be sent, and its results. */
const IMAGE_MEMORY_BYTES = 96 * 1024 * 1024;
/** Larger uploads, and images whose size is unknown, keep the ordinary document slots. */
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

/**
 * Single uploaded images whose extraction only waits on remote compute (the OCR VM, then a page reader) run on slots of
 * their own (DOCSLURP_EXTRACT_IMAGE_CONCURRENCY), so an image waiting there never holds one of the few document slots
 * sized for host memory. The lane takes at most half of the memory the worker has left; the process-wide OCR bound
 * (DOCSLURP_OCR_MAX_CONCURRENT) and the provider's own admission still limit what it starts. Undefined (the default, and
 * wherever OCR runs on this host): every document uses the ordinary slots.
 */
export function remoteImageLane(
  state: WorkflowState,
  env: NodeJS.ProcessEnv = process.env,
  freeBytes: number = detectMemoryLimitBytes() - process.memoryUsage().rss,
): DocumentLane | undefined {
  const wanted = remoteImageConcurrency(env);
  if (wanted === null || resolveOcrMode(env) !== "vm") return undefined;
  const concurrency = Math.min(wanted, Math.floor(freeBytes / 2 / IMAGE_MEMORY_BYTES));
  // Never narrower than the ordinary slots: short of memory, today's sizing decides.
  if (concurrency <= state.docConcurrency) return undefined;
  const member = (document: Document) =>
    document.pageCount === 1 && typeof document.sourceBytes === "number" && document.sourceBytes > 0 &&
    document.sourceBytes <= MAX_SOURCE_BYTES &&
    state.artifactLedger.readDocument(document.id, "normalizedFormat") === "image";
  return { concurrency, member };
}
