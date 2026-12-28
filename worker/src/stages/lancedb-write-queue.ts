import { formatLogError } from "@docslurp/shared/error-details";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import type postgres from "postgres";

import type { VectorBackendRecord } from "./embedding-runtime.js";
import {
  lanceMaintenanceKey,
  runLanceDbMaintenance,
  type LanceDbCadencePolicy,
  type LanceDbMaintenanceMode,
  type LanceDbMaintenanceOptions,
  type LanceDbMaintenanceResult,
} from "./lancedb-maintenance.js";
import { lanceMaintenancePool, type KeyedTaskPool } from "./lancedb-maintenance-pool.js";
import { writeLanceDbRecords, writeLanceDbTextRecords, type LanceTextRecord } from "./lancedb-writer.js";

/**
 * Group-commit writer for the per-org LanceDB tables.
 *
 * Every document of an org (per embedding model) lands in one Lance table, and Lance
 * commits are optimistic: N slots committing to one table at once retry against each
 * other until Lance gives up ("Too many concurrent writers"). This queue turns N commits
 * into one:
 *
 *  1. A document enqueues one outbox row (Postgres) that points at its embedding artifact.
 *  2. It then polls its row. Whoever finds the table's write lease free takes it and
 *     becomes the drainer: it loads every pending document of that table, writes them in
 *     one merge-insert commit, marks them written, and repeats until the queue is empty
 *     or it has led long enough. Everyone else just waits for their row to flip.
 *  3. After draining, the drainer hands a maintenance check to the process maintenance pool
 *     and returns: the document is searchable as soon as its rows are committed (unindexed
 *     rows are flat-scanned), so it does not wait for optimize(). The check claims the table's
 *     maintenance lease (one optimize fleet-wide) when the cadence policy says it is due. The
 *     counters and lease live in Postgres, so a check lost to a crash or shutdown is redone by
 *     the next drainer or the maintenance leader's sweep (sweepDueMaintenance).
 *
 * The lease is fleet-wide (a Postgres row, so it works through a transaction pooler) and
 * only a performance device: writes upsert by chunk id, so a stale drainer racing a new
 * one, or a replayed batch, converges on the same rows. A document's index stage
 * completes only after its rows are committed, so a finished run is searchable.
 */

type Sql = postgres.Sql<Record<string, unknown>>;

export type VectorWriteJob = {
  uri: string;
  table: string;
  orgId: string | null;
  documentId: string;
  runId: string | null;
  /** Object-storage key of the document's embedding artifact. */
  artifactKey: string;
  metadata?: Record<string, unknown>;
  recordCount: number;
  /**
   * Set for a text job: the document's chunk rows are written without vectors (keyword search ahead of embedding)
   * into a table of this many dimensions. It shares the document's outbox row with the vector job that follows, so
   * the later enqueue replaces a text job nobody drained yet. `artifactKey` is unused.
   */
  textDimensions?: number;
};

/** Outbox metadata key marking a text job; its value is the table's vector dimensions. */
const TEXT_JOB_DIMENSIONS = "lexicalTextDimensions";

/** The vector dimensions of a text job's table, or null for a vector job. */
export function textJobDimensions(metadata: Record<string, unknown> | null | undefined): number | null {
  const value = metadata?.[TEXT_JOB_DIMENSIONS];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export type VectorOutboxRow = {
  id: number;
  generation: number;
  documentId: string;
  runId: string | null;
  orgId: string | null;
  artifactKey: string;
  metadata: Record<string, unknown>;
  recordCount: number;
};

export type LanceDbWriteQueueSettings = {
  maxBatchDocuments: number;
  maxBatchRecords: number;
  /** Write lease TTL; renewed every TTL/3 while draining. A dead drainer is replaced after this. */
  leaseTtlMs: number;
  /** A drainer hands the lease back after this long, so one slot does not drain forever. */
  maxLeadMs: number;
  pollMinMs: number;
  pollMaxMs: number;
  waitTimeoutMs: number;
  /** A document whose load or write failed this many times is marked failed. */
  maxAttempts: number;
  loadConcurrency: number;
};

export type LanceDbQueueMaintenancePolicy = LanceDbMaintenanceOptions & Partial<LanceDbCadencePolicy> & {
  enabled: boolean;
  optimizeEveryRows: number;
  optimizeIntervalMs: number;
  /** background (default): schedule into the maintenance pool; inline: await it. */
  mode?: LanceDbMaintenanceMode;
  /** Maintenance lease TTL (renewed while running). */
  leaseTtlMs?: number;
};

export type LanceDbWriteQueueDeps = {
  sql: Sql;
  /** Build a document's Lance rows from its outbox row (normally: read the embedding artifact). */
  loadRecords: (row: VectorOutboxRow) => Promise<VectorBackendRecord[]>;
  /** Build a text job's rows (textJobDimensions(row.metadata) is set): the document's chunks, without vectors. */
  loadTextRecords?: (row: VectorOutboxRow) => Promise<LanceTextRecord[]>;
  write?: (uri: string, table: string, records: VectorBackendRecord[]) => Promise<void>;
  writeText?: (uri: string, table: string, records: LanceTextRecord[], dimensions: number) => Promise<void>;
  maintain?: (uri: string, table: string, options: LanceDbMaintenanceOptions) => Promise<LanceDbMaintenanceResult>;
  maintenance: LanceDbQueueMaintenancePolicy;
  settings?: Partial<LanceDbWriteQueueSettings>;
  /** Identifies this process in lease rows (diagnostics only; leases use a fresh token per drain). */
  workerId?: string;
  /** Where background maintenance runs (default: the process maintenance pool). */
  pool?: KeyedTaskPool;
};

export type VectorWriteOutcome = {
  /** Wall time from enqueue until the document's rows were committed. */
  waitedMs: number;
  /** The wait ended because a later enqueue replaced this job (or its row is gone): these rows may not be written. */
  superseded: boolean;
  /** Drain leaderships this call took, the batches it committed and the documents in them. */
  drains: number;
  batches: number;
  batchedDocuments: number;
  /** Inline mode: the maintenance this call ran afterwards, if any. */
  maintenance: LanceDbMaintenanceResult | null;
  /** Background mode: whether this call handed a maintenance check to the pool. */
  maintenanceScheduled: boolean;
};

export const DEFAULT_QUEUE_SETTINGS: LanceDbWriteQueueSettings = {
  maxBatchDocuments: 256,
  maxBatchRecords: 20_000,
  leaseTtlMs: 30_000,
  maxLeadMs: 20_000,
  pollMinMs: 150,
  pollMaxMs: 1_500,
  waitTimeoutMs: 600_000,
  maxAttempts: 5,
  loadConcurrency: 16,
};

export class VectorIndexWriteFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VectorIndexWriteFailed";
  }
}

