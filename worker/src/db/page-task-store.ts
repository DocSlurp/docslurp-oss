import { assertExecutionOwnership, assertPlanningOwnership, type ExecutionOwner, StaleExecutionError } from "./execution-ownership.js";
import { noteRunPageStage } from "../pipeline/run-milestones.js";
import { randomUUID } from "node:crypto";
import type { Sql, JSONValue } from "postgres";
import type { WorkflowState } from "../pipeline/pipeline.js";
import type { VisionPageTask } from "../temporal/shared.js";
import { consumeRunCreditLease, type LeaseObservation, type RunCreditLeases } from "./credit-lease.js";
import { enforceRunSpend, spendCounterSql } from "./spend-check.js";
import { compareKeys } from "./lock-order.js";
import { retryTransaction } from "./transaction-retry.js";
import { persistRunUsageEvents, debitRunUsageCredits } from "./usage-event-store.js";
import { ladderSkipsOcr, pageReadingQuality, runLegacyQualitySql, type PipelineLadder, type QualityMode } from "@docslurp/shared";

/** page_work_tasks' key order (run, document, page): a replayed planner and the original lock shared rows in one order. */
function inKeyOrder<T extends { runId: string; documentId: string; pageNumber: number }>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => compareKeys(a.runId, b.runId) || compareKeys(a.documentId, b.documentId) || a.pageNumber - b.pageNumber);
}

export class PageTaskStore {
  constructor(
    private readonly sql: Sql<Record<string, unknown>>,
    private readonly creditLeases?: RunCreditLeases,
  ) {}

  async enqueue(tasks: VisionPageTask[], owner?: ExecutionOwner) {
    if (owner) return this.sql.begin(async tx => {
      await assertPlanningOwnership(tx, owner);
      if (tasks.some(task => task.runId !== owner.runId)) throw new StaleExecutionError();
      await new PageTaskStore(tx as unknown as Sql<Record<string, unknown>>).enqueue(tasks);
    });
    if (!tasks.length) return;
    await this.sql`insert into page_work_tasks ${this.sql(inKeyOrder(tasks).map(task => ({
      run_id: task.runId, document_id: task.documentId, page_number: task.pageNumber,
    })), "run_id", "document_id", "page_number")} on conflict do nothing`;
  }

  /** Stores full tasks so child workflows can load bounded batches by offset. */
  async enqueueWithPayload(tasks: VisionPageTask[], progress?: (completed: number) => void, owner?: ExecutionOwner): Promise<number> {
    if (tasks.length) {
      const batchSize = progress ? 100 : 1_000;
      for (let index = 0; index < tasks.length; index += batchSize) {
        progress?.(index);
        const slice = inKeyOrder(tasks.slice(index, index + batchSize));
        if (owner) {
          await this.sql.begin(async tx => {
            await assertPlanningOwnership(tx, owner);
            if (slice.some(task => task.runId !== owner.runId)) throw new StaleExecutionError();
            await new PageTaskStore(tx as unknown as Sql<Record<string, unknown>>).enqueueWithPayload(slice);
          });
          continue;
        }
        await this.sql`insert into page_work_tasks ${this.sql(slice.map(task => ({
          run_id: task.runId, document_id: task.documentId, page_number: task.pageNumber,
          payload: this.sql.json(stripTaskFlags(task) as unknown as JSONValue),
        })), "run_id", "document_id", "page_number", "payload")}
          on conflict (run_id, document_id, page_number) do update set payload = excluded.payload
          where page_work_tasks.payload is null or
          (excluded.payload ? 'spendAdmissionGeneration'
            and page_work_tasks.payload->'spendAdmissionGeneration'
              is distinct from excluded.payload->'spendAdmissionGeneration')`;
      }
    }
    progress?.(tasks.length);
    const runId = tasks[0]?.runId;
    return runId ? this.countWithPayload(runId, tasks[0]?.spendAdmissionGeneration) : 0;
  }

  async countWithPayload(runId: string, generation?: string | null): Promise<number> {
    const [row] = await this.sql<{ total: number }[]>`
      select count(*)::int as total from page_work_tasks where run_id = ${runId} and payload is not null
        ${generation === undefined ? this.sql`` : this.sql`and payload->'spendAdmissionGeneration' = ${this.sql.json(generation)}::jsonb`}`;
    return Number(row?.total ?? 0);
  }

