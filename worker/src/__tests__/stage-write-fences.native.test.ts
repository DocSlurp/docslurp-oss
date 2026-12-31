import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { Store } from "../db/store.js";
import { closeExpired, repairFigureSlots, type AuditDoc } from "../figures/resume-runner.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { loadRunState } from "../pipeline/stage-execution.js";

type Sql = postgres.Sql<Record<string, unknown>>;

// Real Postgres (row locks across sessions): OSS CI's native job runs this with NATIVE_PG_TESTS=1 and a migrated DATABASE_URL.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

const outcome = (write: () => Promise<unknown>) =>
  write().then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String((error as { code?: string })?.code ?? error));
const waitingOr = (pending: Promise<string>, ms = 500) =>
  Promise.race([pending, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), ms))]);

/**
 * Stage-write fences (migration 20261217T2107 and the worker's run ledger): a run's terminal and cancel transitions lock
 * the run row so stage writes in flight serialize with them; a document stage's completion and failure belong to the
 * attempt that started it; run-stage writes belong to the run's own execution; the figure expiry keeps the global lock
 * order and the figure slot repair runs under the asset-ledger lock.
 */
describe.skipIf(!url)("stage-write fences", () => {
  const prefix = "fence";
  const org = `${prefix}-org`;
  const project = `${prefix}-ws`;
  const run = `${prefix}-run`;
  const doc = `${prefix}-doc`;
  let pg: Sql;
  let store: Store;

  const wipe = async () => {
    await pg`delete from documents where id = ${doc}`;
    await pg`delete from project_runs where id = ${run}`;
    await pg`delete from projects where id = ${project}`;
    await pg`delete from organizations where id = ${org}`;
  };
  const load = (executionGeneration: string | null | undefined = "g") =>
    loadRunState(store, run, executionGeneration === undefined ? { hydrate: true } : { hydrate: true, executionGeneration });
  const refs = async () => pg<{ uri: string; active: boolean }[]>`
    select uri, active from document_artifact_refs where document_id = ${doc} order by uri`;
  const stageRow = async (stage: string) => (await pg<{ status: string; artifact_uri: string | null }[]>`
    select status, artifact_uri from document_run_stage_states where run_id = ${run} and document_id = ${doc} and stage_name = ${stage}`)[0];

  beforeAll(async () => {
    pg = postgres(url!, { max: 6, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(url!, 60_000, { poolMax: 6 });
  });

  afterAll(async () => {
    await wipe().catch(() => undefined);
    await store?.close();
    await pg?.end();
  });

  beforeEach(async () => {
    await wipe();
    await pg`insert into "user" (id, name, email) values ('fence-u1', 'U', 'fence-u1@example.com') on conflict do nothing`;
    await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents) values (${org}, 'F', ${org}, 'fence-u1', 1000000)`;
    await pg`insert into projects (id, org_id, user_id, name) values (${project}, ${org}, 'fence-u1', 'W')`;
    await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
      values (100, ${run}, ${org}, 'fence-u1', ${project}, 'bulk-upload', 'processing', 'extract-markdown', '{}', '{}')`;
    await pg`update project_runs set execution_generation = 'g' where id = ${run}`;
    await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${doc}, ${org}, 'fence-u1', ${project}, ${run}, 'po.pdf', 'application/pdf', 'k/fence', 'processing', 1)`;
  });

  // HIGH-1: each kind of terminal or cancel transition, as its writers issue it (a plain UPDATE: FOR NO KEY UPDATE).
  // run-admission failPolicyRefusedRun and data-deletion; run-lifecycle fail (dead letter); finalize and the materialize
  // client's completion; a user's cancel and a settings change (cancel requested); the credit block; a rotation.
  const transitions: Array<{ name: string; sql: (tx: Sql) => Promise<unknown>; expected: { complete: string; fail: string; start: string } }> = [
    { name: "policy refusal (failed, cancelled; documents cancelled)", sql: async (tx) => {
      await tx`update project_runs set status = 'failed', control_state = 'cancelled', error = 'refused' where id = ${run}`;
      await tx`update documents set status = 'cancelled' where run_id = ${run}`;
    }, expected: { complete: "stale", fail: "stale", start: "stale" } },
    { name: "dead letter (failed, dead-letter)", sql: (tx) => tx`update project_runs set status = 'failed', control_state = 'dead-letter' where id = ${run}`,
      expected: { complete: "stale", fail: "stale", start: "stale" } },
    { name: "completion", sql: (tx) => tx`update project_runs set status = 'completed', stage = 'completed' where id = ${run}`,
      expected: { complete: "stale", fail: "stale", start: "stale" } },
    { name: "credit block", sql: (tx) => tx`update project_runs set status = 'blocked' where id = ${run}`,
      expected: { complete: "stale", fail: "stale", start: "stale" } },
    // A requested cancel lets the stage in flight finish (migration 0205), and starts nothing new.
    { name: "cancel requested", sql: (tx) => tx`update project_runs set control_state = 'cancel_requested' where id = ${run}`,
      expected: { complete: "wrote", fail: "wrote", start: "stale" } },
    { name: "generation rotation", sql: (tx) => tx`update project_runs set execution_generation = 'g2' where id = ${run}`,
      expected: { complete: "stale", fail: "stale", start: "stale" } },
  ];
  for (const transition of transitions) {
    it(`a stage write racing an uncommitted ${transition.name} waits for it, then reads it (R18 HIGH-1)`, async () => {
      const seen: Record<string, string> = {};
      for (const op of ["complete", "fail", "start"] as const) {
        await pg`update project_runs set status = 'processing', stage = 'extract-markdown', control_state = null, error = null, execution_generation = 'g' where id = ${run}`;
        await pg`update documents set status = 'processing' where id = ${doc}`;
        await pg`delete from document_run_stage_states where run_id = ${run}`;
        await pg`delete from document_artifact_refs where document_id = ${doc}`;
        const state = await load();
        await store.startDocumentStage(state, doc, "extract-markdown");
        const uri = `s3://b/fence-u1/fence/${op}.md`;
        const holder = await pg.reserve();
        try {
          await holder`begin`;
          await transition.sql(holder as unknown as Sql);
          const written = outcome(() => op === "complete"
            ? store.completeDocumentStage(state, doc, "extract-markdown", uri, {})
            : op === "fail"
              ? store.failDocumentStage(state, doc, "extract-markdown", "late", uri)
              : store.startDocumentStage(state, doc, "pii-detect"));
          expect(await waitingOr(written)).toBe("waiting");
          await holder`commit`;
          seen[op] = await written;
        } finally {
          await holder`rollback`.catch(() => undefined);
          holder.release();
        }
        const active = (await refs()).filter((ref) => ref.active).map((ref) => ref.uri);
        expect(active).toEqual(seen[op] === "wrote" && op !== "start" ? [uri] : []);
        // A cancelled document is never revived.
        if (transition.name.startsWith("policy refusal")) expect((await pg`select status from documents where id = ${doc}`)[0]).toEqual({ status: "cancelled" });
      }
      expect(seen).toEqual(transition.expected);
    }, 60_000);
  }

  it("a stage write already in flight makes the transition wait: the write lands first, then the run ends (R18 HIGH-1)", async () => {
    const state = await load();
    await store.startDocumentStage(state, doc, "extract-markdown");
    // The guard's lock as a stage write holds it, open.
    const writer = await pg.reserve();
    try {
      await writer`begin`;
      await writer`select id from project_runs where id = ${run} and execution_generation = 'g' for key share`;
      const ended = pg`update project_runs set status = 'failed', control_state = 'cancelled' where id = ${run}`.then(() => "ended", (error: { code?: string }) => error.code ?? "error");
      expect(await waitingOr(ended)).toBe("waiting");
      await writer`commit`;
      expect(await ended).toBe("ended");
    } finally {
      await writer`rollback`.catch(() => undefined);
      writer.release();
    }
  }, 30_000);

  it("a delayed attempt of the same execution on a live run overwrites, fails and reopens nothing (R18 HIGH-2)", async () => {
    const v1 = "s3://b/fence-u1/fence/extract-v1-unredacted.md";
    const v2 = "s3://b/fence-u1/fence/extract-v2-redacted.md";
    // Attempt 1 starts and stalls; Temporal retries the activity (same generation): attempt 2 starts, completes the
    // extraction (redacted) and the PII scan.
    const attempt1 = await load();
    await store.startDocumentStage(attempt1, doc, "extract-markdown");
    const attempt2 = await load();
    await store.startDocumentStage(attempt2, doc, "extract-markdown");
    await store.completeDocumentStage(attempt2, doc, "extract-markdown", v2, {});
    await store.startDocumentStage(attempt2, doc, "pii-detect");
    await store.completeDocumentStage(attempt2, doc, "pii-detect", "", {});
    await pg`update documents set status = 'pii_blocked', lexical_searchable_at = now() where id = ${doc}`;

    expect({
      complete: await outcome(() => store.completeDocumentStage(attempt1, doc, "extract-markdown", v1, {})),
      fail: await outcome(() => store.failDocumentStage(attempt1, doc, "extract-markdown", "attempt 1 timed out", undefined)),
      start: await outcome(() => store.startDocumentStage(attempt1, doc, "pii-detect")),
    }).toEqual({ complete: "stale", fail: "stale", start: "stale" });
    expect(await stageRow("extract-markdown")).toEqual({ status: "completed", artifact_uri: v2 });
    expect((await stageRow("pii-detect"))?.status).toBe("completed");
    expect(await refs()).toEqual([{ uri: v2, active: true }]);
    const [document] = await pg<{ status: string; searchable: boolean }[]>`
      select status, lexical_searchable_at is not null as searchable from documents where id = ${doc}`;
    expect(document).toEqual({ status: "pii_blocked", searchable: true });
  }, 30_000);

  it("a deliberate rerun reopens only the completion it read (R18 HIGH-2)", async () => {
    const first = await load();
    await store.startDocumentStage(first, doc, "quarantine");
    await store.completeDocumentStage(first, doc, "quarantine", "", {});
    // Two reruns that read the same completion: the first reopens and completes it again, the second is stale.
    const rerunA = await load();
    const rerunB = await load();
    expect(await outcome(() => store.startDocumentStage(rerunA, doc, "quarantine", { reopenCompleted: true }))).toBe("wrote");
    await store.completeDocumentStage(rerunA, doc, "quarantine", "", { rescanned: true });
    expect(await outcome(() => store.startDocumentStage(rerunB, doc, "quarantine", { reopenCompleted: true }))).toBe("stale");
    expect((await stageRow("quarantine"))?.status).toBe("completed");
    // Without reopenCompleted a completed stage is never reopened, even by a state that read it.
    expect(await outcome(async () => store.startDocumentStage(await load(), doc, "quarantine"))).toBe("stale");
  }, 30_000);

  it("a superseded execution's run-stage start, completion and failure write nothing on the live run (R18 HIGH-3)", async () => {
    const stale = await load("g");
    await pg`update project_runs set execution_generation = 'g2' where id = ${run}`;
    const current = await load("g2");
    await store.startRunStage(current, "pii-detect");
    await store.startDocumentStage(current, doc, "pii-detect");
    expect({
      fail: await outcome(() => store.failRunStage(stale, "pii-detect", "stale failure")),
      complete: await outcome(() => store.completeRunStage(stale, "pii-detect", "", {})),
      start: await outcome(() => store.startRunStage(stale, "embed")),
    }).toEqual({ fail: "stale", complete: "stale", start: "stale" });
    expect(await pg`select stage_name, status from project_run_stage_states where run_id = ${run} order by stage_name`)
      .toEqual([{ stage_name: "pii-detect", status: "processing" }]);
    expect((await stageRow("pii-detect"))?.status).toBe("processing");
    expect((await pg`select status from documents where id = ${doc}`)[0]).toEqual({ status: "processing" });
    // The current execution's own writes still land.
    await store.completeRunStage(current, "pii-detect", "", {});
    expect((await pg`select status from project_run_stage_states where run_id = ${run}`)[0]).toEqual({ status: "completed" });
  }, 30_000);

  it("a state with no execution writes no stage row and no file on a run with no generation; an explicit adoption does (R18 LOW-1)", async () => {
    await pg`update project_runs set execution_generation = null where id = ${run}`;
    const none = await loadRunState(store, run, { hydrate: true });
    expect(none.executionGeneration).toBeUndefined();
    expect(await outcome(() => store.startDocumentStage(none, doc, "extract-markdown"))).toBe("stale");
    none.artifactLedger.record(`${doc}:page-1`, "s3://b/fence-u1/fence/page-1.png");
    await store.updateProgress(none).catch(() => undefined);
    expect(await refs()).toEqual([]);
    expect((await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${run}`)[0]!.artifacts).toEqual({});

    const adopted = await loadRunState(store, run, { hydrate: true, adoptCurrentExecution: true });
    expect(adopted.executionGeneration).toBeNull();
    await store.startDocumentStage(adopted, doc, "extract-markdown");
    await store.completeDocumentStage(adopted, doc, "extract-markdown", "s3://b/fence-u1/fence/adopted.md", {});
    expect(await refs()).toEqual([{ uri: "s3://b/fence-u1/fence/adopted.md", active: true }]);
  }, 30_000);

  it("a refused start writes no file slot (R18 LOW-2)", async () => {
    await pg`update project_runs set status = 'queued', control_state = 'paused' where id = ${run}`;
    const state = WorkflowState.create(await store.loadRun(run), []);
    state.executionGeneration = "g";
    state.artifactLedger.record(`${doc}:page-1`, "s3://b/fence-u1/fence/init-page-1.png");
    expect(await outcome(() => store.updateProgress(state, { executionGeneration: "g" }))).toBe("stale");
    expect(await refs()).toEqual([]);
    expect((await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${run}`)[0]!.artifacts).toEqual({});
    // Startable again: the same start writes its slot and records it.
    await pg`update project_runs set control_state = null where id = ${run}`;
    await store.updateProgress(state, { executionGeneration: "g" });
    expect(await refs()).toEqual([{ uri: "s3://b/fence-u1/fence/init-page-1.png", active: true }]);
  }, 30_000);

  describe("figures", () => {
    const asset = "p1.1";
    const storageKey = `fence-u1/${run}/doppler/${doc}/images/page-0001/image-001.png`;
    const slot = `${doc}:doppler-figure:${asset}`;
    const figureUri = `s3://b/${storageKey}`;
    const auditDoc = async (): Promise<AuditDoc> => {
      const [level] = await pg<{ level_at: string }[]>`select updated_at::text as level_at from document_extraction_levels where document_id = ${doc}`;
      return {
        document_id: doc, org_id: org, project_id: project, run_id: run, assets_current: false, doc_status: "completed", expired: true,
        manifest_key: null, level_at: level!.level_at, user_id: "fence-u1", storage_prefix: null,
      };
    };

    beforeEach(async () => {
      await pg`update documents set status = 'completed' where id = ${doc}`;
      // An expired figure level (not current, last written long ago) with one stored figure and its slot.
      await pg`insert into document_extraction_levels (document_id, org_id, project_id, run_id, images_status, assets_current, updated_at)
        values (${doc}, ${org}, ${project}, ${run}, 'partial', false, '2020-01-01T00:00:00Z')`;
      await pg`insert into document_assets (document_id, org_id, project_id, run_id, asset_id, page_number, kind, fate, status, source, format,
          bytes, sha256, width, height, file_of, storage_key, storage_state)
        values (${doc}, ${org}, ${project}, ${run}, ${asset}, 1, 'picture', 'block', 'extracted', 'render', 'png',
          10, ${"a".repeat(64)}, 10, 10, ${asset}, ${storageKey}, 'stored')`;
      await pg`select write_run_artifacts(${run}, ${pg.json({ [slot]: figureUri })}::jsonb, false, true, 'g')`;
      await pg`insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri, updated_at)
        values (${run}, ${doc}, 'extract-markdown', 'completed', 1, 's3://b/fence-u1/fence/figures.md', now())`;
    });

    it("closing an expired document never deadlocks with its deletion (R18 MED-1)", async () => {
      // A run writer holds the run row, so the close is caught between taking the run and the document; the deletion
      // then takes the document and its children. The old order (stage row first, run later) deadlocked here.
      const holder = await pg.reserve();
      const deleter = await pg.reserve();
      try {
        await holder`begin`;
        await holder`select id from project_runs where id = ${run} for no key update`;
        const closed = closeExpired(pg, await auditDoc(), new Date()).then(() => "closed", (error: { code?: string }) => error.code ?? "error");
        await new Promise((resolve) => setTimeout(resolve, 200));
        await deleter`begin`;
        await deleter`set local lock_timeout = '10s'`;
        const deleted = deleter`delete from documents where id = ${doc}`.then(() => "deleted", (error: { code?: string }) => error.code ?? "error");
        // The deletion does not wait for the close: the close holds none of the document's rows yet.
        expect(await waitingOr(deleted)).toBe("deleted");
        await holder`commit`;
        await deleter`commit`;
        expect(await closed).toBe("closed");
      } finally {
        await holder`rollback`.catch(() => undefined);
        await deleter`rollback`.catch(() => undefined);
        holder.release();
        deleter.release();
      }
    }, 30_000);

    it("a slot repair waits for an expiry in progress and adds back nothing it removed (R18 MED-1)", async () => {
      const storage = { uri: (key: string) => `s3://b/${key}` };
      // A crash left the stored figure without its slot (what the repair is for); the level is current.
      await pg`update project_runs set artifacts = artifacts - ${slot}::text where id = ${run}`;
      await pg`update document_extraction_levels set assets_current = true where document_id = ${doc}`;
      expect(await refs()).toContainEqual({ uri: figureUri, active: false });
      // The expiry holds the document's asset-ledger lock and has dropped the rows, not yet committed.
      const closer = await pg.reserve();
      try {
        await closer`begin`;
        await closer`select pg_advisory_xact_lock(hashtext(${`document-assets:${doc}`}))`;
        await closer`delete from document_assets where document_id = ${doc}`;
        const repaired = repairFigureSlots(pg, storage, { documentId: doc, orgId: org, projectId: project, runId: run });
        expect(await waitingOr(repaired.then(String))).toBe("waiting");
        await closer`commit`;
        expect(await repaired).toBe(0);
      } finally {
        await closer`rollback`.catch(() => undefined);
        closer.release();
      }
      expect(await refs()).toContainEqual({ uri: figureUri, active: false });
      // With the row stored again, the repair adds the slot back through the writer, recorded.
      await pg`insert into document_assets (document_id, org_id, project_id, run_id, asset_id, page_number, kind, fate, status, source, format,
          bytes, sha256, width, height, file_of, storage_key, storage_state)
        values (${doc}, ${org}, ${project}, ${run}, ${asset}, 1, 'picture', 'block', 'extracted', 'render', 'png',
          10, ${"a".repeat(64)}, 10, 10, ${asset}, ${storageKey}, 'stored')`;
      expect(await repairFigureSlots(pg, storage, { documentId: doc, orgId: org, projectId: project, runId: run })).toBe(1);
      expect(await refs()).toContainEqual({ uri: figureUri, active: true });
    }, 30_000);
  });
});
