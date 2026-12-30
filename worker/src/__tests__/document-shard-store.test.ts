import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { calculatePoolTargetMachines, calculateWorkerTargetMachines, formatWorkerScalerMetricLines, parseOrgDemand, queryWorkerScalerSnapshot, resolveWorkerScalerConfig } from "@docslurp/shared";
import { Store } from "../db/store.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * Document shards of one stage run side by side, each from its own snapshot
 * of the run. Their checkpoints must add to the run row (artifacts, spend),
 * never overwrite each other, and their pending count drives the autoscaler.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let store: Store;
let sql: postgres.Sql<Record<string, unknown>>;

beforeAll(async () => {
  db = await createMigratedDatabase();
  const served = await serveOnRandomPort(db);
  server = served.server;
  const port = served.port;
  store = new Store(`postgres://postgres@127.0.0.1:${port}/postgres`, 60_000, { poolMax: 1 });
  sql = (store as unknown as { sql: postgres.Sql<Record<string, unknown>> }).sql;
  await sql`insert into "user"(id, name, email) values ('u1', 'A', 'a@x')`;
  await sql`insert into organizations(id, name, slug, created_by_user_id, worker_slots, credit_balance_cents) values ('big', 'Big', 'big', 'u1', 64, 1000), ('small', 'Small', 'small', 'u1', 2, 1000)`;
  await sql`insert into projects(id, org_id, user_id, name) values ('wb', 'big', 'u1', 'B'), ('ws', 'small', 'u1', 'S')`;
  await sql`insert into project_runs (monthly_reservation_cents,id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts) values
    (100, 'run-big', 'big', 'u1', 'wb', 'bulk-upload', 'processing', 'document-summary', '{}', '{"doc-0:markdown":"s3://b/u1/run-big/outputs/m0"}'),
    (100, 'run-small', 'small', 'u1', 'ws', 'bulk-upload', 'processing', 'document-summary', '{}', '{}')`;
  // Spend from before the shards, counted by the usage_events trigger (0056).
  await sql`insert into usage_events (id, user_id, run_id, provider, model, metric, amount, unit, cost_cents)
    values ('ue-prior', 'u1', 'run-big', 'openrouter', 'm', 'page-analysis', 1, 'request', 10)`;
}, 120_000);

afterAll(async () => {
  await store?.close();
  await server?.stop();
  await db?.close();
});

async function shardState(runId: string, documentIds: string[]): Promise<WorkflowState> {
  const state = WorkflowState.create(await store.loadRun(runId), []);
  state.executionGeneration = state.run.executionGeneration;
  state.stage = "embed";
  state.beginShard(documentIds);
  return state;
}

describe("document shard checkpoints", () => {
  it("merge artifacts and add cost from concurrent shards without clobbering", async () => {
    await store.setRunShardDemand("run-big", 2);
    const [a, b] = await Promise.all([shardState("run-big", ["doc-1"]), shardState("run-big", ["doc-2"])]);
    a.artifactLedger.record("doc-1:embeddings", "s3://b/u1/run-big/outputs/e1");
    const spend = (state: WorkflowState, costCents: number) => state.usageLedger.enqueue({
      provider: "docslurp", model: "price-card", metric: "ingest-page-fast", amount: 1, unit: "page", costCents,
      metadata: { billable: true, unitCharge: true } });
    expect(a.run.spentCents).toBe(10);
    spend(a, 3);
    b.artifactLedger.record("doc-2:embeddings", "s3://b/u1/run-big/outputs/e2");
    spend(b, 4);

    await store.updateProgress(a);
    expect(a.run.spentCents).toBe(13);
    await store.finishShard(b);
    // Each checkpoint refreshes the run-wide figure, other shards' spend included.
    expect(b.run.spentCents).toBe(17);
    a.artifactLedger.record("doc-1:document-summary", "s3://b/u1/run-big/outputs/s1");
    spend(a, 1);
    await store.finishShard(a);
    expect(a.run.spentCents).toBe(18);

    const [row] = await sql<{ artifacts: Record<string, string>; spent_cents: string; status: string; stage: string; shard_demand: number }[]>`
      select artifacts, spent_cents, status, stage, shard_demand from project_runs where id = 'run-big'`;
    expect(row!.artifacts).toEqual({
      "doc-0:markdown": "s3://b/u1/run-big/outputs/m0",
      "doc-1:embeddings": "s3://b/u1/run-big/outputs/e1",
      "doc-1:document-summary": "s3://b/u1/run-big/outputs/s1",
      "doc-2:embeddings": "s3://b/u1/run-big/outputs/e2",
    });
    expect(Number(row!.spent_cents)).toBe(18);
    expect(row!.status).toBe("processing");
    expect(row!.stage).toBe("embed");
    expect(row!.shard_demand).toBe(0);
  });

  it("count a shard's cost once when its documents checkpoint concurrently", async () => {
    await sql`insert into project_runs (monthly_reservation_cents,id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
      values (100, 'run-cost', 'small', 'u1', 'ws', 'bulk-upload', 'completed', 'index', '{}', '{}')`;
    const state = await shardState("run-cost", ["doc-9"]);
    state.usageLedger.enqueue({ provider: "docslurp", model: "price-card", metric: "ingest-page-rich", amount: 20, unit: "page", costCents: 5,
      metadata: { billable: true, unitCharge: true } });
    // Each delta is taken against the last committed checkpoint, so overlapping
    // checkpoints of one state must not both add it.
    await Promise.all([store.updateProgress(state), store.updateProgress(state), store.finishShard(state)]);
    const [row] = await sql<{ spent_cents: string }[]>`select spent_cents from project_runs where id = 'run-cost'`;
    expect(Number(row!.spent_cents)).toBe(5);
    expect(state.run.spentCents).toBe(5);
    const [usage] = await sql<{ cents: string }[]>`select coalesce(sum(cost_cents), 0) as cents from usage_events where run_id = 'run-cost'`;
    expect(Number(usage!.cents)).toBe(5);
  });

  it("turn pending shards into slot demand, capped by the org's slots", async () => {
    await store.setRunShardDemand("run-big", 10);
    await store.setRunShardDemand("run-small", 10);
    const snapshot = await queryWorkerScalerSnapshot(sql, { pageFanout: 128, defaultOrgSlots: 2, loadtestMaxMachines: 125 });
    const demand = Object.fromEntries(parseOrgDemand(snapshot.org_demand).map((org) => [org.orgKey, org.demand]));
    expect(demand).toEqual({ big: 10, small: 2 });

    // The stage's own pass starts once its shards are done.
    const state = WorkflowState.create(await store.loadRun("run-big"), []);
    state.executionGeneration = state.run.executionGeneration;
    await store.startRunStage(state, "embed");
    const [row] = await sql<{ shard_demand: number }[]>`select shard_demand from project_runs where id = 'run-big'`;
    expect(row!.shard_demand).toBe(0);
  });
});

