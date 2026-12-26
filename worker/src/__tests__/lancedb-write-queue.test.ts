import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { connect } from "@lancedb/lancedb";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { VectorBackendRecord } from "../stages/embedding-runtime.js";
import {
  LanceDbWriteQueue,
  VectorIndexWriteFailed,
  lanceTableKey,
  markLanceDbHistoryPruneDue,
  withLanceMaintenanceLease, withLanceWriteLease,
  type LanceDbWriteQueueDeps,
  type VectorOutboxRow,
} from "../stages/lancedb-write-queue.js";
import { writeLanceDbRecords, type LanceTextRecord } from "../stages/lancedb-writer.js";
import { KeyedTaskPool } from "../stages/lancedb-maintenance-pool.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * The LanceDB group-commit queue against a database built from server/db/migrations and a
 * local-filesystem Lance table: many writers, one table, no failures, exact rows.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let sql: postgres.Sql<Record<string, unknown>>;
let dir: string;

const DIMS = 8;
const TABLE = "chunks";

function vectorFor(documentId: string, index: number): number[] {
  let seed = 0;
  for (const char of `${documentId}:${index}`) seed = (seed * 31 + char.charCodeAt(0)) % 9973;
  return Array.from({ length: DIMS }, (_, i) => ((seed * (i + 7)) % 101) / 101);
}

/** Stand-in for the embedding artifact in object storage. */
const artifacts = new Map<string, VectorBackendRecord[]>();

function makeDocument(documentId: string, chunks: number, text = "v1"): string {
  const key = `artifacts/${documentId}.json`;
  artifacts.set(key, Array.from({ length: chunks }, (_, index) => ({
    id: `${documentId}-${index.toString().padStart(3, "0")}`,
    documentId,
    chunkIndex: index,
    text: `${text} ${documentId} chunk ${index}`,
    vector: vectorFor(documentId, index),
    metadata: { documentId, filename: `${documentId}.pdf` },
  })));
  return key;
}

function queue(overrides: Partial<LanceDbWriteQueueDeps> = {}): LanceDbWriteQueue {
  return new LanceDbWriteQueue({
    sql,
    loadRecords: async (row: VectorOutboxRow) => {
      const records = artifacts.get(row.artifactKey);
      if (!records) throw new Error(`missing artifact ${row.artifactKey}`);
      return records;
    },
    maintenance: { enabled: false, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 1_000_000, optimizeIntervalMs: 3_600_000 },
    settings: { pollMinMs: 5, pollMaxMs: 40, leaseTtlMs: 5_000 },
    ...overrides,
  });
}

function job(documentId: string, artifactKey: string, recordCount: number) {
  return { uri: dir, table: TABLE, orgId: "org-1", documentId, runId: "run-1", artifactKey, recordCount };
}

async function tableRows(): Promise<Array<Record<string, unknown>>> {
  const lance = await connect(dir);
  try {
    const table = await lance.openTable(TABLE);
    try {
      return await table.query().select(["id", "documentId", "text"]).toArray();
    } finally { table.close(); }
  } finally { lance.close(); }
}

beforeAll(async () => {
  db = await createMigratedDatabase();
  const served = await serveOnRandomPort(db);
  server = served.server;
  const port = served.port;
  sql = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, { max: 1, prepare: false, onnotice: () => undefined });
});

afterAll(async () => {
  await sql.end({ timeout: 1 });
  await server.stop();
  await db.close();
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "docslurp-lance-queue-"));
  artifacts.clear();
  await sql`delete from vector_index_outbox`;
  await sql`delete from vector_index_tables`;
  return async () => { await rm(dir, { recursive: true, force: true }); };
});

