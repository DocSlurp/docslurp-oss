import { randomUUID } from "node:crypto";

import postgres from "postgres";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { recordMaterializedPageFee } from "../db/page-base-fee.js";
import { Store } from "../db/store.js";
import { completeMaterializeRun, runMaterializeRange } from "../deferred/materialize-activity.js";
import type { PageMaterializerOps } from "../deferred/materialize-pages.js";
import { ensurePageRows } from "../deferred/page-ledger.js";

/**
 * A deferred page publication and a run's cancel are ordered by the run row lock: once its vectors are written, the
 * publication takes, in the canonical order, its projects (key share), the run row (FOR UPDATE when it bills) and then
 * the document, and checks the run is still live with no cancel requested (migration 0205), holding the locks to commit.
 * A cancel that committed while the vectors were written refuses the publication (rolled back, its vectors deleted); a
 * cancel still uncommitted is waited for, then read. Never a publication that commits after its run was cancelled, and
 * never a deadlock with a writer that locks the run and then the document (a failure, a policy refusal) or a project
 * delete (which cascades through runs and documents).
 */
const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";

const LONG = "Leather jacket order 4471: 1,200 jackets in matte black, shipped with the bulk GPU manifest for the spring tour.";

let pg: postgres.Sql;
let store: Store;
let sql: Sql;

beforeAll(async () => {
  if (!enabled) return;
  pg = postgres(url, { max: 4, onnotice: () => {} });
  store = new Store(url, 60_000, { poolMax: 2, workerSlots: { ttlMs: 60_000, globalCap: 0, defaultOrgSlots: 2 } });
  sql = (store as unknown as { sql: Sql }).sql;
}, 60_000);

const seeded: Array<{ user: string; org: string; project: string }> = [];

afterAll(async () => {
  await store?.close();
  // Leave nothing behind for the other files sharing this database (their plans and counts see every row).
  for (const ids of seeded) {
    await pg`delete from usage_events where project_id = ${ids.project} or org_id = ${ids.org}`;
    await pg`delete from projects where id = ${ids.project}`;
    await pg`delete from organizations where id = ${ids.org}`;
    await pg`delete from "user" where id = ${ids.user}`;
  }
  await pg?.end();
});

async function seed() {
  const p = randomUUID();
  const ids = { user: `${p}-u`, org: `${p}-o`, project: `${p}-w`, upload: `${p}-up`, run: `${p}-m`, doc: `${p}-d` };
  seeded.push(ids);
  await pg`insert into "user" (id, name, email) values (${ids.user}, 'MVIDIA ops', ${`${ids.user}@example.com`})`;
  await pg`insert into organizations (id, name, slug, created_by_user_id) values (${ids.org}, 'MVIDIA', ${ids.org}, ${ids.user})`;
  await pg`insert into projects (id, org_id, user_id, name, pipeline)
    values (${ids.project}, ${ids.org}, ${ids.user}, 'Shipping manifests', ${pg.json({ quality: "auto", ladder: { maxRung: "intelligent" } })})`;
  await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
    values (100, ${ids.upload}, ${ids.org}, ${ids.user}, ${ids.project}, 'upload', 'processing', 'extract', ${pg.json({ indexingMode: "map" })}, 1),
           (100, ${ids.run}, ${ids.org}, ${ids.user}, ${ids.project}, 'materialize', 'processing', 'materialize', '{}', 1)`;
  await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, indexing_mode,
      page_count_source, parse_source_scan_version, parse_source_sha256)
    values (${ids.doc}, ${ids.org}, ${ids.user}, ${ids.project}, ${ids.upload}, 'manifest.pdf', 'application/pdf', ${`k-${ids.doc}`}, 'processing', 4, 'map',
      'counted', 1, repeat('0', 64))`;
  await ensurePageRows(sql, ids.doc, 4);
  return ids;
}

const ops: Partial<PageMaterializerOps> = {
  async extractText(_d, range) { return Array.from({ length: range.last - range.first + 1 }, () => LONG); },
  async embed(args) { return { vectors: args.chunks.map(() => Array.from({ length: args.profile.dimensions }, () => 0.1)), totalTokens: 10 } as never; },
  async writeVectors() {},
  async deleteVectors() {},
};

const deps = (materializerOps: Partial<PageMaterializerOps>) => ({
  store, sql,
  materializer: { storage: { uri: (key: string) => `s3://test-bucket/${key}` } as never, runner: {} as never, ops: materializerOps,
    config: { lancedb: { root: "/tmp/none", storageOptions: undefined, params: new URLSearchParams() }, defaultInferenceLane: "balanced", vectorBackends: ["lancedb"] } as never },
});

