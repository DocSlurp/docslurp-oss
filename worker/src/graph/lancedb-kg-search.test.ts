import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { connect } from "@lancedb/lancedb";
import { LANCEDB_KG_SEARCH_TABLE, VectorNamespaceManager, type KgSearchRow, type VectorLocation } from "@docslurp/shared";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { applyKgSearchFollowUp, drainDocumentCleanupQueue, drainStorageCleanupQueue, purgeSupersededDocuments, refreshKnowledgeGraphNodes, type DeleteVectorRows, type KgSearchRefresh } from "../db/superseded-purge.js";
import * as kgSearch from "../stages/lancedb-kg-search.js";
import {
  deleteKgSearchRows,
  dropProjectKgSearch,
  KgSearchRefused,
  lanceKgSearchIndex,
  reconcileProjectKgSearch,
  projectKgSearchLocation,
  replaceProjectKgCommunities,
  resetKgSearchMemoForTests,
  syncProjectKgNodes,
} from "../stages/lancedb-kg-search.js";
import * as maintenance from "../stages/lancedb-maintenance.js";
import { runLanceDbMaintenance } from "../stages/lancedb-maintenance.js";
import { backfillKgSearch } from "../stages/kg-search-backfill.js";
import { lanceMaintenancePool } from "../stages/lancedb-maintenance-pool.js";
import { writeLanceDbRecords } from "../stages/lancedb-writer.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";
import { refreshProjectCommunities } from "./communities.js";
import { graphNodeKey, type DocumentGraph } from "./extract.js";
import { replaceDocumentGraph } from "./graph-store.js";

/**
 * The per-project `kg_search` table against a migrated Postgres and real LanceDB tables on disk: lazy creation, ICU
 * full-text search over entity names, aliases and community text, node updates and deletes, community replacement,
 * erasure (no deleted name left in any file), maintenance on a table without vector or document columns, and the
 * tenant refusals (another organization, another project).
 */

let db: PGlite;
let server: PGLiteSocketServer;
let sql: postgres.Sql<Record<string, unknown>>;
let root: string;

beforeAll(async () => {
  db = await createMigratedDatabase();
  const served = await serveOnRandomPort(db);
  server = served.server;
  sql = postgres(`postgres://postgres@127.0.0.1:${served.port}/postgres`, { max: 1, prepare: false, onnotice: () => {} });
  await sql`insert into "user"(id, name, email) values ('u1', 'A', 'a@example.com'), ('u2', 'B', 'b@example.com')`;
  await sql`insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'Org', 'org', 'u1'), ('o2', 'Other', 'other', 'u2')`;
}, 60_000);

afterAll(async () => {
  await sql?.end();
  await server?.stop();
  await db?.close();
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  resetKgSearchMemoForTests();
  root = await mkdtemp(path.join(tmpdir(), "docslurp-kg-search-"));
  await sql`delete from vector_index_tables`;
  await sql`delete from kg_communities`;
  await sql`delete from kg_nodes`;
  await sql`delete from projects`;
  await sql`insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W'), ('w2', 'o1', 'u1', 'W2'), ('x', 'o2', 'u2', 'X')`;
});