export function lanceTableKey(uri: string, table: string): string {
  return `${uri}#${table}`;
}

/** Slack past the retention window, so the pass's cutoff is safely after the delete's version. */
const HISTORY_PRUNE_MARGIN_MS = 60_000;

/** How long after a delete (or a compacting pass) history can first be pruned. */
export function historyPruneDelayMs(versionRetentionMs: number | undefined): number {
  return Math.max(0, versionRetentionMs ?? 0) + HISTORY_PRUNE_MARGIN_MS;
}

/**
 * Records that rows were deleted from a table, so the maintenance sweep prunes them out of the
 * table's history once the retention window has passed, even if nobody writes to it again.
 *
 * Call it after the Lance delete and outside the transaction that drove it: the due time is the
 * statement's clock, and the write queue updates this same row on every lease renewal, so a
 * long transaction must not hold its lock. A table the write queue never registered (direct
 * write mode, page vectors written directly) is registered here.
 */
export async function markLanceDbHistoryPruneDue(
  sql: postgres.Sql<Record<string, unknown>>,
  uri: string,
  table: string,
  versionRetentionMs: number | undefined,
): Promise<void> {
  const delayMs = historyPruneDelayMs(versionRetentionMs);
  await sql`
    insert into vector_index_tables (table_key, lance_uri, lance_table, history_prune_due_at)
    values (${lanceTableKey(uri, table)}, ${uri}, ${table}, clock_timestamp() + (${delayMs} * interval '1 millisecond'))
    on conflict (table_key) do update set
      history_prune_due_at = greatest(
        coalesce(vector_index_tables.history_prune_due_at, '-infinity'::timestamptz), excluded.history_prune_due_at),
      lance_uri = coalesce(vector_index_tables.lance_uri, excluded.lance_uri),
      lance_table = coalesce(vector_index_tables.lance_table, excluded.lance_table),
      updated_at = now()`;
}

/** A holder name says who holds the write lease; a compaction waits for a delete's, not for an ingest drainer's. */
const DELETE_HOLDER = ":delete:";

/**
 * Takes a table's write lease if it is free. Also records where the table lives, so the maintenance sweep can find it.
 * A delete also needs the maintenance lease free: Lance lets appends commit beside a compaction, but a delete makes the
 * whole compaction fail. `maint_holder` is null while a failed pass backs off, which holds up nothing.
 */
async function tryAcquireLanceWriteLease(
  sql: Sql, tableKey: string, holder: string, uri: string, table: string, ttlMs: number, betweenCompactions = false,
): Promise<boolean> {
  const rows = await sql`
    insert into vector_index_tables (table_key, lance_uri, lance_table, write_holder, write_expires_at, updated_at)
    values (${tableKey}, ${uri}, ${table}, ${holder}, now() + (${ttlMs} * interval '1 millisecond'), now())
    on conflict (table_key) do update set
      write_holder = excluded.write_holder, write_expires_at = excluded.write_expires_at,
      lance_uri = excluded.lance_uri, lance_table = excluded.lance_table, updated_at = now()
    where vector_index_tables.write_expires_at < now()
      ${betweenCompactions ? sql`and (vector_index_tables.maint_holder is null or vector_index_tables.maint_expires_at < now())` : sql``}
    returning table_key`;
  return rows.length > 0;
}

