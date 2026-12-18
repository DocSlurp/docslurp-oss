import { compilePipelinePlan, defaultPipelineFeatures } from "@docslurp/shared";
import postgres from "postgres";
import { expect, it } from "vitest";

import { Store } from "../db/store.js";
import { WorkflowState } from "../pipeline/pipeline.js";

/**
 * Native PostgreSQL 17 (NATIVE_PG_TESTS=1, DATABASE_URL a migrated throwaway database): seeding a partial run against
 * concurrent project writes, and the runnable transition against a project deletion, with the real Store.
 * NATIVE_PG_BENCH=1 with BENCH_DOCS (and BENCH_RACE_MS) times seeding at scale instead.
 */
const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pipeline = { ...defaultPipelineFeatures, restartFromStage: "embed" };
const plan = compilePipelinePlan(pipeline as never);
const newStore = () => new Store(url, 60_000, { poolMax: 2, workerSlots: { ttlMs: 60_000, globalCap: 0, defaultOrgSlots: 2 } });

/** A completed source run of `n` documents and a queued partial run reusing each of them. */
async function seedPartialRun(pg: postgres.Sql, n: number) {
  const tag = `t${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const ids = { tag, user: `${tag}-u`, org: `${tag}-o`, project: `${tag}-p`, source: `${tag}-src`, run: `${tag}-re` };
  await pg`insert into "user"(id, name, email) values (${ids.user}, 'U', ${`${tag}@example.com`})`;
  await pg`insert into organizations(id, name, slug, created_by_user_id) values (${ids.org}, 'MVIDIA', ${tag}, ${ids.user})`;
  await pg`insert into projects(id, org_id, user_id, name) values (${ids.project}, ${ids.org}, ${ids.user}, 'GPU purchase orders')`;
  await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts, total_documents)
    select 1, ${ids.source}, ${ids.org}, ${ids.user}, ${ids.project}, 'bulk-upload', 'completed', 'completed', ${pg.json(defaultPipelineFeatures as never)},
      (select jsonb_object_agg(${tag} || '-s' || i || ':' || k, 's3://b/x/' || i || '/' || k)
         from generate_series(1, ${n}) i cross join unnest(array['markdown','canonical-document','embeddings']) k), ${n}`;
  await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
    select ${tag} || '-s' || i, ${ids.org}, ${ids.user}, ${ids.project}, ${ids.source}, 'po.pdf', 'application/pdf', 'raw/po.pdf', 'completed', 1
    from generate_series(1, ${n}) i`;
  await pg`insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri, stats, completed_at)
    select ${ids.source}, ${tag} || '-s' || i, st, 'completed', 1, 's3://b/x', '{}'::jsonb, now()
    from generate_series(1, ${n}) i cross join unnest(${plan.reusedStages as string[]}::text[]) st`;
  await pg`insert into document_pages (id, document_id, run_id, user_id, page_number, text)
    select ${tag} || '-s' || i || '-p1', ${tag} || '-s' || i, ${ids.source}, ${ids.user}, 1, 'page' from generate_series(1, ${n}) i`;
  await pg`insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text, page_number, parent_page_id)
    select ${tag} || '-s' || i || '-c', ${tag} || '-s' || i, ${ids.source}, ${ids.user}, 0, 'chunk', 1, ${tag} || '-s' || i || '-p1'
    from generate_series(1, ${n}) i`;
  await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
    values (1, ${ids.run}, ${ids.org}, ${ids.user}, ${ids.project}, 'reprocess', 'queued', 'queued', ${pg.json(pipeline as never)}, ${n})`;
  await pg`update project_runs set execution_generation = 'g' where id = ${ids.run}`;
  await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id)
    select ${tag} || '-r' || i, ${ids.org}, ${ids.user}, ${ids.project}, ${ids.run}, 'po.pdf', 'application/pdf', 'raw/po.pdf', 'queued', 1, ${tag} || '-s' || i
    from generate_series(1, ${n}) i`;
  return ids;
}

const owner = (ids: { run: string; org: string; project: string }) => ({ runId: ids.run, orgId: ids.org, projectId: ids.project, executionGeneration: "g" });

/** A settings save: holds the project row (FOR NO KEY UPDATE) for `ms`. */
const holdProject = (pg: postgres.Sql, project: string, ms: number) => pg.begin(async (tx) => {
  await tx`update projects set name = 'GPU purchase orders (saved)' where id = ${project}`;
  await tx`select pg_sleep(${ms / 1000})`;
}).then(() => "saved", (error: { code?: string }) => `save ${error.code}`);

async function waitForLockWait(pg: postgres.Sql, pattern: string) {
  for (let i = 0; i < 100; i += 1) {
    const [row] = await pg<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query like ${pattern}`;
    if (row!.n > 0) return;
    await sleep(50);
  }
  throw new Error(`no session waiting on a lock for ${pattern}`);
}

