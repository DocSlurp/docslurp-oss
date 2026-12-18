import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { BILLABLE_UNIT_METRICS, UNIT_CHARGE_PROVIDER, resolveCreditLeaseConfig, unitChargeMetadata } from "@docslurp/shared";

import { setCreditLeaseConfig } from "../db/credit-lease.js";
import { setSpendCheckConfig, spendCounterSql } from "../db/spend-check.js";
import { Store } from "../db/store.js";
import { WorkflowState } from "../pipeline/pipeline.js";

/**
 * Lock order between run-row checkpoints and the child rows written beside
 * them (page_stage_states, usage_events, performance_log, ...), under real
 * concurrency. PGlite serves one connection at a time, so this needs a real,
 * migrated, throwaway Postgres:
 *
 *   TEST_DATABASE_URL=postgres://… pnpm --filter worker test -- checkpoint-lock-order
 *
 * Regression for the `deadlock detected` (40P01) a 10-document sharded batch
 * hit in extract-markdown (internal research notes):
 * a shard's finishShard checkpoint updated the run row, then took
 * `FOR UPDATE` on it for the spend counters. FOR UPDATE conflicts with the
 * FOR KEY SHARE lock every foreign-key check on a child row takes, so a
 * concurrent multi-row page_stage_states insert from another shard and the
 * checkpoint waited on each other.
 */
type Sql = postgres.Sql<Record<string, unknown>>;

const realUrl = process.env.TEST_DATABASE_URL;
const prefix = "lockorder";
const runId = `${prefix}-run`;
const docIds = Array.from({ length: 16 }, (_, index) => `${prefix}-doc-${index}`);

/**
 * Only price-card unit charges bill: internal cost events (local compute, AI
 * calls) persist at cost_cents = 0 (usage-ledger.ts billableCents). Spend
 * accounting needs a billable unit charge to have something to count.
 */
function unitCharge(costCents: number, metadata: Record<string, unknown>) {
  return {
    provider: UNIT_CHARGE_PROVIDER, model: "price-card", metric: BILLABLE_UNIT_METRICS.fastPage,
    amount: 1, unit: "page", costCents, metadata: unitChargeMetadata(metadata),
  };
}

/** An internal cost event: persisted for reporting, never billed. */
function localCompute(costCents: number, metadata: Record<string, unknown> = {}) {
  return { provider: "docslurp", model: "local-compute", metric: "worker-stage", amount: 1, unit: "stage", costCents, metadata };
}

async function seed(pg: Sql) {
  await pg`insert into "user" (id, name, email) values ('lock-u1', 'U', 'lock-u1@example.com') on conflict do nothing`;
  await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents)
    values (${`${prefix}-org`}, 'Lock', ${`${prefix}-org`}, 'lock-u1', 1000000)`;
  await pg`insert into projects (id, org_id, user_id, name) values (${`${prefix}-ws`}, ${`${prefix}-org`}, 'lock-u1', 'W')`;
  await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
    values (100, ${runId}, ${`${prefix}-org`}, 'lock-u1', ${`${prefix}-ws`}, 'bulk-upload', 'processing', 'extract-markdown', '{}', '{}')`;
  for (const id of docIds) {
    await pg`insert into documents (id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${id}, 'lock-u1', ${`${prefix}-ws`}, ${runId}, ${`${id}.pdf`}, 'application/pdf', ${`k/${id}`}, 'processing', 10)`;
  }
}

async function wipe(pg: Sql) {
  await pg`delete from credit_debits_pending where org_id = ${`${prefix}-org`}`;
  await pg`delete from usage_events where run_id = ${runId}`;
  await pg`delete from project_runs where id = ${runId}`;
  await pg`delete from documents where id like ${`${prefix}-%`}`;
  await pg`delete from projects where id = ${`${prefix}-ws`}`;
  await pg`delete from organizations where id = ${`${prefix}-org`}`;
}

