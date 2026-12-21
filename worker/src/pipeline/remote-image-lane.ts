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
 * Lane images running now, over every activity in this process, and how many may. The limit is taken from the free memory
 * when none runs (later the running ones are part of what is used) and holds until none does. Waiters start oldest first.
 */
const slots = { running: 0, limit: 0, waiting: [] as Array<() => void> };

function leave(): void {
  slots.running -= 1;
  while (slots.waiting.length && slots.running < slots.limit) slots.waiting.shift()!();
}

/** Wait for one of the process's lane slots; the returned function gives it back. Rejects when `signal` aborts. */
function enter(signal?: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const start = () => {
      signal?.removeEventListener("abort", abort);
      slots.running += 1;
      resolve(leave);
    };
    const abort = () => {
      slots.waiting.splice(slots.waiting.indexOf(start), 1);
      reject(signal!.reason);
    };
    if (slots.running < slots.limit) { start(); return; }
    slots.waiting.push(start);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Single uploaded images whose extraction only waits on remote compute (the OCR VM, then a page reader) run on slots of
 * their own (DOCSLURP_EXTRACT_IMAGE_CONCURRENCY), so an image waiting there never holds one of the few document slots
 * sized for host memory. The lanes of all activities in this process together take at most half of the memory the worker has left; the process-wide OCR bound
 * (DOCSLURP_OCR_MAX_CONCURRENT) and the provider's own admission still limit what it starts. Undefined (the default, and
 * wherever OCR runs on this host): every document uses the ordinary slots.
 */
export function remoteImageLane(
  state: WorkflowState,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  freeBytes: number = detectMemoryLimitBytes() - process.memoryUsage().rss,
): DocumentLane | undefined {
  const wanted = remoteImageConcurrency(env);
  if (wanted === null || resolveOcrMode(env) !== "vm") return undefined;
  const fits = Math.floor(freeBytes / 2 / IMAGE_MEMORY_BYTES);
  const concurrency = Math.min(wanted, fits);
  // Never narrower than the ordinary slots: short of memory, today's sizing decides.
  if (concurrency <= state.docConcurrency) return undefined;
  if (!slots.running) slots.limit = fits;
  const member = (document: Document) =>
    document.pageCount === 1 && typeof document.sourceBytes === "number" && document.sourceBytes > 0 &&
    document.sourceBytes <= MAX_SOURCE_BYTES &&
    state.artifactLedger.readDocument(document.id, "normalizedFormat") === "image";
  return { concurrency, member, enter: () => enter(signal) };
}
