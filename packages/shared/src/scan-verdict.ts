/**
 * Concurrent quarantine (workflow input `quarantineConcurrent`, capability `workflow.quarantine-concurrent`).
 *
 * Such a run inspects each upload first (sniff, verified file facts, archive checks) and runs the malware scan beside
 * extraction, so a document's extraction outputs (page text, page images, figures, Markdown and HTML artifacts, previews)
 * can exist before its scan has passed. `documents.scan_verdict` records where the scan is:
 *
 * - `null`: today's ordering (the scan passed before any extraction), every row written before the column existed and
 *   every run without the flag. Servable.
 * - `"pending"`: inspection accepted the file; the scan has not recorded a clean verdict. Not servable.
 * - `"clean"`: the scan passed. Servable.
 * - `"refused"`: the scan refused the file, errored, or never answered. Not servable; its outputs are purged.
 *
 * Every reader that serves a document's extraction outputs asks {@link scanVerdictServable} (or puts
 * {@link scanVerdictServableSql} in the same query that reads the outputs). Fail closed: a value the reader did not
 * select (`undefined`) or does not know is not servable.
 */
export const SCAN_VERDICTS = ["pending", "clean", "refused"] as const;
export type ScanVerdict = (typeof SCAN_VERDICTS)[number];

export function isScanVerdict(value: unknown): value is ScanVerdict {
  return typeof value === "string" && (SCAN_VERDICTS as readonly string[]).includes(value);
}

/** Whether a document whose `scan_verdict` column holds `value` may have its extraction outputs served. */
export function scanVerdictServable(value: unknown): boolean {
  return value === null || value === "clean";
}

/**
 * The SQL predicate for {@link scanVerdictServable} on a documents row (`alias.scan_verdict`), for readers that filter
 * in the query that reads the outputs. The alias must be a plain identifier.
 */
export function scanVerdictServableSql(alias = "documents"): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`invalid table alias: ${alias}`);
  return `(${alias}.scan_verdict is null or ${alias}.scan_verdict = 'clean')`;
}

/** Internal stage that runs the malware scan of a concurrent-quarantine run (reported publicly as `quarantine`). */
export const QUARANTINE_SCAN_STAGE = "quarantine:scan";
/**
 * Internal stage the workflow runs after awaiting the scan, before the first publishing stage: a document whose verdict
 * is not clean is refused there and its extraction outputs are purged (reported publicly as `quarantine`).
 */
export const QUARANTINE_RELEASE_STAGE = "quarantine:release";
