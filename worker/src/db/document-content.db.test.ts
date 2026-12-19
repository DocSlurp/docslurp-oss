import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store } from "./store.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * Shared migrated PGlite suite covering document content & record persistence:
 * chunk replacement, page facts, org-scoped embedding reuse refs, and display titles.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let store: Store;
let sql: postgres.Sql<Record<string, unknown>>;

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@x');
    insert into organizations(id, name, slug, created_by_user_id) values
      ('chunks-o1', 'Chunks Org', 'chunks-org', 'u1'),
      ('facts-o1', 'Facts Org', 'facts-org', 'u1'),
      ('reuse-o1', 'Reuse One', 'reuse-one', 'u1'),
      ('reuse-o2', 'Reuse Two', 'reuse-two', 'u1'),
      ('title-o1', 'Title One', 'title-one', 'u1'),
      ('title-o2', 'Title Two', 'title-two', 'u1');
    insert into projects(id, org_id, user_id, name) values
      ('chunks-w', 'chunks-o1', 'u1', 'W'),
      ('facts-w1', 'facts-o1', 'u1', 'W'),
      ('title-w1', 'title-o1', 'u1', 'W'),
      ('title-w2', 'title-o2', 'u1', 'W2');
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents) values
      (100, 'chunks-r1', 'chunks-o1', 'u1', 'chunks-w', 'upload', 'processing', 'embed', '{}', 2),
      (100, 'facts-r1', 'facts-o1', 'u1', 'facts-w1', 'upload', 'processing', 'extract', '{}', 1),
      (100, 'title-r1', 'title-o1', 'u1', 'title-w1', 'upload', 'processing', 'extract', '{}', 2),
      (100, 'title-r2', 'title-o1', 'u1', 'title-w1', 'upload', 'processing', 'extract', '{}', 0),
      (100, 'title-r3', 'title-o2', 'u1', 'title-w2', 'upload', 'processing', 'extract', '{}', 0);
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, lexical_searchable_at) values
      ('chunks-d1', 'chunks-o1', 'u1', 'chunks-w', 'chunks-r1', 'a.pdf', 'application/pdf', 'k1', 'processing', 1, now()),
      ('chunks-d2', 'chunks-o1', 'u1', 'chunks-w', 'chunks-r1', 'b.pdf', 'application/pdf', 'k2', 'processing', 1, now());
    insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text) values
      ('chunks-d1-000', 'chunks-d1', 'chunks-r1', 'u1', 0, 'old zero'),
      ('chunks-d1-001', 'chunks-d1', 'chunks-r1', 'u1', 1, 'old one'),
      ('chunks-d1-002', 'chunks-d1', 'chunks-r1', 'u1', 2, 'old two'),
      ('chunks-d2-000', 'chunks-d2', 'chunks-r1', 'u1', 0, 'other zero'),
      ('chunks-d2-001', 'chunks-d2', 'chunks-r1', 'u1', 1, 'other one');
    insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count) values
      ('facts-d1', 'facts-o1', 'u1', 'facts-w1', 'facts-r1', 'a.pdf', 'application/pdf', 'k', 'queued', 2),
      ('title-d1', 'title-o1', 'u1', 'title-w1', 'title-r1', 'a.pdf', 'application/pdf', 'k', 'queued', 2);
    insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata) values
      ('title-d2', 'title-o1', 'u1', 'title-w1', 'title-r1', 'b.pdf', 'application/pdf', 'k2', 'queued', 1, '{"title": "Renamed By User", "mapTitle": "Map"}');
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  store = new Store(`postgres://postgres@127.0.0.1:${served.port}/postgres`, 60_000, {
    poolMax: 1,
    workerSlots: { ttlMs: 60_000, globalCap: 0, defaultOrgSlots: 2 },
  });
  sql = (store as unknown as { sql: postgres.Sql<Record<string, unknown>> }).sql;
}, 120_000);

afterAll(async () => {
  await store?.close();
  await server?.stop();
  await db?.close();
});

const chunkDoc = (documentId: string) => ({ orgId: "chunks-o1", runId: "chunks-r1", documentId });
const lexical = async (id: string) =>
  (await sql<{ marked: boolean }[]>`select lexical_searchable_at is not null as marked from documents where id = ${id}`)[0]?.marked;