  /** Stable order (document, page) so offsets name the same batch on every replay and retry. */
  async loadBatch(runId: string, offset: number, limit: number, generation?: string | null): Promise<VisionPageTask[]> {
    const rows = await this.sql<{ payload: VisionPageTask }[]>`
      select payload from page_work_tasks where run_id = ${runId} and payload is not null
        ${generation === undefined ? this.sql`` : this.sql`and payload->'spendAdmissionGeneration' = ${this.sql.json(generation)}::jsonb`}
      order by document_id, page_number offset ${Math.max(0, offset)} limit ${Math.max(1, limit)}`;
    return rows.map(row => row.payload);
  }

  async completed(runId: string) {
    const rows = await this.sql`select document_id, page_number, result from page_work_tasks where run_id=${runId} and status='completed'`;
    return new Map<string, unknown>(rows.map(row => [`${row.document_id}:${row.page_number}`, row.result]));
  }

  private executionPredicate(task: VisionPageTask) {
    if (task.spendAdmissionGeneration === undefined) return this.sql``;
    return this.sql`and exists (select 1 from project_runs r where r.id = page_work_tasks.run_id
      and r.execution_generation is not distinct from ${task.spendAdmissionGeneration})`;
  }

  async release(task: VisionPageTask, lease: string): Promise<void> {
    await this.sql`update page_work_tasks set status='queued', lease_id=null, lease_expires_at=null
      where run_id=${task.runId} and document_id=${task.documentId} and page_number=${task.pageNumber}
        and lease_id=${lease} and status='processing'`;
  }

  async claim(task: VisionPageTask, workerId: string) {
    const lease = randomUUID();
    const rows = await this.sql`update page_work_tasks set status='processing', lease_id=${lease},
      lease_expires_at=now()+interval '3 minutes', worker_id=${workerId}, attempts=attempts+1, started_at=coalesce(started_at,now())
      where run_id=${task.runId} and document_id=${task.documentId} and page_number=${task.pageNumber}
        and status!='completed' and (lease_expires_at is null or lease_expires_at < now()) ${this.executionPredicate(task)} returning lease_id`;
    if (rows.length) return lease;
    const completed = await this.completed(task.runId);
    if (completed.has(`${task.documentId}:${task.pageNumber}`)) return null;
    return "busy";
  }

  async renew(task: VisionPageTask, lease: string) {
    const rows = await this.sql`update page_work_tasks set lease_expires_at=now()+interval '3 minutes'
      where run_id=${task.runId} and document_id=${task.documentId} and page_number=${task.pageNumber}
        and lease_id=${lease} and status='processing' ${this.executionPredicate(task)} returning lease_id`;
    if (!rows.length) throw new Error("Page task lease lost");
  }

  async finish(task: VisionPageTask, lease: string, state: WorkflowState, result: unknown, failed = false) {
    const usageBatch = state.usageLedger.checkpoint();
    const usageEvents = usageBatch.events;
    let spendCheckDue = false;
    // Credit leases (credit-lease.ts) replace the cadence counters when on.
    const leases = this.creditLeases ? await this.creditLeases.active() : false;
    let leaseConsumed = false;
    let leaseObservation: LeaseObservation | null = null;
    let spentCents = state.run.spentCents;
    await retryTransaction(`page-task run=${task.runId} page=${task.pageNumber}`, () => this.sql.begin(async tx => {
      spendCheckDue = false;
      leaseConsumed = false;
      leaseObservation = null;
      const client = tx as unknown as Sql<Record<string, unknown>>;
      if (task.spendAdmissionGeneration !== undefined) {
        await assertExecutionOwnership(tx, { runId: task.runId, orgId: state.run.orgId!, projectId: state.run.projectId!,
          executionGeneration: task.spendAdmissionGeneration ?? undefined });
      }
      const rows = await client`select lease_id, status from page_work_tasks
        where run_id=${task.runId} and document_id=${task.documentId} and page_number=${task.pageNumber} for update`;
      if (rows[0]?.lease_id !== lease || rows[0]?.status !== 'processing') throw new Error("Page task lease lost before checkpoint");
      // The usage_events trigger adds `cost` to spent_cents (0056).
      const cost = await persistRunUsageEvents({client, state, usageEvents});
      if (leases) {
        const [run] = await client<{ spent_cents: number | string }[]>`update project_runs set updated_at=now() where id=${task.runId}
          returning spent_cents`;
        spentCents = Number(run?.spent_cents ?? spentCents) || 0;
      } else {
        // Mid-run balance check cadence (spend-check.ts): every N pages or credits.
        const counter = spendCounterSql(client, task.runId, client`1`, cost);
        const [run] = await client<{ spend_check_due: boolean; spent_cents: number | string }[]>`update project_runs
          set ${counter.assignments}, updated_at=now()
          from ${counter.from} where project_runs.id = spend_prev.id
          returning ${counter.checkDue} as spend_check_due, project_runs.spent_cents`;
        spendCheckDue = run?.spend_check_due === true;
        spentCents = Number(run?.spent_cents ?? spentCents) || 0;
      }
      await client`update page_work_tasks set status=${failed ? 'queued' : 'completed'}, result=${client.json(result as JSONValue)},
        lease_id=null, lease_expires_at=null, completed_at=${failed ? null : new Date()}
        where run_id=${task.runId} and document_id=${task.documentId} and page_number=${task.pageNumber}`;
      if (!failed) await client`insert into page_stage_states(run_id,document_id,stage_name,page_number,status,completed_at)
        values(${task.runId},${task.documentId},'vision-extract',${task.pageNumber},'completed',now())
        on conflict(run_id,document_id,stage_name,page_number) do update set status='completed',completed_at=now()`;
      // Pending debit: no org row lock on the page-task path.
      await debitRunUsageCredits({client, state, costCents:cost});
      // Same transaction as the debit: available and the lease fall together.
      if (leases && cost > 0) {
        leaseConsumed = true;
        leaseObservation = await consumeRunCreditLease(client, { id: task.runId, orgId: state.run.orgId }, cost);
      }
    }));
    usageBatch.commit();
    state.run.spentCents = spentCents;
    if (!failed) await noteRunPageStage(state, "vision-extract");
    if (leaseConsumed) {
      await this.creditLeases!.afterConsume({
        id: task.runId, orgId: state.run.orgId, projectId: state.run.projectId ?? null, userId: state.run.userId,
      }, leaseObservation, "page-interval");
    }
    if (spendCheckDue) {
      await enforceRunSpend(this.sql, {
        id: task.runId, orgId: state.run.orgId, projectId: state.run.projectId ?? null, userId: state.run.userId,
      }, "page-interval");
    }
  }
}

