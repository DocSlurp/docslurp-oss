import { randomUUID } from "node:crypto";

import postgres from "postgres";
import type { Sql } from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";

import { Store } from "../db/store.js";
import { completeMaterializeRun, runMaterializeRange } from "../deferred/materialize-activity.js";
import type { PageMaterializerOps } from "../deferred/materialize-pages.js";
import { ensurePageRows } from "../deferred/page-ledger.js";

/**
 * A deferred page publication and a run's cancel are ordered by the run row lock: once its vectors are written, the
 * publication takes the run FOR NO KEY UPDATE (the lock every update of the run takes) and checks the run is still live
 * (migration 0205), holding the lock to commit. A cancel that committed while the vectors were written refuses the
 * publication (rolled back, its vectors deleted); a cancel still uncommitted is waited for, then read. Never a publication
 * that commits after its run was cancelled.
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
              where wait_event_type = 'Lock' and query like '%docslurp_assert_run_live%' and query like '%for no key update%'`;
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