/** Takes a table's maintenance lease unless a compaction or a delete is running. A failed pass's back-off does not count. */
async function tryAcquireLanceMaintenanceLease(sql: Sql, tableKey: string, holder: string, uri: string, table: string, ttlMs: number): Promise<boolean> {
  const rows = await sql`
    insert into vector_index_tables as t (table_key, lance_uri, lance_table, maint_holder, maint_expires_at, updated_at)
    values (${tableKey}, ${uri}, ${table}, ${holder}, now() + (${ttlMs} * interval '1 millisecond'), now())
    on conflict (table_key) do update set
      maint_holder = excluded.maint_holder, maint_expires_at = excluded.maint_expires_at,
      lance_uri = excluded.lance_uri, lance_table = excluded.lance_table, updated_at = now()
    where (t.maint_holder is null or t.maint_expires_at < now()) and ${noDeleteRunning(sql)}
    returning table_key`;
  return rows.length > 0;
}

/** Over vector_index_tables "t": no delete holds the write lease, so a compaction starting now will not be preempted by one. */
function noDeleteRunning(sql: Sql) {
  return sql`(t.write_holder is null or t.write_expires_at < now() or position(${DELETE_HOLDER} in t.write_holder) = 0)`;
}

async function renewLanceWriteLease(sql: Sql, tableKey: string, holder: string, ttlMs: number): Promise<boolean> {
  const rows = await sql`
    update vector_index_tables
    set write_expires_at = now() + (${ttlMs} * interval '1 millisecond'), updated_at = now()
    where table_key = ${tableKey} and write_holder = ${holder}
    returning table_key`;
  return rows.length > 0;
}

async function releaseLanceWriteLease(sql: Sql, tableKey: string, holder: string): Promise<void> {
  await sql`
    update vector_index_tables set write_holder = null, write_expires_at = now(), updated_at = now()
    where table_key = ${tableKey} and write_holder = ${holder}`;
}

/**
 * Longer than a drainer leads (maxLeadMs) and than an ordinary compaction runs, so a waiting delete gets its turn. The
 * caller's cleanup transaction idles meanwhile, so it stays well inside a pooler's idle-in-transaction limit.
 */
export const LANCE_DELETE_LEASE_WAIT_MS = 60_000;
/** Steady and shorter than the drainers' own polls, so a delete is next in line rather than starved by them. */
const LANCE_LEASE_POLL_MS = 200;
/** A compaction outside the maintenance sweep renews its lease, so a crash holds up deletes no longer than this. */
const LANCE_COMPACTION_LEASE_TTL_MS = 60_000;

type LanceLeaseTarget = { uri: string; table: string; waitMs?: number; ttlMs?: number };

/**
 * Runs one Lance commit that is not an ingest batch (a cleanup delete) under the table's write lease, so it takes turns
 * with the fleet's drainer, with other workers' deletes and with compactions instead of spending retries on commit
 * conflicts.
 *
 * Like the queue's own lease this is only a performance device: when the lease is still busy after `waitMs`, or cannot be
 * read, the work runs without it and relies on its conflict retries. An erasure never fails or waits forever on ingest.
 *
 * `sql` must be the root connection, never the caller's transaction: the drainer renews this same row, so a long
 * transaction holding it would block ingest. A pool of one connection cannot lend a second one, and skips the lease.
 */
export async function withLanceWriteLease<T>(sql: Sql, target: LanceLeaseTarget, work: () => Promise<T>): Promise<T> {
  const tableKey = lanceTableKey(target.uri, target.table);
  const ttlMs = target.ttlMs ?? DEFAULT_QUEUE_SETTINGS.leaseTtlMs;
  const holder = `${processName()}${DELETE_HOLDER}${randomUUID()}`;
  return await withLanceLease(sql, target, ttlMs, "delete", {
    // Read first: a refused upsert still locks the row the drainer renews.
    busy: async () => (await sql`select 1 from vector_index_tables t where table_key = ${tableKey}
      and (write_expires_at >= now() or (maint_holder is not null and maint_expires_at >= now()))`).length > 0,
    acquire: () => tryAcquireLanceWriteLease(sql, tableKey, holder, target.uri, target.table, ttlMs, true),
    renew: () => renewLanceWriteLease(sql, tableKey, holder, ttlMs),
    release: () => releaseLanceWriteLease(sql, tableKey, holder),
  }, work);
}

/**
 * Runs one compaction outside the maintenance sweep (an erasure that must prune history now) under the table's
 * maintenance lease: the sweep and other erasures' compactions wait for it, and so do deletes. Ingest does not. Same
 * terms as withLanceWriteLease: a busy or unreadable lease delays the work, never prevents it.
 */
