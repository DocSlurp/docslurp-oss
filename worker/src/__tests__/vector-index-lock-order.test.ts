import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { resolveCreditLeaseConfig } from "@docslurp/shared";

import { setCreditLeaseConfig } from "../db/credit-lease.js";
import { setSpendCheckConfig } from "../db/spend-check.js";
import { Store } from "../db/store.js";
import { WorkflowState, type VectorIndex } from "../pipeline/pipeline.js";

/**
 * Vector registrations under real concurrency (regression for the 2026-12-05
 * `deadlock detected` on vector_indexes during a burst of concurrent runs).
 * Needs a real, migrated, throwaway Postgres (PGlite serves one connection):
 *
 *   TEST_DATABASE_URL=postgres://… pnpm --filter worker test -- vector-index-lock-order
 *
 * Asserts on pg_stat_database.deadlocks, not only on thrown errors: the worker
 * retries a deadlock victim, so a passing write can still hide a deadlock that
 * held every lock for deadlock_timeout and convoyed the pool behind it.
 */
type Sql = postgres.Sql<Record<string, unknown>>;

const realUrl = process.env.TEST_DATABASE_URL;
const prefix = "vilock";
const org = `${prefix}-org`;
const project = `${prefix}-ws`;
const runIds = [`${prefix}-run-a`, `${prefix}-run-b`];
const docIds = Array.from({ length: 24 }, (_, index) => `${prefix}-doc-${String(index).padStart(2, "0")}`);

async function seed(pg: Sql) {
  await pg`insert into "user" (id, name, email) values ('vilock-u1', 'U', 'vilock-u1@example.com') on conflict do nothing`;
  await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents)
    values (${org}, 'VI', ${org}, 'vilock-u1', 1000000)`;
  await pg`insert into projects (id, org_id, user_id, name) values (${project}, ${org}, 'vilock-u1', 'W')`;
  for (const runId of runIds) {
    await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
      values (100, ${runId}, ${org}, 'vilock-u1', ${project}, 'bulk-upload', 'processing', 'index', '{}', '{}')`;
  }
  for (const id of docIds) {
    // In the run's organization: a stage starts only for a document whose organization is its run's.
    await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${id}, ${org}, 'vilock-u1', ${project}, ${runIds[0]!}, ${`${id}.pdf`}, 'application/pdf', ${`k/${id}`}, 'processing', 3)`;
  }
}

async function wipe(pg: Sql) {
  await pg`delete from credit_debits_pending where org_id = ${org}`;
  await pg`delete from vector_indexes where document_id like ${`${prefix}-%`}`;
  await pg`delete from usage_events where run_id = any(${runIds})`;
  await pg`delete from project_run_events where run_id = any(${runIds})`;
  await pg`delete from documents where id like ${`${prefix}-%`}`;
  await pg`delete from project_runs where id = any(${runIds})`;
  await pg`delete from projects where id = ${project}`;
  await pg`delete from organizations where id = ${org}`;
}

function vector(documentId: string, model = "m"): VectorIndex {
  return { documentId, backend: "lancedb", bucket: "b", path: `p/${documentId}/${model}`, embeddingModel: model, dimension: 4, indexConfigHash: `h-${model}` };
}

async function deadlocks(pg: Sql): Promise<number> {
  // Statistics are flushed at transaction end with a short delay; force a fresh snapshot.
  await pg`select pg_stat_clear_snapshot()`;
  const [row] = await pg<{ deadlocks: string }[]>`select deadlocks from pg_stat_database where datname = current_database()`;
  return Number(row!.deadlocks);
}

describe.skipIf(!realUrl)("vector index registration lock order under real concurrency", () => {
  let pg: Sql;
  let store: Store;
  const retries: string[] = [];
  const warn = console.warn;

  beforeAll(async () => {
    pg = postgres(realUrl!, { max: 4, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(realUrl!, 60_000, { poolMax: 24 });
    setCreditLeaseConfig(resolveCreditLeaseConfig({ WORKER_CREDIT_LEASES: "off" }));
    setSpendCheckConfig({ enabled: true, pages: 25, credits: 10 });
    console.warn = (...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.startsWith("[db-retry]")) retries.push(line);
      else warn(...args);
    };
  });

  afterAll(async () => {
    console.warn = warn;
    if (pg) await wipe(pg);
    await store?.close();
    await pg?.end();
    setSpendCheckConfig(null);
    setCreditLeaseConfig(null);
  });

  beforeEach(async () => {
    retries.length = 0;
    await wipe(pg);
    await seed(pg);
  });

  // The cycle needs a particular interleaving; repeat to hit it.
  it.each(Array.from({ length: 4 }, (_, index) => index + 1))(
    "checkpoints and document completions sharing a state, plus a second run over the same documents, never deadlock (batch %i)",
    async () => {
      const before = await deadlocks(pg);
      const errors: unknown[] = [];
      const states = await Promise.all(runIds.map(async (runId) => {
        const state = WorkflowState.create(await store.loadRun(runId), []);
        state.executionGeneration = state.run.executionGeneration;
        state.stage = "index";
        return state;
      }));
      const [shared, other] = states as [WorkflowState, WorkflowState];

      // Run A: documents of one state index concurrently. Each registers its vectors (and, as a slow sibling would,
      // leaves some pending for the next checkpoint), checkpoints, and completes; completions and checkpoints overlap.
      const runA = Promise.all(docIds.map(async (documentId, index) => {
        shared.vectorIndexes.push(vector(documentId), vector(documentId, "n"));
        // Another document's registration in a third embedding space, out of order (one per document: no duplicate keys).
        if (index % 3 === 0) shared.vectorIndexes.push(vector(docIds[(index * 7) % docIds.length]!, "x"));
        // The document's attempt starts first (the completion is fenced on that attempt's token).
        await store.startDocumentStage(shared, documentId, "index");
        await Promise.all([
          store.updateProgress(shared),
          store.completeDocumentStage(shared, documentId, "index", "", {}),
        ]);
      }).map((promise) => promise.catch((error) => { errors.push(error); })));

      // Run B: another worker registers overlapping documents in the opposite arrival order, in batches.
      const runB = (async () => {
        const reversed = [...docIds].reverse();
        for (let offset = 0; offset < reversed.length; offset += 6) {
          other.vectorIndexes.push(...reversed.slice(offset, offset + 6).flatMap((id) => [vector(id, "n"), vector(id)]));
          await store.updateProgress(other).catch((error) => { errors.push(error); });
        }
      })();

      await Promise.all([runA, runB]);
      await store.updateProgress(shared);
      await store.flushRunEvents();

      expect(errors.map((error) => (error as { code?: string }).code ?? String(error))).toEqual([]);
      const [count] = await pg<{ rows: number; hashed: number }[]>`
        select count(*)::int as rows,
          (select count(*)::int from documents where id like ${`${prefix}-%`} and index_config_hash is not null) as hashed
        from vector_indexes where document_id like ${`${prefix}-%`}`;
      expect(count).toEqual({ rows: docIds.length * 2 + docIds.length / 3, hashed: docIds.length });
      expect({ deadlocks: (await deadlocks(pg)) - before, retries }).toEqual({ deadlocks: 0, retries: [] });
    },
    120_000,
  );
});
