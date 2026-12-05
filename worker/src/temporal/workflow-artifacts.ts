/**
 * The artifacts map a workflow carries between activities is a cache: the run row (`project_runs.artifacts`) and the
 * document stage checkpoints are its source of truth, and every activity hydrates from them (pipeline/stage-execution.ts
 * fills only gaps from the workflow's copy). Per-document keys grow with documents times stages, so a run of a few
 * thousand files would push one activity input or result past Temporal's payload limit (2 MB), and Temporal terminates a
 * workflow whose command it cannot schedule: no failure path runs and the run stays `processing` with nothing executing.
 *
 * Past `maxBytes` the map keeps only its run-scoped keys; per-document keys are read from the database instead.
 *
 * Pure and deterministic: imported by workflow code.
 */

/** Well under Temporal's 2 MB payload limit, leaving room for the rest of the input and for the history. */
export const WORKFLOW_ARTIFACTS_MAX_BYTES = 256 * 1024;

/** A per-document key is `<document uuid>:<name>`; anything else is run-scoped. */
const DOCUMENT_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i;

export function isDocumentArtifactKey(key: string): boolean {
  return DOCUMENT_KEY.test(key);
}

/**
 * The artifacts to send in one activity input or result: all of them while they fit in `maxBytes`, else only the
 * run-scoped keys. Size is estimated from key and value lengths (UTF-16 code units, not JSON bytes): escaping or
 * multi-byte text can make the real payload a few times larger, which the bound's 8x margin under 2 MB absorbs.
 */
export function boundWorkflowArtifacts(
  artifacts: Record<string, string> | undefined,
  maxBytes: number = WORKFLOW_ARTIFACTS_MAX_BYTES,
): Record<string, string> {
  if (!artifacts) return {};
  // Cheap estimate first: most runs are far below the bound and never pay for a stringify.
  let estimate = 2;
  for (const key in artifacts) {
    estimate += key.length + (artifacts[key]?.length ?? 0) + 6;
    if (estimate > maxBytes) break;
  }
  if (estimate <= maxBytes) return artifacts;
  const bounded: Record<string, string> = {};
  for (const key in artifacts) {
    if (!isDocumentArtifactKey(key)) bounded[key] = artifacts[key]!;
  }
  return bounded;
}
