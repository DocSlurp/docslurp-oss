
import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { connect } from "@lancedb/lancedb";
import { lexicalIndexKey, VectorNamespaceManager } from "@docslurp/shared";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

import * as lanceConnection from "../stages/lancedb-connection.js";
import { lanceTableKey } from "../stages/lancedb-write-queue.js";
import { writeLanceDbRecords } from "../stages/lancedb-writer.js";
import { deleteLanceDbDocumentRows, artifactOwner, drainDocumentCleanupQueue, purgeSupersededDocuments, type DeleteVectorRows } from "../db/superseded-purge.js";


let db: PGlite;
let server: PGLiteSocketServer;
let sql: postgres.Sql<Record<string, unknown>>;
const realUrl = process.env.TEST_DATABASE_URL;

beforeAll(async () => {
  if (realUrl) {
    // This URL must name a migrated, throwaway database owned by this test run.
    sql = postgres(realUrl, { max: 4, prepare: false, onnotice: () => {} });
  } else {
    db = await createMigratedDatabase();
    const served = await serveOnRandomPort(db);
    server = served.server;
    sql = postgres(`postgres://postgres@127.0.0.1:${served.port}/postgres`, { max: 1, prepare: false, onnotice: () => {} });
  }
  await sql`insert into "user"(id, name, email) values ('u1', 'A', 'a@x')`;
  await sql`insert into organizations(id, name, slug, created_by_user_id, retain_document_versions) values ('o1', 'Org', 'org', 'u1', 1)`;
  await sql`insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W')`;
}, 60_000);

afterAll(async () => {
  await sql?.end();
  await server?.stop();
  await db?.close();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await sql`delete from documents`;
  await sql`delete from kg_nodes`;
  await sql`delete from kg_communities`;
  await sql`delete from project_runs`;
  // The delete triggers just enqueued cleanup for the rows above.
  await sql`delete from document_cleanup_queue`;
  await sql`delete from storage_cleanup_queue`;
});

async function seedEntity(nodeId: string, chunkIds: string[]) {
  await sql`
    insert into kg_nodes (id, project_id, run_id, user_id, canonical_name, normalized_name, entity_type, mention_count, source_document_count)
    values (${nodeId}, 'w', 'run-1', 'u1', ${nodeId}, ${nodeId}, 'thing', ${chunkIds.length * 2}, ${chunkIds.length})
  `;
  for (const chunkId of chunkIds) {
    await sql`
      insert into chunk_entities (chunk_id, project_id, run_id, user_id, node_id, entity_name, entity_type, mention_count)
      values (${chunkId}, 'w', 'run-1', 'u1', ${nodeId}, ${nodeId}, 'thing', 2)
    `;
  }
}

async function seedRun(id: string) {
  await sql`
    insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, total_documents, pipeline)
    values (${id}, 'o1', 'u1', 'w', 'bulk-upload', 'completed', 'completed', 1, '{}'::jsonb)
  `;
}

async function seedVersion(args: { id: string; runId: string; createdAt: string; dedupedFrom?: string }) {
  await sql`
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status,
      canonical_id, created_at, page_count, file_size, deduped_from_document_id)
    values (${args.id}, 'o1', 'u1', 'w', ${args.runId}, 'products.mdx', 'text/markdown', 'u1/src/raw/products.mdx',
      'queued', '/products', ${args.createdAt}, 2, 10, ${args.dedupedFrom ?? null})
  `;
  await sql`insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text) values (${`${args.id}-000`}, ${args.id}, ${args.runId}, 'u1', 0, 'hello')`;
  await sql`insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
    values (${`vi-${args.id}`}, ${args.id}, 'lancedb', 'b', 'p', 'model/x', 4)`;
}

function fakeStorage(keys: string[]) {
  const deleted: string[] = [];
  return {
    deleted,
    storage: {
      bucket: "b",
      async listKeys({ prefix }: { prefix: string }) {
        return { keys: keys.filter((key) => key.startsWith(prefix)) };
      },
      async deleteKeys(batch: string[]) {
        deleted.push(...batch);
      },
    },
  };
}

const options = (deleteVectorRows: DeleteVectorRows, graceSeconds = 0) => ({
  graceSeconds,
  batchSize: 10,
  deleteSources: false,
  lancedbRoot: "/tmp/lance",
  deleteVectorRows,
});

