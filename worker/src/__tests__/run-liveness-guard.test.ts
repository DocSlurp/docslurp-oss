import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { Store } from "../db/store.js";
import { runDocumentStage } from "../pipeline/checkpoints.js";
import { chargeDocumentFeature } from "../pipeline/feature-charges.js";
import { featureCredits } from "@docslurp/shared";
import { loadRunState } from "../pipeline/stage-execution.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * A workflow that outlives its run (a policy refusal whose workflow cancel failed, or was given up after its age limit)
 * must not revive or publish the run's documents: every stage and document write is refused as a stale execution
 * (docslurp_assert_stage_write, migration 0205), with nothing written.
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
    delete from vector_indexes where document_id = 'd-gone'; update documents set index_config_hash = null where id = 'd-gone';`);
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
  // Saved but never admitted (no credits or budget): only queued and processing runs take stage writes.
  ["blocked", null],
] as const)("a run %s with control state %s takes no stage or document write: stale, nothing written", async (status, control) => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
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
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.startRunStage(live, "index");
    await store.startDocumentStage(live, "d-gone", "index");
    // A user's cancel lets documents already in flight finish (billed once): not refused.
    await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone'`);
    await store.completeDocumentStage(live, "d-gone", "index", "", {});
  });
  expect(await state()).toMatchObject({ doc: "completed", docStages: 1, runStages: 1 });
});

it("a run row deleted mid-stage publishes nothing: the index completion still reaches the guard and is stale", async () => {
  await db.exec(`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
      values (100, 'run-deleted', 'o1', 'u1', 'w', 'upload', 'processing', 'index', '{}', 1);
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d-deleted', 'o1', 'u1', 'w', 'run-deleted', 'manifest.pdf', 'application/pdf', 'k-del', 'processing', 1);`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-deleted", { adoptCurrentExecution: true });
    await store.startDocumentStage(live, "d-deleted", "index");
    // documents.run_id is ON DELETE SET NULL: the document row stays.
    await db.exec(`delete from project_runs where id = 'run-deleted'`);
    live.vectorIndexes.push({ documentId: "d-deleted", backend: "lancedb", bucket: "b", path: "p/d-deleted/m", embeddingModel: "m", dimension: 4, indexConfigHash: "h-m" } as never);
    await expect(store.completeDocumentStage(live, "d-deleted", "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
    await expect(store.completeDocumentStage(live, "d-deleted", "embed", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
    await expect(store.startDocumentStage(live, "d-deleted", "embed")).rejects.toBeInstanceOf(StaleExecutionError);
  });
  const [row] = (await db.query<{ status: string; vectors: number }>(`select status, (select count(*)::int from vector_indexes where document_id = 'd-deleted') as vectors from documents where id = 'd-deleted'`)).rows;
  expect(row).toEqual({ status: "processing", vectors: 0 });
});

it("a superseded reindex run (cancel requested, unfinished documents cancelled) starts nothing and revives no document", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    // cancelInFlightReindexRuns: the run stays processing with a cancel requested; its unfinished documents are cancelled.
    await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone';
      update documents set status = 'cancelled' where id = 'd-gone';`);
    await expect(store.startRunStage(live, "index")).rejects.toBeInstanceOf(StaleExecutionError);
    await expect(store.startDocumentStage(live, "d-gone", "index")).rejects.toBeInstanceOf(StaleExecutionError);
    live.vectorIndexes.push({ documentId: "d-gone", backend: "lancedb", bucket: "b", path: "p/d-gone/m", embeddingModel: "m", dimension: 4, indexConfigHash: "h-m" } as never);
    await expect(store.completeDocumentStage(live, "d-gone", "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
  });
  expect(await state()).toEqual({ doc: "cancelled", docStages: 0, runStages: 0, vectors: 0 });
});

it("a cancelled document is never revived, even when its stage was already in flight", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.startDocumentStage(live, "d-gone", "embed");
    await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone';
      update documents set status = 'cancelled' where id = 'd-gone';`);
    await expect(store.completeDocumentStage(live, "d-gone", "embed", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
  });
  expect((await state()).doc).toBe("cancelled");
});

it("a delayed user cancel: the stage in flight completes, nothing new starts", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.startRunStage(live, "embed");
    await store.startDocumentStage(live, "d-gone", "embed");
    // The cancel is recorded; its workflow signal is late, so the workflow carries on.
    await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone'`);
    await store.completeDocumentStage(live, "d-gone", "embed", "", {});
    // The next stage is never started, for the run or the document; one never started is never completed.
    await expect(store.startRunStage(live, "index")).rejects.toBeInstanceOf(StaleExecutionError);
    await expect(store.startDocumentStage(live, "d-gone", "index")).rejects.toBeInstanceOf(StaleExecutionError);
    live.vectorIndexes.push({ documentId: "d-gone", backend: "lancedb", bucket: "b", path: "p/d-gone/m", embeddingModel: "m", dimension: 4, indexConfigHash: "h-m" } as never);
    await expect(store.completeDocumentStage(live, "d-gone", "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
  });
  expect(await state()).toEqual({ doc: "embed", docStages: 1, runStages: 1, vectors: 0 });
});