describe("dedicated queue placement", () => {
  it("separates the same org's queued and sharded work before applying the slot cap", async () => {
    const params = { pageFanout: 128, defaultOrgSlots: 2, loadtestMaxMachines: 125 };
    const config = resolveWorkerScalerConfig({}, 2);
    const before = await queryWorkerScalerSnapshot(sql, params);
    await sql`insert into organizations(id, name, slug, created_by_user_id, worker_slots)
      values ('mixed', 'Mixed', 'mixed', 'u1', 24)`;
    await sql`insert into projects(id, org_id, user_id, name) values ('mx', 'mixed', 'u1', 'M')`;
    await sql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage,
        shard_demand, loadtest_task_queue, lease_expires_at) values
      (100,'dedicated','mixed','u1','mx','bulk-upload','processing','extract',32,'separate',now()+interval '1 minute'),
      (100,'probe','mixed','u1','mx','bulk-upload','queued','quarantine',0,'separate',null),
      (100,'regular','mixed','u1','mx','bulk-upload','queued','quarantine',0,null,null)`;
    const snapshot = await queryWorkerScalerSnapshot(sql, params);
    const orgs = parseOrgDemand(snapshot.org_demand).filter(org => org.orgKey === "mixed");
    expect(orgs).toEqual([{ orgKey: "mixed", slots: 24, demand: 26, loadtestDemand: 25 }]);
    expect(calculateWorkerTargetMachines({ orgs, workerActive: 0 }, config)).toBe(1);
    expect(calculatePoolTargetMachines(orgs, new Set(), config)).toBe(12);
    expect(snapshot.default_worker_active).toBe(before.default_worker_active);
    expect(snapshot.worker_active).toBe(before.worker_active + 1);

    await sql`update project_runs set status='completed' where id='regular'`;
    const only = await queryWorkerScalerSnapshot(sql, params);
    const lines = formatWorkerScalerMetricLines({
      ...only, worker_active: 1, default_worker_active: 0,
      org_demand: parseOrgDemand(only.org_demand).filter(org => org.orgKey === "mixed"),
    }, config, params);
    expect(lines).toContain("docslurp_worker_demand_target_machines 0");
    expect(lines).toContain("docslurp_worker_demand_orgs 0");
    expect(lines).toContain("docslurp_loadtest_worker_target_machines 12");
    await sql`update project_runs set status='completed' where org_id='mixed'`;
  });
});

describe("scaler demand for runs between activities", () => {
  it("count a processing run whose lease lapsed within the grace window, not one long dead", async () => {
    await sql`insert into organizations(id, name, slug, created_by_user_id, worker_slots, credit_balance_cents) values ('lease', 'Lease', 'lease', 'u1', 8, 1000)`;
    await sql`insert into projects(id, org_id, user_id, name) values ('wl', 'lease', 'u1', 'L')`;
    // A run waiting in the task queue for its next activity has no worker renewing its lease.
    await sql`insert into project_runs (monthly_reservation_cents,id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts, lease_expires_at) values
      (100, 'run-waiting', 'lease', 'u1', 'wl', 'bulk-upload', 'processing', 'format-detect', '{}', '{}', now() - interval '2 minutes'),
      (100, 'run-dead', 'lease', 'u1', 'wl', 'bulk-upload', 'processing', 'format-detect', '{}', '{}', now() - interval '20 minutes')`;
    const params = { pageFanout: 128, defaultOrgSlots: 2, loadtestMaxMachines: 125 };
    const demand = async (graceSeconds?: number) => {
      const snapshot = await queryWorkerScalerSnapshot(sql, graceSeconds === undefined ? params : { ...params, staleLeaseGraceSeconds: graceSeconds });
      return parseOrgDemand(snapshot.org_demand).find((org) => org.orgKey === "lease")?.demand ?? 0;
    };
    expect(await demand()).toBe(1);
    expect(await demand(0)).toBe(0);
    expect(await demand(30 * 60)).toBe(2);
  });
});

describe("autoscaler demand follows runnable page work", () => {
  it("bootstraps a vision-enabled run without counting future pages, then scales from its queued tasks", async () => {
    await sql`insert into organizations(id, name, slug, created_by_user_id, worker_slots, credit_balance_cents)
      values ('runnable', 'Runnable', 'runnable', 'u1', 250, 1000)`;
    await sql`insert into projects(id, org_id, user_id, name) values ('runnable-project', 'runnable', 'u1', 'Runnable')`;
    await sql`insert into project_runs (monthly_reservation_cents,id, org_id, user_id, project_id, kind, status, stage, pipeline, pages_total, lease_expires_at)
      values (100, 'runnable-run', 'runnable', 'u1', 'runnable-project', 'bulk-upload', 'queued', 'quarantine',
        '{"visionFallback":true,"maxCostCents":0}', 500, now() + interval '1 minute')`;
    const params = { pageFanout: 128, defaultOrgSlots: 2, loadtestMaxMachines: 125 };
    const read = async () => {
      const snapshot = await queryWorkerScalerSnapshot(sql, params);
      return parseOrgDemand(snapshot.org_demand).filter((org) => org.orgKey === "runnable");
    };
    const target = async (globalSlotCap = 1000, maxMachines = 125) => calculateWorkerTargetMachines({ orgs: await read(), workerActive: 1 }, {
      slotsPerMachine: 2, globalSlotCap, headroom: 1, maxMachines, excludedOrgKeys: new Set(),
    });
    const demand = async () => (await read())[0]?.demand ?? 0;
    // One slot starts the producer even before any page task exists.
    expect(await demand()).toBe(1);
    expect(await target()).toBe(1);
    await sql`update project_runs set status='processing', stage='format-detect' where id='runnable-run'`;
    expect(await demand()).toBe(1);
    await sql`update project_runs set stage='vision-extract' where id='runnable-run'`;
    expect(await demand()).toBe(1);
    await sql`insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status)
      values ('runnable-doc', 'runnable', 'u1', 'runnable-project', 'runnable-run', 'document.pdf', 'application/pdf', 'raw/document', 'processing')`;
    await sql`insert into page_work_tasks(run_id, document_id, page_number)
      select 'runnable-run', 'runnable-doc', generate_series(1, 130)`;
    expect(await demand()).toBe(128); // workflow fan-out bounds real task backlog
    expect(await target()).toBe(64);
    expect(await target(10)).toBe(5); // global slot cap
    expect(await target(1000, 3)).toBe(3); // fleet machine cap
    await sql`update page_work_tasks set status='processing' where run_id='runnable-run' and page_number <= 4`;
    await sql`update page_work_tasks set status='completed' where run_id='runnable-run' and page_number > 4`;
    expect(await demand()).toBe(4); // processing work counts, completed work does not
    // Organization caps still apply independently of the task backlog.
    await sql`update organizations set worker_slots=2 where id='runnable'`;
    expect(await demand()).toBe(2);
    for (const control of ['paused', 'cancel_requested', 'cancelled']) {
      await sql`update project_runs set control_state=${control} where id='runnable-run'`;
      expect(await demand()).toBe(0);
    }
    await sql`update project_runs set control_state=null where id='runnable-run'`;
    await sql`update page_work_tasks set status='completed' where run_id='runnable-run'`;
    expect(await demand()).toBe(1); // keep the stage tail runnable
    await sql`update project_runs set shard_demand=8 where id='runnable-run'`;
    await sql`update organizations set worker_slots=250 where id='runnable'`;
    expect(await demand()).toBe(8); // document-shard demand is unchanged
    for (const status of ['completed', 'failed', 'cancelled']) {
      await sql`update project_runs set status=${status} where id='runnable-run'`;
      expect(await demand()).toBe(0);
    }
  });
});