describe("superseded version purge", () => {
  it.skipIf(!realUrl)("defers cleanup while graph extraction owns the project lock, then purges after release", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;
    const held = await sql.reserve();
    const vectorDeletes: string[] = [];
    const { storage, deleted } = fakeStorage(["u1/run-1/markdown/v1.md"]);
    const purgeOptions = options(async ({ table, documentIds }) => { if (table === "chunks") vectorDeletes.push(...documentIds); });
    try {
      await held`select pg_advisory_lock(hashtextextended('kg:w', 0))`;
      expect(await purgeSupersededDocuments(sql, storage, purgeOptions)).toEqual({ purged: 0, failed: 0 });
      expect(vectorDeletes).toEqual([]);
      expect(deleted).toEqual([]);
      expect((await sql`select purged_at from documents where id = 'v1'`)[0].purged_at).toBeNull();
    } finally {
      await held`select pg_advisory_unlock(hashtextextended('kg:w', 0))`;
      held.release();
    }
    expect(await purgeSupersededDocuments(sql, storage, purgeOptions)).toEqual({ purged: 1, failed: 0 });
    expect(vectorDeletes).toEqual(["v1"]);
    expect(deleted).toEqual(["u1/run-1/markdown/v1.md"]);
  }, 10_000);

  it("swaps versions atomically, then deletes the old version's derived data but keeps its tombstone and source", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });

    // While v2 processes, the corpus counts only v1.
    expect((await sql`select page_count::int as pages from project_corpus_stats where project_id = 'w'`)[0]).toEqual({ pages: 2 });
    await sql`update documents set status = 'completed' where id = 'v2'`;
    expect((await sql`select document_count::int as docs, page_count::int as pages from project_corpus_stats where project_id = 'w'`)[0])
      .toEqual({ docs: 1, pages: 2 });

    const vectorDeletes: Parameters<DeleteVectorRows>[0][] = [];
    const { storage, deleted } = fakeStorage([
      "u1/run-1/markdown/v1.md",
      "u1/run-1/images/v1/150dpi/page-1.png",
      "u1/run-1/markdown/other.md",
      "u1/src/raw/products.mdx",
    ]);
    const result = await purgeSupersededDocuments(sql, storage, options(async (args) => { vectorDeletes.push(args); }));

    expect(result).toEqual({ purged: 1, failed: 0 });
    expect(deleted.sort()).toEqual(["u1/run-1/images/v1/150dpi/page-1.png", "u1/run-1/markdown/v1.md"]);
    // The chunk rows, then the summary tree's rows beside them (always the strict delete).
    expect(vectorDeletes).toEqual([
      { uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", table: "chunks", documentIds: ["v1"] },
      { uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", table: "summaries", documentIds: ["v1"], purgeHistory: true },
    ]);
    const [v1] = await sql`select purged_at is not null as purged, superseded_by_document_id from documents where id = 'v1'`;
    expect(v1).toEqual({ purged: true, superseded_by_document_id: "v2" });
    expect(await sql`select document_id from document_chunks order by document_id`).toEqual([{ document_id: "v2" }]);
    expect(await sql`select document_id from vector_indexes order by document_id`).toEqual([{ document_id: "v2" }]);
    expect(await sql`select event_type, document_id from project_run_events where event_type = 'document.purged'`)
      .toEqual([{ event_type: "document.purged", document_id: "v2" }]);

    // Idempotent: nothing left to purge.
    expect(await purgeSupersededDocuments(sql, storage, options(async () => {}))).toEqual({ purged: 0, failed: 0 });
  });

  it("purges the deferred-indexing rows (page ledger, map, page vectors) of a superseded version", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    for (const id of ["v1", "v2"]) {
      await sql`insert into document_page_states (document_id, page_number, state) values (${id}, 1, 'indexed'), (${id}, 2, 'unseen')`;
      await sql`insert into document_maps (document_id, run_id, nodes) values (${id}, ${id === "v1" ? "run-1" : "run-2"}, '[]'::jsonb)`;
      await sql`insert into document_page_vectors (document_id, page_number, model, dims, bits, int8, scale, project_id, org_id)
        values (${id}, 1, 'img', 8, decode('00','hex'), decode('00','hex'), 1, 'w', 'o1')`;
    }
    await sql`update documents set status = 'completed' where id = 'v2'`;

    const { storage } = fakeStorage([]);
    expect(await purgeSupersededDocuments(sql, storage, options(async () => {}))).toEqual({ purged: 1, failed: 0 });

    for (const table of ["document_page_states", "document_maps", "document_page_vectors"]) {
      const remaining = await sql.unsafe(`select distinct document_id from ${table}`);
      expect(remaining, table).toEqual([{ document_id: "v2" }]);
    }
  });

  it("keeps shared artifacts and vectors while a dedup copy still depends on them", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedRun("run-3");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, deduped_from_document_id)
      values ('copy', 'o1', 'u1', 'w', 'run-3', 'products.mdx', 'text/markdown', 'k', 'completed', 'v1')
    `;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;

    let vectorDeletes = 0;
    const { storage, deleted } = fakeStorage(["u1/run-1/markdown/v1.md"]);
    expect(await purgeSupersededDocuments(sql, storage, options(async ({ table }) => { if (table === "chunks") vectorDeletes += 1; })))
      .toEqual({ purged: 1, failed: 0 });
    expect(deleted).toEqual([]);
    expect(vectorDeletes).toBe(0);
    expect(await sql`select document_id from document_chunks where document_id = 'v1'`).toEqual([]);
  });

  it("deletes a version's vectors when only a copy in another project remains, but keeps its artifacts", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await sql`insert into projects(id, org_id, user_id, name) values ('w2', 'o1', 'u1', 'W2') on conflict do nothing`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, total_documents, pipeline)
      values ('run-w2', 'o1', 'u1', 'w2', 'bulk-upload', 'completed', 'completed', 1, '{}'::jsonb)
    `;
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    // The copy owns its own rows in w2's database.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, deduped_from_document_id)
      values ('copy', 'o1', 'u1', 'w2', 'run-w2', 'products.mdx', 'text/markdown', 'k', 'completed', 'v1')
    `;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;

    const vectorDeletes: Array<{ uri: string; documentIds: readonly string[] }> = [];
    const { storage, deleted } = fakeStorage(["u1/run-1/markdown/v1.md"]);
    expect(await purgeSupersededDocuments(sql, storage, options(async ({ uri, table, documentIds }) => { if (table === "chunks") vectorDeletes.push({ uri, documentIds }); })))
      .toEqual({ purged: 1, failed: 0 });
    expect(vectorDeletes).toEqual([{ uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", documentIds: ["v1"] }]);
    // The copy's stage states still point at v1's artifacts.
    expect(deleted).toEqual([]);
  });

  it("keeps storage artifacts a partial reprocess reuses but deletes the old vectors", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set reused_from_document_id = 'v1' where id = 'v2'`;
    await sql`update documents set status = 'completed' where id = 'v2'`;

    const vectorDeletes: string[] = [];
    const { storage, deleted } = fakeStorage(["u1/run-1/markdown/v1.md"]);
    expect(await purgeSupersededDocuments(sql, storage, options(async (args) => { if (args.table === "chunks") vectorDeletes.push(...args.documentIds); })))
      .toEqual({ purged: 1, failed: 0 });
    expect(deleted).toEqual([]);
    expect(vectorDeletes).toEqual(["v1"]);
    expect(await sql`select document_id from document_chunks where document_id = 'v1'`).toEqual([]);
  });

  it("reclaims reused artifacts once the last reusing version is purged too", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedRun("run-3");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    // v2 is a partial reprocess of v1: it reads v1's markdown.
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set reused_from_document_id = 'v1' where id = 'v2'`;
    await sql`insert into document_run_stage_states (run_id, document_id, stage_name, status, artifact_uri)
      values ('run-2', 'v2', 'extract-markdown', 'completed', 's3://b/u1/run-1/markdown/v1.md')`;
    await sql`update documents set status = 'completed' where id = 'v2'`;

    const { storage, deleted } = fakeStorage(["u1/run-1/markdown/v1.md", "u1/run-2/embeddings/v2.json"]);
    const opts = options(async () => {});
    expect(await purgeSupersededDocuments(sql, storage, opts)).toEqual({ purged: 1, failed: 0 });
    expect(deleted).toEqual([]);

    // A full reprocess replaces v2; purging v2 releases the last live reference to v1's files.
    await seedVersion({ id: "v3", runId: "run-3", createdAt: "2026-01-03" });
    await sql`update documents set status = 'completed' where id = 'v3'`;
    expect(await purgeSupersededDocuments(sql, storage, opts)).toEqual({ purged: 1, failed: 0 });
    expect(deleted.sort()).toEqual(["u1/run-1/markdown/v1.md", "u1/run-2/embeddings/v2.json"]);
  });

  it("drops embedding reuse refs into the embedding artifacts it deletes", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;
    await sql`delete from embedding_reuse_refs`;
    await sql`
      insert into embedding_reuse_refs (org_id, embed_key, artifact_uri, chunk_index) values
        ('o1', 'gone', 's3://b/u1/run-1/embeddings/v1.json', 0),
        ('o1', 'kept', 's3://b/u1/run-2/embeddings/v2.json', 0)
    `;

    const { storage, deleted } = fakeStorage(["u1/run-1/embeddings/v1.json"]);
    await purgeSupersededDocuments(sql, storage, options(async () => {}));

    expect(deleted).toEqual(["u1/run-1/embeddings/v1.json"]);
    expect(await sql`select embed_key from embedding_reuse_refs`).toEqual([{ embed_key: "kept" }]);
  });

  it("waits out the grace period and retries after an external delete fails", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;
    const { storage } = fakeStorage([]);

    expect(await purgeSupersededDocuments(sql, storage, options(async () => {}, 3600))).toEqual({ purged: 0, failed: 0 });

    const failing = await purgeSupersededDocuments(sql, storage, options(async () => { throw new Error("lance down"); }));
    expect(failing.purged).toBe(0);
    expect(failing.failed).toBeGreaterThan(0);
    expect(await sql`select count(*)::int as chunks from document_chunks where document_id = 'v1'`).toEqual([{ chunks: 1 }]);

    expect(await purgeSupersededDocuments(sql, storage, options(async () => {}))).toEqual({ purged: 1, failed: 0 });
  });

  it("retires failed older versions when a newer one succeeds, and late failures on arrival", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedRun("run-3");
    await seedVersion({ id: "failed-old", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'failed' where id = 'failed-old'`;
    await seedVersion({ id: "late", runId: "run-2", createdAt: "2026-01-02" });
    await seedVersion({ id: "good", runId: "run-3", createdAt: "2026-01-03" });
    await sql`update documents set status = 'completed' where id = 'good'`;
    await sql`update documents set status = 'failed' where id = 'late'`;

    expect(await sql`select id, superseded_by_document_id from documents order by id`).toEqual([
      { id: "failed-old", superseded_by_document_id: "good" },
      { id: "good", superseded_by_document_id: null },
      { id: "late", superseded_by_document_id: "good" },
    ]);
    const { storage } = fakeStorage([]);
    expect(await purgeSupersededDocuments(sql, storage, options(async () => {}))).toEqual({ purged: 2, failed: 0 });
  });

  it("recomputes knowledge-graph counts and drops nodes left without mentions", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await seedEntity("only-old", ["v1-000"]);
    await seedEntity("shared", ["v1-000", "v2-000"]);
    await sql`update documents set status = 'completed' where id = 'v2'`;

    const { storage } = fakeStorage([]);
    await purgeSupersededDocuments(sql, storage, options(async () => {}));
    expect(await sql`select id, mention_count, source_document_count from kg_nodes order by id`)
      .toEqual([{ id: "shared", mention_count: 2, source_document_count: 1 }]);
  });

  it("deletes community summaries that drew on a purged document, and keeps the ones that did not", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await seedEntity("only-old", ["v1-000"]);
    await seedEntity("shared-a", ["v1-000", "v2-000"]);
    await seedEntity("shared-b", ["v1-000", "v2-000"]);
    await seedEntity("shared-c", ["v1-000", "v2-000"]);
    // shared-a -> shared-b is stated only by the old version; shared-b -> shared-c by both.
    for (const [id, source, target, documents] of [
      ["old-relation", "shared-a", "shared-b", ["v1"]],
      ["kept-relation", "shared-b", "shared-c", ["v1", "v2"]],
    ] as const) {
      await sql`insert into kg_edges (id, project_id, run_id, user_id, source_node_id, target_node_id, predicate, normalized_predicate)
        values (${id}, 'w', 'run-1', 'u1', ${source}, ${target}, 'acquired', 'acquired')`;
      for (const documentId of documents) {
        await sql`insert into kg_edge_evidence (edge_id, document_id, project_id) values (${id}, ${documentId}, 'w')`;
      }
    }
    const communities: Record<string, string[]> = {
      "lost-member": ["only-old", "shared-c"],
      "lost-relation": ["shared-a", "shared-b"],
      "untouched": ["shared-b", "shared-c"],
      "parent": ["only-old", "shared-a", "shared-b", "shared-c"],
    };
    // Another project's community over its own entities must be left alone.
    await sql`insert into projects(id, org_id, user_id, name) values ('other', 'o1', 'u1', 'Other') on conflict do nothing`;
    await sql`insert into kg_nodes (id, project_id, run_id, user_id, canonical_name, normalized_name, entity_type, mention_count, source_document_count)
      values ('other-node', 'other', 'run-1', 'u1', 'only-old', 'only-old', 'thing', 1, 1)`;
    await sql`insert into kg_communities (id, project_id, run_id, user_id, label, summary, member_count)
      values ('other-community', 'other', 'run-1', 'u1', 'other', 'summary of other', 1)`;
    await sql`insert into kg_community_members (community_id, node_id, project_id) values ('other-community', 'other-node', 'other')`;
    for (const [id, members] of Object.entries(communities)) {
      await sql`insert into kg_communities (id, project_id, run_id, user_id, label, summary, member_count)
        values (${id}, 'w', 'run-1', 'u1', ${id}, ${`summary of ${id}`}, ${members.length})`;
      for (const nodeId of members) {
        await sql`insert into kg_community_members (community_id, node_id, project_id) values (${id}, ${nodeId}, 'w')`;
      }
    }
    await sql`update documents set status = 'completed' where id = 'v2'`;

    const { storage } = fakeStorage([]);
    await purgeSupersededDocuments(sql, storage, options(async () => {}));
    expect((await sql`select id from kg_nodes order by id`).map((row) => row.id)).toEqual(["other-node", "shared-a", "shared-b", "shared-c"]);
    expect((await sql`select id from kg_edges order by id`).map((row) => row.id)).toEqual(["kept-relation"]);
    // Every member and relation of "untouched" is still supported by the current version.
    expect(await sql`select id, summary from kg_communities order by id`).toEqual([
      { id: "other-community", summary: "summary of other" },
      { id: "untouched", summary: "summary of untouched" },
    ]);
    expect((await sql`select distinct community_id from kg_community_members order by 1`).map((row) => row.community_id))
      .toEqual(["other-community", "untouched"]);
  });

  it("deletes the community summaries of a document deleted by hand", async () => {
    await seedRun("run-1");
    await seedVersion({ id: "solo", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed', canonical_id = null where id = 'solo'`;
    await seedEntity("secret-entity", ["solo-000"]);
    await sql`insert into kg_communities (id, project_id, run_id, user_id, label, summary, member_count)
      values ('c1', 'w', 'run-1', 'u1', 'secret-entity', 'Secret entity acquired another secret.', 1)`;
    await sql`insert into kg_community_members (community_id, node_id, project_id) values ('c1', 'secret-entity', 'w')`;

    await sql`delete from documents where id = 'solo'`;
    const { storage } = fakeStorage([]);
    expect(await drainDocumentCleanupQueue(sql, storage, options(async () => {}))).toEqual({ purged: 1, failed: 0 });
    expect(await sql`select id from kg_communities`).toEqual([]);
    expect(await sql`select id from kg_nodes`).toEqual([]);
  });

  it("schedules a history prune for the LanceDB table it deleted rows from", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;
    const uri = "/tmp/lance/o1/w/vectors-model%2Fx-4";
    // Not registered by the write queue (direct writes): the delete registers it.
    await sql`delete from vector_index_tables`;

    const { storage } = fakeStorage([]);
    expect(await purgeSupersededDocuments(sql, storage, options(async () => {}))).toEqual({ purged: 1, failed: 0 });
    // Not before the version-retention window (10 minutes by default) has passed.
    const rows = await sql<{ table_key: string; lance_uri: string; lance_table: string; due_in_seconds: number; rows_since_optimize: string }[]>`
      select table_key, lance_uri, lance_table, rows_since_optimize,
        extract(epoch from history_prune_due_at - now())::int as due_in_seconds
      from vector_index_tables`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ table_key: lanceTableKey(uri, "chunks"), lance_uri: uri, lance_table: "chunks" });
    expect(rows[0]!.due_in_seconds).toBeGreaterThanOrEqual(600);
    expect(Number(rows[0]!.rows_since_optimize)).toBe(0);
  });

  it("schedules no history prune when the table does not exist or the delete failed before reaching it", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedVersion({ id: "v1", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedVersion({ id: "v2", runId: "run-2", createdAt: "2026-01-02" });
    await sql`update documents set status = 'completed' where id = 'v2'`;
    await sql`delete from vector_index_tables`;
    const { storage } = fakeStorage([]);
    expect(await purgeSupersededDocuments(sql, storage, options(async () => "missing"))).toEqual({ purged: 1, failed: 0 });
    expect(await sql`select table_key from vector_index_tables`).toEqual([]);
  });

  it("never deletes another document's files through a dedup copy's inherited artifact URIs", async () => {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedRun("run-3");
    await seedVersion({ id: "source", runId: "run-1", createdAt: "2026-01-01" });
    await sql`update documents set status = 'completed', canonical_id = null where id = 'source'`;
    await seedVersion({ id: "copy", runId: "run-2", createdAt: "2026-01-02", dedupedFrom: "source" });
    await sql`insert into document_run_stage_states (run_id, document_id, stage_name, status, artifact_uri)
      values ('run-2', 'copy', 'extract-markdown', 'completed', 's3://b/u1/run-1/markdown/source.md')`;
    await sql`update documents set status = 'completed' where id = 'copy'`;
    await seedVersion({ id: "next", runId: "run-3", createdAt: "2026-01-03" });
    await sql`update documents set status = 'completed' where id = 'next'`;

    // This tests artifact ownership, independent of the millisecond clock's
    // strict grace-period boundary (superseded_at < now()).
    await sql`update documents set superseded_at = now() - interval '1 second' where superseded_at is not null`;
    const { storage, deleted } = fakeStorage(["u1/run-1/markdown/source.md", "u1/run-2/markdown/copy.md"]);
    await purgeSupersededDocuments(sql, storage, options(async () => {}));
    expect(deleted).toEqual(["u1/run-2/markdown/copy.md"]);
  });

  it("cleans storage, LanceDB and graph counts for documents deleted by hand", async () => {
    await seedRun("run-1");
    await sql`insert into kg_nodes (id, project_id, run_id, user_id, canonical_name, normalized_name, entity_type, mention_count)
      values ('gone', 'w', 'run-1', 'u1', 'gone', 'gone', 'thing', 2)`;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key,
        delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids)
      values ('deleted', 'o1', 'u1', 'w', 'run-1', 'u1/src/raw/deleted.pdf', true, false,
        '[{"backend":"lancedb","embeddingModel":"model/x","dimension":4}]'::jsonb,
        array['s3://b/u1/run-1/markdown/deleted.md'], array['gone'])
    `;
    const vectorDeletes: Parameters<DeleteVectorRows>[0][] = [];
    const { storage, deleted } = fakeStorage(["u1/run-1/images/deleted/page-1.png", "u1/run-1/markdown/kept.md", "u1/src/raw/deleted.pdf"]);

    expect(await drainDocumentCleanupQueue(sql, storage, options(async (args) => { vectorDeletes.push(args); })))
      .toEqual({ purged: 1, failed: 0 });
    expect(deleted.sort()).toEqual(["u1/run-1/images/deleted/page-1.png", "u1/run-1/markdown/deleted.md", "u1/src/raw/deleted.pdf"]);
    expect(vectorDeletes).toEqual([
      { uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", table: "chunks", documentIds: ["deleted"] },
      { uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", table: "summaries", documentIds: ["deleted"], purgeHistory: true },
    ]);
    expect(await sql`select id from kg_nodes`).toEqual([]);
    expect(await sql`select document_id from document_cleanup_queue`).toEqual([]);
  });

  it("compacts LanceDB history away when an expired extract's vectors are deleted", async () => {
    const ext = `ext_${"d".repeat(32)}`;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key,
        delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids)
      values ('extract-doc', 'o1', 'u1', 'w', null, ${`extracts/o1/${ext}/raw/x.pdf`}, true, false,
        '[{"backend":"lancedb","embeddingModel":"model/x","dimension":4}]'::jsonb, '{}', '{}')
    `;
    const vectorDeletes: Parameters<DeleteVectorRows>[0][] = [];
    const { storage } = fakeStorage([`extracts/o1/${ext}/raw/x.pdf`]);
    const optimize = vi.fn().mockRejectedValueOnce(new Error("history prune failed")).mockResolvedValue({
      compaction: { fragmentsRemoved: 1 }, prune: { oldVersionsRemoved: 1, bytesRemoved: 8 },
    });
    const table = { delete: vi.fn(), optimize, countRows: async () => 0, listIndices: async () => [], close: vi.fn() };
    vi.spyOn(lanceConnection, "connectLanceDb").mockResolvedValue({
      tableNames: async () => ["chunks"], openTable: async () => table, close: vi.fn(),
    } as unknown as import("@lancedb/lancedb").Connection);
    const remove: DeleteVectorRows = async (args) => { vectorDeletes.push(args); await deleteLanceDbDocumentRows(args); };
    expect(await drainDocumentCleanupQueue(sql, storage, options(remove))).toEqual({ purged: 0, failed: 1 });
    expect(await sql`select document_id, last_error from document_cleanup_queue`)
      .toEqual([{ document_id: "extract-doc", last_error: "history prune failed" }]);
    vectorDeletes.length = 0;
    expect(await drainDocumentCleanupQueue(sql, storage, options(remove))).toEqual({ purged: 1, failed: 0 });
    // One failed pass, then the erasure's two: compact, then prune the version compacted from.
    expect(optimize).toHaveBeenCalledTimes(3);
    // The project has no summaries table (tableNames above), so that delete finds nothing and optimizes nothing.
    expect(vectorDeletes).toEqual([
      { uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", table: "chunks", documentIds: ["extract-doc"], purgeHistory: true },
      { uri: "/tmp/lance/o1/w/vectors-model%2Fx-4", table: "summaries", documentIds: ["extract-doc"], purgeHistory: true },
    ]);
    expect(await sql`select document_id from document_cleanup_queue`).toEqual([]);
  });

  it("keeps queue entries for retry when external cleanup fails", async () => {
    await sql`
      insert into document_cleanup_queue (document_id, org_id, user_id, project_id, vector_targets)
      values ('stuck', 'o1', 'u1', 'w', '[{"backend":"lancedb","embeddingModel":"m","dimension":4}]'::jsonb)
    `;
    const { storage } = fakeStorage([]);
    const failing = await drainDocumentCleanupQueue(sql, storage, options(async () => { throw new Error("lance down"); }));
    expect(failing.failed).toBeGreaterThan(0);
    expect(await sql`select attempts > 0 as retried, last_error from document_cleanup_queue`).toEqual([{ retried: true, last_error: "lance down" }]);
  });
});