const input = (runId: string, documentId: string) => ({ runId, documentId, pages: [1, 2], reason: "query" as const, sessionId: null, maxCredits: 100 });

const published = async (documentId: string) => (await pg<{ indexed: number; chunks: number; pages: number }[]>`select
  (select count(*)::int from document_page_states where document_id = ${documentId} and state = 'indexed') as indexed,
  (select count(*)::int from document_chunks where document_id = ${documentId}) as chunks,
  (select count(*)::int from document_pages where document_id = ${documentId}) as pages`)[0]!;

it.skipIf(!enabled)("a cancel that commits while the publication writes vectors refuses it: nothing published, the vectors deleted", async () => {
  const ids = await seed();
  const written: string[] = [];
  const deleted: string[] = [];
  const writing: Partial<PageMaterializerOps> = {
    ...ops,
    async writeVectors(_uri, _table, rows) {
      written.push(...rows.map((row) => row.id));
      // A separate connection: the publication has not locked the run yet, so the cancel commits at once.
      await pg`update project_runs set status = 'cancelled', control_state = 'cancelled' where id = ${ids.run}`;
    },
    async deleteVectors(_uri, _table, rowIds) { deleted.push(...rowIds); },
  };
  const error = await runMaterializeRange(deps(writing) as never, input(ids.run, ids.doc)).catch((caught: unknown) => caught);
  expect((error as { type?: string }).type).toBe("StaleExecution");
  expect(written.length).toBeGreaterThan(0);
  expect(deleted.sort()).toEqual([...written].sort());
  expect(await published(ids.doc)).toEqual({ indexed: 0, chunks: 0, pages: 0 });
  await completeMaterializeRun(sql as never, ids.run, { indexed: [1, 2], blocked: [], failed: [], costCredits: 0 });
  expect((await pg<{ status: string }[]>`select status from project_runs where id = ${ids.run}`)[0]!.status).toBe("cancelled");
}, 60_000);