export async function withLanceMaintenanceLease<T>(sql: Sql, target: LanceLeaseTarget, work: () => Promise<T>): Promise<T> {
  const tableKey = lanceTableKey(target.uri, target.table);
  const ttlMs = target.ttlMs ?? LANCE_COMPACTION_LEASE_TTL_MS;
  const holder = `${processName()}:erasure:${randomUUID()}`;
  return await withLanceLease(sql, target, ttlMs, "compaction", {
    busy: async () => (await sql`select 1 from vector_index_tables t where table_key = ${tableKey}
      and ((maint_holder is not null and maint_expires_at >= now()) or not ${noDeleteRunning(sql)})`).length > 0,
    acquire: () => tryAcquireLanceMaintenanceLease(sql, tableKey, holder, target.uri, target.table, ttlMs),
    renew: () => sql`update vector_index_tables set maint_expires_at = now() + (${ttlMs} * interval '1 millisecond')
      where table_key = ${tableKey} and maint_holder = ${holder}`,
    release: () => sql`update vector_index_tables set maint_holder = null, maint_expires_at = now(), updated_at = now()
      where table_key = ${tableKey} and maint_holder = ${holder}`,
  }, work);
}

function processName(): string {
  return process.env.FLY_MACHINE_ID ?? `local-${process.pid}`;
}