afterEach(async () => {
  // A large sync hands the table to the background maintenance pool; let it finish before the files go.
  await lanceMaintenancePool().idle();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const W = { orgId: "o1", projectId: "w" };
const W2 = { orgId: "o1", projectId: "w2" };

async function addNode(id: string, name: string, args: { projectId?: string; aliases?: string[]; mentions?: number; documents?: number; runId?: string | null } = {}) {
  await sql`
    insert into kg_nodes (id, project_id, run_id, user_id, canonical_name, normalized_name, entity_type, aliases, mention_count, source_document_count)
    values (${id}, ${args.projectId ?? "w"}, ${args.runId ?? null}, 'u1', ${name}, ${name.toLowerCase()}, 'org',
      ${sql.json(args.aliases ?? [])}, ${args.mentions ?? 1}, ${args.documents ?? 1})
  `;
}

async function addCommunity(id: string, label: string, summary: string, args: { projectId?: string; members?: number } = {}) {
  await sql`
    insert into kg_communities (id, project_id, run_id, user_id, level, label, summary, member_count, member_hash, metadata)
    values (${id}, ${args.projectId ?? "w"}, null, 'u1', 0, ${label}, ${summary}, ${args.members ?? 2}, ${`hash-${id}`}, '{}'::jsonb)
  `;
}

const locationOf = (scope = W): VectorLocation => projectKgSearchLocation(scope, root);

async function tableNames(location: VectorLocation): Promise<string[]> {
  const conn = await connect(location.uri);
  try {
    return await conn.tableNames();
  } finally {
    conn.close();
  }
}

async function withTable<T>(location: VectorLocation, work: (table: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>["openTable"]>>) => Promise<T>): Promise<T> {
  const conn = await connect(location.uri);
  try {
    const table = await conn.openTable(location.table);
    try {
      return await work(table);
    } finally {
      table.close();
    }
  } finally {
    conn.close();
  }
}

async function rows(location: VectorLocation): Promise<KgSearchRow[]> {
  const found = await withTable(location, (table) => table.query().limit(100_000).toArray()) as Array<Record<string, unknown>>;
  return found.map((row) => ({
    id: String(row.id), kind: row.kind as KgSearchRow["kind"], entityId: String(row.entityId), projectId: String(row.projectId),
    runId: String(row.runId), text: String(row.text), mentionCount: Number(row.mentionCount), sourceDocumentCount: Number(row.sourceDocumentCount),
  })).sort((left, right) => left.id.localeCompare(right.id));
}

const search = async (location: VectorLocation, query: string) =>
  (await withTable(location, (table) => table.query().fullTextSearch(query, { columns: "text" }).limit(100).toArray()))
    .map((row) => String((row as { id: unknown }).id)).sort();

/** Files under a directory whose bytes (lower-cased) contain the needle. */
async function filesContaining(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if ((await readFile(file)).toString("latin1").toLowerCase().includes(needle.toLowerCase())) hits.push(file);
  }
  return hits;
}

describe("the table's location", () => {
  it("is one database per project under the project root, independent of any embedding model", () => {
    const location = locationOf();
    expect(location).toEqual({ uri: `${root}/o1/w/kg`, table: LANCEDB_KG_SEARCH_TABLE });
    expect(location.uri.startsWith(VectorNamespaceManager.getProjectRoot(root, "o1", "w"))).toBe(true);
    expect(locationOf(W2).uri).not.toBe(location.uri);
    expect(location.uri).not.toContain("vectors-");
  });

  it("refuses without a tenant scope", () => {
    expect(() => projectKgSearchLocation({ orgId: "o1", projectId: "" }, root)).toThrow(/tenant isolation/);
    expect(() => projectKgSearchLocation({ orgId: null, projectId: "w" }, root)).toThrow(/tenant isolation/);
    expect(() => projectKgSearchLocation({ orgId: "o1", projectId: "../w" }, root)).toThrow(/safe projectId/);
  });
});

describe("syncing nodes", () => {
  it("creates the table only when a row exists, with the current full-text index", async () => {
    const location = locationOf();
    await addNode("n-gone", "Ghost");
    await sql`delete from kg_nodes where id = 'n-gone'`;
    // Nothing to store: no table, no directory.
    expect(await syncProjectKgNodes({ sql, ...W, root, nodeIds: ["n-gone", "n-never"] })).toMatchObject({ upserted: 0, deleted: 0 });
    expect(await tableNames(location)).toEqual([]);

    await addNode("n1", "Müller GmbH", { aliases: ["Mueller Group"], mentions: 4, documents: 2, runId: null });
    await syncProjectKgNodes({ sql, ...W, root, nodeIds: ["n1"] });
    expect(await tableNames(location)).toEqual([LANCEDB_KG_SEARCH_TABLE]);
    expect(await rows(location)).toEqual([{
      id: "node:n1", kind: "node", entityId: "n1", projectId: "w", runId: "", text: "Müller GmbH Mueller Group",
      mentionCount: 4, sourceDocumentCount: 2,
    }]);
    const indices = await withTable(location, (table) => table.listIndices());
    expect(indices.some((index) => index.name === "text_fts_icu_v2" && index.columns.includes("text"))).toBe(true);
    expect(indices.some((index) => index.columns.includes("vector") || index.columns.includes("documentId"))).toBe(false);
  });

  it("finds entities by name and alias with the language-neutral analyzer", async () => {
    await addNode("n1", "Müller GmbH", { aliases: ["Mueller Group"] });
    await addNode("n2", "東京製作所", { aliases: ["Tokyo Works"] });
    await addNode("n3", "Initech");
    await syncProjectKgNodes({ sql, ...W, root });
    const location = locationOf();
    expect(await search(location, "muller")).toEqual(["node:n1"]); // accent folding
    expect(await search(location, "mueller")).toEqual(["node:n1"]); // alias
    expect(await search(location, "tokyo")).toEqual(["node:n2"]);
    expect(await search(location, "東京")).toEqual(["node:n2"]);
    expect(await search(location, "initech")).toEqual(["node:n3"]);
  });

  it("replaces a node's row on update and removes it with the node, leaving no stale row", async () => {
    await addNode("n1", "Acme", { aliases: ["Acme Corp"], mentions: 1 });
    await addNode("n2", "Globex");
    await syncProjectKgNodes({ sql, ...W, root, nodeIds: ["n1", "n2"] });
    const location = locationOf();

    await sql`update kg_nodes set aliases = ${sql.json(["Acme Industries"])}, mention_count = 9, source_document_count = 3 where id = 'n1'`;
    await sql`delete from kg_nodes where id = 'n2'`;
    const effects = await syncProjectKgNodes({ sql, ...W, root, nodeIds: ["n1", "n2"] });
    expect(effects).toMatchObject({ upserted: 1, deleted: 1 });
    expect(await rows(location)).toEqual([{
      id: "node:n1", kind: "node", entityId: "n1", projectId: "w", runId: "", text: "Acme Acme Industries", mentionCount: 9, sourceDocumentCount: 3,
    }]);
    expect(await search(location, "globex")).toEqual([]);
    expect(await search(location, "industries")).toEqual(["node:n1"]);
    // Deleting a node marks the table's history for pruning.
    const [marked] = await sql<{ due: Date | null }[]>`select history_prune_due_at as due from vector_index_tables where table_key = ${`${location.uri}#${location.table}`}`;
    expect(marked?.due).toBeInstanceOf(Date);
  });

  it("reconciles a whole project: upserts every node and removes rows whose node is gone", async () => {
    for (let index = 0; index < 25; index += 1) await addNode(`n${index}`, `Entity ${index}`);
    await syncProjectKgNodes({ sql, ...W, root });
    const location = locationOf();
    expect(await rows(location)).toHaveLength(25);

    await sql`delete from kg_nodes where id in ('n3', 'n7')`;
    await addNode("n-new", "Brand New");
    await syncProjectKgNodes({ sql, ...W, root });
    const ids = (await rows(location)).map((row) => row.entityId);
    expect(ids).toHaveLength(24);
    expect(ids).toContain("n-new");
    expect(ids).not.toContain("n3");
    expect(ids).not.toContain("n7");
  });

  it("writes large syncs in batches", async () => {
    await sql`
      insert into kg_nodes (id, project_id, user_id, canonical_name, normalized_name, entity_type, aliases)
      select 'b' || g, 'w', 'u1', 'Batch ' || g, 'batch ' || g, 'org', '[]'::jsonb from generate_series(1, 2300) g
    `;
    const effects = await syncProjectKgNodes({ sql, ...W, root });
    expect(effects.upserted).toBe(2300);
    expect(await rows(locationOf())).toHaveLength(2300);
  });
});

describe("replacing communities", () => {
  it("swaps in the current communities and leaves no stale community row (node rows stay)", async () => {
    await addNode("n1", "Acme");
    await syncProjectKgNodes({ sql, ...W, root });
    for (let index = 0; index < 25; index += 1) await addCommunity(`c${index}`, `Community ${index}`, `Summary of cluster ${index} about logistics`);
    await replaceProjectKgCommunities({ sql, ...W, root });
    const location = locationOf();
    expect((await rows(location)).filter((row) => row.kind === "community")).toHaveLength(25);

    // A refresh gives every community a new id: the old rows must all go.
    await sql`delete from kg_communities`;
    await addCommunity("c-new-1", "Rail freight", "Rail corridors between ports", { members: 5 });
    await addCommunity("c-new-2", "Cold chain", "Refrigerated shipping lanes");
    const effects = await replaceProjectKgCommunities({ sql, ...W, root });
    expect(effects).toMatchObject({ upserted: 2, deleted: 25 });
    const after = await rows(location);
    expect(after.filter((row) => row.kind === "community").map((row) => row.entityId)).toEqual(["c-new-1", "c-new-2"]);
    expect(after.filter((row) => row.kind === "node").map((row) => row.entityId)).toEqual(["n1"]);
    expect(after.find((row) => row.entityId === "c-new-1")).toMatchObject({ text: "Rail freight Rail corridors between ports", mentionCount: 5, sourceDocumentCount: 0 });
    expect(await search(location, "refrigerated")).toEqual(["community:c-new-2"]);
    expect(await search(location, "logistics")).toEqual([]);

    await sql`delete from kg_communities`;
    await replaceProjectKgCommunities({ sql, ...W, root });
    expect((await rows(location)).map((row) => row.id)).toEqual(["node:n1"]);
  });

  it("creates nothing for a project with no communities", async () => {
    await replaceProjectKgCommunities({ sql, ...W, root });
    expect(await tableNames(locationOf())).toEqual([]);
  });

  it("is replaced after a community refresh through the index port, and a failure never fails the refresh", async () => {
    await sql`
      insert into kg_nodes (id, project_id, user_id, canonical_name, normalized_name, entity_type) values
        ('a', 'w', 'u1', 'Acme', 'acme', 'supplier'), ('g', 'w', 'u1', 'Globex', 'globex', 'customer')
    `;
    await sql`
      insert into kg_edges (id, project_id, user_id, source_node_id, target_node_id, predicate, normalized_predicate, weight)
      values ('e1', 'w', 'u1', 'a', 'g', 'supplies', 'supplies', 2)
    `;
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const };
    const index = lanceKgSearchIndex(sql, { root });
    const result = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context, kgSearch: { orgId: "o1", index } });
    expect(result.communities).toBe(1);
    const communityRows = (await rows(locationOf())).filter((row) => row.kind === "community");
    expect(communityRows).toHaveLength(1);
    expect(communityRows[0]!.text).toContain("Acme");

    const failing = { syncNodes: async () => {}, replaceCommunities: async () => { throw new Error("storage unavailable"); } };
    await expect(refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context, kgSearch: { orgId: "o1", index: failing } }))
      .resolves.toMatchObject({ communities: 1 });
  });
});

