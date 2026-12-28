/*
 * Doppler's removed running headers and footers a sandboxed PDF run returned (`SandboxedPdfResult.furniture`,
 * doppler-furniture/1 JSON lines), accepted per job beside the run's other outputs (extractors/plugins.ts
 * acceptSandboxedPdfResult).
 *
 * Rules:
 * - Untrusted guest output, document text included. Parsed once, by the strict bounded reader (lib/doppler-furniture.ts),
 *   bounded by the page count the host measured; a refused stream is dropped (unknown), never repaired, and never refuses
 *   the run.
 * - Hint context for structured extraction only: never billing, routing or Markdown.
 * - DOCSLURP_DOPPLER_FURNITURE=off drops them unread (and the host does not ask for them).
 */
import { formatLogError } from "@docslurp/shared/error-details";
import { dopplerFurnitureJsonl, dopplerFurnitureRequested, parseDopplerFurniture, type DopplerFurnitureDocument } from "../lib/doppler-furniture.js";

/** The job object of a run (extractors/plugins.ts SandboxedPdfJob); only its identity is used here. */
type Job = object;

const accepted = new WeakMap<Job, DopplerFurnitureDocument>();

/**
 * Parse a run's raw `furniture` for `job` (replacing anything an earlier result left), bounded by `pages`, the host's own
 * page count. Never throws on provider input.
 */
export function acceptSandboxedPdfFurniture(job: Job, raw: unknown, pages: number, env: NodeJS.ProcessEnv = process.env): void {
  accepted.delete(job);
  // Only what the job asked for: a provider that sends furniture unasked is ignored.
  if (raw === undefined || !dopplerFurnitureRequested(env) || (job as { furniture?: unknown }).furniture !== true) return;
  if (!Number.isSafeInteger(pages) || pages < 1) {
    console.warn("[vm-pdf] furniture dropped: no host page count");
    return;
  }
  let parsed: ReturnType<typeof parseDopplerFurniture>;
  try {
    parsed = parseDopplerFurniture(raw, { pageCount: pages });
  } catch (caughtError) {
    console.warn("[vm-pdf] furniture refused reason=unreadable; continuing without it", formatLogError(caughtError));
    return;
  }
  if (!parsed.ok) {
    console.warn(`[vm-pdf] furniture refused reason=${parsed.reason}; continuing without it`);
    return;
  }
  const furniture = parsed.furniture;
  if (furniture.marginsTruncated || furniture.linesDropped > 0 || !furniture.complete) {
    console.warn(`[vm-pdf] furniture partial lines=${furniture.lines.length} dropped=${furniture.linesDropped} complete=${furniture.complete} marginsTruncated=${!!furniture.marginsTruncated}`);
  }
  accepted.set(job, furniture);
}

/** Forget what an earlier result of `job` left. */
export function clearSandboxedPdfFurniture(job: Job): void {
  accepted.delete(job);
}

/** The validated furniture of a finished job, or undefined when it returned none usable (or it is off). */
export function sandboxedPdfFurniture(job: Job): DopplerFurnitureDocument | undefined {
  return accepted.get(job);
}

/** The job's validated furniture as canonical lines, to be accepted again when a stored batch result is served. */
export function furnitureForResend(job: Job): string | undefined {
  const furniture = accepted.get(job);
  return furniture ? dopplerFurnitureJsonl(furniture) : undefined;
}
