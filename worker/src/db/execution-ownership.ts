import type { TransactionSql } from "postgres";

export interface ExecutionOwner {
  runId: string;
  orgId: string;
  projectId: string;
  executionGeneration?: string;
}

export class StaleExecutionError extends Error {
  constructor(options?: ErrorOptions) {
    super("Run execution ownership does not match", options);
    this.name = "StaleExecutionError";
  }
}

/** SQLSTATE write_run_artifacts raises when the caller's execution generation is not the run's (nothing written). */
export const STALE_EXECUTION_SQLSTATE = "DS001";

/** The artifact writer's refusal as a StaleExecutionError; any other error unchanged. */
export function asStaleExecution(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code === STALE_EXECUTION_SQLSTATE ? new StaleExecutionError({ cause: error }) : error;
}

/**
 * The run ended (failed, completed or cancelled) or has a cancel requested or is dead-lettered: raised by
 * docslurp_assert_run_live (migration 0205) inside a stage or document write. The same thing as a stale execution: the
 * workflow that sent it no longer owns any write to the run.
 */
export function isRunNotLiveError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === "55000" && typeof e.message === "string" && e.message.includes("is no longer running; its execution is stale");
}

/** Rethrows a run-not-live refusal as a StaleExecutionError; any other error unchanged. */
export function staleIfRunNotLive(error: unknown): unknown {
  return isRunNotLiveError(error) ? new StaleExecutionError({ cause: error }) : error;
}

/** Lock before init/terminal writes, in the SAME transaction as those writes.
 * Never claims ownership: only the server's creation/restart intent may do that.
 * Null matches only null, preserving old histories without granting them owned runs.
 */
export async function assertExecutionOwnership(tx: TransactionSql, owner: ExecutionOwner): Promise<void> {
  const [row] = await tx<{ id: string }[]>`
    select id from project_runs
    where id = ${owner.runId} and org_id = ${owner.orgId} and project_id = ${owner.projectId}
      and execution_generation is not distinct from ${owner.executionGeneration ?? null}
    for update
  `;
  if (!row) throw new StaleExecutionError();
}


/** Planning may mutate only a live execution, including on same-owner retries. */
export async function assertPlanningOwnership(tx: TransactionSql, owner: ExecutionOwner): Promise<void> {
  await assertExecutionOwnership(tx, owner);
  const [row] = await tx`
    select id from project_runs where id = ${owner.runId}
      and status in ('queued', 'processing')
      and coalesce(control_state, '') not in ('cancelled', 'cancel_requested', 'paused', 'pause_requested', 'dead-letter')`;
  if (!row) throw new StaleExecutionError();
}