it.skipIf(!enabled)("a publication that reaches the run lock while a cancel is uncommitted waits for it, then publishes nothing", async () => {
  const ids = await seed();
  {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let holder: Promise<unknown> = Promise.resolve();
    let publicationWaited = false;
    const deleted: string[] = [];
    const ending: Partial<PageMaterializerOps> = {
      ...ops,
      async writeVectors() {
        // The cancel updates the run row and stays uncommitted while the publication goes on to lock it.
        let locked!: () => void;
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        holder = pg.begin(async (tx) => {
          await tx`update project_runs set status = 'cancelled', control_state = 'cancelled' where id = ${ids.run}`;
          locked();
          await held;
        });
        await lockTaken;
        // Commit the cancel once the publication waits on the run row.
        void (async () => {
          const until = Date.now() + 10_000;
          while (Date.now() < until) {
            const [row] = await pg<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
              where wait_event_type = 'Lock' and query like '%docslurp_assert_stage_write%' and query like '%for update%'`;
            if (row!.n > 0) { publicationWaited = true; break; }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          release();
        })();
      },
      async deleteVectors(_uri, _table, rowIds) { deleted.push(...rowIds); },
    };
    const error = await runMaterializeRange(deps(ending) as never, input(ids.run, ids.doc)).catch((caught: unknown) => caught);
    await holder;
    expect(publicationWaited).toBe(true);
    expect((error as { type?: string }).type).toBe("StaleExecution");
    expect(deleted.length).toBeGreaterThan(0);
    expect(await published(ids.doc)).toEqual({ indexed: 0, chunks: 0, pages: 0 });
  }
}, 60_000);

/** Waits (up to 10 s) until a backend waits on a row lock in a statement matching every pattern. */
async function waitsOnLock(...patterns: string[]): Promise<boolean> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const rows = await pg<{ query: string }[]>`select query from pg_stat_activity where wait_event_type = 'Lock'`;
    if (rows.some((row) => patterns.every((pattern) => row.query.toLowerCase().includes(pattern)))) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

const billed = async (runId: string) => (await pg<{ n: number }[]>`
  select count(*)::int as n from usage_events where run_id = ${runId} and metric like 'ingest-page-%'`)[0]!.n;

it.skipIf(!enabled)("a cancel requested mid-range stops the materialize run: no further claim, publication or fee, and it ends cancelled", async () => {
  const ids = await seed();
  const deleted: string[] = [];
  const requesting: Partial<PageMaterializerOps> = {
    ...ops,
    // An operator's cancel of a running run (the API writes cancel_requested and leaves the run processing).
    async writeVectors() { await pg`update project_runs set control_state = 'cancel_requested' where id = ${ids.run}`; },
    async deleteVectors(_uri, _table, rowIds) { deleted.push(...rowIds); },
  };
  const error = await runMaterializeRange(deps(requesting) as never, input(ids.run, ids.doc)).catch((caught: unknown) => caught);
  expect((error as { type?: string }).type).toBe("StaleExecution");
  expect(deleted.length).toBeGreaterThan(0);
  expect(await published(ids.doc)).toEqual({ indexed: 0, chunks: 0, pages: 0 });
  expect(await billed(ids.run)).toBe(0);
  // The next range claims nothing: the pages stay free for another run.
  const next = await runMaterializeRange(deps(ops) as never, { ...input(ids.run, ids.doc), pages: [3, 4] }).catch((caught: unknown) => caught);
  expect((next as { type?: string }).type).toBe("StaleExecution");
  expect((await pg<{ n: number }[]>`select count(*)::int as n from document_page_states
    where document_id = ${ids.doc} and page_number in (3, 4) and claimed_by_run is not null`)[0]!.n).toBe(0);
  // Nor does a fee land under the run lock.
  await expect(recordMaterializedPageFee(sql as never, ids.run, ids.doc, [1, 2])).rejects.toMatchObject({ code: "55000" });
  expect(await billed(ids.run)).toBe(0);
  // The workflow's completion is where the cancel lands: cancelled, never completed.
  await completeMaterializeRun(sql as never, ids.run, { indexed: [], blocked: [], failed: [], costCredits: 0 });
  expect((await pg<{ status: string; control_state: string }[]>`select status, control_state from project_runs where id = ${ids.run}`)[0])
    .toEqual({ status: "failed", control_state: "cancelled" });
}, 60_000);

describe.each([
  // store.failRun and the API's policy refusal: the run row, then its documents.
  ["a run failure", (ids: { run: string; doc: string }) => async (tx: postgres.TransactionSql) => {
    await tx`update project_runs set status = 'failed', error = 'MVIDIA manifest run failed' where id = ${ids.run}`;
    return async () => { await tx`update documents set status = 'failed' where id = ${ids.doc}`; };
  }, ["docslurp_assert_stage_write", "for update"]],
  ["a policy refusal", (ids: { run: string; doc: string }) => async (tx: postgres.TransactionSql) => {
    await tx`select id from project_runs where id = ${ids.run} for update`;
    await tx`update project_runs set status = 'failed', control_state = null, error = 'policy refused' where id = ${ids.run}`;
    return async () => { await tx`update documents set status = 'failed' where id = ${ids.doc}`; };
  }, ["docslurp_assert_stage_write", "for update"]],
  // A project delete: the project row, then (cascading) its runs and documents.
  ["a project delete", (ids: { project: string }) => async (tx: postgres.TransactionSql) => {
    await tx`delete from projects where id = ${ids.project}`;
    return async () => {};
  }, ["for key share"]],
] as const)("a publication racing %s", (_label, contender, waitPatterns) => {
  it.skipIf(!enabled)("never deadlocks: the contender commits and the publication publishes nothing", async () => {
    const ids = await seed();
    const deleted: string[] = [];
    let outcome: Promise<{ ok: boolean; code?: string }> = Promise.resolve({ ok: true });
    let waited = false;
    const racing: Partial<PageMaterializerOps> = {
      ...ops,
      async writeVectors() {
        let started!: () => void;
        const first = new Promise<void>((resolve) => { started = resolve; });
        outcome = pg.begin(async (tx) => {
          const second = await (contender as (ids: unknown) => (tx: postgres.TransactionSql) => Promise<() => Promise<void>>)(ids)(tx);
          started();
          // Its second step only once the publication waits on a lock it holds.
          waited = await waitsOnLock(...waitPatterns);
          await second();
        }).then(() => ({ ok: true }), (error: { code?: string }) => ({ ok: false, code: error.code }));
        await first;
      },
      async deleteVectors(_uri, _table, rowIds) { deleted.push(...rowIds); },
    };
    const error = await runMaterializeRange(deps(racing) as never, input(ids.run, ids.doc)).catch((caught: unknown) => caught);
    expect(await outcome).toEqual({ ok: true });
    expect(waited).toBe(true);
    expect((error as { type?: string }).type).toBe("StaleExecution");
    expect(deleted.length).toBeGreaterThan(0);
    expect(await published(ids.doc)).toEqual({ indexed: 0, chunks: 0, pages: 0 });
    expect(await billed(ids.run)).toBe(0);
  }, 60_000);
});
