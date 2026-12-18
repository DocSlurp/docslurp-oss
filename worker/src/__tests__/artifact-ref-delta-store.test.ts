import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store } from "../db/store.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * Progress checkpoints write only the artifact slots they changed, and record those slots' file references
 * (document_artifact_refs) from the same delta in the same transaction: the fallback trigger never compares the run's
 * whole map, and a checkpoint with no new slot leaves artifacts out of its update.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let store: Store;
let sql: postgres.Sql<Record<string, unknown>>;

beforeAll(async () => {
  db = await createMigratedDatabase();
  const served = await serveOnRandomPort(db);
  server = served.server;
  store = new Store(`postgres://postgres@127.0.0.1:${served.port}/postgres`, 60_000, { poolMax: 1 });
  sql = (store as unknown as { sql: postgres.Sql<Record<string, unknown>> }).sql;
  await sql`insert into "user"(id, name, email) values ('u1', 'A', 'a@x')`;
  await sql`insert into organizations(id, name, slug, created_by_user_id, credit_balance_cents) values ('o1', 'O', 'o', 'u1', 1000), ('o2', 'P', 'p', 'u1', 1000)`;
  await sql`insert into projects(id, org_id, user_id, name) values ('w1', 'o1', 'u1', 'W'), ('w2', 'o2', 'u1', 'X')`;
  await sql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts) values
    (100, 'run-1', 'o1', 'u1', 'w1', 'bulk-upload', 'processing', 'embed', '{}', '{"doc-1:markdown":"s3://b/m1"}')`;
  await sql`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status) values
    ('doc-1', 'o1', 'u1', 'w1', 'run-1', 'a.pdf', 'application/pdf', 'k1', 'processing'),
    ('doc-x', 'o2', 'u1', 'w2', null, 'x.pdf', 'application/pdf', 'kx', 'completed')`;
  // Counts the run updates that name artifacts, and whether the delta writer's mark was set when they fired.
  await sql`create table artifact_writes (marked text)`;
  await sql`create function count_artifact_writes() returns trigger language plpgsql as $$
    begin insert into artifact_writes values (current_setting('docslurp.refs_recorded', true)); return null; end $$`;
  await sql`create trigger count_artifact_writes after update of artifacts on project_runs for each row execute function count_artifact_writes()`;
}, 120_000);

afterAll(async () => {
  await store?.close();
  await server?.stop();
  await db?.close();
});

const refs = () => sql<{ document_id: string; slot: string; uri: string; active: boolean }[]>`
  select document_id, slot, uri, active from document_artifact_refs order by slot, uri`;

describe("artifact reference delta writer", () => {
  it("records the checkpoint's delta, marks overwritten slots inactive, and skips artifacts when nothing changed", async () => {
    const state = WorkflowState.create(await store.loadRun("run-1"), []);
    state.executionGeneration = state.run.executionGeneration;
    await store.hydrateState(state);
    state.artifactLedger.record("doc-1:page-1", "s3://b/p1");
    // A slot naming another organization's document is written to the map but never recorded for it.
    state.artifactLedger.record("doc-x:page-1", "s3://b/px");
    await store.updateProgress(state);
    expect(await refs()).toEqual([{ document_id: "doc-1", slot: "doc-1:page-1", uri: "s3://b/p1", active: true }]);
    expect(await sql`select marked from artifact_writes`).toEqual([{ marked: "run-1" }]);
    expect(await sql`select current_setting('docslurp.refs_recorded', true) as marked`).not.toEqual([{ marked: "run-1" }]);

    // Another writer adds a slot meanwhile; a checkpoint with no change of its own leaves artifacts alone.
    await sql`update project_runs set artifacts = artifacts || '{"doc-1:page-2":"s3://b/p2"}'::jsonb where id = 'run-1'`;
    await sql`delete from artifact_writes`;
    await store.updateProgress(state);
    expect(await sql`select marked from artifact_writes`).toEqual([]);
    const [row] = await sql<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = 'run-1'`;
    expect(row!.artifacts).toEqual({ "doc-1:markdown": "s3://b/m1", "doc-1:page-1": "s3://b/p1", "doc-1:page-2": "s3://b/p2", "doc-x:page-1": "s3://b/px" });

    // An overwrite: only the changed slot is written, the old file's ref turns inactive.
    state.artifactLedger.record("doc-1:page-1", "s3://b/p1-vision");
    await store.updateProgress(state);
    expect((await refs()).filter((ref) => ref.slot === "doc-1:page-1")).toEqual([
      { document_id: "doc-1", slot: "doc-1:page-1", uri: "s3://b/p1", active: false },
      { document_id: "doc-1", slot: "doc-1:page-1", uri: "s3://b/p1-vision", active: true },
    ]);
    const [after] = await sql<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = 'run-1'`;
    expect(after!.artifacts["doc-1:page-2"]).toBe("s3://b/p2");
    expect(after!.artifacts["doc-1:page-1"]).toBe("s3://b/p1-vision");
  });

  it("sharded checkpoints record their own slots; a terminal run keeps its map and records nothing", async () => {
    await sql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts) values
      (100, 'run-s', 'o1', 'u1', 'w1', 'bulk-upload', 'processing', 'embed', '{}', '{}')`;
    await sql`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status) values
      ('doc-s1', 'o1', 'u1', 'w1', 'run-s', 'a.pdf', 'application/pdf', 'ks1', 'processing'),
      ('doc-s2', 'o1', 'u1', 'w1', 'run-s', 'b.pdf', 'application/pdf', 'ks2', 'processing')`;
    const shard = async (documentId: string) => {
      const state = WorkflowState.create(await store.loadRun("run-s"), []);
      state.executionGeneration = state.run.executionGeneration;
      state.stage = "embed";
      state.beginShard([documentId]);
      return state;
    };
    const [a, b] = await Promise.all([shard("doc-s1"), shard("doc-s2")]);
    a.artifactLedger.record("doc-s1:embeddings", "s3://b/e1");
    b.artifactLedger.record("doc-s2:embeddings", "s3://b/e2");
    await store.updateProgress(a);
    await store.updateProgress(b);
    const rows = await sql`select document_id, uri, active from document_artifact_refs where document_id in ('doc-s1', 'doc-s2') order by 1`;
    expect(rows).toEqual([{ document_id: "doc-s1", uri: "s3://b/e1", active: true }, { document_id: "doc-s2", uri: "s3://b/e2", active: true }]);
    // The run ends; a late checkpoint that would put an overwritten file back changes nothing.
    await sql`update project_runs set status = 'completed' where id = 'run-s'`;
    a.artifactLedger.record("doc-s1:embeddings", "s3://b/e1-late");
    await store.updateProgress(a);
    const [run] = await sql<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = 'run-s'`;
    expect(run!.artifacts["doc-s1:embeddings"]).toBe("s3://b/e1");
    expect(await sql`select uri, active from document_artifact_refs where document_id = 'doc-s1' order by uri`).toEqual([{ uri: "s3://b/e1", active: true }]);
  });
});

describe("artifact reference delta writer on a database before its migration", () => {
  it("checkpoints without the delta writer and records nothing (the table does not exist yet)", async () => {
    const old = await createMigratedDatabase({ stopBefore: "20261217T2100_document_artifact_refs" });
    // Migrations deploy before workers: this worker's stage reads need the stage-write fences (attempt tokens) whatever
    // else the database predates. Only the statements that do not build on the reference table (20261217T2100).
    const fences = readFileSync(fileURLToPath(new URL("../../../server/db/migrations/20261217T2107_stage_write_fences.sql", import.meta.url)), "utf8")
      .split("--> statement-breakpoint")
      .filter((statement) => !/document_artifact_refs|write_run_artifacts|record_stage_artifact_refs/.test(statement.replace(/^--.*$/gm, "")));
    for (const statement of fences) await old.exec(statement);
    const served = await serveOnRandomPort(old);
    const oldStore = new Store(`postgres://postgres@127.0.0.1:${served.port}/postgres`, 60_000, { poolMax: 1 });
    const oldSql = (oldStore as unknown as { sql: postgres.Sql<Record<string, unknown>> }).sql;
    try {
      await oldSql`insert into "user"(id, name, email) values ('u1', 'A', 'a@x')`;
      await oldSql`insert into organizations(id, name, slug, created_by_user_id, credit_balance_cents) values ('o1', 'O', 'o', 'u1', 1000)`;
      await oldSql`insert into projects(id, org_id, user_id, name) values ('w1', 'o1', 'u1', 'W')`;
      await oldSql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts) values
        (100, 'run-old', 'o1', 'u1', 'w1', 'bulk-upload', 'processing', 'embed', '{}', '{}')`;
      const state = WorkflowState.create(await oldStore.loadRun("run-old"), []);
      state.executionGeneration = state.run.executionGeneration;
      await oldStore.hydrateState(state);
      state.artifactLedger.record("doc-1:page-1", "s3://b/p1");
      await oldStore.updateProgress(state);
      const [row] = await oldSql<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = 'run-old'`;
      expect(row!.artifacts).toEqual({ "doc-1:page-1": "s3://b/p1" });
    } finally {
      await oldStore.close();
      await served.server.stop();
      await old.close();
    }
  }, 120_000);
});
