import { DOCUMENT_FAILURE_MARKERS, piiPatternTypeSchema, projectPolicyReadable } from "@docslurp/shared";
import type { Sql } from "postgres";

/**
 * A run whose stored privacy or PII policy does not cover its project's current one, or whose project's policy cannot
 * be ranked. Final: the run fails and its documents are reprocessed in full under the project's policy.
 */
export class RunPolicyRefusedError extends Error {
  constructor(runId: string) {
    super(`run ${runId} was ${DOCUMENT_FAILURE_MARKERS.policyRefusedRun}. Reprocess its documents in full.`);
    this.name = "RunPolicyRefusedError";
  }
}

/**
 * The check at the point of effect, whatever path created, retried or resumed the run: the run's stored pipeline
 * against its project's as it is now, the same ranking as the run admission fence. A missing run or project, or a
 * project of another organization, fails closed.
 *
 * With `lock`, the project row is taken FOR SHARE under RUN_POLICY_LOCK_TIMEOUT, so the check waits for a settings save
 * in flight and reads its result. Take it only in a short transaction that holds no other lock (checkRunPolicyLocked):
 * upgrading to it inside a transaction that already locked the run or the project can deadlock with a project deletion.
 */
export async function assertRunPolicyCoversProject(client: Sql<Record<string, unknown>>, runId: string, lock = false): Promise<void> {
  if (lock) await client`select set_config('lock_timeout', ${RUN_POLICY_LOCK_TIMEOUT}, true)`;
  const [row] = await client<{ covers: boolean; project_pipeline: unknown; run_pipeline: unknown }[]>`
    select p.id is not null and docslurp_pipeline_policy_covers(r.pipeline, p.pipeline) is true as covers,
      p.pipeline as project_pipeline, r.pipeline as run_pipeline
    from project_runs r
    left join lateral (
      select id, pipeline from projects where id = r.project_id and org_id = r.org_id ${lock ? client`for share` : client``}
    ) p on true
    where r.id = ${runId}
  `;
  // The run's own policy must be one this build can run: a newer build's detector, action or privacy mode is never run
  // (or dropped) here, whatever the fence admitted. Retried for a build that reads it.
  if (row && row.run_pipeline !== null && !projectPolicyReadable(row.run_pipeline)) throw new RunPolicyUnrankableError(runId);
  if (row?.covers) return;
  // A project policy this build cannot rank (an action or privacy mode a newer build added, or a damaged row) is not
  // proof the run is weaker: retried, never ended, so an older worker during a rollout cannot cancel a valid run.
  if (row && row.project_pipeline !== null && !projectPolicyReadable(row.project_pipeline)) {
    throw new RunPolicyUnrankableError(runId);
  }
  throw new RunPolicyRefusedError(runId);
}

/**
 * The locked check in its own short transaction, before bulk work: it waits for a settings save in flight (FOR SHARE),
 * holds nothing else, and so never deadlocks or rolls back copied work. A lock timeout (a save holding the project row
 * past RUN_POLICY_LOCK_TIMEOUT) is retried a few times, then thrown as a retryable error.
 */
export async function checkRunPolicyLocked(
  sql: Sql<Record<string, unknown>>,
  runId: string,
  delaysMs: readonly number[] = [0, 1000, 2000],
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  let last: unknown;
  for (const delay of delaysMs) {
    if (delay > 0) await sleep(delay);
    try {
      await sql.begin(async (tx) => { await assertRunPolicyCoversProject(tx as never, runId, true); });
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== "55P03") throw error;
      last = error;
      console.warn(`[run-policy] metric=run_policy_lock_wait run=${runId}: the project row stayed locked past ${RUN_POLICY_LOCK_TIMEOUT}; retrying`);
    }
  }
  throw last;
}

/** The project's policy cannot be ranked by this build: a retryable refusal (see assertRunPolicyCoversProject). */
export class RunPolicyUnrankableError extends Error {
  constructor(runId: string) {
    super(`run ${runId}: its ${DOCUMENT_FAILURE_MARKERS.policyUnrankable}. Save the project's settings again, then reprocess.`);
    this.name = "RunPolicyUnrankableError";
    // Visible each time: rollout skew clears within a drain, a damaged project row does not.
    console.warn(`[run-policy] metric=run_policy_unrankable run=${runId}`);
  }
}

/**
 * The Temporal failure type for RunPolicyUnrankableError. The activity does not retry it; the workflow waits and calls
 * again for about a worker drain (a newer build reads the policy), then fails the run.
 */
export const RUN_POLICY_UNRANKABLE_FAILURE = "RunPolicyUnrankable";

/**
 * The Temporal failure type for a locked policy check that kept timing out behind a project write (checkRunPolicyLocked
 * retried it already). Like RUN_POLICY_UNRANKABLE_FAILURE, the workflow waits and calls again, boundedly.
 */
export const RUN_POLICY_LOCK_WAIT_FAILURE = "RunPolicyLockWait";

/**
 * Observation only, at run completion: whether the run's policy still covers its project's. A run already processing
 * finishes under the policy it was admitted with (a tightened project applies to new runs and reprocesses), so this
 * never refuses; it logs `metric=run_policy_tightened_mid_run` so the case is visible. Unlocked, one indexed read.
 */
export async function noteRunPolicyTightenedMidRun(client: Sql<Record<string, unknown>>, runId: string): Promise<boolean> {
  const [row] = await client<{ covers: boolean; org_id: string | null; project_id: string | null }[]>`
    select r.org_id, r.project_id, coalesce(docslurp_pipeline_policy_covers(r.pipeline, p.pipeline), false) as covers
    from project_runs r left join projects p on p.id = r.project_id and p.org_id = r.org_id
    where r.id = ${runId}
  `;
  if (!row || row.covers) return false;
  console.warn(`[run-policy] metric=run_policy_tightened_mid_run run=${runId} org=${row.org_id} project=${row.project_id}`);
  return true;
}

/** Bounds the wait behind a settings save; the locked check runs alone in a short transaction (checkRunPolicyLocked). */
const RUN_POLICY_LOCK_TIMEOUT = "5s";

/**
 * Lock order for a transaction that writes a run's rows: its project before the run, as a project deletion takes them.
 * KEY SHARE conflicts only with a deletion or key change of the project, not with run inserts or settings saves.
 */
export async function lockRunProjectKeyShare(client: Sql<Record<string, unknown>>, runId: string): Promise<void> {
  await client`
    select 1 from project_runs r join projects p on p.id = r.project_id and p.org_id = r.org_id
    where r.id = ${runId} for key share of p
  `;
}

/**
 * Loading a run normalizes its stored pipeline, which drops detector names this build does not know. For an enabled
 * policy they are put back, so the PII scan refuses to run without them (pii-detect resolvePolicy) instead of scanning
 * only the detectors it knows and indexing the rest.
 */
export function keepUnknownPiiDetectors<T extends { piiPolicy: { enabled: boolean; patterns: readonly string[] } }>(stored: unknown, pipeline: T): T {
  const raw = stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as { piiPolicy?: unknown }).piiPolicy : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return pipeline;
  const policy = raw as { enabled?: unknown; patterns?: unknown };
  if (policy.enabled === false || !Array.isArray(policy.patterns)) return pipeline;
  const unknown = policy.patterns.filter((pattern): pattern is string => typeof pattern === "string" && !piiPatternTypeSchema.safeParse(pattern).success);
  if (unknown.length === 0) return pipeline;
  return { ...pipeline, piiPolicy: { ...pipeline.piiPolicy, patterns: [...new Set([...pipeline.piiPolicy.patterns, ...unknown])] } };
}
