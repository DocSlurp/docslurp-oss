import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

// Project stats triggers run at commit (defer_project_stats_triggers): the one stats row of a project is locked for
// the commit only, so writers into one project do not queue behind each other's open transactions.

let db: PGlite;
let server: PGLiteSocketServer;
let sql: postgres.Sql<Record<string, unknown>>;
/** A migrated, throwaway PostgreSQL database owned by this test run: enables the two-connection case. */
const realUrl = process.env.TEST_DATABASE_URL;

beforeAll(async () => {
  if (realUrl) {
    sql = postgres(realUrl, { max: 4, prepare: false, onnotice: () => {} });
  } else {
    db = await createMigratedDatabase();
    const served = await serveOnRandomPort(db);
    server = served.server;
    sql = postgres(`postgres://postgres@127.0.0.1:${served.port}/postgres`, { max: 1, prepare: false, onnotice: () => {} });
  }
  await sql`delete from projects where id in ('stats-w', 'stats-gone')`;
  await sql`delete from organizations where id = 'stats-o'`;
  await sql`delete from "user" where id = 'stats-u'`;
  await sql`insert into "user"(id, name, email) values ('stats-u', 'A', 'stats@example.test')`;
  await sql`insert into organizations(id, name, slug, created_by_user_id) values ('stats-o', 'Org', 'stats-org', 'stats-u')`;
}, 120_000);

afterAll(async () => {
  await sql?.end();
  await server?.stop();
  await db?.close();
});

