/**
 * Workflow-safe plan of concurrent quarantine (PipelineWorkflowInput.quarantineConcurrent, Q3 of
 * performance/quarantine-latency-2026-11-11/results.md).
 *
 * Keep this file free of package imports: Temporal bundles it into the deterministic workflow sandbox.
 *
 * With the input recorded, the workflow:
 * 1. runs `quarantine` (inspection only: sniff, verified file facts, archive checks; encrypted PDFs still scan here);
 * 2. starts the `quarantine:scan` stage activity without awaiting it, right after the activity (or stage group) that ran
 *    `quarantine`, and runs the extraction stages meanwhile;
 * 3. before `awaitBefore` (the first publishing stage), awaits the scan (its failure is not rethrown: the release stage
 *    reads each document's recorded verdict and refuses anything not clean), then runs `quarantine:release`.
 * If no publishing stage is in the order, the scan and release run at the end of the stage loop (`awaitBefore` null).
 */
export const QUARANTINE_SCAN_STAGE = "quarantine:scan";
export const QUARANTINE_RELEASE_STAGE = "quarantine:release";
/** Patch id gating the concurrent path in workflow code (recorded input alone already keeps old histories unchanged). */
export const QUARANTINE_CONCURRENT_PATCH = "quarantine-concurrent-v1";

/**
 * Stages that make a document's outputs reachable beyond its extraction artifacts: search and vector indexes, embeddings,
 * summaries, structured results, the knowledge graph, page-image embeddings, and the PII outcome that decides serving.
 */
export const PUBLISHING_STAGES: readonly string[] = [
  "page-embed",
  "pii-detect",
  "document-summary",
  "structured-extract",
  "embed",
  "graph-enrich",
  "page-index",
  "proposition-index",
  "index",
  "summary-tree",
];

export interface ConcurrentQuarantinePlan {
  /** The scan starts once the stage at this index (`quarantine`) has completed. */
  startAfterIndex: number;
  /** The scan is awaited and released before this stage; null: at the end of the stage loop. */
  awaitBefore: string | null;
}

/** Null when the run does not take concurrent quarantine or has no `quarantine` stage (then nothing changes). */
export function planConcurrentQuarantine(
  stageOrder: readonly string[],
  input: { quarantineConcurrent?: boolean },
): ConcurrentQuarantinePlan | null {
  if (input.quarantineConcurrent !== true) return null;
  const startAfterIndex = stageOrder.indexOf("quarantine");
  if (startAfterIndex < 0) return null;
  const awaitBefore = stageOrder.slice(startAfterIndex + 1).find((stage) => PUBLISHING_STAGES.includes(stage)) ?? null;
  return { startAfterIndex, awaitBefore };
}