describe("tenant boundaries", () => {
  it("refuses another organization's project: nothing is read, written or deleted", async () => {
    await addNode("n1", "Acme");
    await syncProjectKgNodes({ sql, ...W, root });
    const before = await rows(locationOf());
    const wrong = { orgId: "o2", projectId: "w" };

    await expect(syncProjectKgNodes({ sql, ...wrong, root, nodeIds: ["n1"] })).rejects.toThrow(KgSearchRefused);
    await expect(syncProjectKgNodes({ sql, ...wrong, root })).rejects.toThrow(KgSearchRefused);
    await expect(replaceProjectKgCommunities({ sql, ...wrong, root })).rejects.toThrow(KgSearchRefused);
    await expect(deleteKgSearchRows({ sql, ...wrong, root, nodeIds: ["n1"] })).rejects.toThrow(KgSearchRefused);
    await expect(dropProjectKgSearch({ sql, ...wrong, root })).rejects.toThrow(KgSearchRefused);
    expect(await rows(locationOf())).toEqual(before);
    // The other organization's own path was never created.
    expect(await tableNames(locationOf(wrong))).toEqual([]);

    // A project that exists under no organization at all.
    await expect(syncProjectKgNodes({ sql, orgId: "o1", projectId: "missing", root, nodeIds: ["n1"] })).rejects.toThrow(KgSearchRefused);
  });

  it("fails closed without ids and on unsafe entity ids", async () => {
    await expect(syncProjectKgNodes({ sql, orgId: "", projectId: "w", root, nodeIds: ["n1"] })).rejects.toThrow(/tenant isolation/);
    await expect(syncProjectKgNodes({ sql, orgId: "o1", projectId: "", root })).rejects.toThrow(/tenant isolation/);
    await expect(deleteKgSearchRows({ sql, ...W, root, nodeIds: ["x' OR 1=1 --"] })).rejects.toThrow(KgSearchRefused);
    await expect(syncProjectKgNodes({ sql, ...W, root, nodeIds: ["a b"] })).rejects.toThrow(KgSearchRefused);
  });

  it("never writes another project's node into this project's table, and never touches its rows", async () => {
    await addNode("n1", "Acme");
    await addNode("other", "Hooli", { projectId: "w2" });
    await syncProjectKgNodes({ sql, ...W2, root });
    await syncProjectKgNodes({ sql, ...W, root });

    // Asking project w for project w2's node id writes nothing for it and deletes nothing of w2's.
    await syncProjectKgNodes({ sql, ...W, root, nodeIds: ["other", "n1"] });
    expect((await rows(locationOf(W))).map((row) => row.entityId)).toEqual(["n1"]);
    expect((await rows(locationOf(W2))).map((row) => row.entityId)).toEqual(["other"]);

    await deleteKgSearchRows({ sql, ...W, root, nodeIds: ["other"] });
    expect((await rows(locationOf(W2))).map((row) => row.entityId)).toEqual(["other"]);
  });
});