describe("LanceDbWriteQueue", () => {
  it("commits 96 concurrent writers to one table with zero failures, exact rows and few commits", async () => {
    const write = vi.fn((uri: string, table: string, records: VectorBackendRecord[]) => writeLanceDbRecords(uri, table, records));
    const documents = Array.from({ length: 96 }, (_, i) => `doc-${i.toString().padStart(3, "0")}`);
    // One queue per writer simulates one process per slot: nothing is coordinated in memory.
    const results = await Promise.allSettled(documents.map((documentId, i) =>
      queue({ write }).indexDocument(job(documentId, makeDocument(documentId, 1 + (i % 7)), 1 + (i % 7)))));

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    const expectedRows = documents.reduce((sum, _, i) => sum + 1 + (i % 7), 0);
    const rows = await tableRows();
    expect(rows).toHaveLength(expectedRows);
    expect(new Set(rows.map((row) => row.id)).size).toBe(expectedRows);
    // Group commit: far fewer Lance commits than documents.
    expect(write.mock.calls.length).toBeLessThan(documents.length / 2);
    const drained = results.map((result) => (result.status === "fulfilled" ? result.value.batchedDocuments : 0));
    expect(drained.reduce((a, b) => a + b, 0)).toBe(documents.length);
    const [{ pending }] = await sql<{ pending: number }[]>`select count(*)::int as pending from vector_index_outbox where status <> 'written'`;
    expect(pending).toBe(0);
  }, 120_000);

  it("replays idempotently: re-indexing the same documents upserts by chunk id", async () => {
    const documents = Array.from({ length: 12 }, (_, i) => `doc-${i}`);
    await Promise.all(documents.map((id) => queue().indexDocument(job(id, makeDocument(id, 4, "v1"), 4))));
    // Replay (Temporal retry, duplicate delivery) with new text, plus a straight duplicate.
    await Promise.all([
      ...documents.map((id) => queue().indexDocument(job(id, makeDocument(id, 4, "v2"), 4))),
      queue().indexDocument(job("doc-0", `artifacts/doc-0.json`, 4)),
    ]);
    const rows = await tableRows();
    expect(rows).toHaveLength(48);
    expect(rows.every((row) => String(row.text).startsWith("v2 "))).toBe(true);
    const [{ count }] = await sql<{ count: number }[]>`select count(*)::int as count from vector_index_outbox`;
    expect(count).toBe(12);
  }, 60_000);

  it("makes a document searchable as soon as indexDocument resolves", async () => {
    await queue().indexDocument(job("seed", makeDocument("seed", 3), 3));
    const key = makeDocument("fresh", 2);
    await queue().indexDocument(job("fresh", key, 2));
    const lance = await connect(dir);
    try {
      const table = await lance.openTable(TABLE);
      try {
        const [hit] = await table.vectorSearch(vectorFor("fresh", 1)).limit(1).toArray();
        expect(hit?.id).toBe("fresh-001");
      } finally { table.close(); }
    } finally { lance.close(); }
  }, 60_000);

  it("isolates a poison document: its writer fails, the rest of the batch commits", async () => {
    const write = vi.fn(async (uri: string, table: string, records: VectorBackendRecord[]) => {
      if (records.some((record) => record.documentId === "bad")) throw new Error("schema mismatch");
      await writeLanceDbRecords(uri, table, records);
    });
    const q = () => queue({ write, settings: { pollMinMs: 5, pollMaxMs: 40, leaseTtlMs: 5_000, maxAttempts: 2 } });
    const results = await Promise.allSettled([
      q().indexDocument(job("good-1", makeDocument("good-1", 2), 2)),
      q().indexDocument(job("bad", makeDocument("bad", 2), 2)),
      q().indexDocument(job("good-2", makeDocument("good-2", 2), 2)),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(VectorIndexWriteFailed);
    expect((await tableRows()).map((row) => row.documentId).sort()).toEqual(["good-1", "good-1", "good-2", "good-2"]);
  }, 60_000);

  it("takes over a table whose drainer died (expired lease)", async () => {
    const key = lanceTableKey(dir, TABLE);
    await sql`insert into vector_index_tables (table_key, write_holder, write_expires_at)
      values (${key}, 'dead-worker', now() + interval '300 milliseconds')`;
    const outcome = await queue().indexDocument(job("after-crash", makeDocument("after-crash", 2), 2));
    expect(outcome.drains).toBe(1);
    expect(await tableRows()).toHaveLength(2);
  }, 30_000);

  describe("a delete under the table's write lease", () => {
    // The suite's one connection seen as a pool: nothing here holds a transaction, so statements only take turns on it.
    const pool = () => new Proxy(sql, { get: (target, key) => key === "options" ? { ...target.options, max: 4 } : Reflect.get(target, key) });
    const lease = async () => (await sql<{ write_holder: string | null; free: boolean }[]>`
      select write_holder, write_expires_at < clock_timestamp() as free from vector_index_tables where table_key = ${lanceTableKey(dir, TABLE)}`)[0];

    it("holds the lease only while it runs, and deletes of one table take turns", async () => {
      let running = 0;
      let most = 0;
      await Promise.all(Array.from({ length: 5 }, () => withLanceWriteLease(pool(), { uri: dir, table: TABLE }, async () => {
        most = Math.max(most, ++running);
        expect((await lease())?.write_holder).toContain(":delete:");
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
      })));
      expect(most).toBe(1);
      expect(await lease()).toMatchObject({ write_holder: null });
    }, 30_000);

    it("an ingest write waits for a running delete, then commits", async () => {
      const order: string[] = [];
      let started!: () => void;
      const running = new Promise<void>((resolve) => { started = resolve; });
      const deleting = withLanceWriteLease(pool(), { uri: dir, table: TABLE }, async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 200));
        order.push("deleted");
      });
      await running;
      await queue({ write: async (uri, table, records) => { order.push("wrote"); await writeLanceDbRecords(uri, table, records); } })
        .indexDocument(job("after-delete", makeDocument("after-delete", 2), 2));
      await deleting;
      expect(order).toEqual(["deleted", "wrote"]);
    }, 30_000);

    it("goes ahead without a lease that stays busy, and leaves it with its holder", async () => {
      await sql`insert into vector_index_tables (table_key, write_holder, write_expires_at)
        values (${lanceTableKey(dir, TABLE)}, 'drainer', now() + interval '1 minute')`;
      const work = vi.fn(async () => "done");
      expect(await withLanceWriteLease(pool(), { uri: dir, table: TABLE, waitMs: 50 }, work)).toBe("done");
      expect(work).toHaveBeenCalledTimes(1);
      expect(await lease()).toMatchObject({ write_holder: "drainer", free: false });
    }, 30_000);

    it("releases the lease when the delete fails, and runs the delete once when the lease cannot be read", async () => {
      await expect(withLanceWriteLease(pool(), { uri: dir, table: TABLE }, async () => { throw new Error("commit conflict"); })).rejects.toThrow("commit conflict");
      expect(await lease()).toMatchObject({ write_holder: null });
      const broken = Object.assign(() => Promise.reject(new Error("pooler gone")), { options: { max: 4 } }) as unknown as typeof sql;
      const work = vi.fn(async () => undefined);
      await withLanceWriteLease(broken, { uri: dir, table: TABLE }, work);
      expect(work).toHaveBeenCalledTimes(1);
    }, 30_000);

    /** Runs `first`, starts `second` while it is running, and returns the order they did their work in. */
    const order = async (first: (work: () => Promise<void>) => Promise<unknown>, second: (work: () => Promise<void>) => Promise<unknown>) => {
      const events: string[] = [];
      let started!: () => void;
      const running = new Promise<void>((resolve) => { started = resolve; });
      const one = first(async () => { started(); await new Promise((resolve) => setTimeout(resolve, 300)); events.push("first"); });
      await running;
      const two = second(async () => { events.push("second"); });
      await Promise.all([one, two]);
      return events;
    };
    const target = () => ({ uri: dir, table: TABLE });
    const deletes = (work: () => Promise<void>) => withLanceWriteLease(pool(), target(), work);
    const compacts = (work: () => Promise<void>) => withLanceMaintenanceLease(pool(), target(), work);
    const sweeps = (work: () => Promise<void>) => queue({ maintain: async () => {
      await work();
      return { ok: true, rows: 1, optimizedMs: 1, indexCreated: false };
    } }).maybeMaintain(lanceTableKey(dir, TABLE), dir, TABLE);
    const due = () => sql`insert into vector_index_tables (table_key, lance_uri, lance_table, rows_since_optimize)
      values (${lanceTableKey(dir, TABLE)}, ${dir}, ${TABLE}, 1000000)`;

    it("deletes and compactions of one table wait for each other", async () => {
      expect(await order(compacts, deletes)).toEqual(["first", "second"]);
      expect(await order(deletes, compacts)).toEqual(["first", "second"]);
      expect(await order(compacts, compacts)).toEqual(["first", "second"]);
    }, 30_000);

    it("a delete and an erasure's compaction wait for the maintenance sweep's pass", async () => {
      await due();
      expect(await order(sweeps, deletes)).toEqual(["first", "second"]);
      await sql`update vector_index_tables set rows_since_optimize = 1000000, last_optimized_at = null`;
      expect(await order(sweeps, compacts)).toEqual(["first", "second"]);
    }, 30_000);

    it("the sweep leaves a table to its next check while a delete or an erasure's compaction runs", async () => {
      await due();
      expect(await order(deletes, sweeps)).toEqual(["first"]);
      expect(await order(compacts, sweeps)).toEqual(["first"]);
      const ran = vi.fn(async () => undefined);
      await sweeps(ran);
      expect(ran).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("an ingest write does not wait for a compaction, and a failed pass's back-off holds up no delete", async () => {
      expect(await order(compacts, async (work) => {
        await queue({ write: async (uri, table, records) => { await work(); await writeLanceDbRecords(uri, table, records); } })
          .indexDocument(job("beside-compaction", makeDocument("beside-compaction", 2), 2));
      })).toEqual(["second", "first"]);
      await sql`update vector_index_tables set maint_holder = null, maint_expires_at = now() + interval '5 minutes'`;
      const work = vi.fn(async () => undefined);
      const began = performance.now();
      await deletes(work);
      expect(work).toHaveBeenCalledTimes(1);
      expect(performance.now() - began).toBeLessThan(2_000);
    }, 30_000);
  });

  it("elects one maintenance run per table and resets its counters", async () => {
    const maintain = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { ok: true, rows: 10, optimizedMs: 1, indexCreated: false };
    });
    const maintenance = { enabled: true, mode: "inline" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 5, optimizeIntervalMs: 3_600_000 };
    const inline = await queue({ maintain, maintenance }).indexDocument(job("m-1", makeDocument("m-1", 10), 10));
    expect(maintain).toHaveBeenCalledTimes(1);
    expect(inline).toMatchObject({ maintenanceScheduled: false, maintenance: { ok: true } });
    const key = lanceTableKey(dir, TABLE);
    await sql`update vector_index_tables set rows_since_optimize = 50 where table_key = ${key}`;
    const results = await Promise.all(Array.from({ length: 6 }, () => queue({ maintain, maintenance }).maybeMaintain(key, dir, TABLE)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(maintain).toHaveBeenCalledTimes(2);
    const [row] = await sql<{ rows_since_optimize: string }[]>`select rows_since_optimize from vector_index_tables where table_key = ${key}`;
    expect(Number(row!.rows_since_optimize)).toBe(0);
  }, 30_000);

  it("inline mode keeps the old trigger: a new table waits for min(optimizeEveryRows, 1,000) rows", async () => {
    const maintain = vi.fn(async () => ({ ok: true, rows: 10, optimizedMs: 1, indexCreated: false }));
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const inline = { enabled: true, mode: "inline" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000, optimizeIntervalMs: 300_000 };
    const first = await queue({ maintain, maintenance: inline, pool }).indexDocument(job("lg-1", makeDocument("lg-1", 10), 10));
    expect(first).toMatchObject({ maintenance: null, maintenanceScheduled: false });
    expect(maintain).not.toHaveBeenCalled();
    expect(pool.stats()).toMatchObject({ running: 0, queued: 0 });
    // The same table is due at once under the background cadence (never optimized).
    expect(await queue({ maintain, maintenance: { ...inline, mode: "background" as const }, pool }).sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(maintain).toHaveBeenCalledTimes(1);
    expect(maintain).toHaveBeenCalledWith(dir, TABLE, expect.objectContaining({ maxIndexSegments: undefined }));
  }, 30_000);

  it("sweeps a registered table after its outbox rows are gone, from the table's own location", async () => {
    const maintain = vi.fn(async () => ({ ok: true, rows: 10, optimizedMs: 1, indexCreated: false }));
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const background = { enabled: true, mode: "background" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000, optimizeIntervalMs: 300_000 };
    await queue({ maintain, maintenance: { ...background, enabled: false }, pool }).indexDocument(job("sw-1", makeDocument("sw-1", 10), 10));
    const key = `${dir}#${TABLE}`;
    expect(await sql`select lance_uri, lance_table from vector_index_tables where table_key = ${key}`).toEqual([{ lance_uri: dir, lance_table: TABLE }]);
    await sql`delete from vector_index_outbox where table_key = ${key}`;
    expect(await queue({ maintain, maintenance: background, pool }).sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(maintain).toHaveBeenCalledWith(dir, TABLE, expect.anything());
  }, 30_000);

  it("sweeps a table with no new rows once a delete's history prune is due, and re-arms once after a compacting pass", async () => {
    const results = [
      { ok: true, rows: 10, optimizedMs: 1, indexCreated: false, fragmentsRemoved: 1 },
      { ok: true, rows: 10, optimizedMs: 1, indexCreated: false, fragmentsRemoved: 0 },
    ];
    const maintain = vi.fn(async () => results.shift()!);
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const background = {
      enabled: true, mode: "background" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000,
      optimizeIntervalMs: 300_000, versionRetentionMs: 600_000,
    };
    await queue({ maintain, maintenance: { ...background, enabled: false }, pool }).indexDocument(job("hp-1", makeDocument("hp-1", 10), 10));
    const key = lanceTableKey(dir, TABLE);
    const q = queue({ maintain, maintenance: background, pool });
    const dueIn = async () => (await sql<{ seconds: number | null }[]>`
      select extract(epoch from history_prune_due_at - now())::int as seconds from vector_index_tables where table_key = ${key}`)[0]!.seconds;

    // A quiet, freshly optimized table: nothing is due.
    await sql`update vector_index_tables set rows_since_optimize = 0, commits_since_optimize = 0, last_optimized_at = now() where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(0);

    // A delete marks it; it is not due until the retention window has passed.
    await markLanceDbHistoryPruneDue(sql, dir, TABLE, background.versionRetentionMs);
    expect(await dueIn()).toBeGreaterThanOrEqual(600);
    expect(await q.sweepDueMaintenance()).toBe(0);

    // Due: the pass compacted, so the fragment it replaced needs one more pass after retention.
    await sql`update vector_index_tables set history_prune_due_at = now() - interval '1 second' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(await dueIn()).toBeGreaterThanOrEqual(600);

    // The second pass had nothing left to compact: settled, and the table goes quiet again.
    await sql`update vector_index_tables set history_prune_due_at = now() - interval '1 second' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(await dueIn()).toBeNull();
    expect(await q.sweepDueMaintenance()).toBe(0);
    expect(maintain).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("a write-triggered pass that compacted schedules the prune of what it replaced", async () => {
    const key = lanceTableKey(dir, TABLE);
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const background = {
      enabled: true, mode: "background" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000,
      optimizeIntervalMs: 300_000, versionRetentionMs: 600_000,
    };
    const maintain = vi.fn(async () => ({ ok: true, rows: 10, optimizedMs: 1, indexCreated: false, fragmentsRemoved: 2 }));
    await queue({ maintain, maintenance: { ...background, enabled: false }, pool }).indexDocument(job("hp-3", makeDocument("hp-3", 10), 10));
    const q = queue({ maintain, maintenance: background, pool });
    const dueIn = async () => (await sql<{ seconds: number | null }[]>`
      select extract(epoch from history_prune_due_at - now())::int as seconds from vector_index_tables where table_key = ${key}`)[0]!.seconds;
    // No delete marked the table: a compacting pass schedules nothing.
    await sql`update vector_index_tables set last_optimized_at = null, history_prune_due_at = null where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(await dueIn()).toBeNull();

    // A delete marked it, not yet due; a write-triggered pass compacts before the due time.
    await sql`update vector_index_tables set rows_since_optimize = 5, last_optimized_at = null,
      history_prune_due_at = now() + interval '5 minutes' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(await dueIn()).toBeGreaterThanOrEqual(600);
  }, 30_000);

  it("does not settle a prune that came due while a pass started earlier was still running", async () => {
    const key = lanceTableKey(dir, TABLE);
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const background = {
      enabled: true, mode: "background" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000,
      optimizeIntervalMs: 300_000, versionRetentionMs: 600_000,
    };
    // The pass's cutoff predates the delete; the prune comes due while it is still running.
    const maintain = vi.fn(async () => {
      await sql`update vector_index_tables set history_prune_due_at = clock_timestamp() + interval '40 milliseconds' where table_key = ${key}`;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { ok: true, rows: 10, optimizedMs: 1, indexCreated: false, fragmentsRemoved: 0 };
    });
    await queue({ maintain, maintenance: { ...background, enabled: false }, pool }).indexDocument(job("hp-5", makeDocument("hp-5", 10), 10));
    await sql`update vector_index_tables set rows_since_optimize = 5, last_optimized_at = null,
      history_prune_due_at = now() + interval '5 minutes' where table_key = ${key}`;
    expect(await queue({ maintain, maintenance: background, pool }).sweepDueMaintenance()).toBe(1);
    await pool.idle();
    // Past due by the time the pass finished, and still pending.
    const [row] = await sql<{ overdue: boolean | null }[]>`select history_prune_due_at <= now() as overdue from vector_index_tables where table_key = ${key}`;
    expect(row!.overdue).toBe(true);
  }, 30_000);

  it("drops the prune of a table that no longer exists", async () => {
    const key = lanceTableKey(dir, TABLE);
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const background = {
      enabled: true, mode: "background" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000,
      optimizeIntervalMs: 300_000, versionRetentionMs: 600_000,
    };
    const maintain = vi.fn(async () => ({ ok: false, rows: null, optimizedMs: null, indexCreated: false, error: "Table 'chunks' was not found" }));
    await queue({ maintain, maintenance: { ...background, enabled: false }, pool }).indexDocument(job("hp-6", makeDocument("hp-6", 10), 10));
    await sql`update vector_index_tables set rows_since_optimize = 0, last_optimized_at = now(),
      history_prune_due_at = now() - interval '1 second' where table_key = ${key}`;
    expect(await queue({ maintain, maintenance: background, pool }).sweepDueMaintenance()).toBe(1);
    await pool.idle();
    const [row] = await sql<{ pending: boolean }[]>`select history_prune_due_at is not null as pending from vector_index_tables where table_key = ${key}`;
    expect(row!.pending).toBe(false);
  }, 30_000);

  it("inline and direct-write deployments sweep due history prunes only", async () => {
    const key = lanceTableKey(dir, TABLE);
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const inline = { enabled: true, mode: "inline" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 5, optimizeIntervalMs: 1_000, versionRetentionMs: 600_000 };
    const maintain = vi.fn(async () => ({ ok: true, rows: 10, optimizedMs: 1, indexCreated: false, fragmentsRemoved: 0 }));
    await queue({ maintain, maintenance: { ...inline, enabled: false }, pool }).indexDocument(job("hp-4", makeDocument("hp-4", 10), 10));
    const q = queue({ maintain, maintenance: inline, pool });
    // Due by the write counters, which this sweep ignores.
    await sql`update vector_index_tables set rows_since_optimize = 50, last_optimized_at = now() - interval '1 hour' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance(50, true)).toBe(0);
    await sql`update vector_index_tables set history_prune_due_at = now() - interval '1 second' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance(50, true)).toBe(1);
    await pool.idle();
    expect(maintain).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("keeps a history prune that a delete scheduled while maintenance was running", async () => {
    const key = lanceTableKey(dir, TABLE);
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    const background = {
      enabled: true, mode: "background" as const, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 20_000,
      optimizeIntervalMs: 300_000, versionRetentionMs: 600_000,
    };
    const maintain = vi.fn(async () => {
      await markLanceDbHistoryPruneDue(sql, dir, TABLE, background.versionRetentionMs);
      return { ok: true, rows: 10, optimizedMs: 1, indexCreated: false, fragmentsRemoved: 0 };
    });
    await queue({ maintain, maintenance: { ...background, enabled: false }, pool }).indexDocument(job("hp-2", makeDocument("hp-2", 10), 10));
    await sql`update vector_index_tables set rows_since_optimize = 0, last_optimized_at = now(),
      history_prune_due_at = now() - interval '1 second' where table_key = ${key}`;
    expect(await queue({ maintain, maintenance: background, pool }).sweepDueMaintenance()).toBe(1);
    await pool.idle();
    const [row] = await sql<{ pending: boolean }[]>`select history_prune_due_at > now() as pending from vector_index_tables where table_key = ${key}`;
    expect(row!.pending).toBe(true);
  }, 30_000);

  it("background mode returns once rows are committed and runs maintenance in the pool", async () => {
    const pool = new KeyedTaskPool({ concurrency: 1, log: () => undefined });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const maintain = vi.fn(async () => {
      await hold;
      return { ok: true, rows: 3, optimizedMs: 1, indexCreated: false };
    });
    const maintenance = { enabled: true, vectorIndexMinRows: 1_000_000, optimizeEveryRows: 1, optimizeIntervalMs: 3_600_000 };
    const outcome = await queue({ maintain, maintenance, pool }).indexDocument(job("bg-1", makeDocument("bg-1", 3), 3));
    // The document completed while optimize is still running (or not yet started).
    expect(outcome).toMatchObject({ drains: 1, maintenance: null, maintenanceScheduled: true });
    expect(await tableRows()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "bg-1-000" })]));
    release();
    await pool.idle();
    expect(maintain).toHaveBeenCalledTimes(1);
    const key = lanceTableKey(dir, TABLE);
    const [row] = await sql<{ rows_since_optimize: string; maint_holder: string | null }[]>`
      select rows_since_optimize, maint_holder from vector_index_tables where table_key = ${key}`;
    expect(row).toMatchObject({ maint_holder: null });
    expect(Number(row!.rows_since_optimize)).toBe(0);
    // A closed pool (shutdown) refuses new checks; the counters stay due in Postgres.
    await pool.drain(1_000);
    const late = await queue({ maintain, maintenance, pool }).indexDocument(job("bg-2", makeDocument("bg-2", 2), 2));
    expect(late.maintenanceScheduled).toBe(false);
    const [after] = await sql<{ rows_since_optimize: string }[]>`select rows_since_optimize from vector_index_tables where table_key = ${key}`;
    expect(Number(after!.rows_since_optimize)).toBe(2);
  }, 30_000);

  it("applies the cadence in SQL: commits trigger, the minimum interval debounces, the sweep finds due tables", async () => {
    const pool = new KeyedTaskPool({ concurrency: 2, log: () => undefined });
    const maintain = vi.fn(async () => ({ ok: true, rows: 1, optimizedMs: 1, indexCreated: false }));
    const maintenance = {
      enabled: true, vectorIndexMinRows: 1_000_000,
      optimizeEveryRows: 1_000, optimizeEveryCommits: 3, optimizeIntervalMs: 3_600_000, optimizeMinIntervalMs: 60_000,
    };
    const q = queue({ maintain, maintenance, pool });
    await q.indexDocument(job("sq-1", makeDocument("sq-1", 2), 2));
    const key = lanceTableKey(dir, TABLE);
    await pool.idle();
    const runsAfterFirst = maintain.mock.calls.length;
    // Many commits but optimized moments ago: debounced.
    await sql`update vector_index_tables set rows_since_optimize = 5, commits_since_optimize = 9, last_optimized_at = now() where table_key = ${key}`;
    expect(await q.maybeMaintain(key, dir, TABLE)).toBeNull();
    expect(await q.sweepDueMaintenance()).toBe(0);
    // Past the minimum interval, 9 commits >= 3 makes it due; the sweep schedules it.
    await sql`update vector_index_tables set last_optimized_at = now() - interval '2 minutes' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(1);
    await pool.idle();
    expect(maintain.mock.calls.length).toBe(runsAfterFirst + 1);
    const [row] = await sql<{ rows_since_optimize: string; commits_since_optimize: number }[]>`
      select rows_since_optimize, commits_since_optimize from vector_index_tables where table_key = ${key}`;
    expect(Number(row!.rows_since_optimize)).toBe(0);
    expect(Number(row!.commits_since_optimize)).toBe(0);
    // A held maintenance lease hides the table from the sweep (no double run).
    await sql`update vector_index_tables set rows_since_optimize = 5, last_optimized_at = now() - interval '2 hours',
      maint_holder = 'other', maint_expires_at = now() + interval '1 minute' where table_key = ${key}`;
    expect(await q.sweepDueMaintenance()).toBe(0);
  }, 30_000);
});

describe("LanceDbWriteQueue text jobs", () => {
  /** Stand-in for a document's chunk rows in Postgres. */
  const textRows = (documentId: string, chunks: number): LanceTextRecord[] => Array.from({ length: chunks }, (_, index) => ({
    id: `${documentId}-${index.toString().padStart(3, "0")}`, documentId, chunkIndex: index,
    text: `early ${documentId} chunk ${index}`, metadata: { documentId, filename: `${documentId}.pdf` },
  }));
  const textQueue = () => queue({ loadTextRecords: async (row) => textRows(row.documentId, row.recordCount) });
  const vectors = async () => {
    const lance = await connect(dir);
    try {
      const table = await lance.openTable(TABLE);
      try {
        return new Map((await table.query().select(["id", "text", "vector"]).toArray()).map((row) => [row.id as string, row]));
      } finally { table.close(); }
    } finally { lance.close(); }
  };

  it("commits text rows and vector rows of one drain, and the vector job then fills the text rows", async () => {
    const q = textQueue();
    const vectorKey = makeDocument("doc-v", 2);
    const outcomes = await Promise.all([
      q.indexDocument({ ...job("doc-t", "", 3), textDimensions: DIMS }),
      q.indexDocument(job("doc-v", vectorKey, 2)),
    ]);
    expect(outcomes.every((outcome) => !outcome.superseded)).toBe(true);
    let rows = await vectors();
    expect(rows.size).toBe(5);
    expect(rows.get("doc-t-000")).toMatchObject({ text: "early doc-t chunk 0", vector: null });
    expect(rows.get("doc-v-000")?.vector).not.toBeNull();

    // The document's vector job reuses its outbox row and upserts the same ids.
    await q.indexDocument(job("doc-t", makeDocument("doc-t", 3, "embedded"), 3));
    rows = await vectors();
    expect(rows.size).toBe(5);
    expect(rows.get("doc-t-002")?.text).toBe("embedded doc-t chunk 2");
    expect([...rows.values()].every((row) => row.vector !== null)).toBe(true);
    expect(await sql`select count(*)::int as n from vector_index_outbox where document_id = 'doc-t'`).toEqual([{ n: 1 }]);
  });

  it("reports a text job the vector job replaced before anyone drained it", async () => {
    const q = textQueue();
    const tableKey = lanceTableKey(dir, TABLE);
    // Another process holds the write lease, so the text job waits in the outbox.
    await sql`insert into vector_index_tables (table_key, lance_uri, lance_table, write_holder, write_expires_at)
              values (${tableKey}, ${dir}, ${TABLE}, 'other', now() + interval '5 seconds')`;
    const waiting = q.indexDocument({ ...job("doc-s", "", 2), textDimensions: DIMS });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await q.enqueue(tableKey, job("doc-s", makeDocument("doc-s", 2), 2));
    expect((await waiting).superseded).toBe(true);
  });

  it("never replaces the document's pending vector job with a text job", async () => {
    const q = textQueue();
    const tableKey = lanceTableKey(dir, TABLE);
    await sql`insert into vector_index_tables (table_key, lance_uri, lance_table, write_holder, write_expires_at)
              values (${tableKey}, ${dir}, ${TABLE}, 'other', now() + interval '5 seconds')`;
    const vector = await q.enqueue(tableKey, job("doc-p", makeDocument("doc-p", 2), 2));
    expect((await q.indexDocument({ ...job("doc-p", "", 2), textDimensions: DIMS })).superseded).toBe(true);
    expect(await sql`select generation, status, artifact_key from vector_index_outbox where document_id = 'doc-p'`)
      .toEqual([{ generation: vector!.generation, status: "pending", artifact_key: "artifacts/doc-p.json" }]);
  });

  it("fails a text job whose chunks no longer match the count it was enqueued with", async () => {
    const q = queue({
      loadTextRecords: async (row) => textRows(row.documentId, row.recordCount - 1),
      settings: { pollMinMs: 5, pollMaxMs: 40, leaseTtlMs: 5_000, maxAttempts: 1 },
    });
    await expect(q.indexDocument({ ...job("doc-short", "", 3), textDimensions: DIMS })).rejects.toThrow(/expected 3 chunks, found 2/);
  });

  it("keeps a written text job past the outbox prune: it is the record of where the rows live", async () => {
    const q = queue({
      loadTextRecords: async (row) => textRows(row.documentId, row.recordCount),
      maintenance: { enabled: true, mode: "inline", vectorIndexMinRows: 1_000_000, optimizeEveryRows: 1, optimizeIntervalMs: 0 },
    });
    await q.indexDocument({ ...job("doc-t", "", 1), textDimensions: DIMS });
    await q.indexDocument(job("doc-v", makeDocument("doc-v", 1), 1));
    await sql`update vector_index_outbox set written_at = now() - interval '2 days'`;
    await sql`update vector_index_tables set rows_since_optimize = 10, maint_expires_at = now() - interval '1 second', last_optimized_at = null`;
    expect(await q.maybeMaintain(lanceTableKey(dir, TABLE), dir, TABLE)).toMatchObject({ ok: true });
    expect((await sql`select document_id from vector_index_outbox order by document_id`).map((row) => row.document_id)).toEqual(["doc-t"]);
  });

  it("fails a text job on a queue that cannot load text rows, leaving other documents to commit", async () => {
    const q = queue({ settings: { pollMinMs: 5, pollMaxMs: 40, leaseTtlMs: 5_000, maxAttempts: 1 } });
    const [text, vector] = await Promise.allSettled([
      q.indexDocument({ ...job("doc-t", "", 1), textDimensions: DIMS }),
      q.indexDocument(job("doc-v", makeDocument("doc-v", 1), 1)),
    ]);
    expect(text.status).toBe("rejected");
    expect(vector.status).toBe("fulfilled");
    expect((await tableRows()).map((row) => row.id)).toEqual(["doc-v-000"]);
  });
});

describe("lanceDbMaintenanceSettings write-path tuning", () => {
  it("defaults to the queued writer with 10-minute version retention", async () => {
    const { lanceDbMaintenanceSettings, DEFAULT_LANCEDB_CADENCE } = await import("../stages/lancedb-maintenance.js");
    const defaults = lanceDbMaintenanceSettings(new URLSearchParams(), {});
    expect(defaults).toMatchObject({ writeMode: "queued", versionRetentionMs: 600_000, vectorIndexMinRows: 1_000, optimizeEveryRows: DEFAULT_LANCEDB_CADENCE.optimizeEveryRows, queueBatchDocuments: 256 });
    const tuned = lanceDbMaintenanceSettings(new URLSearchParams("writeMode=direct&versionRetentionMinutes=30&queueBatchRecords=5000"), {});
    expect(tuned).toMatchObject({ writeMode: "direct", versionRetentionMs: 1_800_000, queueBatchRecords: 5_000 });
    expect(lanceDbMaintenanceSettings(new URLSearchParams("writeMode=direct"), { LANCEDB_WRITE_MODE: "queued" }).writeMode).toBe("queued");
  });
});