it.skipIf(!enabled)("seeding completes through a settings save that holds the project row for seconds, and copies everything", async () => {
  const pg = postgres(url, { max: 4, onnotice: () => {} });
  const store = newStore();
  try {
    const ids = await seedPartialRun(pg, 300);
    // The save is in flight before seeding starts: the locked check waits for it, then nothing can roll the copies back.
    const save = holdProject(pg, ids.project, 1500);
    await sleep(100);
    const during = holdProject(pg, ids.project, 2000).catch(() => "late");
    const seeded = await store.seedReusedStageOutputs(ids.run, plan.reusedStages, owner(ids));
    expect(seeded).toEqual({ seededDocuments: 300, unavailable: [] });
    expect([await save, await during]).toEqual(["saved", "saved"]);
    const [states] = await pg<{ n: number }[]>`select count(*)::int as n from document_run_stage_states where run_id = ${ids.run}`;
    expect(states!.n).toBe(300 * plan.reusedStages.filter((stage) => stage !== "quarantine").length);
    const [run] = await pg<{ keys: number }[]>`select (select count(*) from jsonb_object_keys(artifacts))::int as keys from project_runs where id = ${ids.run}`;
    expect(run!.keys).toBe(900);
  } finally {
    await store.close();
    await pg.end();
  }
}, 60_000);

it.skipIf(!enabled)("seeding never deadlocks with a project deletion: the deletion waits and then deletes", async () => {
  const pg = postgres(url, { max: 4, onnotice: () => {} });
  const store = newStore();
  try {
    const ids = await seedPartialRun(pg, 2000);
    const seeding = store.seedReusedStageOutputs(ids.run, plan.reusedStages, owner(ids))
      .then(() => "seeded", (error: { code?: string; name?: string }) => error.code ?? error.name);
    await sleep(150);
    const deletion = pg.begin(async (tx) => {
      await tx`set local lock_timeout = '30s'`;
      await tx`delete from projects where id = ${ids.project}`;
    }).then(() => "deleted", (error: { code?: string }) => error.code);
    const outcomes = [await seeding, await deletion];
    expect(outcomes).not.toContain("40P01");
    expect(outcomes[1]).toBe("deleted");
  } finally {
    await store.close();
    await pg.end();
  }
}, 120_000);

it.skipIf(!enabled)("the init transition (project before run) never deadlocks with a project deletion; the old order did", async () => {
  const pg = postgres(url, { max: 5, onnotice: () => {} });
  const store = newStore();
  try {
    const ids = await seedPartialRun(pg, 1);
    const run = await store.loadRun(ids.run);
    const state = WorkflowState.create(run, []);
    // Another transaction holds the run row, so the init write is caught between its two locks.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holder = pg.begin(async (tx) => { await tx`select 1 from project_runs where id = ${ids.run} for update`; await held; });
    await sleep(100);
    const init = store.updateProgress(state, { executionGeneration: "g" }).then(() => "processing", (error: { code?: string; name?: string }) => error.code ?? error.name);
    await waitForLockWait(pg, "%update project_runs set status = 'processing'%");
    const deletion = pg`delete from projects where id = ${ids.project}`.then(() => "deleted", (error: { code?: string }) => error.code);
    await sleep(300);
    release();
    await holder;
    expect([await init, await deletion]).toEqual(["processing", "deleted"]);

    // Control: the same interleaving with the run locked before the project (the trigger's own order) deadlocks.
    const other = await seedPartialRun(pg, 1);
    let releaseOld!: () => void;
    const heldOld = new Promise<void>((resolve) => { releaseOld = resolve; });
    const holderOld = pg.begin(async (tx) => { await tx`select 1 from project_runs where id = ${other.run} for update`; await heldOld; });
    await sleep(100);
    const oldInit = pg`update project_runs set status = 'processing' where id = ${other.run}`.then(() => "processing", (error: { code?: string }) => error.code);
    await waitForLockWait(pg, "%update project_runs set status = 'processing' where id%");
    const oldDeletion = pg`delete from projects where id = ${other.project}`.then(() => "deleted", (error: { code?: string }) => error.code);
    await sleep(300);
    releaseOld();
    await holderOld;
    expect([await oldInit, await oldDeletion]).toContain("40P01");
  } finally {
    await store.close();
    await pg.end();
  }
}, 60_000);

// Registered only when asked (NATIVE_PG_BENCH=1): CI's native job fails on any skipped test.
if (process.env.NATIVE_PG_BENCH === "1" && url !== "") it("benchmark: seeding BENCH_DOCS documents", async () => {
  const pg = postgres(url, { max: 4, onnotice: () => {} });
  const store = newStore();
  try {
    const n = Number(process.env.BENCH_DOCS ?? "1000");
    const raceMs = Number(process.env.BENCH_RACE_MS ?? "0");
    const ids = await seedPartialRun(pg, n);
    const race = raceMs > 0 ? sleep(50).then(() => holdProject(pg, ids.project, raceMs)) : Promise.resolve("none");
    const started = performance.now();
    const outcome = await store.seedReusedStageOutputs(ids.run, plan.reusedStages, owner(ids))
      .then((r) => `seeded=${r.seededDocuments}`, (error: { code?: string; message?: string }) => `failed=${error.code ?? error.message}`);
    console.log(`BENCH docs=${n} race_ms=${raceMs} seed_ms=${(performance.now() - started).toFixed(0)} ${outcome} race=${await race}`);
  } finally {
    await store.close();
    await pg.end();
  }
}, 900_000);