describe("erasure", () => {
  it("strict deletes leave the deleted name in no file; ordinary deletes only hide it until maintenance prunes", async () => {
    await addNode("n1", "Zyxwvut Holdings", { aliases: ["Qrstuvw Trading"] });
    await addNode("n2", "Keeper");
    await syncProjectKgNodes({ sql, ...W, root });
    const location = locationOf();

    await sql`delete from kg_nodes where id = 'n1'`;
    await syncProjectKgNodes({ sql, ...W, root, nodeIds: ["n1"] });
    expect(await search(location, "zyxwvut")).toEqual([]);
    expect((await filesContaining(location.uri, "zyxwvut")).length).toBeGreaterThan(0);

    await deleteKgSearchRows({ sql, ...W, root, nodeIds: ["n1"], strictErase: true });
    expect(await filesContaining(location.uri, "zyxwvut")).toEqual([]);
    expect(await filesContaining(location.uri, "qrstuvw")).toEqual([]);
    expect((await rows(location)).map((row) => row.entityId)).toEqual(["n2"]);
  });

  it("drops the whole table for project cleanup", async () => {
    await addNode("n1", "Acme");
    await syncProjectKgNodes({ sql, ...W, root });
    expect(await dropProjectKgSearch({ sql, ...W, root })).toBe(true);
    expect(await tableNames(locationOf())).toEqual([]);
    expect(await dropProjectKgSearch({ sql, ...W, root })).toBe(false);
    // Cleanup after the project row is already gone.
    await sql`delete from projects where id = 'w2'`;
    await expect(dropProjectKgSearch({ sql, ...W2, root })).resolves.toBe(false);
  });
});

/** What the purge paths do: the refresh in the transaction collects targets; the follow-up runs after commit. */
async function refreshThenApply(nodeIds: string[], search: KgSearchRefresh) {
  return applyKgSearchFollowUp(sql, await refreshKnowledgeGraphNodes(sql, nodeIds, search));
}