function stripTaskFlags(task: VisionPageTask): VisionPageTask {
  const { slotGate: _slotGate, ...rest } = task;
  return rest;
}

/** At most this many queued tasks are counted: a capacity hint needs no exact count past it. */
export const RUN_BACKLOG_COUNT_LIMIT = 100_000;

/**
 * Queued (unclaimed) page tasks of one run, only when the run belongs to `orgId`; any other organization's run reads 0.
 * Served by page_work_tasks_pending_idx (run_id, status). Capped at RUN_BACKLOG_COUNT_LIMIT. `owned` says whether the
 * run belongs to `orgId`.
 */
export async function queuedRunPageTaskCount(sql: Sql<Record<string, unknown>>, scope: { orgId: string; runId: string }): Promise<{ owned: boolean; queued: number }> {
  for (const value of [scope.orgId, scope.runId]) {
    if (!value || value.length > 200) throw new Error("Invalid run backlog scope");
  }
  // A hint must never hold a pool connection on a slow database: the read gives up after 2 s.
  const [row] = await sql.begin(async (tx) => {
    await tx`set local statement_timeout = '2s'`;
    return await tx<{ owned: boolean; queued: number }[]>`
    select exists (select 1 from project_runs r where r.id = ${scope.runId} and r.org_id = ${scope.orgId}) as owned,
      (select count(*)::int from (
        select 1 from page_work_tasks t
        where t.run_id = ${scope.runId} and t.status = 'queued'
          and exists (select 1 from project_runs r where r.id = ${scope.runId} and r.org_id = ${scope.orgId})
        limit ${RUN_BACKLOG_COUNT_LIMIT}
      ) q) as queued`;
  });
  return { owned: row?.owned === true, queued: Number(row?.queued ?? 0) };
}

/**
 * One fleet-wide document-stage OCR read per database client per this window, however many runs and jobs ask. Longer
 * than the per-run window: the read grows with in-flight documents, and consumers accept a hint up to 45 s old.
 */
export const DOCUMENT_STAGE_OCR_BACKLOG_CACHE_MS = 15_000;
const documentStageOcrBacklogCache = new WeakMap<object, { at: number; value: Promise<number> }>();

/**
 * Pages that document-stage OCR may still read, fleet-wide: PDF and image documents of every active run whose pipeline
 * reads scans with OCR (Auto capped at the `ocr` rung: Fastest), not yet through `extract-markdown`. Scans are only
 * found inside extract-markdown, so a not-yet-extracted born-digital PDF counts too: an upper bound on that work, read
 * from intake page counts. Fleet-wide on purpose: OCR compute is shared across organizations and drained by the whole
 * fleet. The value is one integer for placement; no organization's documents, ids or names leave this function.
 *
 * Cost: two statements in one transaction, once per DOCUMENT_STAGE_OCR_BACKLOG_CACHE_MS per client. Active runs come
 * from the partial index project_runs_org_active_idx; only Fastest runs not past extract-markdown have their documents
 * read, by documents_run_id_idx, each checked for its extract-markdown checkpoint by index. Finished history is never
 * read. The cost follows the unextracted documents of Fastest runs, about 7 buffer hits each. On PostgreSQL 17 with 1M
 * finished documents: 0.1 ms for the runs; 20 ms for 3,300 documents (190 active runs, half past extraction, a third
 * Smartest) and 53 ms (69k hits) for 10,000 (run-backlog-explain.db.test.ts checks the plans).
 */