beforeEach(async () => {
  await sql`delete from projects where id in ('stats-w', 'stats-gone')`;
  await sql`insert into projects(id, org_id, user_id, name) values ('stats-w', 'stats-o', 'stats-u', 'W')`;
  await sql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline)
    values (100, 'stats-run', 'stats-o', 'stats-u', 'stats-w', 'url-ingest', 'processing', 'index', '{}')`;
});

type Client = postgres.Sql<Record<string, unknown>> | postgres.TransactionSql<Record<string, unknown>>;

async function addDocument(client: Client, id: string, status: string, pages = 2, project = "stats-w") {
  await client`
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, file_size)
    values (${id}, 'stats-o', 'stats-u', ${project}, 'stats-run', ${`${id}.md`}, 'text/markdown', ${`k/${id}`}, ${status}, ${pages}, 10)`;
}

async function stats(client: Client = sql, project = "stats-w") {
  const [row] = await client<{ docs: number; pages: number; bytes: number; run_pages: number }[]>`
    select document_count::int as docs, page_count::int as pages, source_bytes::int as bytes,
      completed_run_pages_processed::int as run_pages
    from project_corpus_stats where project_id = ${project}`;
  return row ?? null;
}

describe("project stats triggers", () => {
  it("are deferred to commit", async () => {
    const rows = await sql<{ name: string; deferred: boolean }[]>`
      select tgname as name, tginitdeferred as deferred from pg_trigger
      where not tgisinternal and tgname in ('documents_corpus_stats', 'project_runs_corpus_stats_insert_delete',
        'project_runs_corpus_stats_update', 'project_auto_title_evidence_changed')
      order by tgname`;
    expect(rows).toEqual([
      { name: "documents_corpus_stats", deferred: true },
      { name: "project_auto_title_evidence_changed", deferred: true },
      { name: "project_runs_corpus_stats_insert_delete", deferred: true },
      { name: "project_runs_corpus_stats_update", deferred: true },
    ]);
  });

  it("keep the counters exact through completion, supersession, deletion and run completion", async () => {
    await addDocument(sql, "stats-d1", "queued");
    expect(await stats()).toBeNull();
    await sql`update documents set status = 'completed' where id = 'stats-d1'`;
    await addDocument(sql, "stats-d2", "completed", 5);
    expect(await stats()).toMatchObject({ docs: 2, pages: 7, bytes: 20 });
    await sql`update documents set superseded_at = now() where id = 'stats-d1'`;
    expect(await stats()).toMatchObject({ docs: 1, pages: 5, bytes: 10 });
    await sql`update documents set page_count = 6 where id = 'stats-d2'`;
    expect(await stats()).toMatchObject({ docs: 1, pages: 6, bytes: 10 });
    await sql`update project_runs set status = 'completed', pages_processed = 9 where id = 'stats-run'`;
    expect(await stats()).toMatchObject({ docs: 1, pages: 6, run_pages: 9 });
    await sql`delete from documents where id = 'stats-d2'`;
    expect(await stats()).toMatchObject({ docs: 0, pages: 0, bytes: 0, run_pages: 9 });
  });

  it("apply a transaction's changes when it commits, and none of them when it rolls back", async () => {
    await sql.begin(async (tx) => {
      await addDocument(tx, "stats-d1", "completed", 3);
      await addDocument(tx, "stats-d2", "completed", 4);
      await tx`update documents set status = 'failed' where id = 'stats-d2'`;
      // Not yet: the stats row is written (and locked) only at commit.
      expect(await stats(tx)).toBeNull();
    });
    expect(await stats()).toMatchObject({ docs: 1, pages: 3 });
    await expect(sql.begin(async (tx) => {
      await addDocument(tx, "stats-d3", "completed", 8);
      throw new Error("roll back");
    })).rejects.toThrow("roll back");
    expect(await stats()).toMatchObject({ docs: 1, pages: 3 });
  });

  it("commit a transaction that completes a document and a run, then deletes their project", async () => {
    await sql`insert into projects(id, org_id, user_id, name) values ('stats-gone', 'stats-o', 'stats-u', 'Gone')`;
    await sql.begin(async (tx) => {
      await tx`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline)
        values (100, 'stats-gone-run', 'stats-o', 'stats-u', 'stats-gone', 'url-ingest', 'completed', 'completed', '{}')`;
      await tx`
        insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, file_size)
        values ('stats-gone-d', 'stats-o', 'stats-u', 'stats-gone', 'stats-gone-run', 'g.md', 'text/markdown', 'k/g', 'completed', 2, 10)`;
      await tx`delete from projects where id = 'stats-gone'`;
    });
    expect(await stats(sql, "stats-gone")).toBeNull();
  });

  it("re-queue a project for the title sweep when a summary is written", async () => {
    await addDocument(sql, "stats-d1", "completed");
    await sql`update project_corpus_stats set auto_title_checked_at = updated_at where project_id = 'stats-w'`;
    await sql`insert into document_summaries (id, document_id, run_id, user_id, summary)
      values ('stats-s1', 'stats-d1', 'stats-run', 'stats-u', 'A summary')`;
    const [row] = await sql<{ checked: string | null }[]>`select auto_title_checked_at::text as checked from project_corpus_stats where project_id = 'stats-w'`;
    expect(row).toEqual({ checked: null });
  });

  // PGlite serves one connection; two open transactions need PostgreSQL (TEST_DATABASE_URL).
  it.runIf(Boolean(realUrl))("let a second writer into the project finish while another transaction is still open", async () => {
    await addDocument(sql, "stats-d1", "queued");
    await addDocument(sql, "stats-d2", "queued");
    await addDocument(sql, "stats-d0", "completed", 1);
    const holder = await sql.reserve();
    try {
      // The first writer completes a document and a run, writes a summary, and stays open.
      await holder`begin`;
      await holder`update documents set status = 'completed' where id = 'stats-d1'`;
      await holder`insert into document_summaries (id, document_id, run_id, user_id, summary) values ('stats-s1', 'stats-d1', 'stats-run', 'stats-u', 'One')`;
      // The second completes, summarizes and deletes in the same project, and commits, without waiting on a lock.
      await sql.begin(async (tx) => {
        await tx`set local lock_timeout = '1s'`;
        await tx`update documents set status = 'completed' where id = 'stats-d2'`;
        await tx`insert into document_summaries (id, document_id, run_id, user_id, summary) values ('stats-s2', 'stats-d2', 'stats-run', 'stats-u', 'Two')`;
        await tx`delete from documents where id = 'stats-d0'`;
      });
      expect(await stats()).toMatchObject({ docs: 1, pages: 2 });
      await holder`commit`;
    } finally {
      await holder`rollback`.catch(() => {});
      holder.release();
    }
    expect(await stats()).toMatchObject({ docs: 2, pages: 4 });
  }, 30_000);
});