it("a refused index completion leaves no buffered vectors behind: a later progress flush publishes nothing", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.startRunStage(live, "index");
    await store.startDocumentStage(live, "d-gone", "index");
    // The index stage buffered its registration (index-vectors), then the run was refused on policy and the document
    // cancelled before the completion committed.
    live.vectorIndexes.push({ documentId: "d-gone", backend: "lancedb", bucket: "b", path: "p/d-gone/m", embeddingModel: "m", dimension: 4, indexConfigHash: "h-refused" } as never);
    await db.exec(`update project_runs set status = 'failed', control_state = 'cancel_requested' where id = 'run-gone';
      update documents set status = 'cancelled' where id = 'd-gone';`);
    await expect(store.completeDocumentStage(live, "d-gone", "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
    expect(live.vectorIndexes).toEqual([]);
    await store.updateProgress(live).catch(() => undefined);
  });
  expect(await state()).toMatchObject({ doc: "cancelled", vectors: 0 });
  expect((await db.query<{ h: string | null }>(`select index_config_hash as h from documents where id = 'd-gone'`)).rows[0]?.h).toBeNull();
});

it("a document stage failure never turns a cancelled document into a failed one", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone';
      update documents set status = 'cancelled' where id = 'd-gone';`);
    await store.failDocumentStage(live, "d-gone", "embed", "embedding host refused the batch").catch(() => undefined);
  });
  expect((await state()).doc).toBe("cancelled");
});

const buffered = (hash: string) => ({ documentId: "d-gone", backend: "lancedb", bucket: "b", path: "p/d-gone/m", embeddingModel: "m", dimension: 4, indexConfigHash: hash } as never);
const indexHash = async () => (await db.query<{ h: string | null }>(`select index_config_hash as h from documents where id = 'd-gone'`)).rows[0]?.h ?? null;

it.each([
  // An index stage interrupted (activity cancelled, storage error) after buffering its registration, on a run refused on
  // policy, a run that was never admitted, or a live run whose document was cancelled: the progress flush publishes nothing.
  ["failed", "cancel_requested", "cancelled"],
  ["blocked", null, "cancelled"],
  ["blocked", null, "processing"],
  ["processing", null, "cancelled"],
] as const)("a progress flush on a %s run (control %s) with a %s document publishes no vector and no index hash", async (status, control, doc) => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    live.vectorIndexes.push(buffered("h-flush"));
    await db.exec(`update project_runs set status = '${status}', control_state = ${control === null ? "null" : `'${control}'`} where id = 'run-gone';
      update documents set status = '${doc}' where id = 'd-gone';`);
    await store.updateProgress(live).catch(() => undefined);
  });
  expect(await state()).toMatchObject({ doc, vectors: 0 });
  expect(await indexHash()).toBeNull();
  // Nor does the flush revive the run.
  expect((await db.query<{ status: string }>(`select status from project_runs where id = 'run-gone'`)).rows[0]?.status).toBe(status);
});

it("a progress flush on a live run still publishes a live document's vectors and hash", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    live.vectorIndexes.push(buffered("h-live"));
    await store.updateProgress(live);
  });
  expect(await state()).toMatchObject({ doc: "processing", vectors: 1 });
  expect(await indexHash()).toBe("h-live");
});

it("a document stage failure on a run that is no longer live is stale and records nothing", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await db.exec(`update project_runs set status = 'blocked' where id = 'run-gone'`);
    await expect(store.failDocumentStage(live, "d-gone", "embed", "embedding host refused the batch")).rejects.toBeInstanceOf(StaleExecutionError);
  });
  expect(await state()).toMatchObject({ doc: "processing", docStages: 0 });
});

it("a stage refused as stale still settles the usage it already spent, once, and publishes nothing", async () => {
  await db.exec(`delete from usage_events where run_id = 'run-gone'`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    // The stage name only keys the checkpoint rows here (quarantine reads no parse decision).
    await store.startRunStage(live, "quarantine");
    await store.startDocumentStage(live, "d-gone", "quarantine");
    const document = live.documents.find((candidate) => candidate.id === "d-gone")!;
    await expect(runDocumentStage(live, document, "quarantine", "quarantine", "scanning", async () => {
      // The stage made a paid call and buffered its registration; meanwhile a second settings edit superseded the run
      // (cancelInFlightReindexRuns: cancel requested, unfinished documents cancelled).
      live.usageLedger.enqueue({ provider: "docslurp", model: "local-compute", metric: "worker-stage", amount: 1, unit: "stage", costCents: 0.25, metadata: { documentId: "d-gone" } } as never);
      live.vectorIndexes.push(buffered("h-superseded"));
      await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone';
        update documents set status = 'cancelled' where id = 'd-gone';`);
      return {};
    })).rejects.toBeInstanceOf(StaleExecutionError);
    expect(live.usageLedger.pendingCount).toBe(0);
  });
  const usage = (await db.query<{ n: number }>(`select count(*)::int as n from usage_events where run_id = 'run-gone'`)).rows[0]?.n;
  expect(usage).toBe(1);
  expect(await state()).toMatchObject({ doc: "cancelled", vectors: 0 });
  expect(await indexHash()).toBeNull();
});

