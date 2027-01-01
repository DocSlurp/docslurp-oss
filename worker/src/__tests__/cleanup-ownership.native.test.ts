import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findLiveOwnedStorageKeys } from "../db/superseded-purge.js";

// Real Postgres: the planner's index choice and its scan counters are what is under test.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;
const BUCKET = "cleanown-bucket";
const ROWS = 4_000;

// Other native test files load the same database at the same time, so these get more than the default 5 s.
describe.skipIf(!url)("findLiveOwnedStorageKeys on a populated database", { timeout: 30_000 }, () => {
  let pg: postgres.Sql<Record<string, unknown>>;
  const key = (org: string, run: string, name: string) => `cleanown-user-${org}/cleanown-run-${org}-${run}/markdown/${name}.md`;

  // Rows are fixtures of the lookup, not of the write path, so the seeding session skips the write-path triggers.
  const seeded = async (work: (tx: postgres.TransactionSql<Record<string, unknown>>) => Promise<unknown>) => {
    await pg.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await work(tx);
    });
  };
  const wipe = async () => seeded(async (tx) => {
    await tx`delete from upload_session_files where id like 'cleanown-%'`;
    await tx`delete from upload_sessions where id like 'cleanown-%'`;
    await tx`delete from project_run_stage_states where run_id like 'cleanown-%'`;
    await tx`delete from document_run_stage_states where run_id like 'cleanown-%'`;
    await tx`delete from document_artifact_refs where document_id like 'cleanown-%'`;
    await tx`delete from documents where id like 'cleanown-%'`;
    await tx`delete from project_runs where id like 'cleanown-%'`;
  });

  beforeAll(async () => {
    pg = postgres(url!, { max: 2, prepare: false, onnotice: () => undefined });
    await wipe();
    await seeded(async (tx) => {
      for (const org of ["a", "b"]) {
        for (const [run, purged] of [["live", null], ["old", null], ["purged", "2026-01-01"]] as const) {
          const artifacts = run === "live" ? { [`cleanown-doc-${org}-live:normalize`]: "pdfinfo (available)",
            [`cleanown-doc-${org}-live:map`]: `s3://${BUCKET}/${key(org, run, "map")}`, foreign: `s3://other-bucket/${key(org, run, "other")}` } : {};
          await tx`insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, artifacts, artifacts_purged_at)
            values (${`cleanown-run-${org}-${run}`}, ${`cleanown-org-${org}`}, ${`cleanown-user-${org}`}, 'cleanown-p', 'direct-upload', 'completed', 'completed', ${tx.json(artifacts)}, ${purged})`;
          await tx`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status)
            values (${`cleanown-doc-${org}-${run}`}, ${`cleanown-org-${org}`}, ${`cleanown-user-${org}`}, 'cleanown-p', ${`cleanown-run-${org}-${run}`}, 'f.pdf', 'application/pdf', ${key(org, run, "source")}, 'completed')`;
          await tx`insert into document_artifact_refs (document_id, slot, uri, active) values
            (${`cleanown-doc-${org}-${run}`}, 'ref', ${`S3://${BUCKET}/${key(org, run, "ref")}`}, true),
            (${`cleanown-doc-${org}-${run}`}, 'bare', ${key(org, run, "bare")}, true),
            (${`cleanown-doc-${org}-${run}`}, 'other', ${`s3://other-bucket/${key(org, run, "other")}`}, true),
            (${`cleanown-doc-${org}-${run}`}, 'inactive', ${`s3://${BUCKET}/${key(org, run, "inactive")}`}, false)`;
          await tx`insert into document_run_stage_states (run_id, document_id, stage_name, status, artifact_uri)
            values (${`cleanown-run-${org}-${run}`}, ${`cleanown-doc-${org}-${run}`}, 'embed', 'completed', ${`s3://${BUCKET}/${key(org, run, "stage")}`})`;
          await tx`insert into project_run_stage_states (run_id, stage_name, status, artifact_uri)
            values (${`cleanown-run-${org}-${run}`}, 'embed', 'completed', ${`s3://${BUCKET}/${key(org, run, "runstage")}`})`;
        }
        await tx`insert into upload_sessions (id, org_id, user_id, status) values (${`cleanown-up-${org}`}, ${`cleanown-org-${org}`}, ${`cleanown-user-${org}`}, 'uploading')`;
        await tx`insert into upload_session_files (id, session_id, filename, mime_type, source_key, upload_mode, status) values
          (${`cleanown-file-${org}`}, ${`cleanown-up-${org}`}, 'f.pdf', 'application/pdf', ${key(org, "live", "uploading")}, 'single', 'pending'),
          (${`cleanown-file-${org}-x`}, ${`cleanown-up-${org}`}, 'f.pdf', 'application/pdf', ${key(org, "live", "aborted")}, 'single', 'aborted')`;
      }
      await tx`insert into document_artifact_refs (document_id, slot, uri, active)
        select 'cleanown-doc-b-live', 'bulk-' || n, 's3://' || ${BUCKET}::text || '/cleanown-user-b/bulk/' || n || '.json', true from generate_series(1, ${ROWS}::int) n`;
      await tx`insert into document_run_stage_states (run_id, document_id, stage_name, status, artifact_uri)
        select 'cleanown-run-b-live', 'cleanown-doc-b-live', 'bulk-' || n, 'completed', 's3://' || ${BUCKET}::text || '/cleanown-user-b/bulkstage/' || n || '.json' from generate_series(1, ${ROWS}::int) n`;
    });
    await pg`analyze document_artifact_refs`;
    await pg`analyze document_run_stage_states`;
  }, 60_000);

  afterAll(async () => {
    await wipe().catch(() => undefined);
    await pg?.end();
  });

  const NAMES = ["source", "ref", "bare", "other", "inactive", "stage", "runstage", "map", "uploading", "aborted", "missing"];
  const lookup = async (org: string, run: string, extra: Partial<Parameters<typeof findLiveOwnedStorageKeys>[1]> = {}) => {
    const found = await findLiveOwnedStorageKeys(pg, {
      bucket: BUCKET, rawKeys: NAMES.map((name) => key(org, run, name)), artifactUris: [], excludeRunId: null, ownerOrgId: `cleanown-org-${org}`, ...extra,
    });
    const names = (keys: Set<string>) => NAMES.filter((name) => keys.has(key(org, run, name)));
    return { durable: names(found.durableProtectedKeys), held: names(found.temporaryHeldKeys) };
  };

  it("protects every key a live owner still references, in this bucket only", async () => {
    expect(await lookup("a", "live")).toEqual({ durable: ["source", "ref", "bare", "stage", "runstage", "map"], held: ["uploading"] });
  });

  it("protects nothing for the run being cleaned or a purged run", async () => {
    expect((await lookup("a", "live", { excludeRunId: "cleanown-run-a-live" })).durable).toEqual([]);
    expect((await lookup("a", "purged")).durable).toEqual([]);
  });

  it("leaves an excluded document's own entries out, run-level artifacts included", async () => {
    expect((await lookup("a", "live", { excludeDocumentId: "cleanown-doc-a-live" })).durable).toEqual(["runstage"]);
  });

  it("ignores another organization's owner when the key is scoped, and fails closed when it is not", async () => {
    expect((await lookup("a", "live", { ownerOrgId: "cleanown-org-b" })).durable).toEqual([]);
    expect((await lookup("a", "live", { ownerOrgId: null })).durable).toEqual(["source", "ref", "bare", "stage", "runstage", "map"]);
  });

  it("looks keys up by index instead of reading every reference", async () => {
    await pg.begin(async (tx) => {
      const read = async () => Object.fromEntries((await tx<{ relname: string; n: string }[]>`
        select relname, seq_tup_read::text as n from pg_stat_xact_user_tables
        where relname in ('document_artifact_refs', 'document_run_stage_states')`).map((row) => [row.relname, Number(row.n)]));
      const before = await read();
      await findLiveOwnedStorageKeys(tx as unknown as postgres.Sql<Record<string, unknown>>, {
        bucket: BUCKET, rawKeys: NAMES.map((name) => key("a", "live", name)), artifactUris: [], excludeRunId: null, ownerOrgId: "cleanown-org-a",
      });
      const after = await read();
      for (const table of ["document_artifact_refs", "document_run_stage_states"]) expect((after[table] ?? 0) - (before[table] ?? 0), table).toBe(0);
    });
  });

  it("expands a large run map once, however many of its keys are checked", async () => {
    const slots = 10_000;
    const names = Array.from({ length: 250 }, (_, n) => `cleanown-user-c/map/${n}.json`);
    await seeded(async (tx) => {
      await tx`insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, artifacts)
        select 'cleanown-run-c-big', 'cleanown-org-c', 'cleanown-user-c', 'cleanown-p', 'direct-upload', 'completed', 'completed',
          jsonb_object_agg('d' || n || ':map', 's3://' || ${BUCKET}::text || '/cleanown-user-c/map/' || n || '.json')
        from generate_series(0, ${slots - 1}::int) n`;
    });
    const started = performance.now();
    const found = await findLiveOwnedStorageKeys(pg, { bucket: BUCKET, rawKeys: names, artifactUris: [], excludeRunId: null, ownerOrgId: "cleanown-org-c" });
    expect(found.durableProtectedKeys.size).toBe(names.length);
    // About 1 s when expanded once and over a minute when expanded per key, so a loaded runner still separates them.
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 120_000);
});