describe("chunk replacement on a retried embed", () => {
  it("lifts the previous marker when embed starts, but not for other stages", async () => {
    const state = await loadRunState(store, "chunks-r1", { adoptCurrentExecution: true });
    await store.startDocumentStage(state, "chunks-d1", "index");
    expect(await lexical("chunks-d1")).toBe(true);
    await store.startDocumentStage(state, "chunks-d1", "embed");
    expect(await lexical("chunks-d1")).toBe(false);
    // The untouched document keeps serving.
    expect(await lexical("chunks-d2")).toBe(true);
  });

  it("drops only this document's chunks outside the replacement set", async () => {
    expect(await store.content.staleDocumentChunkIds(chunkDoc("chunks-d1"), ["chunks-d1-000", "chunks-d1-001"])).toEqual(["chunks-d1-002"]);
    const stale = await store.content.deleteStaleDocumentChunks(chunkDoc("chunks-d1"), ["chunks-d1-000", "chunks-d1-001"]);
    expect(stale).toEqual(["chunks-d1-002"]);
    expect(await sql`select id from document_chunks where document_id = 'chunks-d1' order by id`)
      .toEqual([{ id: "chunks-d1-000" }, { id: "chunks-d1-001" }]);
    expect(await sql`select id from document_chunks where document_id = 'chunks-d2' order by id`)
      .toEqual([{ id: "chunks-d2-000" }, { id: "chunks-d2-001" }]);
  });

  it("replaces, prunes and re-marks in order", async () => {
    await store.content.insertChunks(chunkDoc("chunks-d1"), [{
      id: "chunks-d1-000", documentId: "chunks-d1", runId: "chunks-r1", userId: "u1", chunkIndex: 0,
      text: "new zero", headingPath: [], tokenEstimate: 2, metadata: {},
    }]);
    await store.content.deleteStaleDocumentChunks(chunkDoc("chunks-d1"), ["chunks-d1-000"]);
    expect(await lexical("chunks-d1")).toBe(false);
    await store.content.markDocumentLexicalSearchable(chunkDoc("chunks-d1"));
    expect(await lexical("chunks-d1")).toBe(true);
    expect(await sql`select id, text from document_chunks where document_id = 'chunks-d1'`).toEqual([{ id: "chunks-d1-000", text: "new zero" }]);
  });
});

const FACTS_RUN = { orgId: "facts-o1", runId: "facts-r1" };

describe("PostgresDocumentContent.upsertPageFacts", () => {
  it("keeps each stage's columns, is idempotent and skips unknown documents", async () => {
    await store.content.upsertPageFacts(FACTS_RUN, [
      { documentId: "facts-d1", runId: "facts-r1", pageNumber: 1, textBytes: 1200, wordCount: 200, imageCount: 0, factsSource: "pdftotext+pdfimages" },
      { documentId: "facts-d1", runId: "facts-r1", pageNumber: 2, textBytes: 0, wordCount: 0, imageCount: 1, factsSource: "pdftotext+pdfimages" },
      { documentId: "missing", runId: "facts-r1", pageNumber: 1, textBytes: 5 },
    ]);
    await store.content.upsertPageFacts(FACTS_RUN, [
      { documentId: "facts-d1", runId: "facts-r1", pageNumber: 1, visionStatus: "not-selected", visionTextBytes: null },
      { documentId: "facts-d1", runId: "facts-r1", pageNumber: 2, visionStatus: "extracted", visionTextBytes: 900 },
    ]);
    // A retried extraction rewrites only the source facts.
    await store.content.upsertPageFacts(FACTS_RUN, [{ documentId: "facts-d1", runId: "facts-r1", pageNumber: 2, textBytes: 0, wordCount: 0, imageCount: 1, factsSource: "pdftotext+pdfimages" }]);
    const rows = (await db.query(`select document_id, page_number, text_bytes, image_count, vision_status, vision_text_bytes from document_page_facts where document_id = 'facts-d1' order by document_id, page_number`)).rows;
    expect(rows).toEqual([
      { document_id: "facts-d1", page_number: 1, text_bytes: 1200, image_count: 0, vision_status: "not-selected", vision_text_bytes: null },
      { document_id: "facts-d1", page_number: 2, text_bytes: 0, image_count: 1, vision_status: "extracted", vision_text_bytes: 900 },
    ]);
    await db.exec(`delete from documents where id = 'facts-d1'`);
    expect((await db.query(`select count(*)::int as n from document_page_facts where document_id = 'facts-d1'`)).rows).toEqual([{ n: 0 }]);
  }, 60_000);
});