describe("superseded keyword-only versions (real LanceDB)", () => {
  // Keyword-only runs write text rows with no `index` stage, so no vector_indexes row: the purge finds their tables
  // through documents.lexical_index_key and the write queue's outbox record.
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "superseded-keyword-"));
    await sql`delete from vector_index_outbox`;
    await sql`delete from vector_index_tables`;
  });

  const lexical = () => VectorNamespaceManager.getEmbeddingLocation(root, "o1", "w", "model/x", 4);
  const queued = () => VectorNamespaceManager.getEmbeddingLocation(root, "o1", "w", "model/y", 4);

  async function seedKeywordVersion(id: string, runId: string, createdAt: string) {
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status,
        canonical_id, created_at, page_count, file_size, lexical_index_key)
      values (${id}, 'o1', 'u1', 'w', ${runId}, 'handbook.md', 'text/markdown', 'u1/src/raw/handbook.md',
        'queued', '/handbook', ${createdAt}, 1, 10, ${lexicalIndexKey(runId, "model/x", 4)})
    `;
    await sql`insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text) values (${`${id}-000`}, ${id}, ${runId}, 'u1', 0, 'text')`;
    const vector = [0.1, 0.2, 0.3, 0.4];
    // Its text rows in the space its lexical key names, and (a later text job) in a space only the outbox records.
    for (const location of [lexical(), queued()]) {
      await writeLanceDbRecords(location.uri, location.table, [0, 1].map((index) => ({
        id: `${id}-00${index}`, documentId: id, chunkIndex: index, text: `Confidential ${id} clause ${index}`, vector,
        metadata: { documentId: id, sourceKey: "k", filename: "handbook.md" },
      })));
    }
    await sql`
      insert into vector_index_outbox (table_key, lance_uri, lance_table, org_id, document_id, run_id, artifact_key, status, written_at)
      values (${lanceTableKey(queued().uri, queued().table)}, ${queued().uri}, ${queued().table}, 'o1', ${id}, ${runId},
        ${`u1/${runId}/embeddings/${id}.json`}, 'written', now())
    `;
  }

  async function documentIdsIn(location: { uri: string; table: string }): Promise<string[]> {
    const conn = await connect(location.uri);
    try {
      const table = await conn.openTable(location.table);
      const rows = await table.query().select(["documentId"]).toArray() as Array<{ documentId: string }>;
      table.close();
      return [...new Set(rows.map((row) => row.documentId))].sort();
    } finally {
      conn.close();
    }
  }

  async function replaceKeywordVersion() {
    await seedRun("run-1");
    await seedRun("run-2");
    await seedKeywordVersion("v1", "run-1", "2026-01-01");
    await sql`update documents set status = 'completed' where id = 'v1'`;
    await seedKeywordVersion("v2", "run-2", "2026-01-02");
    await sql`update documents set status = 'completed' where id = 'v2'`;
    await sql`update documents set superseded_at = now() - interval '1 second' where superseded_at is not null`;
    expect(await sql`select id from documents where superseded_by_document_id = 'v2'`).toEqual([{ id: "v1" }]);
    expect(await sql`select count(*)::int as count from vector_indexes`).toEqual([{ count: 0 }]);
    expect(await documentIdsIn(lexical())).toEqual(["v1", "v2"]);
  }

  async function expectOldVersionGone() {
    expect(await documentIdsIn(lexical())).toEqual(["v2"]);
    expect(await documentIdsIn(queued())).toEqual(["v2"]);
    expect(await sql`select document_id from vector_index_outbox order by document_id`).toEqual([{ document_id: "v2" }]);
    expect(await sql`select id, lexical_index_key from documents where id = 'v1'`).toEqual([{ id: "v1", lexical_index_key: null }]);
  }

  it("purging the replaced version removes its text rows from every table it was written to", async () => {
    try {
      await replaceKeywordVersion();
      const { storage } = fakeStorage([]);
      expect(await purgeSupersededDocuments(sql, storage, { ...options(deleteLanceDbDocumentRows), lancedbRoot: root }))
        .toEqual({ purged: 1, failed: 0 });
      await expectOldVersionGone();
      expect(await sql`select purged_at is not null as purged from documents where id = 'v1'`).toEqual([{ purged: true }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("archiving the replaced version removes its text rows too: an archived version is never searchable", async () => {
    try {
      await sql`update projects set retain_document_versions = 2 where id = 'w'`;
      await replaceKeywordVersion();
      const { storage } = fakeStorage([]);
      expect(await purgeSupersededDocuments(sql, storage, { ...options(deleteLanceDbDocumentRows), lancedbRoot: root }))
        .toEqual({ purged: 0, failed: 0, archived: 1 });
      await expectOldVersionGone();
      expect(await sql`select archived_at is not null as archived, purged_at from documents where id = 'v1'`)
        .toEqual([{ archived: true, purged_at: null }]);
    } finally {
      await sql`update projects set retain_document_versions = null where id = 'w'`;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("artifactOwner", () => {
  it("reads <user>/<run>/ and three-segment extract roots, never an org-wide extracts/<org>/ prefix", () => {
    expect(artifactOwner("user-1/run-1/markdown/doc-1.md")).toEqual({ prefix: "user-1/run-1/", documentId: "doc-1" });
    const ext = `ext_${"a".repeat(32)}`;
    expect(artifactOwner(`extracts/org-1/${ext}/markdown/doc-1.md`)).toEqual({ prefix: `extracts/org-1/${ext}/`, documentId: "doc-1" });
    expect(artifactOwner(`extracts/org-1/${ext}/images/doc-1/v2-150dpi/page-1.png`)).toEqual({ prefix: `extracts/org-1/${ext}/`, documentId: "doc-1" });
    // Malformed extract keys are refused rather than widened.
    expect(artifactOwner("extracts/org-1/markdown/doc-1.md")).toBeNull();
    expect(artifactOwner("extracts/org-1/not-an-extract/markdown/doc-1.md")).toBeNull();
    expect(artifactOwner(`extracts/../${ext}/markdown/doc-1.md`)).toBeNull();
  });
});
