import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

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
  let pg: Sql;
  let store: Store;

  const wipeRefs = async () => {
    await pg`delete from project_runs where id = ${refsRun}`;
    await pg`delete from documents where id = ${refsDoc}`;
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

  it("a document delete racing a checkpoint that overwrites its slot never deadlocks (R15 detail MED-1)", async () => {
    const [{ execution_generation: generation }] = await pg<{ execution_generation: string | null }[]>`select execution_generation from project_runs where id = ${refsRun}`;
    const slot = `${refsDoc}:canonical-document`;
    await pg`select write_run_artifacts(${refsRun}, ${pg.json({ [slot]: "s3://b/refslock/v1.json" })}::jsonb, false, true, ${generation})`;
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
      const write = writer`select write_run_artifacts(${refsRun}, ${pg.json({ [slot]: "s3://b/refslock/v2.json" })}::jsonb, false, true, ${generation})`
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
});