describe.skipIf(!realUrl)("run checkpoint lock order under real concurrency", () => {
  let pg: Sql;
  let store: Store;

  beforeAll(async () => {
    pg = postgres(realUrl!, { max: 16, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(realUrl!, 60_000, { poolMax: 16 });
    // The cadence counters (spendCounterSql) are the default path.
    setCreditLeaseConfig(resolveCreditLeaseConfig({ WORKER_CREDIT_LEASES: "off" }));
    setSpendCheckConfig({ enabled: true, pages: 25, credits: 10 });
  });

  afterAll(async () => {
    if (pg) await wipe(pg);
    await store?.close();
    await pg?.end();
    setSpendCheckConfig(null);
    setCreditLeaseConfig(null);
  });

  beforeEach(async () => {
    await wipe(pg);
    await seed(pg);
  });

  it("a shard checkpoint never waits on child-row foreign-key locks (the observed interleaving)", async () => {
    const pages = await pg.reserve();
    const checkpoint = await pg.reserve();
    try {
      // Shard B: a page_stage_states insert holds FOR KEY SHARE on the run row.
      await pages`begin`;
      await pages`insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at)
        values (${runId}, ${docIds[0]!}, 'extract-markdown', 1, 'completed', now())`;
      // Shard A: finishShard's prelude, then the spend-counter checkpoint update.
      await checkpoint`begin`;
      await checkpoint`update project_runs set shard_demand = greatest(0, shard_demand - 1) where id = ${runId}`;
      const counter = spendCounterSql(checkpoint as unknown as Sql, runId, checkpoint`0`, 0);
      const runUpdate = checkpoint`
        update project_runs set ${counter.assignments}, stage = 'extract-markdown', updated_at = now()
        from ${counter.from} where project_runs.id = spend_prev.id
        returning ${counter.checkDue} as spend_check_due`;
      const runUpdateDone = runUpdate.then(() => "done" as const, (error: { code?: string }) => error.code ?? "error");
      // With FOR UPDATE the checkpoint queues behind B's open transaction (a
      // convoy, and half of the deadlock cycle); FOR NO KEY UPDATE goes through.
      const whileBOpen = await Promise.race([
        runUpdateDone,
        new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
      ]);
      // Shard B: more pages of the same batch, each with its own FK check.
      const pageInsert = await pages`insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at)
        values (${runId}, ${docIds[0]!}, 'extract-markdown', 2, 'completed', now())`.then(() => "done", (error: { code?: string }) => error.code ?? "error");
      await pages`commit`.catch(() => undefined);
      const afterBCommit = await runUpdateDone;
      await checkpoint`commit`.catch(() => undefined);
      expect({ whileBOpen, pageInsert, afterBCommit }).toEqual({ whileBOpen: "done", pageInsert: "done", afterBCommit: "done" });
    } finally {
      await checkpoint`rollback`.catch(() => undefined);
      await pages`rollback`.catch(() => undefined);
      checkpoint.release();
      pages.release();
    }
  }, 30_000);

  it("a page-read charge's settlement lock never waits on child-row foreign-key locks", async () => {
    const pages = await pg.reserve();
    const checkpoint = await pg.reserve();
    try {
      // Shard B: a page_stage_states insert holds FOR KEY SHARE on the run row.
      await pages`begin`;
      await pages`insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at)
        values (${runId}, ${docIds[0]!}, 'extract-markdown', 1, 'completed', now())`;
      // Shard A: a checkpoint updates the run row, then inserts an OCR page charge and a Rich upgrade of another page; the
      // settlement trigger (0185) locks the run row for each. FOR UPDATE would queue behind B; FOR NO KEY UPDATE must not.
      await checkpoint`begin`;
      await checkpoint`update project_runs set updated_at = now() where id = ${runId}`;
      const insert = (id: string, metric: string, page: number) => checkpoint`
        insert into usage_events (id, user_id, run_id, org_id, project_id, provider, model, metric, amount, unit, cost_cents, metadata)
        values (${id}, 'lock-u1', ${runId}, ${`${prefix}-org`}, ${`${prefix}-ws`}, ${UNIT_CHARGE_PROVIDER}, 'price-card', ${metric}, 1, 'page', 1,
          ${checkpoint.json(unitChargeMetadata({ documentId: docIds[1]!, pageNumber: page }) as never)})`;
      const charges = insert(`ocr:${runId}:${docIds[1]!}:1`, BILLABLE_UNIT_METRICS.ocrPage, 1)
        .then(() => insert(`rich:${runId}:${docIds[1]!}:2`, BILLABLE_UNIT_METRICS.richPage, 2))
        .then(() => "done" as const, (error: { code?: string }) => error.code ?? "error");
      const whileBOpen = await Promise.race([
        charges,
        new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
      ]);
      const pageInsert = await pages`insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at)
        values (${runId}, ${docIds[0]!}, 'extract-markdown', 2, 'completed', now())`.then(() => "done", (error: { code?: string }) => error.code ?? "error");
      await pages`commit`.catch(() => undefined);
      const afterBCommit = await charges;
      await checkpoint`commit`.catch(() => undefined);
      expect({ whileBOpen, pageInsert, afterBCommit }).toEqual({ whileBOpen: "done", pageInsert: "done", afterBCommit: "done" });
    } finally {
      await checkpoint`rollback`.catch(() => undefined);
      await pages`rollback`.catch(() => undefined);
      checkpoint.release();
      pages.release();
    }
  }, 30_000);

  // The cycle needs a particular interleaving; repeat the batch to hit it (about
  // one batch in four deadlocked with FOR UPDATE on an idle 8-CPU host).
  it.each(Array.from({ length: 6 }, (_, index) => index + 1))("parallel shard checkpoints and page batches finish without deadlocks or lost usage (batch %i)", async () => {
    const shards = 4;
    const rounds = 10;
    const pageNumbers = Array.from({ length: 50 }, (_, index) => index + 1);
    const docsPerShard = docIds.length / shards;
    const errors: unknown[] = [];
    let expectedCents = 0;

    const runShard = async (shardIndex: number) => {
      const documentIds = docIds.slice(shardIndex * docsPerShard, (shardIndex + 1) * docsPerShard);
      const state = WorkflowState.create(await store.loadRun(runId), []);
      state.executionGeneration = state.run.executionGeneration;
      state.stage = "extract-markdown";
      state.beginShard(documentIds);
      // Documents of a shard run concurrently and share its state, as runDocuments does.
      await Promise.all(documentIds.map(async (documentId) => {
        for (let round = 0; round < rounds; round++) {
          // A multi-row page batch (one FK check per row) racing other shards' checkpoints.
          await store.setPagesStageComplete(runId, documentId, `extract-markdown-${round}`, pageNumbers);
          state.usageLedger.enqueue(localCompute(0.25, { shardIndex, round, documentId }));
          state.usageLedger.enqueue(unitCharge(0.5, { shardIndex, round, documentId, pageNumber: round + 1 }));
          expectedCents += 0.5;
          state.artifactLedger.record(`${documentId}:round-${round}`, `s3://x/${documentId}/${round}`);
          await store.updateProgress(state);
        }
      }));
      await store.finishShard(state);
    };

    await Promise.all(Array.from({ length: shards }, (_, index) => runShard(index).catch((error) => {
      errors.push(error);
    })));

    expect(errors.map((error) => (error as { code?: string; message?: string }).code ?? String(error))).toEqual([]);
    const [usage] = await pg<{ events: number; charges: number; internal_cents: string; cents: string }[]>`
      select count(*)::int as events,
        count(*) filter (where metric = ${BILLABLE_UNIT_METRICS.fastPage})::int as charges,
        coalesce(sum(cost_cents) filter (where metric = 'worker-stage'), 0) as internal_cents,
        coalesce(sum(cost_cents), 0) as cents
      from usage_events where run_id = ${runId}`;
    expect(usage!.events).toBe(2 * shards * docsPerShard * rounds);
    expect(usage!.charges).toBe(shards * docsPerShard * rounds);
    expect(Number(usage!.internal_cents)).toBe(0);
    expect(Number(usage!.cents)).toBeCloseTo(expectedCents, 6);
    const [run] = await pg<{ spent_cents: string; artifacts: Record<string, string> }[]>`
      select spent_cents, artifacts from project_runs where id = ${runId}`;
    expect(Number(run!.spent_cents)).toBeCloseTo(expectedCents, 6);
    expect(Object.keys(run!.artifacts)).toHaveLength(docIds.length * rounds);
  }, 120_000);

  it("concurrent checkpoints of one shard state count its cost and usage once", async () => {
    const state = WorkflowState.create(await store.loadRun(runId), []);
    state.executionGeneration = state.run.executionGeneration;
    state.stage = "extract-markdown";
    state.beginShard(docIds.slice(0, 2));
    state.usageLedger.enqueue(localCompute(3));
    state.usageLedger.enqueue(unitCharge(5, { documentId: docIds[0]!, pageNumber: 1 }));
    await Promise.all([store.updateProgress(state), store.updateProgress(state), store.finishShard(state)]);
    const [run] = await pg<{ spent_cents: string }[]>`select spent_cents from project_runs where id = ${runId}`;
    expect(Number(run!.spent_cents)).toBe(5);
    const [usage] = await pg<{ events: number; cents: string }[]>`
      select count(*)::int as events, coalesce(sum(cost_cents), 0) as cents from usage_events where run_id = ${runId}`;
    expect(usage!.events).toBe(2);
    expect(Number(usage!.cents)).toBe(5);
  }, 30_000);
});

/**
 * The artifact writer (write_run_artifacts, migration 20261217T2101) under real concurrency: its run-row lock is FOR NO
 * KEY UPDATE, so a checkpoint that writes artifacts never waits on a child row's foreign-key lock; and a start
 * (updateProgress init) racing another writer decides from the row as it is under that lock, never from an older
 * snapshot.
 */
describe.skipIf(!realUrl)("artifact writer under real concurrency", () => {
  const refsPrefix = "refslock";
  const refsRun = `${refsPrefix}-run`;
  const refsDoc = `${refsPrefix}-doc`;
  let pg: Sql;
  let store: Store;

  const wipeRefs = async () => {
    await pg`delete from project_runs where id = ${refsRun}`;
    await pg`delete from documents where id = ${refsDoc}`;
    await pg`delete from projects where id = ${`${refsPrefix}-ws`}`;
    await pg`delete from organizations where id = ${`${refsPrefix}-org`}`;
  };

  beforeAll(async () => {
    pg = postgres(realUrl!, { max: 4, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(realUrl!, 60_000, { poolMax: 4 });
  });

  afterAll(async () => {
    await wipeRefs().catch(() => undefined);
    await store?.close();
    await pg?.end();
  });

  beforeEach(async () => {
    await wipeRefs();
    await pg`insert into "user" (id, name, email) values ('lock-u1', 'U', 'lock-u1@example.com') on conflict do nothing`;
    await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents) values (${`${refsPrefix}-org`}, 'R', ${`${refsPrefix}-org`}, 'lock-u1', 1000000)`;
    await pg`insert into projects (id, org_id, user_id, name) values (${`${refsPrefix}-ws`}, ${`${refsPrefix}-org`}, 'lock-u1', 'W')`;
    await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
      values (100, ${refsRun}, ${`${refsPrefix}-org`}, 'lock-u1', ${`${refsPrefix}-ws`}, 'bulk-upload', 'processing', 'extract-markdown', '{}', '{}')`;
    await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${refsDoc}, ${`${refsPrefix}-org`}, 'lock-u1', ${`${refsPrefix}-ws`}, ${refsRun}, 'a.pdf', 'application/pdf', 'k/refs', 'processing', 10)`;
  });

  it("a checkpoint that writes artifacts goes through while another transaction holds a child row's FOR KEY SHARE", async () => {
    const pages = await pg.reserve();
    try {
      await pages`begin`;
      await pages`insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at)
        values (${refsRun}, ${refsDoc}, 'extract-markdown', 1, 'completed', now())`;
      const state = WorkflowState.create(await store.loadRun(refsRun), []);
      state.executionGeneration = state.run.executionGeneration;
      state.stage = "extract-markdown";
      state.artifactLedger.record(`${refsDoc}:page-1`, "s3://b/refslock/page-1.png");
      const checkpoint = store.updateProgress(state).then(() => "done", (error: { code?: string }) => error.code ?? "error");
      const whilePagesOpen = await Promise.race([checkpoint, new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 2_000))]);
      await pages`commit`;
      expect({ whilePagesOpen, after: await checkpoint }).toEqual({ whilePagesOpen: "done", after: "done" });
      const refs = await pg`select uri, active from document_artifact_refs where document_id = ${refsDoc}`;
      expect(refs).toEqual([{ uri: "s3://b/refslock/page-1.png", active: true }]);
    } finally {
      await pages`rollback`.catch(() => undefined);
      pages.release();
    }
  }, 30_000);

  it("a start racing another writer of the same slot keeps the winner's file and records nothing stale (REPRO-C)", async () => {
    const reconciled = "s3://b/refslock/canonical-reconciled.json";
    const stale = "s3://b/refslock/canonical.json";
    const state = WorkflowState.create(await store.loadRun(refsRun), []);
    await store.hydrateState(state);
    state.artifactLedger.record(`${refsDoc}:canonical-document`, stale);
    const other = await pg.reserve();
    try {
      // The other writer holds the run row with its slot written, not yet committed.
      await other`begin`;
      const [{ execution_generation: generation }] = await pg<{ execution_generation: string | null }[]>`select execution_generation from project_runs where id = ${refsRun}`;
      await other`select write_run_artifacts(${refsRun}, ${pg.json({ [`${refsDoc}:canonical-document`]: reconciled })}::jsonb, false, true, ${generation})`;
      const start = store.updateProgress(state, { executionGeneration: generation ?? undefined }).then(() => "done", (error: Error) => error.message);
      expect(await Promise.race([start, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 500))])).toBe("waiting");
      await other`commit`;
      expect(await start).toBe("done");
    } finally {
      await other`rollback`.catch(() => undefined);
      other.release();
    }
    const [run] = await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${refsRun}`;
    expect(run!.artifacts[`${refsDoc}:canonical-document`]).toBe(reconciled);
    expect(await pg`select uri, active from document_artifact_refs where document_id = ${refsDoc} order by uri`)
      .toEqual([{ uri: reconciled, active: true }]);
  }, 30_000);

  it("a superseded attempt's late checkpoint writes no slot and reactivates nothing, and still commits (R15 HIGH-2)", async () => {
    const unredacted = "s3://b/refslock/canonical/doc-s1.json";
    const redacted = "s3://b/refslock/canonical-redacted/doc-s1.json";
    const slot = `${refsDoc}:pii-canonical`;
    const [{ execution_generation: before }] = await pg<{ execution_generation: string | null }[]>`select execution_generation from project_runs where id = ${refsRun}`;
    const attempt = async (generation: string, uri: string) => {
      const state = WorkflowState.create(await store.loadRun(refsRun), []);
      await store.hydrateState(state);
      state.executionGeneration = generation;
      state.stage = "pii-detect";
      state.artifactLedger.record(slot, uri);
      return state;
    };
    try {
      await pg`update project_runs set execution_generation = 'gen-1' where id = ${refsRun}`;
      // gen-1 writes the unredacted file; its late checkpoint is built now and sent after the rotation.
      await store.updateProgress(await attempt("gen-1", unredacted));
      const late = await attempt("gen-1", unredacted);
      // A resume rotates the execution; gen-2's redaction overwrites the slot.
      await pg`update project_runs set execution_generation = 'gen-2' where id = ${refsRun}`;
      await store.updateProgress(await attempt("gen-2", redacted));
      await store.updateProgress(late);
      const [run] = await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${refsRun}`;
      expect(run!.artifacts[slot]).toBe(redacted);
      expect(await pg`select uri, active from document_artifact_refs where document_id = ${refsDoc} and slot = ${slot} order by active desc`)
        .toEqual([{ uri: redacted, active: true }, { uri: unredacted, active: false }]);
      // The writer itself refuses a stale generation outright (DS001), writing nothing.
      const refused = await pg`select write_run_artifacts(${refsRun}, ${pg.json({ [slot]: unredacted })}::jsonb, false, true, 'gen-1')`
        .then(() => "wrote", (error: { code?: string }) => error.code);
      expect(refused).toBe("DS001");
      expect(await pg`select active from document_artifact_refs where document_id = ${refsDoc} and slot = ${slot} and uri = ${unredacted}`)
        .toEqual([{ active: false }]);
    } finally {
      await pg`update project_runs set execution_generation = ${before} where id = ${refsRun}`;
    }
  }, 30_000);
});
