import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { Store } from "../db/store.js";
import { WorkflowState } from "../pipeline/pipeline.js";

type Sql = postgres.Sql<Record<string, unknown>>;

// Real Postgres (PGlite serves one connection at a time): OSS CI's native job runs this with NATIVE_PG_TESTS=1 and a
// migrated DATABASE_URL.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

/**
 * The artifact writer (write_run_artifacts, migration 20261217T2101) under real concurrency: its run-row lock is FOR NO
 * KEY UPDATE, so a checkpoint that writes artifacts never waits on a child row's foreign-key lock; and a start
 * (updateProgress init) racing another writer decides from the row as it is under that lock, never from an older
 * snapshot.
 */
describe.skipIf(!url)("artifact writer under real concurrency", () => {
  const refsPrefix = "refslock";
  const refsRun = `${refsPrefix}-run`;
  const refsDoc = `${refsPrefix}-doc`;
  // Two documents whose slot keys sort (jsonb: shorter key first) opposite to their ids.
  const refsDocA = `${refsPrefix}-a-long`;
  const refsDocB = `${refsPrefix}-b`;
  let pg: Sql;
  let store: Store;

  const wipeRefs = async () => {
    await pg`delete from project_runs where id = ${refsRun}`;
    await pg`delete from documents where id in (${refsDoc}, ${refsDocA}, ${refsDocB})`;
    await pg`delete from projects where id = ${`${refsPrefix}-ws`}`;
    await pg`delete from organizations where id = ${`${refsPrefix}-org`}`;
  };

  beforeAll(async () => {
    pg = postgres(url!, { max: 4, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(url!, 60_000, { poolMax: 4 });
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
      state.artifactLedger.record(`${refsDoc}:page-1`, "s3://b/lock-u1/refslock-run/page-1.png");
      const checkpoint = store.updateProgress(state).then(() => "done", (error: { code?: string }) => error.code ?? "error");
      const whilePagesOpen = await Promise.race([checkpoint, new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 2_000))]);
      await pages`commit`;
      expect({ whilePagesOpen, after: await checkpoint }).toEqual({ whilePagesOpen: "done", after: "done" });
      const refs = await pg`select uri, active from document_artifact_refs where document_id = ${refsDoc}`;
      expect(refs).toEqual([{ uri: "s3://b/lock-u1/refslock-run/page-1.png", active: true }]);
    } finally {
      await pages`rollback`.catch(() => undefined);
      pages.release();
    }
  }, 30_000);

  it("a start racing another writer of the same slot keeps the winner's file and records nothing stale (REPRO-C)", async () => {
    const reconciled = "s3://b/lock-u1/refslock-run/canonical-reconciled.json";
    const stale = "s3://b/lock-u1/refslock-run/canonical.json";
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
    const unredacted = "s3://b/lock-u1/refslock-run/canonical/doc-s1.json";
    const redacted = "s3://b/lock-u1/refslock-run/canonical-redacted/doc-s1.json";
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

  it("a document delete racing a checkpoint that overwrites its slot never deadlocks (R15 detail MED-1)", async () => {
    const [{ execution_generation: generation }] = await pg<{ execution_generation: string | null }[]>`select execution_generation from project_runs where id = ${refsRun}`;
    const slot = `${refsDoc}:canonical-document`;
    await pg`select write_run_artifacts(${refsRun}, ${pg.json({ [slot]: "s3://b/lock-u1/refslock-run/v1.json" })}::jsonb, false, true, ${generation})`;
    const deleter = await pg.reserve();
    const writer = await pg.reserve();
    try {
      // The delete's order: the document row first, then its references (by cascade).
      await deleter`begin`;
      await deleter`set local lock_timeout = '10s'`;
      await deleter`select id from documents where id = ${refsDoc} for update`;
      // The overwrite (deactivate v1, record v2) waits on the document before it touches any reference row.
      await writer`begin`;
      await writer`set local lock_timeout = '10s'`;
      const write = writer`select write_run_artifacts(${refsRun}, ${pg.json({ [slot]: "s3://b/lock-u1/refslock-run/v2.json" })}::jsonb, false, true, ${generation})`
        .then(() => "done", (error: { code?: string }) => error.code ?? "error");
      expect(await Promise.race([write, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 500))])).toBe("waiting");
      const deleted = await deleter`delete from documents where id = ${refsDoc}`.then(() => "done", (error: { code?: string }) => error.code ?? "error");
      await deleter`commit`.catch(() => undefined);
      expect({ deleted, write: await write }).toEqual({ deleted: "done", write: "done" });
      await writer`commit`;
      expect(await pg`select 1 from document_artifact_refs where document_id = ${refsDoc}`).toHaveLength(0);
    } finally {
      await deleter`rollback`.catch(() => undefined);
      await writer`rollback`.catch(() => undefined);
      deleter.release();
      writer.release();
    }
  }, 30_000);

  const generationOf = async () =>
    (await pg<{ execution_generation: string | null }[]>`select execution_generation from project_runs where id = ${refsRun}`)[0]!.execution_generation;

  it("a superseded attempt's late stage completion or failure writes no stage output and no reference (R16 HIGH-1)", async () => {
    const before = await generationOf();
    const unredacted = "s3://b/lock-u1/refslock-run/stage/extract-unredacted.md";
    const attempt = async (generation: string) => {
      const state = WorkflowState.create(await store.loadRun(refsRun), [await store.loadDocument(refsDoc, { runId: refsRun })]);
      state.executionGeneration = generation;
      state.stage = "extract-markdown";
      return state;
    };
    try {
      await pg`update project_runs set execution_generation = 'gen-1' where id = ${refsRun}`;
      const late = await attempt("gen-1");
      await store.startDocumentStage(late, refsDoc, "extract-markdown");
      // A resume rotates the execution and finishes the run; gen-1's activity is still running.
      await pg`update project_runs set execution_generation = 'gen-2', status = 'completed', stage = 'completed' where id = ${refsRun}`;
      const complete = await store.completeDocumentStage(late, refsDoc, "extract-markdown", unredacted, {})
        .then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String(error));
      const fail = await store.failDocumentStage(late, refsDoc, "pii-detect", "late failure", "s3://b/lock-u1/refslock-run/stage/pii.json")
        .then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String(error));
      const index = await store.completeDocumentStage(late, refsDoc, "index", "", {})
        .then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String(error));
      expect({ complete, fail, index }).toEqual({ complete: "stale", fail: "stale", index: "stale" });
      expect(await pg`select stage_name, status, artifact_uri from document_run_stage_states where run_id = ${refsRun}`)
        .toEqual([{ stage_name: "extract-markdown", status: "processing", artifact_uri: null }]);
      expect(await pg`select uri from document_artifact_refs where document_id = ${refsDoc}`).toHaveLength(0);
      expect(await pg`select status from documents where id = ${refsDoc}`).toEqual([{ status: "processing" }]);
      // The current execution still writes, and its output is recorded.
      await pg`update project_runs set status = 'processing', stage = 'extract-markdown' where id = ${refsRun}`;
      // (its own attempt: it starts the stage, then completes it).
      const current = await attempt("gen-2");
      await store.startDocumentStage(current, refsDoc, "extract-markdown");
      await store.completeDocumentStage(current, refsDoc, "extract-markdown", unredacted, {});
      expect(await pg`select uri, active from document_artifact_refs where document_id = ${refsDoc}`).toEqual([{ uri: unredacted, active: true }]);
    } finally {
      await pg`update project_runs set execution_generation = ${before}, status = 'processing', stage = 'extract-markdown' where id = ${refsRun}`;
    }
  }, 30_000);

  it("a stage start, completion or failure racing an uncommitted generation rotation waits for it and writes nothing (R17 MED-1)", async () => {
    const before = await generationOf();
    const unredacted = "s3://b/lock-u1/refslock-run/stage/racing-unredacted.md";
    try {
      await pg`update project_runs set execution_generation = 'gen-1' where id = ${refsRun}`;
      const late = WorkflowState.create(await store.loadRun(refsRun), [await store.loadDocument(refsDoc, { runId: refsRun })]);
      late.executionGeneration = "gen-1";
      late.stage = "extract-markdown";
      await store.startDocumentStage(late, refsDoc, "extract-markdown");
      for (const write of [
        () => store.completeDocumentStage(late, refsDoc, "extract-markdown", unredacted, {}),
        () => store.failDocumentStage(late, refsDoc, "pii-detect", "late failure", unredacted),
        () => store.startDocumentStage(late, refsDoc, "pii-detect"),
      ]) {
        await pg`update project_runs set execution_generation = 'gen-1' where id = ${refsRun}`;
        const rotator = await pg.reserve();
        try {
          // As recover and resumeFailed do: the run row FOR UPDATE, then a new generation, not yet committed.
          await rotator`begin`;
          await rotator`select id from project_runs where id = ${refsRun} for update`;
          await rotator`update project_runs set execution_generation = 'gen-2' where id = ${refsRun}`;
          const written = write().then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String(error));
          expect(await Promise.race([written, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 500))])).toBe("waiting");
          await rotator`commit`;
          expect(await written).toBe("stale");
        } finally {
          await rotator`rollback`.catch(() => undefined);
          rotator.release();
        }
      }
      expect(await pg`select uri from document_artifact_refs where document_id = ${refsDoc}`).toHaveLength(0);
      expect(await pg`select stage_name, artifact_uri from document_run_stage_states where run_id = ${refsRun}`)
        .toEqual([{ stage_name: "extract-markdown", artifact_uri: null }]);
    } finally {
      await pg`update project_runs set execution_generation = ${before} where id = ${refsRun}`;
    }
  }, 30_000);

  // Same generation, run no longer live: migration 0205's rule refuses every stage write (R17 adversarial HIGH-1).
  for (const [status, control] of [["completed", null], ["failed", null], ["cancelled", null], ["blocked", null], ["processing", "dead-letter"], ["processing", "cancelled"]] as const) {
    it(`the current execution's stage start, completion and failure write nothing on a ${control ?? status} run (R17 HIGH-1)`, async () => {
      const generation = await generationOf();
      const state = WorkflowState.create(await store.loadRun(refsRun), [await store.loadDocument(refsDoc, { runId: refsRun })]);
      state.executionGeneration = generation;
      state.stage = "extract-markdown";
      await store.startDocumentStage(state, refsDoc, "extract-markdown");
      try {
        await pg`update project_runs set status = ${status}, control_state = ${control} where id = ${refsRun}`;
        const outcome = (write: () => Promise<void>) => write().then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String(error));
        expect({
          complete: await outcome(() => store.completeDocumentStage(state, refsDoc, "extract-markdown", "s3://b/lock-u1/refslock-run/stage/v1.md", {})),
          fail: await outcome(() => store.failDocumentStage(state, refsDoc, "extract-markdown", "late", undefined)),
          start: await outcome(() => store.startDocumentStage(state, refsDoc, "pii-detect")),
        }).toEqual({ complete: "stale", fail: "stale", start: "stale" });
        expect(await pg`select stage_name, status, artifact_uri from document_run_stage_states where run_id = ${refsRun}`)
          .toEqual([{ stage_name: "extract-markdown", status: "processing", artifact_uri: null }]);
        expect(await pg`select uri from document_artifact_refs where document_id = ${refsDoc}`).toHaveLength(0);
      } finally {
        await pg`update project_runs set status = 'processing', control_state = null where id = ${refsRun}`;
      }
    }, 30_000);
  }

  it("a delayed pii-detect start on a completed run reopens nothing: the document stays completed and its files stay served (R17 HIGH-2)", async () => {
    const before = await generationOf();
    try {
      await pg`update project_runs set execution_generation = 'gen-1' where id = ${refsRun}`;
      const late = WorkflowState.create(await store.loadRun(refsRun), [await store.loadDocument(refsDoc, { runId: refsRun })]);
      late.executionGeneration = "gen-1";
      late.stage = "pii-detect";
      await pg`insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri, started_at, completed_at, updated_at)
        values (${refsRun}, ${refsDoc}, 'pii-detect', 'completed', 1, 's3://b/lock-u1/refslock-run/stage/pii.json', now(), now(), now())`;
      await pg`update documents set status = 'pii_blocked' where id = ${refsDoc}`;
      for (const [generation, status] of [["gen-1", "completed"], ["gen-2", "completed"]] as const) {
        // The same execution after the run completed, then a superseded one after a rotation.
        await pg`update project_runs set execution_generation = ${generation}, status = ${status}, stage = 'completed' where id = ${refsRun}`;
        const started = await store.startDocumentStage(late, refsDoc, "pii-detect")
          .then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String(error));
        expect(started).toBe("stale");
      }
      expect(await pg`select status, artifact_uri from document_run_stage_states where run_id = ${refsRun} and stage_name = 'pii-detect'`)
        .toEqual([{ status: "completed", artifact_uri: "s3://b/lock-u1/refslock-run/stage/pii.json" }]);
      expect(await pg`select status from documents where id = ${refsDoc}`).toEqual([{ status: "pii_blocked" }]);
      expect(await pg`select active from document_artifact_refs where document_id = ${refsDoc}`).toEqual([{ active: true }]);
    } finally {
      await pg`update project_runs set execution_generation = ${before}, status = 'processing', stage = 'extract-markdown' where id = ${refsRun}`;
    }
  }, 30_000);

  // A delete of several documents and a write over the same documents: the writer locks them in id order, as the
  // delete below does, so one waits for the other instead of each holding a document the other needs.
  for (const [name, write] of [
    ["write_run_artifacts", (client: Sql, slots: Record<string, string>, generation: string | null) =>
      client`select write_run_artifacts(${refsRun}, ${client.json(slots)}::jsonb, false, true, ${generation})`],
    ["the fallback trigger", (client: Sql, slots: Record<string, string>) =>
      client`update project_runs set artifacts = coalesce(artifacts, '{}'::jsonb) || ${client.json(slots)}::jsonb where id = ${refsRun}`],
  ] as const) {
    it(`a multi-document delete racing a multi-document write through ${name} never deadlocks (R16 MED-1)`, async () => {
      for (const id of [refsDocA, refsDocB]) {
        await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values (${id}, ${`${refsPrefix}-org`}, 'lock-u1', ${`${refsPrefix}-ws`}, ${refsRun}, 'a.pdf', 'application/pdf', ${`k/${id}`}, 'processing', 1)`;
      }
      const generation = await generationOf();
      const slots = { [`${refsDocA}:canonical-document`]: "s3://b/lock-u1/refslock-run/a.json", [`${refsDocB}:canonical-document`]: "s3://b/lock-u1/refslock-run/b.json" };
      const deleter = await pg.reserve();
      const writer = await pg.reserve();
      try {
        await deleter`begin`;
        await deleter`set local lock_timeout = '10s'`;
        await deleter`delete from documents where id = ${refsDocA}`;
        await writer`begin`;
        await writer`set local lock_timeout = '10s'`;
        const written = write(writer, slots, generation).then(() => "done", (error: { code?: string }) => error.code ?? "error");
        expect(await Promise.race([written, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 500))])).toBe("waiting");
        const deleted = await deleter`delete from documents where id = ${refsDocB}`.then(() => "done", (error: { code?: string }) => error.code ?? "error");
        await deleter`commit`.catch(() => undefined);
        expect({ deleted, written: await written }).toEqual({ deleted: "done", written: "done" });
        await writer`commit`;
        expect(await pg`select 1 from document_artifact_refs where document_id in (${refsDocA}, ${refsDocB})`).toHaveLength(0);
      } finally {
        await deleter`rollback`.catch(() => undefined);
        await writer`rollback`.catch(() => undefined);
        deleter.release();
        writer.release();
      }
    }, 30_000);
  }
});
