import { DOCUMENT_FAILURE_MARKERS, projectPolicyReadable } from "@docslurp/shared";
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
 * With `lock`, the project row is taken FOR SHARE (a policy change waits for the caller's transaction to commit), under
 * a short lock timeout: run that check last, right before commit, so the share lock is held for under a millisecond. A
 * timeout throws a retryable error (the transaction rolls back) instead of waiting into a deadlock.
 */
export async function assertRunPolicyCoversProject(client: Sql<Record<string, unknown>>, runId: string, lock = false): Promise<void> {
  if (lock) await client`select set_config('lock_timeout', ${RUN_POLICY_LOCK_TIMEOUT}, true)`;
  const [row] = await client<{ covers: boolean; project_pipeline: unknown }[]>`
    select p.id is not null and docslurp_pipeline_policy_covers(r.pipeline, p.pipeline) is true as covers,
      p.pipeline as project_pipeline
    from project_runs r
    left join lateral (
      select id, pipeline from projects where id = r.project_id and org_id = r.org_id ${lock ? client`for share` : client``}
    ) p on true
    where r.id = ${runId}
  `;
  if (!row?.covers || !projectPolicyReadable(row.project_pipeline)) throw new RunPolicyRefusedError(runId);
}

/** Below the default deadlock_timeout (1 s): a waiting policy check gives way before Postgres has to pick a victim. */
const RUN_POLICY_LOCK_TIMEOUT = "500ms";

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