export async function documentStageOcrBacklogPages(sql: Sql<Record<string, unknown>>): Promise<number> {
  return await sql.begin(async (tx) => {
    await tx`set local statement_timeout = '2s'`;
    // Active runs still in or before extract-markdown, with their ladder settings (a few hundred small rows at most).
    // The quality word goes through pipeline-sql.ts (legacy words and parserPlaybook rows map to `fast` | `auto`).
    const runs = await tx<{ id: string; quality: unknown; ladder: unknown }[]>`
      select r.id, ${tx.unsafe(runLegacyQualitySql("r"))} as quality, r.pipeline -> 'ladder' as ladder
      from project_runs r
      where r.status in ('queued', 'processing')
        and not exists (
          select 1 from project_run_stage_states rs where rs.run_id = r.id and rs.stage_name = 'extract-markdown' and rs.status = 'completed'
        )`;
    // Fast (and Auto capped at `fast`) reads no scan; Smartest sends scans to the vision model (page tasks), not OCR.
    const ocrRuns = runs.filter((run) => {
      const pipeline = { quality: run.quality as QualityMode | null, ladder: run.ladder as Partial<PipelineLadder> | null };
      return pageReadingQuality(pipeline) === "auto" && !ladderSkipsOcr(pipeline);
    }).map((run) => run.id);
    if (!ocrRuns.length) return 0;
    const [row] = await tx<{ pages: string | number | null }[]>`
      select sum(greatest(d.page_count, coalesce(d.intake_page_count, 0), 1))::bigint as pages
      from documents d
      where d.run_id = any(${ocrRuns}::text[])
        and d.status not in ('completed', 'failed', 'cancelled')
        and (d.mime_type = 'application/pdf' or d.mime_type like 'image/%')
        and not exists (
          select 1 from document_run_stage_states s
          where s.run_id = d.run_id and s.document_id = d.id and s.stage_name = 'extract-markdown' and s.status in ('completed', 'failed')
        )`;
    return Math.min(Number(row?.pages ?? 0), Number.MAX_SAFE_INTEGER);
  });
}

/** documentStageOcrBacklogPages, shared per database client for DOCUMENT_STAGE_OCR_BACKLOG_CACHE_MS (concurrent callers share one read). */
export function cachedDocumentStageOcrBacklogPages(sql: Sql<Record<string, unknown>>, now: () => number = Date.now): Promise<number> {
  const at = now();
  const cached = documentStageOcrBacklogCache.get(sql);
  if (cached && at - cached.at >= 0 && at - cached.at < DOCUMENT_STAGE_OCR_BACKLOG_CACHE_MS) return cached.value;
  const value = documentStageOcrBacklogPages(sql);
  documentStageOcrBacklogCache.set(sql, { at, value });
  // A failed read is not kept: the next caller reads again.
  value.catch(() => { if (documentStageOcrBacklogCache.get(sql)?.value === value) documentStageOcrBacklogCache.delete(sql); });
  return value;
}

/**
 * The OCR backlog hint for one run (runBacklogHint): the run's queued page tasks plus the fleet's document-stage OCR
 * pages still to come (documentStageOcrBacklogPages). A run that does not belong to `orgId` reads 0. A failed read
 * rejects, so the hint is unknown and no cold host starts on it.
 */
export async function runBacklogPages(sql: Sql<Record<string, unknown>>, scope: { orgId: string; runId: string }, now: () => number = Date.now): Promise<number> {
  const [run, fleet] = await Promise.all([queuedRunPageTaskCount(sql, scope), cachedDocumentStageOcrBacklogPages(sql, now)]);
  if (!run.owned) return 0;
  return Math.min(run.queued + fleet, Number.MAX_SAFE_INTEGER);
}

/**
 * @deprecated The name the worker host binds (setExtractorRunBacklog): runBacklogPages, which also counts document-stage
 * OCR pages. Kept so the host picks the fix up with the core pin; bind runBacklogPages in new code.
 */
export const queuedRunPageTasks = runBacklogPages;