describe("embedding reuse refs", () => {
  it("upserts to the newest artifact, isolates organizations and forgets stale pointers", async () => {
    await store.content.recordEmbeddingReuseRefs("reuse-o1", [
      { key: "k1", artifactUri: "s3://b/old.json", chunkIndex: 0 },
      { key: "k2", artifactUri: "s3://b/old.json", chunkIndex: 1 },
      // A repeated key in one batch keeps the last ref instead of failing the upsert.
      { key: "k2", artifactUri: "s3://b/old.json", chunkIndex: 3 },
      { key: "ctx:doc", artifactUri: "s3://b/old.json", chunkIndex: -1 },
    ]);
    await store.content.recordEmbeddingReuseRefs("reuse-o1", [{ key: "k1", artifactUri: "s3://b/new.json", chunkIndex: 5 }]);

    const refs = await store.content.findEmbeddingReuseRefs("reuse-o1", ["k1", "k2", "ctx:doc", "missing"]);
    expect(refs.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
      { key: "ctx:doc", artifactUri: "s3://b/old.json", chunkIndex: -1 },
      { key: "k1", artifactUri: "s3://b/new.json", chunkIndex: 5 },
      { key: "k2", artifactUri: "s3://b/old.json", chunkIndex: 3 },
    ]);
    expect(await store.content.findEmbeddingReuseRefs("reuse-o2", ["k1", "k2"])).toEqual([]);

    // Only the pointer to the stale artifact is removed.
    await store.content.forgetEmbeddingReuseRefs("reuse-o1", "s3://b/old.json", ["k1", "k2"]);
    expect((await store.content.findEmbeddingReuseRefs("reuse-o1", ["k1", "k2"])).map((ref) => ref.key)).toEqual(["k1"]);

    // Deleting an organization deletes its refs.
    await db.exec(`delete from organizations where id = 'reuse-o1'`);
    expect(await store.content.findEmbeddingReuseRefs("reuse-o1", ["k1", "ctx:doc"])).toEqual([]);
  }, 60_000);
});

const titleRow = (documentId: string) => ({ orgId: "title-o1", runId: "title-r1", documentId });

describe("PostgresDocumentRecords.setDocumentTitleIfAbsent", () => {
  it("adds the title beside existing metadata only when none is present", async () => {
    await db.exec(`update documents set metadata = '{"mapTitle": "Outline Title"}' where id = 'title-d1'`);
    expect(await store.records.setDocumentTitleIfAbsent(titleRow("title-d1"), { title: "Board Update", source: "heading" })).toBe(true);
    // A re-run with a different derivation does not churn the stored title.
    expect(await store.records.setDocumentTitleIfAbsent(titleRow("title-d1"), { title: "Something Else", source: "metadata" })).toBe(false);
    // A title already present (e.g. a user rename) wins.
    expect(await store.records.setDocumentTitleIfAbsent(titleRow("title-d2"), { title: "Derived", source: "heading" })).toBe(false);
    expect(await store.records.setDocumentTitleIfAbsent(titleRow("missing"), { title: "Derived", source: "heading" })).toBe(false);
    const rows = (await db.query(`select id, metadata from documents where run_id = 'title-r1' order by id`)).rows;
    expect(rows).toEqual([
      { id: "title-d1", metadata: { mapTitle: "Outline Title", title: "Board Update", titleSource: "heading" } },
      { id: "title-d2", metadata: { title: "Renamed By User", mapTitle: "Map" } },
    ]);
  }, 60_000);

  it("fills a blank title", async () => {
    await db.exec(`update documents set metadata = '{"title": "  "}' where id = 'title-d2'`);
    expect(await store.records.setDocumentTitleIfAbsent(titleRow("title-d2"), { title: "Derived Title", source: "heading" })).toBe(true);
  }, 60_000);

  it("writes nothing outside the document's organization and run", async () => {
    await db.exec(`update documents set metadata = '{}' where id = 'title-d1'`);
    for (const wrong of [{ ...titleRow("title-d1"), orgId: "title-o2" }, { ...titleRow("title-d1"), runId: "title-r2" }, { ...titleRow("title-d1"), runId: "title-r3", orgId: "title-o2" }, { ...titleRow("title-d1"), orgId: null }]) {
      expect(await store.records.setDocumentTitleIfAbsent(wrong, { title: "Foreign", source: "heading" })).toBe(false);
    }
    expect((await db.query(`select metadata from documents where id = 'title-d1'`)).rows).toEqual([{ metadata: {} }]);
  }, 60_000);
});