it("a stale stage's settled feature charge is not charged again when the stage reruns in another window order", async () => {
  await db.exec(`delete from usage_events where run_id = 'run-gone'; update project_runs set artifacts = '{}'::jsonb where id = 'run-gone'`);
  // Structured fields read a 25-page manifest in windows; each finished window raises the charge to the pages read so far.
  const manifest = { id: "d-gone", pageCount: 25, pageCountSource: "counted" as const };
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.startRunStage(live, "quarantine");
    await store.startDocumentStage(live, "d-gone", "quarantine");
    const document = live.documents.find((candidate) => candidate.id === "d-gone")!;
    await expect(runDocumentStage(live, document, "quarantine", "quarantine", "scanning", async () => {
      chargeDocumentFeature(live, manifest, "structuredFields", { read: 9, total: 25 });
      chargeDocumentFeature(live, manifest, "structuredFields", { read: 17, total: 25 });
      await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone';
        update documents set status = 'cancelled' where id = 'd-gone';`);
      return {};
    })).rejects.toBeInstanceOf(StaleExecutionError);
  });
  // The same run is retried (its stage reruns); concurrent windows finish in another order.
  await db.exec(`update project_runs set control_state = null where id = 'run-gone'; update documents set status = 'processing' where id = 'd-gone';`);
  await withStore(async (store) => {
    const retry = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    for (const read of [8, 16, 25]) chargeDocumentFeature(retry, manifest, "structuredFields", { read, total: 25 });
    await store.updateProgress(retry);
  });
  const [billed] = (await db.query<{ cents: number }>(`select coalesce(sum(cost_cents), 0)::float8 as cents from usage_events
    where run_id = 'run-gone' and metric = 'feature-structured-fields'`)).rows;
  expect(billed!.cents).toBeCloseTo(featureCredits("structuredFields", 25), 9);
});

it("a progress flush keeps the stage of a run cancelled or dead-lettered while processing", async () => {
  for (const control of ["cancelled", "dead-letter"]) {
    await db.exec(`update project_runs set status = 'processing', stage = 'index', control_state = '${control}' where id = 'run-gone'`);
    await withStore(async (store) => {
      const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
      (live as unknown as { stage: string }).stage = "embed";
      await store.updateProgress(live);
    });
    expect((await db.query<{ stage: string; status: string }>(`select stage, status from project_runs where id = 'run-gone'`)).rows[0]).toEqual({ stage: "index", status: "processing" });
  }
});

it("a run that ended completes or fails no run stage; a run winding down still completes the stage in flight", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.startRunStage(live, "index");
    await db.exec(`update project_runs set status = 'failed', control_state = 'cancel_requested' where id = 'run-gone'`);
    await expect(store.completeRunStage(live, "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
    await db.exec(`update project_runs set status = 'blocked', control_state = null where id = 'run-gone'`);
    await expect(store.failRunStage(live, "index", "embedding host refused the batch")).rejects.toBeInstanceOf(StaleExecutionError);
  });
  expect((await db.query<{ status: string }>(`select status from project_run_stage_states where run_id = 'run-gone' and stage_name = 'index'`)).rows[0]?.status).toBe("processing");
  await db.exec(`update project_runs set status = 'processing', control_state = 'cancel_requested' where id = 'run-gone'`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    await store.completeRunStage(live, "index", "", {});
  });
  expect((await db.query<{ status: string }>(`select status from project_run_stage_states where run_id = 'run-gone' and stage_name = 'index'`)).rows[0]?.status).toBe("completed");
});

it("an interrupted index stage publishes none of its document's vectors, also while a user cancel winds the run down", async () => {
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone", { adoptCurrentExecution: true });
    // The stage name only keys the checkpoint rows (quarantine reads no parse decision); the interruption path is the same.
    await store.startRunStage(live, "quarantine");
    await store.startDocumentStage(live, "d-gone", "quarantine");
    const document = live.documents.find((candidate) => candidate.id === "d-gone")!;
    const controller = new AbortController();
    await expect(runDocumentStage(live, document, "quarantine", "quarantine", "scanning", async () => {
      live.vectorIndexes.push(buffered("h-interrupted"));
      await db.exec(`update project_runs set control_state = 'cancel_requested' where id = 'run-gone'`);
      controller.abort(new Error("worker shutting down"));
      throw new Error("worker shutting down");
    }, controller.signal)).rejects.toThrow(/shutting down/);
  });
  expect(await state()).toMatchObject({ doc: "processing", vectors: 0 });
  expect(await indexHash()).toBeNull();
});

it("late usage of a run stored without an org (its project's org) is settled, not dropped", async () => {
  // Inserted with its org, then cleared: a legacy row from before runs carried one (admission refuses a new live run without).
  await db.exec(`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
    values (100, 'run-legacy', 'o1', 'u1', 'w', 'upload', 'processing', 'embed', '{}', 1) on conflict (id) do nothing;
    set session_replication_role = replica; update project_runs set org_id = null where id = 'run-legacy'; set session_replication_role = origin;`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-legacy", { adoptCurrentExecution: true });
    expect(live.run.orgId).toBe("o1");
    live.usageLedger.enqueue({ provider: "docslurp", model: "local-compute", metric: "worker-stage", amount: 1, unit: "stage", costCents: 0.25, metadata: {} } as never);
    // The settle path ignores a stale verdict; what matters is that the usage committed against the project's org.
    await store.flushSummaryUsage(live).catch((error: unknown) => { if (!(error instanceof StaleExecutionError)) throw error; });
    expect(live.usageLedger.pendingCount).toBe(0);
  });
  expect((await db.query<{ n: number }>(`select count(*)::int as n from usage_events where run_id = 'run-legacy'`)).rows[0]?.n).toBe(1);
});

it("a run that ended completes no run stage even when it has no stage row to complete", async () => {
  await db.exec(`delete from project_run_events where run_id = 'run-gone'`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone");
    await db.exec(`update project_runs set status = 'cancelled', control_state = 'cancelled', lease_expires_at = null where id = 'run-gone'`);
    await expect(store.completeRunStage(live, "index", "", {})).rejects.toBeInstanceOf(StaleExecutionError);
    await store.flushRunEvents();
  });
  expect(await state()).toMatchObject({ runStages: 0 });
  expect((await db.query<{ n: number }>(`select count(*)::int as n from project_run_events where run_id = 'run-gone' and event_type = 'stage.completed'`)).rows[0]?.n).toBe(0);
  expect((await db.query<{ lease: string | null }>(`select lease_expires_at as lease from project_runs where id = 'run-gone'`)).rows[0]?.lease).toBeNull();
});

it("a late progress flush never restores the lease or heartbeat of a run that ended; a run winding down keeps heartbeating", async () => {
  const lease = async () => (await db.query<{ lease: string | null; beat: string | null }>(`select lease_expires_at as lease, last_heartbeat_at as beat from project_runs where id = 'run-gone'`)).rows[0];
  for (const [status, control] of [["cancelled", "cancelled"], ["blocked", null], ["processing", "cancelled"], ["processing", "dead-letter"], ["failed", null]] as const) {
    await db.exec(`update project_runs set status = '${status}', control_state = ${control === null ? "null" : `'${control}'`},
      lease_expires_at = null, last_heartbeat_at = null where id = 'run-gone'`);
    await withStore(async (store) => {
      const live = await loadRunState(store, "run-gone");
      await store.updateProgress(live);
    });
    expect({ status, control, ...(await lease()) }).toEqual({ status, control, lease: null, beat: null });
  }
  await db.exec(`update project_runs set status = 'processing', control_state = 'cancel_requested', lease_expires_at = null, last_heartbeat_at = null where id = 'run-gone'`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone");
    await store.updateProgress(live);
  });
  expect(await lease()).toMatchObject({ lease: expect.anything(), beat: expect.anything() });
  // A materialize run with a cancel requested has ended: it claims nothing more, so a late flush keeps it unleased.
  const kind = (await db.query<{ kind: string }>(`select kind from project_runs where id = 'run-gone'`)).rows[0]!.kind;
  await db.exec(`update project_runs set kind = 'materialize', lease_expires_at = null, last_heartbeat_at = null where id = 'run-gone'`);
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone");
    await store.updateProgress(live);
  });
  expect(await lease()).toEqual({ lease: null, beat: null });
  await db.exec(`update project_runs set kind = '${kind}' where id = 'run-gone'`);
});

it("a summary usage flush stores only the feature-charge slots whose usage it writes, even when a charge is raised meanwhile", async () => {
  await db.exec(`delete from usage_events where run_id = 'run-gone'; update project_runs set artifacts = '{}'::jsonb where id = 'run-gone'`);
  const manifest = { id: "d-gone", pageCount: 25, pageCountSource: "counted" as const };
  const stored = async () => (await db.query<{ slots: Record<string, string> | null; cents: number }>(`select
      (select jsonb_object_agg(key, value) from project_runs, jsonb_each_text(artifacts) where id = 'run-gone' and key like 'feature-charge:%') as slots,
      (select coalesce(sum(cost_cents), 0)::float8 from usage_events where run_id = 'run-gone' and metric = 'feature-structured-fields') as cents`)).rows[0]!;
  // The settle path ignores a stale verdict (this state owns no execution); the usage and slots commit either way.
  const settle = (flush: Promise<void>) => flush.catch((error: unknown) => { if (!(error instanceof StaleExecutionError)) throw error; });
  await withStore(async (store) => {
    const live = await loadRunState(store, "run-gone");
    chargeDocumentFeature(live, manifest, "structuredFields", { read: 9, total: 25 });
    // A concurrent window finishes after the flush took its usage batch and before its transaction reads the slots.
    const leases = store.creditLeases;
    const active = leases.active.bind(leases);
    let raised = false;
    leases.active = async () => {
      if (!raised) { raised = true; chargeDocumentFeature(live, manifest, "structuredFields", { read: 17, total: 25 }); }
      return active();
    };
    await settle(store.flushSummaryUsage(live));
    // The worker stops here (a crash before the next flush): the stored slot still matches the usage written.
    const first = await stored();
    expect(Object.values(first.slots ?? {}).map(Number)).toEqual([expect.closeTo(featureCredits("structuredFields", 9), 9)]);
    expect(first.cents).toBeCloseTo(featureCredits("structuredFields", 9), 9);
    // A retry (or the next flush) bills the rest once.
    await settle(store.flushSummaryUsage(live));
    for (const read of [8, 16, 25]) chargeDocumentFeature(live, manifest, "structuredFields", { read, total: 25 });
    await settle(store.flushSummaryUsage(live));
  });
  expect((await stored()).cents).toBeCloseTo(featureCredits("structuredFields", 25), 9);
});