async function withLanceLease<T>(
  sql: Sql,
  target: LanceLeaseTarget,
  ttlMs: number,
  what: "delete" | "compaction",
  lease: { busy: () => Promise<boolean>; acquire: () => Promise<boolean>; renew: () => PromiseLike<unknown>; release: () => PromiseLike<unknown> },
  work: () => Promise<T>,
): Promise<T> {
  if (Number(sql.options?.max ?? 0) < 2) return await work();
  const deadline = Date.now() + (target.waitMs ?? LANCE_DELETE_LEASE_WAIT_MS);
  let held = false;
  try {
    for (;;) {
      held = !(await lease.busy()) && await lease.acquire();
      if (held) break;
      if (Date.now() >= deadline) {
        console.warn(`[lancedb-queue] ${what} proceeds without its lease table=${target.table} reason=busy`);
        break;
      }
      await delay(Math.round(LANCE_LEASE_POLL_MS * (0.5 + Math.random())));
    }
  } catch (error) {
    console.warn(`[lancedb-queue] ${what} proceeds without its lease table=${target.table} reason=${errorText(error)}`, formatLogError(error));
  }
  if (!held) return await work();
  const renew = setInterval(() => {
    void Promise.resolve(lease.renew())
      .catch((error) => console.warn(`[lancedb-queue] ${what} lease renew failed table=${target.table}: ${errorText(error)}`, formatLogError(error)));
  }, Math.max(1_000, Math.floor(ttlMs / 3)));
  renew.unref?.();
  try {
    return await work();
  } finally {
    clearInterval(renew);
    await Promise.resolve(lease.release()).catch((error) =>
      console.warn(`[lancedb-queue] ${what} lease release failed table=${target.table}: ${errorText(error)}`, formatLogError(error)));
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 1_000);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export class LanceDbWriteQueue {
  private readonly sql: Sql;
  private readonly settings: LanceDbWriteQueueSettings;
  private readonly write: NonNullable<LanceDbWriteQueueDeps["write"]>;
  private readonly writeText: NonNullable<LanceDbWriteQueueDeps["writeText"]>;
  private readonly maintain: NonNullable<LanceDbWriteQueueDeps["maintain"]>;
  private readonly workerId: string;

  constructor(private readonly deps: LanceDbWriteQueueDeps) {
    this.sql = deps.sql;
    this.settings = { ...DEFAULT_QUEUE_SETTINGS, ...deps.settings };
    this.write = deps.write ?? ((uri, table, records) => writeLanceDbRecords(uri, table, records));
    this.writeText = deps.writeText ?? ((uri, table, records, dimensions) => writeLanceDbTextRecords(uri, table, records, dimensions));
    this.maintain = deps.maintain ?? runLanceDbMaintenance;
    this.workerId = deps.workerId ?? process.env.FLY_MACHINE_ID ?? `local-${process.pid}`;
  }

  /** Enqueue a document and return once its rows are committed (draining if nobody else is). */
  async indexDocument(job: VectorWriteJob, signal?: AbortSignal): Promise<VectorWriteOutcome> {
    const started = performance.now();
    const tableKey = lanceTableKey(job.uri, job.table);
    const outcome: VectorWriteOutcome = {
      waitedMs: 0, superseded: false, drains: 0, batches: 0, batchedDocuments: 0, maintenance: null, maintenanceScheduled: false,
    };
    const enqueued = await this.enqueue(tableKey, job);
    if (!enqueued) {
      // A text job that found the document's vector job waiting: the full rows are on their way.
      outcome.superseded = true;
      return outcome;
    }
    const { id, generation } = enqueued;
    const deadline = Date.now() + this.settings.waitTimeoutMs;
    let pause = this.settings.pollMinMs;

    for (;;) {
      signal?.throwIfAborted();
      const state = await this.status(id, tableKey);
      if (!state || state.generation !== generation) {
        outcome.superseded = true;
        break;
      }
      if (state.status === "written") break;
      if (state.status === "failed") {
        throw new VectorIndexWriteFailed(
          `LanceDB write failed for document ${job.documentId} after ${state.attempts} attempts: ${state.lastError ?? "unknown error"}`,
        );
      }
      if (state.leaseFree) {
        const holder = `${this.workerId}:${randomUUID()}`;
        if (await this.tryAcquireWriteLease(tableKey, holder, job.uri, job.table)) {
          const drained = await this.lead(tableKey, job.uri, job.table, holder);
          outcome.drains += 1;
          outcome.batches += drained.batches;
          outcome.batchedDocuments += drained.documents;
          pause = this.settings.pollMinMs;
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new VectorIndexWriteFailed(
          `Timed out after ${this.settings.waitTimeoutMs} ms waiting for the LanceDB write queue (document ${job.documentId}); ` +
            "the row stays queued and a retry re-enqueues it",
        );
      }
      // Jittered so waiters of one table do not poll in lockstep.
      await delay(Math.round(pause * (0.5 + Math.random())), undefined, { signal });
      pause = Math.min(this.settings.pollMaxMs, Math.round(pause * 1.6));
    }

    outcome.waitedMs = Math.round(performance.now() - started);
    // Only drainers check for due maintenance: it keeps the statement count per document at
    // one enqueue plus its polls, and drainers are exactly the ones who just added rows.
    if (outcome.drains > 0 && this.deps.maintenance.enabled) {
      if (this.deps.maintenance.mode === "inline") {
        outcome.maintenance = await this.maybeMaintain(tableKey, job.uri, job.table);
      } else {
        outcome.maintenanceScheduled = this.scheduleMaintenance(tableKey, job.uri, job.table);
      }
    }
    return outcome;
  }

  /**
   * Hand a maintenance check for one table to the pool. The pool keeps it referenced, runs at
   * most one per table, and drains it on shutdown; the check itself claims the fleet-wide
   * lease only if the table is due, so redundant checks are cheap single UPDATEs.
   */
  scheduleMaintenance(tableKey: string, uri: string, table: string): boolean {
    const pool = this.deps.pool ?? lanceMaintenancePool();
    // Same key as direct-mode scheduling, so every background path serializes per table.
    return pool.schedule(lanceMaintenanceKey(uri, table), () => this.maybeMaintain(tableKey, uri, table));
  }

  /**
   * Maintenance leader sweep: schedule a check for every table that is due by the cadence
   * policy and not leased, including tables nobody has written to since (their unindexed tail
   * would otherwise wait for the next write). Returns the number of checks scheduled.
   */
  async sweepDueMaintenance(limit = 50, historyPruneOnly = false): Promise<number> {
    if (!this.deps.maintenance.enabled) return 0;
    // Inline and direct-write deployments maintain after writes only, except for due history
    // prunes: deleted rows must leave a table nobody writes to again.
    const due = historyPruneOnly
      ? this.sql`t.maint_expires_at < now() and ${noDeleteRunning(this.sql)} and t.history_prune_due_at <= now()`
      : this.dueSql();
    // The table's own location; the outbox only for rows registered before migration 0083.
    const rows = await this.sql<{ table_key: string; lance_uri: string; lance_table: string }[]>`
      select t.table_key, coalesce(t.lance_uri, o.lance_uri) as lance_uri, coalesce(t.lance_table, o.lance_table) as lance_table
      from vector_index_tables t
      left join lateral (
        select lance_uri, lance_table from vector_index_outbox o
        where t.lance_uri is null and o.table_key = t.table_key order by o.id desc limit 1
      ) o on true
      where ${due} and coalesce(t.lance_uri, o.lance_uri) is not null
      order by t.last_optimized_at nulls first
      limit ${limit}`;
    let scheduled = 0;
    for (const row of rows) if (this.scheduleMaintenance(row.table_key, row.lance_uri, row.lance_table)) scheduled += 1;
    return scheduled;
  }

  /**
   * lanceDbMaintenanceDue() over vector_index_tables "t", plus a free maintenance lease and no delete running. A due
   * history prune (set by deletes) makes the table due whatever its write counters say.
   */
  private dueSql() {
    const policy = this.deps.maintenance;
    if (policy.mode === "inline") {
      // The trigger before the cadence policy, unchanged.
      return this.sql`
        t.maint_expires_at < now() and ${noDeleteRunning(this.sql)}
        and (t.history_prune_due_at <= now()
          or t.rows_since_optimize > 0
          and (t.rows_since_optimize >= ${policy.optimizeEveryRows}
               or t.last_optimized_at is null and t.rows_since_optimize >= ${Math.min(policy.optimizeEveryRows, 1_000)}
               or t.last_optimized_at < now() - (${policy.optimizeIntervalMs} * interval '1 millisecond')))`;
    }
    const everyCommits = policy.optimizeEveryCommits ?? 2_147_483_647;
    const minIntervalMs = policy.optimizeMinIntervalMs ?? 0;
    return this.sql`
      t.maint_expires_at < now() and ${noDeleteRunning(this.sql)}
      and (t.history_prune_due_at <= now()
        or t.rows_since_optimize > 0
        and (t.last_optimized_at is null
             or t.last_optimized_at < now() - (${minIntervalMs} * interval '1 millisecond')
                and (t.rows_since_optimize >= ${policy.optimizeEveryRows}
                     or t.commits_since_optimize >= ${everyCommits}
                     or t.last_optimized_at < now() - (${policy.optimizeIntervalMs} * interval '1 millisecond'))))`;
  }

  /**
   * Null for a text job that finds the document's vector job pending: text rows never replace it, or the index stage
   * waiting on that job would see it gone and register vectors that were not written.
   */
  async enqueue(tableKey: string, job: VectorWriteJob): Promise<{ id: number; generation: number } | null> {
    const keepsPendingVectorJob = job.textDimensions
      ? this.sql`where not (vector_index_outbox.status = 'pending' and not (vector_index_outbox.metadata ? ${TEXT_JOB_DIMENSIONS}))`
      : this.sql``;
    const metadata = { ...(job.metadata ?? {}), ...(job.textDimensions ? { [TEXT_JOB_DIMENSIONS]: job.textDimensions } : {}) };
    const [row] = await this.sql<{ id: string | number; generation: number }[]>`
      insert into vector_index_outbox
        (table_key, lance_uri, lance_table, org_id, document_id, run_id, artifact_key, metadata, record_count)
      values (${tableKey}, ${job.uri}, ${job.table}, ${job.orgId}, ${job.documentId}, ${job.runId},
              ${job.artifactKey}, ${this.sql.json(metadata as postgres.JSONValue)}, ${job.recordCount})
      on conflict (table_key, document_id) do update set
        run_id = excluded.run_id,
        org_id = excluded.org_id,
        artifact_key = excluded.artifact_key,
        metadata = excluded.metadata,
        record_count = excluded.record_count,
        generation = vector_index_outbox.generation + 1,
        status = 'pending',
        attempts = 0,
        last_error = null,
        enqueued_at = now(),
        written_at = null
      ${keepsPendingVectorJob}
      returning id, generation`;
    return row ? { id: Number(row.id), generation: Number(row.generation) } : null;
  }

  private async status(id: number, tableKey: string): Promise<{
    status: string; generation: number; attempts: number; lastError: string | null; leaseFree: boolean;
  } | null> {
    const [row] = await this.sql<{
      status: string; generation: number; attempts: number; last_error: string | null; lease_free: boolean;
    }[]>`
      select o.status, o.generation, o.attempts, o.last_error,
             (t.table_key is null or t.write_expires_at < now()) as lease_free
      from vector_index_outbox o
      left join vector_index_tables t on t.table_key = ${tableKey}
      where o.id = ${id}`;
    if (!row) return null;
    return {
      status: row.status,
      generation: Number(row.generation),
      attempts: Number(row.attempts),
      lastError: row.last_error,
      leaseFree: Boolean(row.lease_free),
    };
  }

  private tryAcquireWriteLease(tableKey: string, holder: string, uri: string, table: string): Promise<boolean> {
    return tryAcquireLanceWriteLease(this.sql, tableKey, holder, uri, table, this.settings.leaseTtlMs);
  }

  private renewWriteLease(tableKey: string, holder: string): Promise<boolean> {
    return renewLanceWriteLease(this.sql, tableKey, holder, this.settings.leaseTtlMs);
  }

  private releaseWriteLease(tableKey: string, holder: string): Promise<void> {
    return releaseLanceWriteLease(this.sql, tableKey, holder);
  }

  /** Drain pending documents of one table while holding its write lease. */
  private async lead(tableKey: string, uri: string, table: string, holder: string): Promise<{ batches: number; documents: number }> {
    const started = Date.now();
    let batches = 0;
    let documents = 0;
    let leaseLost = false;
    const renew = setInterval(() => {
      this.renewWriteLease(tableKey, holder)
        .then((alive) => { if (!alive) leaseLost = true; })
        .catch((error) => console.warn(`[lancedb-queue] lease renew failed table=${table}: ${errorText(error)}`, formatLogError(error)));
    }, Math.max(1_000, Math.floor(this.settings.leaseTtlMs / 3)));
    renew.unref?.();
    try {
      let renewBeforeNextBatch = false;
      while (!leaseLost) {
        const pending = await this.sql<{
          id: string | number; generation: number; document_id: string; run_id: string | null; org_id: string | null;
          artifact_key: string; metadata: Record<string, unknown>; record_count: number;
        }[]>`
          select id, generation, document_id, run_id, org_id, artifact_key, metadata, record_count
          from vector_index_outbox
          where table_key = ${tableKey} and status = 'pending'
          order by id
          limit ${this.settings.maxBatchDocuments}`;
        if (pending.length === 0) break;
        if (renewBeforeNextBatch && !(await this.renewWriteLease(tableKey, holder))) break;
        const batch: VectorOutboxRow[] = [];
        let records = 0;
        for (const row of pending) {
          const count = Number(row.record_count);
          if (batch.length > 0 && records + count > this.settings.maxBatchRecords) break;
          records += count;
          batch.push({
            id: Number(row.id),
            generation: Number(row.generation),
            documentId: row.document_id,
            runId: row.run_id,
            orgId: row.org_id,
            artifactKey: row.artifact_key,
            metadata: row.metadata ?? {},
            recordCount: count,
          });
        }
        documents += await this.commitBatch(tableKey, uri, table, batch);
        batches += 1;
        if (Date.now() - started >= this.settings.maxLeadMs) break;
        // Renew only when another batch is waiting; the empty read below ends the drain without a renewal.
        renewBeforeNextBatch = true;
      }
    } finally {
      clearInterval(renew);
      await this.releaseWriteLease(tableKey, holder).catch((error) =>
        console.warn(`[lancedb-queue] lease release failed table=${table}: ${errorText(error)}`, formatLogError(error)));
    }
    return { batches, documents };
  }

  /** Load, write and mark one batch. Returns the number of documents committed. */
  private async commitBatch(tableKey: string, uri: string, table: string, batch: VectorOutboxRow[]): Promise<number> {
    const started = performance.now();
    type Loaded = { row: VectorOutboxRow; records: Array<VectorBackendRecord | LanceTextRecord>; textDimensions: number | null; error: unknown };
    const loaded = await mapLimit(batch, this.settings.loadConcurrency, async (row): Promise<Loaded> => {
      const textDimensions = textJobDimensions(row.metadata);
      try {
        if (textDimensions === null) return { row, records: await this.deps.loadRecords(row), textDimensions, error: null };
        // A build that cannot load text rows fails the job; the vector job that follows re-enqueues the row.
        if (!this.deps.loadTextRecords) throw new Error("this worker cannot load text rows");
        const records = await this.deps.loadTextRecords(row);
        // Fewer or more rows than the job counted: the chunks were rewritten since. Writing these and reporting the
        // document indexed would hide the rest of it from keyword search.
        if (records.length !== row.recordCount) throw new Error(`text job expected ${row.recordCount} chunks, found ${records.length}`);
        return { row, records, textDimensions, error: null };
      } catch (error) {
        return { row, records: [], textDimensions, error };
      }
    });
    for (const item of loaded) if (item.error !== null) await this.recordFailure(item.row, item.error);
    const ready = loaded.filter((item) => item.error === null);
    const loadMs = Math.round(performance.now() - started);
    if (ready.length === 0) return 0;

    const writeStarted = performance.now();
    const records = ready.flatMap((item) => item.records);
    const committed: Loaded[] = [];
    // One merge-insert takes one schema: rows with vectors and rows without commit separately.
    const groups = new Map<number | null, Loaded[]>();
    for (const item of ready) groups.set(item.textDimensions, [...(groups.get(item.textDimensions) ?? []), item]);
    for (const [textDimensions, group] of groups) {
      const write = (items: Loaded[]) => textDimensions === null
        ? this.write(uri, table, items.flatMap((item) => item.records) as VectorBackendRecord[])
        : this.writeText(uri, table, items.flatMap((item) => item.records), textDimensions);
      try {
        await write(group);
        committed.push(...group);
      } catch (error) {
        if (group.length === 1) {
          await this.recordFailure(group[0]!.row, error);
        } else {
          // Isolate a poison document: write the batch one document at a time.
          console.warn(`[lancedb-queue] batch write failed table=${table} documents=${group.length}; retrying per document: ${errorText(error)}`, formatLogError(error));
          for (const item of group) {
            try {
              await write([item]);
              committed.push(item);
            } catch (single) {
              await this.recordFailure(item.row, single);
            }
          }
        }
      }
    }
    if (committed.length > 0) {
      await this.markWritten(tableKey, committed.map((item) => item.row), committed.reduce((sum, item) => sum + item.records.length, 0));
    }
    console.log(
      `[lancedb-queue] commit table=${table} documents=${committed.length}/${batch.length} ` +
        `records=${records.length} load_ms=${loadMs} write_ms=${Math.round(performance.now() - writeStarted)}`,
    );
    return committed.length;
  }

  private async markWritten(tableKey: string, rows: VectorOutboxRow[], records: number): Promise<void> {
    const ids = rows.map((row) => row.id);
    const generations = rows.map((row) => row.generation);
    // A row re-enqueued (generation bumped) during the write stays pending for the next batch.
    // One statement: rows are marked and the table's counters advance together.
    await this.sql`
      with written as (
        update vector_index_outbox o set status = 'written', written_at = now(), attempts = o.attempts + 1, last_error = null
        from (select unnest(${ids}::bigint[]) as id, unnest(${generations}::int[]) as generation) v
        where o.id = v.id and o.generation = v.generation and o.status = 'pending'
        returning 1
      )
      update vector_index_tables set
        rows_since_optimize = rows_since_optimize + ${records},
        commits_since_optimize = commits_since_optimize + 1,
        last_drained_at = now(), updated_at = now()
      where table_key = ${tableKey}`;
  }

  private async recordFailure(row: VectorOutboxRow, error: unknown): Promise<void> {
    const message = errorText(error);
    console.warn(`[lancedb-queue] document write failed document=${row.documentId} generation=${row.generation}: ${message}`);
    await this.sql`
      update vector_index_outbox set
        attempts = attempts + 1,
        last_error = ${message},
        status = case when attempts + 1 >= ${this.settings.maxAttempts} then 'failed' else status end
      where id = ${row.id} and generation = ${row.generation} and status = 'pending'`;
  }

  /**
   * Run optimize + cleanup + index maintenance when due, under the table's maintenance
   * lease so exactly one process fleet-wide compacts a table. Runs concurrently with
   * appends (Lance resolves compaction against pure inserts without conflict); a failed
   * run backs off one interval and keeps its counters.
   */
  async maybeMaintain(tableKey: string, uri: string, table: string): Promise<LanceDbMaintenanceResult | null> {
    const policy = this.deps.maintenance;
    const holder = `${this.workerId}:${randomUUID()}`;
    const ttlMs = policy.leaseTtlMs ?? 600_000;
    const [claim] = await this.sql<{ rows_since_optimize: string | number; commits_since_optimize: number; claimed_at: string }[]>`
      update vector_index_tables t set maint_holder = ${holder},
        maint_expires_at = now() + (${ttlMs} * interval '1 millisecond'), updated_at = now()
      where t.table_key = ${tableKey} and ${this.dueSql()}
      returning t.rows_since_optimize, t.commits_since_optimize, clock_timestamp()::text as claimed_at`;
    if (!claim) return null;
    const snapshot = Number(claim.rows_since_optimize);
    const commitsSnapshot = Number(claim.commits_since_optimize);
    const renew = setInterval(() => {
      this.sql`update vector_index_tables set maint_expires_at = now() + (${ttlMs} * interval '1 millisecond')
               where table_key = ${tableKey} and maint_holder = ${holder}`
        .catch((error) => console.warn(`[lancedb-queue] maintenance lease renew failed table=${table}: ${errorText(error)}`, formatLogError(error)));
    }, Math.max(5_000, Math.floor(ttlMs / 3)));
    renew.unref?.();
    let result: LanceDbMaintenanceResult;
    try {
      result = await this.maintain(uri, table, {
        vectorIndexMinRows: policy.vectorIndexMinRows,
        versionRetentionMs: policy.versionRetentionMs,
        // Inline mode keeps the old maintenance: no consolidation.
        maxIndexSegments: policy.mode === "inline" ? 0 : policy.maxIndexSegments,
        consolidateMaxRows: policy.consolidateMaxRows,
      });
    } catch (error) {
      result = { ok: false, rows: null, optimizedMs: null, indexCreated: false, error: errorText(error) };
    } finally {
      clearInterval(renew);
    }
    if (result.ok) {
      // History prune, for a table a delete marked:
      // - A pass that compacted leaves the fragments it replaced referenced by the version it
      //   compacted from, so they need one more pass after retention. This holds for a
      //   write-triggered pass too: it can be the one that compacts the deleted rows away.
      // - A pass that compacted nothing settles the prune only if the prune was already due
      //   when the pass started; an earlier start means a cutoff from before the delete.
      // - Otherwise the mark stands (a delete during the pass, or a prune not yet due).
      const rearm = (result.fragmentsRemoved ?? 0) > 0;
      const rearmMs = historyPruneDelayMs(policy.versionRetentionMs);
      await this.sql`
        update vector_index_tables set
          rows_since_optimize = greatest(0, rows_since_optimize - ${snapshot}),
          commits_since_optimize = greatest(0, commits_since_optimize - ${commitsSnapshot}),
          history_prune_due_at = case
            when history_prune_due_at is null then null
            when ${rearm} then greatest(history_prune_due_at, clock_timestamp() + (${rearmMs} * interval '1 millisecond'))
            when history_prune_due_at <= ${claim.claimed_at}::timestamptz then null
            else history_prune_due_at end,
          last_optimized_at = now(), last_maintenance_error = null,
          maint_holder = null, maint_expires_at = now(), updated_at = now()
        where table_key = ${tableKey} and maint_holder = ${holder}`;
      // Written rows are only needed until their waiters have seen them. A written text job stays: until the vector
      // job replaces it (or the document is deleted) it is the only record of where that document's rows live, and
      // the document delete trigger reads it to purge them.
      await this.sql`
        delete from vector_index_outbox
        where table_key = ${tableKey} and status = 'written' and written_at < now() - interval '1 day'
          and not (metadata ? ${TEXT_JOB_DIMENSIONS})`;
    } else {
      // Leave the counters; the lease expiry doubles as the retry back-off. A table that is
      // gone (dropped with its project, or never created) has no history left to prune.
      const tableGone = /was not found|does not exist|not found/i.test(result.error ?? "");
      await this.sql`
        update vector_index_tables set
          history_prune_due_at = case when ${tableGone} then null else history_prune_due_at end,
          last_maintenance_error = ${result.error ?? "unknown"}, maint_holder = null,
          maint_expires_at = now() + (${policy.optimizeIntervalMs} * interval '1 millisecond'), updated_at = now()
        where table_key = ${tableKey} and maint_holder = ${holder}`;
    }
    return result;
  }
}