describe("graph refresh from the purge paths", () => {
  const node = (name: string) => ({
    key: graphNodeKey(name.toLowerCase(), "org"), canonicalName: name, normalizedName: name.toLowerCase(), entityType: "org",
    aliases: [] as string[], confidence: 0.8, mentionCount: 1,
  });

  async function seedDocument(id: string) {
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, total_documents, pipeline)
      values (100, ${`run-${id}`}, 'o1', 'u1', 'w', 'bulk-upload', 'completed', 'completed', 1, '{}'::jsonb)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status)
      values (${id}, 'o1', 'u1', 'w', ${`run-${id}`}, ${`${id}.md`}, 'text/markdown', ${`raw/${id}`}, 'completed')
    `;
    await sql`insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text) values (${`${id}-c0`}, ${id}, ${`run-${id}`}, 'u1', 0, 'text')`;
  }

  function graph(documentId: string, names: string[]): DocumentGraph {
    const nodes = names.map(node);
    return {
      nodes,
      edges: nodes.slice(1).map((target) => ({
        sourceKey: nodes[0]!.key, targetKey: target.key, predicate: "supplies", normalizedPredicate: "supplies", confidence: 0.7, weight: 1,
      })),
      chunkEntities: nodes.map((entry) => ({ chunkId: `${documentId}-c0`, nodeKey: entry.key, mentionCount: 1, confidence: 0.8, pageNumbers: [1] })),
      source: "llm", llmFailed: false, windows: 1, charsAttempted: 10, charsRead: 10, charsTotal: 10, truncated: false,
      inputTokens: 1, outputTokens: 1, durationMs: 1,
    };
  }

  const write = (documentId: string, names: string[]) =>
    replaceDocumentGraph(sql, { projectId: "w", userId: "u1", runId: `run-${documentId}`, documentId, configHash: "g4-test", graph: graph(documentId, names) });

  it("returns every touched node, deleted ones included", async () => {
    await seedDocument("d1");
    const first = await write("d1", ["Acme", "Globex"]);
    expect(first.affectedNodeIds).toHaveLength(2);
    const ids = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id).sort();
    expect([...first.affectedNodeIds].sort()).toEqual(ids);

    // Re-extraction that drops Globex still reports it: its row (and its keyword row) must go.
    const second = await write("d1", ["Acme", "Initech"]);
    const afterIds = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    expect(second.affectedNodeIds).toEqual(expect.arrayContaining(ids));
    expect(second.affectedNodeIds.length).toBe(3);
    expect(afterIds).toHaveLength(2);
  });

  it("removes orphaned nodes and stale communities from kg_search, compacting history when erasing", async () => {
    await seedDocument("d1");
    await seedDocument("d2");
    await write("d1", ["Acme", "Zyxwvut Holdings"]);
    await write("d2", ["Acme", "Initech"]);
    const index = lanceKgSearchIndex(sql, { root });
    await syncProjectKgNodes({ sql, ...W, root });
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const };
    await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context, kgSearch: { orgId: "o1", index } });
    const location = locationOf();
    const before = await rows(location);
    expect(before.filter((row) => row.kind === "node")).toHaveLength(3);
    expect(before.filter((row) => row.kind === "community").length).toBeGreaterThan(0);
    const [community] = await sql<{ id: string }[]>`select id from kg_communities limit 1`;
    expect(community).toBeDefined();

    // As the purge does: d1's derived rows go, then a refresh over the nodes it supported.
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;
    await refreshThenApply(affected, { lancedbRoot: root, orgId: "o1", projectId: "w", strictErase: true });

    const after = await rows(location);
    expect(after.filter((row) => row.kind === "node").map((row) => row.text).sort()).toEqual(["Acme", "Initech"]);
    expect(after.filter((row) => row.kind === "community")).toEqual([]);
    expect(await sql`select id from kg_communities`).toEqual([]);
    expect(await filesContaining(location.uri, "zyxwvut")).toEqual([]);
  });

  it("an unrelated organization's scope neither writes nor deletes in this project's table", async () => {
    await seedDocument("d1");
    await write("d1", ["Acme", "Globex"]);
    await syncProjectKgNodes({ sql, ...W, root });
    const location = locationOf();
    const before = await rows(location);
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;
    await refreshThenApply(affected, { lancedbRoot: root, orgId: "o2", projectId: "w" });
    expect(await rows(location)).toEqual(before);
  });

  it("works out each node's project and organization when the caller gives none", async () => {
    await seedDocument("d1");
    await write("d1", ["Acme", "Globex"]);
    await syncProjectKgNodes({ sql, ...W, root });
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;
    await refreshThenApply(affected, { lancedbRoot: root });
    expect(await rows(locationOf())).toEqual([]);
  });

  it("keeps surviving nodes' counts current and never creates a table", async () => {
    await seedDocument("d1");
    await seedDocument("d2");
    await write("d1", ["Acme", "Globex"]);
    await write("d2", ["Acme", "Initech"]);
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;

    // No table yet (never synced): the purge must not turn the project into one holding only some nodes.
    await refreshThenApply(affected, { lancedbRoot: root, orgId: "o1", projectId: "w" });
    expect(await tableNames(locationOf())).toEqual([]);

    await syncProjectKgNodes({ sql, ...W, root });
    await sql`delete from document_chunks where document_id = 'd2'`;
    await sql`delete from kg_edge_evidence where document_id = 'd2'`;
    await refreshThenApply((await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id), { lancedbRoot: root, orgId: "o1", projectId: "w" });
    expect(await rows(locationOf())).toEqual([]);
  });

  it("does no LanceDB I/O inside the refresh: the transaction only collects scoped targets", async () => {
    await seedDocument("d1");
    await write("d1", ["Acme", "Globex"]);
    await syncProjectKgNodes({ sql, ...W, root });
    const before = await rows(locationOf());
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;
    const targets = await sql.begin(async (tx) =>
      refreshKnowledgeGraphNodes(tx as unknown as typeof sql, affected, { lancedbRoot: root, orgId: "o1", projectId: "w", strictErase: true }));
    expect(targets).toEqual([expect.objectContaining({ orgId: "o1", projectId: "w", strictErase: true, nodeIds: expect.arrayContaining(affected) })]);
    // Committed in Postgres, untouched in LanceDB until the follow-up runs.
    expect(await sql`select id from kg_nodes`).toEqual([]);
    expect(await rows(locationOf())).toEqual(before);
    expect(await applyKgSearchFollowUp(sql, targets)).toEqual([]);
    expect(await rows(locationOf())).toEqual([]);
    expect(await filesContaining(locationOf().uri, "globex")).toEqual([]);
  });

  it("logs a failed ordinary follow-up and returns a failed erasure; a retry over gone rows still erases history", async () => {
    await seedDocument("d1");
    await seedDocument("d2");
    await write("d1", ["Acme", "Zyxwvut Holdings"]);
    await write("d2", ["Acme", "Initech"]);
    const index = lanceKgSearchIndex(sql, { root });
    await syncProjectKgNodes({ sql, ...W, root });
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const };
    await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context, kgSearch: { orgId: "o1", index } });
    const location = locationOf();
    expect((await rows(location)).some((row) => row.kind === "community")).toBe(true);
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;
    const targets = await refreshKnowledgeGraphNodes(sql, affected, { lancedbRoot: root, orgId: "o1", projectId: "w", strictErase: true });

    // The erasure's compaction fails after the rows were deleted.
    const require = vi.spyOn(maintenance, "requireLanceDbMaintenance").mockRejectedValueOnce(new Error("bucket unavailable"));
    const failures = await applyKgSearchFollowUp(sql, targets);
    expect(failures).toHaveLength(1);
    expect(String((failures[0]!.error as Error).message)).toContain("bucket unavailable");
    expect(await search(location, "zyxwvut")).toEqual([]);
    expect((await filesContaining(location.uri, "zyxwvut")).length).toBeGreaterThan(0);
    require.mockRestore();

    // The retry knows only the node ids (the communities are gone from Postgres already): it still erases the history
    // and removes the orphaned community rows.
    expect(await applyKgSearchFollowUp(sql, [{ ...targets[0]!, communityIds: [] }])).toEqual([]);
    expect(await filesContaining(location.uri, "zyxwvut")).toEqual([]);
    expect((await rows(location)).filter((row) => row.kind === "community")).toEqual([]);
    // Full-text search works right after the strict erase.
    expect(await search(location, "initech")).toHaveLength(1);

    // An ordinary (non-strict) failure is logged and not returned.
    vi.spyOn(maintenance, "requireLanceDbMaintenance").mockRejectedValue(new Error("never called"));
    const failing = { ...targets[0]!, strictErase: false, projectId: "w", nodeIds: ["bad id"] };
    expect(await applyKgSearchFollowUp(sql, [failing])).toEqual([]);
  });

  it("a failed erasure retry is queued under its own key, so deleting the document still cleans its own artifacts and rows", async () => {
    const ext = `ext_${"f".repeat(32)}`;
    await seedDocument("d1");
    await seedDocument("d2");
    // d1 is an extract version replaced by d2.
    await sql`insert into extracts (id, org_id, project_id, user_id, storage_prefix, retention_hours, expires_at, pages)
      values (${ext}, 'o1', 'w', 'u1', ${`extracts/o1/${ext}`}, 48, now() + interval '1 day', 1)`;
    await sql`update project_runs set extract_id = ${ext}, storage_prefix = ${`extracts/o1/${ext}`} where id = 'run-d1'`;
    await sql`update documents set source_key = ${`extracts/o1/${ext}/raw/d1.pdf`}, canonical_id = '/same', created_at = now() - interval '2 hours' where id = 'd1'`;
    await sql`update documents set canonical_id = '/same', created_at = now() - interval '1 hour' where id = 'd2'`;
    await sql`update documents set superseded_at = now() - interval '1 minute', superseded_by_document_id = 'd2' where id = 'd1'`;
    await write("d1", ["Acme", "Zyxwvut Holdings"]);
    await write("d2", ["Acme", "Initech"]);
    await syncProjectKgNodes({ sql, ...W, root });
    await sql`delete from document_cleanup_queue`;

    // The purge commits, then its strict kg_search erasure fails: a retry row is queued.
    const storage = { bucket: "b", listKeys: async () => ({ keys: [] as string[] }), deleteKeys: async () => undefined };
    const purgeOptions = { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: root, deleteVectorRows: async () => undefined };
    const require = vi.spyOn(maintenance, "requireLanceDbMaintenance").mockRejectedValueOnce(new Error("bucket unavailable"));
    const purged = await purgeSupersededDocuments(sql, storage, purgeOptions);
    expect((purged.purged ?? 0) + (purged.archived ?? 0)).toBe(1);
    require.mockRestore();
    const retry = await sql<{ document_id: string; keep_shared_artifacts: boolean; shares_vectors: boolean; source_key: string | null }[]>`
      select document_id, keep_shared_artifacts, shares_vectors, source_key from document_cleanup_queue`;
    expect(retry).toHaveLength(1);
    expect(retry[0]!.document_id).toMatch(/^kg-erase:w:[0-9a-f-]{36}$/);
    expect(retry[0]).toMatchObject({ keep_shared_artifacts: true, shares_vectors: true, source_key: null });

    // The document is deleted while the retry is pending: its own cleanup row keeps its own flags.
    await sql`insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
      values ('vi-d1', 'd1', 'lancedb', 'b', 'p', 'model/x', 4)`;
    await sql`delete from documents where id = 'd1'`;
    expect(await sql`select keep_shared_artifacts, shares_vectors from document_cleanup_queue where document_id = 'd1'`)
      .toEqual([{ keep_shared_artifacts: false, shares_vectors: false }]);

    const deletedKeys: string[] = [];
    const vectorDeletes: Parameters<DeleteVectorRows>[0][] = [];
    const sweepStorage = {
      bucket: "b",
      listKeys: async ({ prefix }: { prefix: string }) => ({ keys: ["u1/run-d1/markdown/d1.md", "u1/run-d1/markdown/d2.md"].filter((key) => key.startsWith(prefix)) }),
      deleteKeys: async (keys: string[]) => { deletedKeys.push(...keys); },
    };
    expect(await drainDocumentCleanupQueue(sql, sweepStorage, { ...purgeOptions, deleteVectorRows: async (args) => { vectorDeletes.push(args); } }))
      .toEqual({ purged: 2, failed: 0 });
    // Its own artifacts and its extract source; never another document's file under the same run prefix.
    expect(deletedKeys.sort()).toEqual([`extracts/o1/${ext}/raw/d1.pdf`, "u1/run-d1/markdown/d1.md"]);
    expect(vectorDeletes.filter((call) => call.table === "chunks")).toEqual([
      expect.objectContaining({ table: "chunks", documentIds: ["d1"], purgeHistory: true }),
    ]);
    expect(await sql`select document_id from document_cleanup_queue`).toEqual([]);
    // The retried erasure ran too: no file of the table still holds the erased name.
    expect(await filesContaining(locationOf().uri, "zyxwvut")).toEqual([]);
  });
});

describe("cross-process ordering", () => {
  it("a node deleted between a sync's read and its upsert loses the row the upsert wrote", async () => {
    await addNode("n1", "Racing Entity");
    await addNode("n2", "Keeper");
    await syncProjectKgNodes({ sql, ...W, root });
    let raced = false;
    // Another worker commits the delete (and its own row delete) right after this sync read the node.
    const racing = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>)(strings, ...values);
      if (!raced && strings.join("?").includes("select id, run_id, canonical_name")) {
        raced = true;
        return query.then(async (result) => {
          // Its own row delete lands before this sync's upsert, which would bring the row back.
          await sql`delete from kg_nodes where id = 'n1'`;
          return result;
        });
      }
      return query;
    }, { array: sql.array.bind(sql), json: sql.json.bind(sql) });
    await syncProjectKgNodes({ sql: racing as unknown as typeof sql, ...W, root, nodeIds: ["n1", "n2"] });
    expect(raced).toBe(true);
    expect((await rows(locationOf())).map((row) => row.entityId)).toEqual(["n2"]);
  });

  it("a community purged between a replace's read and its upsert loses the row the upsert wrote", async () => {
    await addCommunity("c1", "Erased cluster", "Zyxwvut summary");
    await addCommunity("c2", "Kept cluster", "Keeper summary");
    await replaceProjectKgCommunities({ sql, ...W, root });
    let raced = false;
    // A purge commits the community's delete right after this replace read the communities.
    const racing = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>)(strings, ...values);
      if (!raced && strings.join("?").includes("select id, run_id, label, summary, member_count")) {
        raced = true;
        return query.then(async (result) => {
          // Its own delete of the row (before this replace's upsert, which writes the row back) changes nothing here.
          await sql`delete from kg_communities where id = 'c1'`;
          return result;
        });
      }
      return query;
    }, { array: sql.array.bind(sql), json: sql.json.bind(sql) });
    await replaceProjectKgCommunities({ sql: racing as unknown as typeof sql, ...W, root });
    expect(raced).toBe(true);
    expect((await rows(locationOf())).map((row) => row.id)).toEqual(["community:c2"]);
    expect(await search(locationOf(), "zyxwvut")).toEqual([]);
  });
});

describe("backfill and repair", () => {
  it("reconcileProjectKgSearch rebuilds a project's table from Postgres: missing rows added, orphans removed, FTS ready", async () => {
    await addNode("n1", "Acme", { aliases: ["Acme Corp"] });
    await addNode("n2", "Globex");
    await addCommunity("c1", "Suppliers", "Acme supplies Globex");
    // A row left behind by a failed best-effort sync, for a node Postgres no longer has.
    await writeLanceDbRecords(locationOf().uri, locationOf().table, [{
      id: "node:gone", kind: "node", entityId: "gone", projectId: "w", runId: "", text: "Departed Entity", mentionCount: 1, sourceDocumentCount: 1,
    }, {
      id: "community:gone", kind: "community", entityId: "gone", projectId: "w", runId: "", text: "Departed Community", mentionCount: 1, sourceDocumentCount: 0,
    }] as never);
    const result = await reconcileProjectKgSearch({ sql, ...W, root });
    expect(result.nodes.upserted).toBe(2);
    expect(result.nodes.deleted).toBe(1);
    expect(result.communities.deleted).toBe(1);
    expect((await rows(locationOf())).map((row) => row.id)).toEqual(["community:c1", "node:n1", "node:n2"]);
    expect(await search(locationOf(), "acme")).toEqual(["community:c1", "node:n1"]);
    await expect(reconcileProjectKgSearch({ sql, orgId: "o2", projectId: "w", root })).rejects.toBeInstanceOf(KgSearchRefused);
  });

  it("backfills every graph project in scope, skipping projects without a graph", async () => {
    await addNode("n1", "Acme");
    await addNode("m1", "Initech", { projectId: "x" });
    await addCommunity("c2", "Other", "Other summary", { projectId: "w2" });
    await sql`delete from kg_communities where project_id <> 'w2'`;
    const lines: string[] = [];
    expect(await backfillKgSearch({ sql, scope: { orgId: "o1" }, root, dryRun: true, log: (line) => lines.push(line) }))
      .toEqual([expect.objectContaining({ projectId: "w", nodesUpserted: 0 }), expect.objectContaining({ projectId: "w2" })]);
    expect(await tableNames(locationOf())).toEqual([]);

    const results = await backfillKgSearch({ sql, scope: { all: true }, root, log: (line) => lines.push(line) });
    expect(results.map((result) => [result.orgId, result.projectId, result.nodesUpserted, result.communitiesUpserted, result.error]))
      .toEqual([["o1", "w", 1, 0, undefined], ["o1", "w2", 0, 1, undefined], ["o2", "x", 1, 0, undefined]]);
    expect(await search(locationOf(), "acme")).toEqual(["node:n1"]);
    expect(await search(locationOf({ orgId: "o2", projectId: "x" }), "initech")).toEqual(["node:m1"]);
  });
});

describe("cleanup sweeps", () => {
  const storage = { bucket: "b", listKeys: async () => ({ keys: [] as string[] }), deleteKeys: async () => undefined };
  const sweepOptions = () => ({ graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: root, deleteVectorRows: async () => undefined });

  it("keeps an expired extract's cleanup row until the kg_search erasure succeeded after commit", async () => {
    await addNode("n1", "Zyxwvut Holdings");
    await addNode("n2", "Keeper");
    await syncProjectKgNodes({ sql, ...W, root });
    await sql`delete from document_cleanup_queue`;
    await sql`delete from kg_nodes where id = 'n1'`;
    const ext = `ext_${"e".repeat(32)}`;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key,
        delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids)
      values ('extract-doc', 'o1', 'u1', 'w', null, ${`extracts/o1/${ext}/raw/x.pdf`}, false, true, '[]'::jsonb, '{}', array['n1'])
    `;
    const require = vi.spyOn(maintenance, "requireLanceDbMaintenance").mockRejectedValueOnce(new Error("bucket unavailable"));
    expect(await drainDocumentCleanupQueue(sql, storage, sweepOptions())).toEqual({ purged: 0, failed: 1 });
    expect(await sql`select document_id, attempts, last_error, not_before > now() as held from document_cleanup_queue`)
      .toEqual([{ document_id: "extract-doc", attempts: 1, last_error: "bucket unavailable", held: true }]);
    expect((await filesContaining(locationOf().uri, "zyxwvut")).length).toBeGreaterThan(0);
    require.mockRestore();

    // Held back from the next sweep, then retried: the rows are already gone, the history is still erased.
    expect(await drainDocumentCleanupQueue(sql, storage, sweepOptions())).toEqual({ purged: 0, failed: 0 });
    await sql`update document_cleanup_queue set not_before = now()`;
    expect(await drainDocumentCleanupQueue(sql, storage, sweepOptions())).toEqual({ purged: 1, failed: 0 });
    expect(await sql`select document_id from document_cleanup_queue`).toEqual([]);
    expect(await filesContaining(locationOf().uri, "zyxwvut")).toEqual([]);
    expect(await search(locationOf(), "keeper")).toEqual(["node:n2"]);
  });

  it("drops a deleted project's kg_search table with its vector prefix", async () => {
    await addNode("n1", "Acme");
    await syncProjectKgNodes({ sql, ...W, root });
    expect(await tableNames(locationOf())).toEqual([LANCEDB_KG_SEARCH_TABLE]);
    const drop = vi.spyOn(kgSearch, "dropProjectKgSearch");
    await sql`delete from storage_cleanup_queue`;
    await sql`insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
      values ('vector_prefix', 'o1', 'o1|w', ${sql.json({ projectId: "w" })}, 'project_deleted')`;
    await drainStorageCleanupQueue(sql, storage, sweepOptions());
    expect(drop).toHaveBeenCalledWith(expect.objectContaining({ orgId: "o1", projectId: "w", root }));
    expect(await sql`select count(*)::int as count from storage_cleanup_queue`).toEqual([{ count: 0 }]);
    expect(await sql`select table_key from vector_index_tables where lance_table = ${LANCEDB_KG_SEARCH_TABLE}`).toEqual([]);
    expect(await tableNames(locationOf())).toEqual([]);
  });
});

