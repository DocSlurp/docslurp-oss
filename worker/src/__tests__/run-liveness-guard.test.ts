import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { Store } from "../db/store.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * A workflow that outlives its run (a policy refusal whose workflow cancel failed, or was given up after its age limit)
 * must not revive or publish the run's documents: every stage and document write is refused as a stale execution
 * (docslurp_assert_run_live, migration 0205), with nothing written.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let url: string;

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@x');
    insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'MVIDIA', 'mvidia', 'u1');
    insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'Leather jacket orders');
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
      values (100, 'run-gone', 'o1', 'u1', 'w', 'upload', 'processing', 'embed', '{}', 1);
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d-gone', 'o1', 'u1', 'w', 'run-gone', 'manifest.pdf', 'application/pdf', 'k1', 'processing', 1);
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  url = `postgres://postgres@127.0.0.1:${served.port}/postgres`;
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await db?.close();
});

beforeEach(async () => {
  await db.exec(`update project_runs set status = 'processing', control_state = null where id = 'run-gone';
    update documents set status = 'processing' where id = 'd-gone';
    delete from document_run_stage_states where run_id = 'run-gone'; delete from project_run_stage_states where run_id = 'run-gone';
    delete from vector_indexes where document_id = 'd-gone';`);
});

async function withStore<T>(fn: (store: Store) => Promise<T>): Promise<T> {
  const store = new Store(url, 60_000, { poolMax: 1 });
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

const state = async () => ({
  doc: (await db.query<{ status: string }>(`select status from documents where id = 'd-gone'`)).rows[0]?.status,
  docStages: Number((await db.query<{ n: number }>(`select count(*)::int as n from document_run_stage_states where run_id = 'run-gone'`)).rows[0]?.n),
  runStages: Number((await db.query<{ n: number }>(`select count(*)::int as n from project_run_stage_states where run_id = 'run-gone'`)).rows[0]?.n),
  vectors: Number((await db.query<{ n: number }>(`select count(*)::int as n from vector_indexes where document_id = 'd-gone'`)).rows[0]?.n),
});

it.each([
  // Refused on policy, its workflow cancel given up after PARKED_CANCEL_MAX_AGE (the reviewer's state), or still pending.
  ["failed", "cancelled"],
  ["failed", "cancel_requested"],
  ["completed", null],
  ["processing", "cancelled"],
  ["processing", "dead-letter"],
] as const)("a run %s with control state %s takes no stage or document write: stale, nothing written", async (status, control) => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone");
    await db.exec(`update project_runs set status = '${status}', control_state = ${control === null ? "null" : `'${control}'`} where id = 'run-gone';
      update documents set status = 'cancelled' where id = 'd-gone';`);
    await expect(store.startRunStage(live, "index")).rejects.toBeInstanceOf(StaleExecutionError);
    await expect(store.startDocumentStage(live, "d-gone", "index")).rejects.toBeInstanceOf(StaleExecutionError);
    live.vectorIndexes.push({ documentId: "d-gone", backend: "lancedb", bucket: "b", path: "p/d-gone/m", embeddingModel: "m", dimension: 4, indexConfigHash: "h-m" } as never);
    await expect(store.completeDocumentStage(live, "d-gone", "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
    await expect(store.completeDocumentStage(live, "d-gone", "embed", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
  });
  expect(await state()).toEqual({ doc: "cancelled", docStages: 0, runStages: 0, vectors: 0 });
});

it("a live run, including one whose user cancel is still winding down, takes them as before", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone");
    await store.startRunStage(live, "index");
    await store.startDocumentStage(live, "d-gone", "index");
    // A user's cancel lets documents already in flight finish (billed once): not refused.
    await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone'`);
    await store.completeDocumentStage(live, "d-gone", "index", "", {});
  });
  expect(await state()).toMatchObject({ doc: "completed", docStages: 1, runStages: 1 });
});