describe("maintenance", () => {
  const record = (id: string, text: string): Record<string, unknown> => ({
    id: `node:${id}`, kind: "node", entityId: id, projectId: "w", runId: "", text, mentionCount: 1, sourceDocumentCount: 1,
  });

  it("compacts and indexes a table with no vector or documentId column", async () => {
    const location = locationOf();
    // Written without the helper's own index, in several small commits.
    for (let commit = 0; commit < 4; commit += 1) {
      await writeLanceDbRecords(location.uri, location.table, [record(`a${commit}`, `Entity alpha ${commit}`), record(`b${commit}`, `Entity beta ${commit}`)] as never);
    }
    const result = await runLanceDbMaintenance(location.uri, location.table, { vectorIndexMinRows: 1, versionRetentionMs: 0, maxIndexSegments: 1 });
    expect(result).toMatchObject({ ok: true, rows: 8, indexCreated: false, consolidated: false, ftsRebuilt: true });
    expect(result.fragmentsRemoved).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
    const indices = await withTable(location, (table) => table.listIndices());
    expect(indices.map((index) => index.name)).toContain("text_fts_icu_v2");
    expect(indices.some((index) => index.columns.includes("vector") || index.columns.includes("documentId"))).toBe(false);
    expect(await search(location, "alpha")).toHaveLength(4);
  });

  it("builds the id index once the table is large enough, and tolerates an empty table", async () => {
    const location = locationOf();
    await writeLanceDbRecords(location.uri, location.table, Array.from({ length: 1_100 }, (_, index) => record(`r${index}`, `Entity ${index}`)) as never);
    const result = await runLanceDbMaintenance(location.uri, location.table, { vectorIndexMinRows: 1 });
    expect(result.ok).toBe(true);
    const indices = await withTable(location, (table) => table.listIndices());
    expect(indices.some((index) => index.columns.includes("id"))).toBe(true);

    await sql`delete from kg_nodes`;
    await deleteKgSearchRows({ sql, ...W, root, nodeIds: Array.from({ length: 5 }, (_, index) => `r${index}`) });
    expect((await runLanceDbMaintenance(location.uri, location.table, { vectorIndexMinRows: 1, versionRetentionMs: 0 })).ok).toBe(true);
  });
});
