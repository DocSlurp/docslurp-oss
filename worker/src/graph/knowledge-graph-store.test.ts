import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { connect } from "@lancedb/lancedb";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultGraphConfig, graphConfigFingerprint, normalizePipelineFeatures } from "@docslurp/shared";

import { replaceDocumentGraph } from "./graph-store.js";
import { PostgresKnowledgeGraph } from "./knowledge-graph-store.js";
vi.mock("./graph-store.js", async (original) => {
  const actual = await original<typeof import("./graph-store.js")>();
  return { ...actual, replaceDocumentGraph: vi.fn(actual.replaceDocumentGraph) };
});

import { generateOpenRouterText } from "../lib/ai.js";
vi.mock("../lib/ai.js", () => ({ generateOpenRouterText: vi.fn() }));

import type { Config } from "../config.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { GraphEnrichStage } from "../stages/graph-enrich.js";
import { lanceMaintenancePool } from "../stages/lancedb-maintenance-pool.js";
import type { CommandRunner } from "../tools/runner.js";
import { Store } from "../db/store.js";
import { Maintenance } from "../db/maintenance.js";
import { refreshKnowledgeGraphNodes } from "../db/superseded-purge.js";
import { refreshProjectCommunities } from "./communities.js";
import { graphNodeKey, type DocumentGraph } from "./extract.js";
import { countGraphJobDocuments, runGraphJobs } from "./rebuild-job.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";
import type { ArtifactStore } from "../tools/storage.js";

let db: PGlite;
let server: PGLiteSocketServer;
let sql: postgres.Sql<Record<string, unknown>>;
let store: Store;
// The project's keyword index of graph entities lives under the LanceDB root: a throwaway one, never the deployment's.
let kgRoot: string;
let previousLanceDbUri: string | undefined;

beforeAll(async () => {
  previousLanceDbUri = process.env.LANCEDB_URI;
  kgRoot = await mkdtemp(path.join(tmpdir(), "docslurp-kg-store-"));
  process.env.LANCEDB_URI = kgRoot;
  db = await createMigratedDatabase();
  const served = await serveOnRandomPort(db);
  server = served.server;
  const port = served.port;
  // The PGlite socket serves one connection, so assertions share the store's.
  store = new Store(`postgres://postgres@127.0.0.1:${port}/postgres`, 60_000);
  sql = (store as unknown as { sql: postgres.Sql<Record<string, unknown>> }).sql;
  await sql`insert into "user"(id, name, email) values ('u1', 'A', 'a@x')`;
  await sql`insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'Org', 'org', 'u1')`;
  await sql`
    insert into projects(id, org_id, user_id, name, pipeline)
    values ('w', 'o1', 'u1', 'Supply chain', ${sql.json({ entityIndex: true })})
  `;
}, 60_000);

afterAll(async () => {
  if (previousLanceDbUri === undefined) delete process.env.LANCEDB_URI;
  else process.env.LANCEDB_URI = previousLanceDbUri;
  await lanceMaintenancePool().idle();
  await rm(kgRoot, { recursive: true, force: true });
  await store?.close();
  await server?.stop();
  await db?.close();
});

beforeEach(async () => {
  // Rows are wiped below without going through the graph store, so its keyword index starts empty too.
  await lanceMaintenancePool().idle();
  await rm(path.join(kgRoot, "o1"), { recursive: true, force: true });
  vi.mocked(generateOpenRouterText).mockReset();
  await sql`update projects set pipeline = ${sql.json({ entityIndex: true })} where id = 'w'`;
  await sql`delete from graph_jobs`;
  await sql`delete from kg_communities`;
  await sql`delete from kg_nodes`;
  await sql`delete from documents`;
  await sql`delete from project_runs`;
});

async function seedDocument(id: string, text: string) {
  const run = `run-${id}`;
  await sql`
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, total_documents, pipeline)
    values (100, ${run}, 'o1', 'u1', 'w', 'bulk-upload', 'completed', 'completed', 1, '{}'::jsonb)
  `;
  await sql`
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status)
    values (${id}, 'o1', 'u1', 'w', ${run}, ${`${id}.md`}, 'text/markdown', ${`raw/${id}`}, 'completed')
  `;
  await sql`
    insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text)
    values (${`${id}-c0`}, ${id}, ${run}, 'u1', 0, ${text})
  `;
}

const node = (name: string, type: string, aliases: string[] = []) => ({
  key: graphNodeKey(name.toLowerCase(), type),
  canonicalName: name,
  normalizedName: name.toLowerCase(),
  entityType: type,
  aliases,
  confidence: 0.8,
  mentionCount: 1,
});

/** A document graph where `supplier` supplies each customer. */
function documentGraph(documentId: string, supplier: string, customers: string[], aliases: string[] = []): DocumentGraph {
  const supplierNode = node(supplier, "supplier", aliases);
  const customerNodes = customers.map((customer) => node(customer, "customer"));
  return {
    nodes: [supplierNode, ...customerNodes],
    edges: customerNodes.map((customer) => ({
      sourceKey: supplierNode.key,
      targetKey: customer.key,
      predicate: "supplies",
      normalizedPredicate: "supplies",
      confidence: 0.7,
      weight: 1,
    })),
    chunkEntities: [supplierNode, ...customerNodes].map((entry) => ({
      chunkId: `${documentId}-c0`,
      nodeKey: entry.key,
      mentionCount: 1,
      confidence: 0.8,
      pageNumbers: [1],
    })),
    source: "llm",
    llmFailed: false,
    windows: 1,
    charsAttempted: 100,
    charsRead: 100,
    charsTotal: 100,
    truncated: false,
    inputTokens: 100,
    outputTokens: 50,
    durationMs: 5,
  };
}

const write = (documentId: string, graph: DocumentGraph, configHash = "g1-test") =>
  store.graph.replaceDocumentGraph({ projectId: "w", userId: "u1", runId: `run-${documentId}`, documentId, configHash, graph });

const nodes = () =>
  sql<{ name: string; mentions: number; documents: number }[]>`
    select normalized_name as name, mention_count as mentions, source_document_count as documents
    from kg_nodes order by normalized_name
  `;

describe("project knowledge graph persistence", () => {
  it.each([false, true])("links reused embeddings to current document chunks (source purged=%s)", async (purgeSource) => {
    const text = "Copper Works supplies Silver Labs.";
    await seedDocument("source", text);
    await seedDocument("copy", text);
    const artifactUri = "s3://test/old-run/embeddings/source.json";
    await sql`update project_runs set artifacts = ${sql.json({ "source:embeddings": artifactUri })} where id = 'run-source'`;
    await sql`update documents set reused_from_document_id = 'source' where id = 'copy'`;
    await sql`delete from document_chunks where document_id = 'copy'`;
    await sql`update project_runs set status = 'queued' where id = 'run-copy'`;
    const [ownership] = await sql`select org_id, project_id, execution_generation from project_runs where id = 'run-copy'`;
    expect(await store.seedReusedStageOutputs("run-copy", ["embed"], { runId: "run-copy", orgId: ownership!.org_id, projectId: ownership!.project_id, executionGeneration: ownership!.execution_generation ?? undefined }))
      .toEqual({ seededDocuments: 1, unavailable: [] });
    if (purgeSource) await sql`delete from document_chunks where document_id = 'source'`;

    const run = await store.loadRun("run-copy");
    run.pipeline = normalizePipelineFeatures({ entityIndex: true });
    const state = WorkflowState.create(run, await store.loadDocumentsForRun(run.id));
    state.store = store;
    const storage = {
      bucket: "test",
      getJson: vi.fn(async () => ({ chunks: [{ id: "source-c0", text, pageNumber: 1 }] })),
      putJson: vi.fn(async () => {}),
      uri: (key: string) => `s3://test/${key}`,
    };
    const config = { textGenerationModel: "test-model", openRouterApiKey: "" } as Config;
    await new GraphEnrichStage({} as CommandRunner, storage as unknown as ArtifactStore, config).run(state);

    const mentions = await sql<{ document_id: string; chunk_id: string }[]>`
      select c.document_id, ce.chunk_id from chunk_entities ce
      join document_chunks c on c.id = ce.chunk_id
    `;
    expect(mentions.length).toBeGreaterThan(0);
    expect(mentions.every((mention) => mention.document_id === "copy" && mention.chunk_id !== "source-c0")).toBe(true);
    expect(await sql`select document_id from kg_document_state`).toEqual([{ document_id: "copy" }]);
    expect(generateOpenRouterText).not.toHaveBeenCalled();
  });

  it("re-syncs the nodes of already-extracted documents page by page, each node once", async () => {
    const documentIds = Array.from({ length: 1_203 }, (_, index) => `doc-${index}`);
    await seedDocument("d1", "Copper Works supplies Silver Labs.");
    await sql`insert into kg_nodes (id, project_id, run_id, user_id, canonical_name, normalized_name, entity_type, mention_count)
      values ('shared-node', 'w', 'run-d1', 'u1', 'Shared', 'shared', 'org', 1)`;
    await sql`insert into chunk_entities (chunk_id, project_id, run_id, user_id, node_id, entity_name, entity_type, mention_count)
      values ('d1-c0', 'w', 'run-d1', 'u1', 'shared-node', 'Shared', 'org', 1)`;
    const syncNodes = vi.fn(async () => undefined);
    const graph = new PostgresKnowledgeGraph(sql, { kgSearch: { syncNodes, replaceCommunities: vi.fn(async () => undefined) } });
    // d1 sits in the first and (as a duplicate) the last page; its node is synced once.
    await graph.syncKgSearchDocuments({ orgId: "o1", projectId: "w" }, ["d1", ...documentIds, "d1"]);
    expect(syncNodes).toHaveBeenCalledTimes(1);
    expect(syncNodes).toHaveBeenCalledWith({ orgId: "o1", projectId: "w" }, ["shared-node"]);
  });

  it("indexes the entities and communities a run writes in the project's kg_search table", async () => {
    await seedDocument("d1", "Copper Works supplies Silver Labs and Gold Mills.");
    await sql`update project_runs set artifacts = ${sql.json({ "d1:embeddings": "s3://test/u1/run-d1/embeddings/d1.json" })} where id = 'run-d1'`;
    const run = await store.loadRun("run-d1");
    run.pipeline = normalizePipelineFeatures({ entityIndex: true, graphCommunitySummaries: true });
    const state = WorkflowState.create(run, await store.loadDocumentsForRun(run.id));
    state.store = store;
    const storage = {
      bucket: "test",
      getJson: vi.fn(async () => ({ chunks: [] })),
      putJson: vi.fn(async () => {}),
      uri: (key: string) => `s3://test/${key}`,
    };
    const config = { textGenerationModel: "test-model", openRouterApiKey: "" } as Config;
    await new GraphEnrichStage({} as CommandRunner, storage as unknown as ArtifactStore, config).run(state);

    const names = (await sql<{ name: string }[]>`select canonical_name as name from kg_nodes`).map((row) => row.name).sort();
    expect(names.length).toBeGreaterThan(1);
    const conn = await connect(`${kgRoot}/o1/w/kg`);
    try {
      const table = await conn.openTable("kg_search");
      const rows = await table.query().limit(10_000).toArray() as Array<{ kind: string; text: string; projectId: string }>;
      table.close();
      expect(rows.every((row) => row.projectId === "w")).toBe(true);
      expect(rows.filter((row) => row.kind === "node").map((row) => row.text).sort()).toEqual(names);
      const communities = await sql<{ id: string }[]>`select id from kg_communities`;
      expect(rows.filter((row) => row.kind === "community")).toHaveLength(communities.length);
      expect(communities.length).toBeGreaterThan(0);
    } finally {
      conn.close();
    }
  });

  it("persists reciprocal directed edges separately and merges reversed co-mentions", async () => {
    await seedDocument("d1", "Zulu supplies Alpha and Alpha supplies Zulu");
    await seedDocument("d2", "Alpha and Zulu appear together");
    const first = documentGraph("d1", "Zulu", ["Alpha"]);
    const edge = first.edges[0]!;
    first.edges.push({ ...edge, sourceKey: edge.targetKey, targetKey: edge.sourceKey });
    first.edges.push({ ...edge, predicate: "co_mentions", normalizedPredicate: "co_mentions" });
    await write("d1", first);
    const second = documentGraph("d2", "Zulu", ["Alpha"]);
    second.edges = [{ ...edge, sourceKey: edge.targetKey, targetKey: edge.sourceKey, predicate: "co_mentions", normalizedPredicate: "co_mentions" }];
    await write("d2", second);
    const edges = await sql`
      select s.canonical_name as source, t.canonical_name as target, e.predicate, e.weight
      from kg_edges e join kg_nodes s on s.id = e.source_node_id join kg_nodes t on t.id = e.target_node_id
      order by e.predicate, s.canonical_name
    `;
    expect(edges.filter((row) => row.predicate === "supplies")).toEqual([
      { source: "Alpha", target: "Zulu", predicate: "supplies", weight: 1 },
      { source: "Zulu", target: "Alpha", predicate: "supplies", weight: 1 },
    ]);
    expect(edges.filter((row) => row.predicate === "co_mentions")).toHaveLength(1);
    expect(edges.find((row) => row.predicate === "co_mentions")!.weight).toBe(2);
    expect(await sql`select count(*)::int as count from kg_edge_evidence`).toEqual([{ count: 4 }]);
  });

  it("merges documents from separate runs into one project graph", async () => {
    await seedDocument("d1", "Acme supplies Globex");
    await seedDocument("d2", "Acme supplies Globex");
    await write("d1", documentGraph("d1", "Acme", ["Globex"], ["Acme Corp"]));
    await write("d2", documentGraph("d2", "Acme", ["Globex"], ["ACME"]));

    expect(await nodes()).toEqual([
      { name: "acme", mentions: 2, documents: 2 },
      { name: "globex", mentions: 2, documents: 2 },
    ]);
    const [acme] = await sql<{ aliases: string[] }[]>`select aliases from kg_nodes where normalized_name = 'acme'`;
    expect([...acme!.aliases].sort()).toEqual(["ACME", "Acme Corp"]);
    expect(await sql`select weight from kg_edges`).toEqual([{ weight: 2 }]);
    expect(await sql`select document_id, config_hash, source from kg_document_state order by document_id`).toEqual([
      { document_id: "d1", config_hash: "g1-test", source: "llm" },
      { document_id: "d2", config_hash: "g1-test", source: "llm" },
    ]);
    const [{ types }] = await sql<{ types: string[] }[]>`
      select array_agg(distinct jsonb_typeof(value)) as types from (
        select aliases as value from kg_nodes
        union all select metadata from kg_edges
        union all select metadata from chunk_entities
      ) stored
    `;
    expect(types.sort()).toEqual(["array", "object"]);
  });

  it("re-extracting a document replaces only its contribution, and replays are no-ops", async () => {
    await seedDocument("d1", "Acme supplies Globex");
    await seedDocument("d2", "Acme supplies Globex and Initech");
    await write("d1", documentGraph("d1", "Acme", ["Globex"]));
    await write("d2", documentGraph("d2", "Acme", ["Globex"]));

    // New settings: d2 now yields Initech instead of Globex.
    await write("d2", documentGraph("d2", "Acme", ["Initech"]), "g1-new");
    await write("d2", documentGraph("d2", "Acme", ["Initech"]), "g1-new");

    expect(await nodes()).toEqual([
      { name: "acme", mentions: 2, documents: 2 },
      { name: "globex", mentions: 1, documents: 1 },
      { name: "initech", mentions: 1, documents: 1 },
    ]);
    expect(await sql`
      select t.normalized_name as target, e.weight from kg_edges e join kg_nodes t on t.id in (e.source_node_id, e.target_node_id)
      where t.normalized_name <> 'acme' order by target
    `).toEqual([{ target: "globex", weight: 1 }, { target: "initech", weight: 1 }]);
  });

  it("drops entities and relationships once no current document supports them", async () => {
    await seedDocument("d1", "Acme supplies Globex");
    await seedDocument("d2", "Acme supplies Initech");
    await write("d1", documentGraph("d1", "Acme", ["Globex"]));
    await write("d2", documentGraph("d2", "Acme", ["Initech"]));

    // As the superseded-version purge does: derived rows go, then a refresh.
    const affected = (await sql<{ id: string }[]>`select id from kg_nodes`).map((row) => row.id);
    await sql`delete from document_chunks where document_id = 'd1'`;
    await sql`delete from kg_edge_evidence where document_id = 'd1'`;
    await refreshKnowledgeGraphNodes(sql, affected);

    expect(await nodes()).toEqual([
      { name: "acme", mentions: 1, documents: 1 },
      { name: "initech", mentions: 1, documents: 1 },
    ]);
    expect(await sql`select count(*)::int as edges from kg_edges`).toEqual([{ edges: 1 }]);
  });

  const retention = () =>
    new Maintenance(store.stageSql) as unknown as {
      purgeExpiredArtifacts(storage: ArtifactStore, batchSize: number): Promise<void>;
      deleteExpiredRuns(batchSize: number): Promise<void>;
    };

  it("expires and deletes an older run while preserving facts a newer run still supports", async () => {
    await seedDocument("d1", "Acme supplies Globex");
    await seedDocument("d2", "Acme supplies Globex");
    await write("d1", documentGraph("d1", "Acme", ["Globex"]));
    await write("d2", documentGraph("d2", "Acme", ["Globex"]));
    await sql`update projects set artifact_retention_days = 1, run_retention_days = 2 where id = 'w'`;
    await sql`update project_runs set created_at = now() - interval '3 days' where id = 'run-d1'`;

    await retention().purgeExpiredArtifacts({ bucket: "bucket", deleteKeys: async () => {} } as unknown as ArtifactStore, 10);
    expect(await nodes()).toEqual([
      { name: "acme", mentions: 1, documents: 1 },
      { name: "globex", mentions: 1, documents: 1 },
    ]);
    expect(await sql`select weight from kg_edges`).toEqual([{ weight: 1 }]);

    await retention().deleteExpiredRuns(10);
    expect(await sql`select id from project_runs order by id`).toEqual([{ id: "run-d2" }]);
    expect(await nodes()).toEqual([
      { name: "acme", mentions: 1, documents: 1 },
      { name: "globex", mentions: 1, documents: 1 },
    ]);
    expect(await sql`select count(*)::int as count from chunk_entities`).toEqual([{ count: 2 }]);
    expect(await sql`select weight from kg_edges`).toEqual([{ weight: 1 }]);
  });

  it("preserves shared facts when run retention acts without artifact retention", async () => {
    await seedDocument("d1", "Acme supplies Globex");
    await seedDocument("d2", "Acme supplies Globex and Initech");
    await write("d1", documentGraph("d1", "Acme", ["Globex", "Initech"]));
    await write("d2", documentGraph("d2", "Acme", ["Globex"]));
    await sql`update projects set artifact_retention_days = null, run_retention_days = 2 where id = 'w'`;
    await sql`update project_runs set created_at = now() - interval '3 days' where id = 'run-d1'`;

    await retention().deleteExpiredRuns(10);
    // Initech was only supported by the expired run, so it and its edge go.
    expect(await nodes()).toEqual([
      { name: "acme", mentions: 1, documents: 1 },
      { name: "globex", mentions: 1, documents: 1 },
    ]);
    expect(await sql`select weight from kg_edges`).toEqual([{ weight: 1 }]);
    expect(await sql`select document_id from kg_document_state`).toEqual([{ document_id: "d2" }]);
  });

  it("clusters the whole project and reuses unchanged community summaries", async () => {
    await seedDocument("d1", "Acme supplies Globex and Hooli");
    await seedDocument("d2", "Umbrella supplies Initech and Wonka");
    await write("d1", documentGraph("d1", "Acme", ["Globex", "Hooli"]));
    await write("d2", documentGraph("d2", "Umbrella", ["Initech", "Wonka"]));
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const };

    const first = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context });
    expect(first).toMatchObject({ communities: 2, summarized: 2, reused: 0 });
    const level0 = await sql<{ members: number }[]>`
      select member_count as members from kg_communities where level = 0 order by label
    `;
    expect(level0).toEqual([{ members: 3 }, { members: 3 }]);

    const second = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context });
    expect(second).toMatchObject({ communities: 2, summarized: 0, reused: 2 });
  });

  it("does not reuse a summary once a relation or entity name it was written from has changed", async () => {
    await seedDocument("d1", "Acme supplies Globex and Hooli");
    await seedDocument("d2", "Umbrella supplies Initech and Wonka");
    await write("d1", documentGraph("d1", "Acme", ["Globex", "Hooli"]));
    await write("d2", documentGraph("d2", "Umbrella", ["Initech", "Wonka"]));
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const, apiKey: "mock-only" };
    vi.mocked(generateOpenRouterText).mockResolvedValue({
      text: "Acme supplies Globex.", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 },
    });
    expect(await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context }))
      .toMatchObject({ communities: 2, summarized: 2, reused: 0 });

    // The member set (and so member_hash) is unchanged; only a relation between members is gone.
    await sql`
      delete from kg_edges where id in (
        select e.id from kg_edges e join kg_nodes n on n.id = e.target_node_id where n.canonical_name = 'Globex'
      )`;
    expect(await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context }))
      .toMatchObject({ communities: 2, summarized: 1, reused: 1 });

    await sql`update kg_nodes set canonical_name = 'Wonka Industries' where canonical_name = 'Wonka'`;
    expect(await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context }))
      .toMatchObject({ communities: 2, summarized: 1, reused: 1 });
  });

  it("never publishes a summary whose entities or relations were removed while it was being written", async () => {
    await seedDocument("d1", "Acme supplies Globex and Hooli");
    await seedDocument("d2", "Umbrella supplies Initech and Wonka");
    await write("d1", documentGraph("d1", "Acme", ["Globex", "Hooli"]));
    await write("d2", documentGraph("d2", "Umbrella", ["Initech", "Wonka"]));
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const, apiKey: "mock-only" };
    let removed = false;
    // A document delete lands after the graph was read and before the communities are swapped in.
    vi.mocked(generateOpenRouterText).mockImplementation(async () => {
      if (!removed) {
        removed = true;
        await sql`
          delete from kg_edges where id in (
            select e.id from kg_edges e join kg_nodes n on n.id = e.target_node_id where n.canonical_name = 'Globex'
          )`;
      }
      return { text: "Acme secretly supplies Globex.", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
    });
    const raced = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context });
    expect(raced.communities).toBe(1);
    const labels = await sql<{ label: string }[]>`select label from kg_communities`;
    expect(labels).toHaveLength(1);
    expect(labels[0]!.label).toContain("Umbrella");

    // The next refresh rebuilds the dropped community from what is left.
    expect(await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context }))
      .toMatchObject({ communities: 2, summarized: 1, reused: 1 });
  });

  it("summarizes heuristic stand-ins again once the model answers, then reuses them", async () => {
    await seedDocument("d1", "Acme supplies Globex and Hooli");
    await seedDocument("d2", "Umbrella supplies Initech and Wonka");
    await write("d1", documentGraph("d1", "Acme", ["Globex", "Hooli"]));
    await write("d2", documentGraph("d2", "Umbrella", ["Initech", "Wonka"]));
    const context = { scope: "Supply chain", model: "test-model", privacyMode: "standard" as const, apiKey: "mock-only" };
    const summarySources = () => sql<{ source: string }[]>`
      select metadata->>'summarySource' as source from kg_communities order by source
    `;

    vi.mocked(generateOpenRouterText).mockRejectedValue(new Error("404 No endpoints found"));
    const failed = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context });
    expect(failed).toMatchObject({ summarized: 2, reused: 0 });
    expect(await summarySources()).toEqual([{ source: "heuristic" }, { source: "heuristic" }]);

    vi.mocked(generateOpenRouterText).mockResolvedValue({
      text: "Suppliers and their customers.", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 },
    });
    const recovered = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context });
    expect(recovered).toMatchObject({ summarized: 2, reused: 0, inputTokens: 20, outputTokens: 10 });
    expect(await summarySources()).toEqual([{ source: "llm" }, { source: "llm" }]);

    const again = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null, context });
    expect(again).toMatchObject({ summarized: 0, reused: 2 });
    expect(generateOpenRouterText).toHaveBeenCalledTimes(4);
  });

  it("retries a cut-off community summary once with a larger budget", async () => {
    await seedDocument("d1", "Acme supplies Globex and Hooli");
    await write("d1", documentGraph("d1", "Acme", ["Globex", "Hooli"]));
    vi.mocked(generateOpenRouterText)
      .mockResolvedValueOnce({ text: "Acme supplies", finishReason: "length", usage: { inputTokens: 10, outputTokens: 220 } })
      .mockResolvedValue({ text: "Acme supplies Globex and Hooli.", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 12 } });
    const result = await refreshProjectCommunities({ sql, projectId: "w", userId: "u1", runId: null,
      context: { scope: "Supply chain", model: "test-model", privacyMode: "standard", apiKey: "mock-only" } });
    expect(result).toMatchObject({ communities: 1, summarized: 1, inputTokens: 20, outputTokens: 232 });
    expect(vi.mocked(generateOpenRouterText).mock.calls.map(([call]) => call.maxOutputTokens)).toEqual([220, 440]);
    expect(await sql`select summary from kg_communities`).toEqual([{ summary: "Acme supplies Globex and Hooli." }]);
  });

  it("keeps a failed model extraction stale so retries and rebuilds extract it again", async () => {
    const configHash = graphConfigFingerprint(defaultGraphConfig, "test-model");
    await seedDocument("d1", "Acme supplies Globex");
    await seedDocument("d2", "Acme supplies Hooli");
    await write("d1", documentGraph("d1", "Acme", ["Globex"]), configHash);
    await write("d2", { ...documentGraph("d2", "Acme", ["Hooli"]), source: "heuristic", llmFailed: true }, configHash);

    // The fallback graph is stored and searchable, but never counts as current.
    expect(await nodes()).toContainEqual({ name: "hooli", mentions: 1, documents: 1 });
    expect(await store.graph.documentsWithGraph("w", configHash, ["d1", "d2"])).toEqual(new Set(["d1"]));
    expect(await countGraphJobDocuments(sql, { projectId: "w", mode: "stale", configHash })).toBe(1);

    await write("d2", documentGraph("d2", "Acme", ["Hooli"]), configHash);
    expect(await store.graph.documentsWithGraph("w", configHash, ["d1", "d2"])).toEqual(new Set(["d1", "d2"]));
  });
});

describe("project graph rebuild jobs", () => {
  const config = { costPer1kInputTokens: 0.01, costPer1kOutputTokens: 0.03 } as Config;
  const configHash = graphConfigFingerprint(defaultGraphConfig, "test-model");

  async function queueJob(id: string, mode: "stale" | "full") {
    await sql`
      insert into graph_jobs (id, org_id, project_id, user_id, mode, config, config_hash, model)
      values (${id}, 'o1', 'w', 'u1', ${mode}, ${sql.json(defaultGraphConfig)}, ${configHash}, 'test-model')
    `;
  }

  it("re-extracts stale documents from stored chunks and reports progress", async () => {
    await seedDocument("d1", "Acme Corporation signed with Globex Industries in March 2024.");
    await seedDocument("d2", "Initech Company audited Umbrella Agency in 2023.");
    await write("d1", documentGraph("d1", "Acme", ["Globex"]), configHash);
    expect(await countGraphJobDocuments(sql, { projectId: "w", mode: "stale", configHash })).toBe(1);

    await queueJob("job-1", "stale");
    // PGlite serves one connection, so tests extract one document at a time.
    expect(await runGraphJobs(sql, { workerId: "test", config, concurrency: 1 })).toBe(1);
    const [job] = await sql`
      select status, phase, documents_processed, documents_failed, cursor, lease_owner from graph_jobs where id = 'job-1'
    `;
    expect(job).toEqual({ status: "completed", phase: "done", documents_processed: 1, documents_failed: 0, cursor: "d2", lease_owner: null });
    expect(await countGraphJobDocuments(sql, { projectId: "w", mode: "stale", configHash })).toBe(0);
    expect(await sql`select source from kg_document_state where document_id = 'd2'`).toEqual([{ source: "heuristic" }]);

    // A full rebuild revisits everything; nothing is left to claim afterwards.
    await queueJob("job-2", "full");
    await runGraphJobs(sql, { workerId: "test", config, concurrency: 1 });
    expect(await sql`select documents_processed from graph_jobs where id = 'job-2'`).toEqual([{ documents_processed: 2 }]);
    expect(await runGraphJobs(sql, { workerId: "test", config, concurrency: 1 })).toBe(0);
  });

  it("persists graph tokens at provider cost (billing 0 credits) when a generated response cannot be parsed", async () => {
    await seedDocument("d1", "Example System handles documents.");
    await sql`update projects set pipeline = ${sql.json({ graphRag: true })} where id = 'w'`;
    vi.mocked(generateOpenRouterText).mockResolvedValue({
      text: '{"entities":[{"name":"Example"}', finishReason: "length",
      usage: { inputTokens: 100, outputTokens: 1600, costCents: 0.25 },
    });
    await queueJob("job-usage", "full");
    await runGraphJobs(sql, { workerId: "test", config: { ...config, openRouterApiKey: "mock-only" }, concurrency: 1 });
    const events = await sql`
      select input_tokens, output_tokens, cost_cents, metadata->>'finishReason' as finish_reason,
        (metadata->>'providerCostCents')::numeric as provider_cost
      from usage_attribution where metric = 'graphrag-extract' and metadata->>'graphJobId' = 'job-usage'
    `;
    // The cut-off answer is retried with larger budgets (3,200 then 6,400); every attempt is persisted.
    expect(events).toHaveLength(3);
    expect(Number(events[0]!.input_tokens)).toBe(100);
    expect(Number(events[0]!.output_tokens)).toBe(1600);
    expect(Number(events[0]!.cost_cents)).toBe(0);
    expect(Number(events[0]!.provider_cost)).toBe(0.25);
    expect(events[0]!.finish_reason).toBe("length");
    expect(await sql`select source from kg_document_state where document_id = 'd1'`).toEqual([{ source: "heuristic" }]);
  });

  it("persists graph usage even when storing the resulting graph fails", async () => {
    await seedDocument("d1", "Example System handles documents.");
    await sql`update projects set pipeline = ${sql.json({ graphRag: true })} where id = 'w'`;
    vi.mocked(generateOpenRouterText).mockResolvedValue({
      text: '{"entities":[],"relationships":[]}', finishReason: "stop",
      usage: { inputTokens: 100, outputTokens: 20, costCents: 0.1 },
    });
    vi.mocked(replaceDocumentGraph).mockRejectedValueOnce(new Error("graph persistence unavailable"));
    await queueJob("job-write-failure", "full");
    await runGraphJobs(sql, { workerId: "test", config: { ...config, openRouterApiKey: "mock-only" }, concurrency: 1 });
    const events = await sql`
      select input_tokens, output_tokens from usage_attribution
      where metric = 'graphrag-extract' and metadata->>'graphJobId' = 'job-write-failure'
    `;
    expect(events).toHaveLength(1);
    expect(Number(events[0]!.input_tokens)).toBe(100);
    expect(Number(events[0]!.output_tokens)).toBe(20);
    expect(await sql`select documents_failed from graph_jobs where id = 'job-write-failure'`).toEqual([{ documents_failed: 1 }]);
  });

  it("stops between batches when cancellation is requested", async () => {
    await seedDocument("d1", "Acme Corporation");
    await seedDocument("d2", "Globex Industries");
    await queueJob("job-3", "full");
    await sql`update graph_jobs set cancel_requested_at = now() where id = 'job-3'`;
    await runGraphJobs(sql, { workerId: "test", config, concurrency: 1 });
    expect(await sql`select status, documents_processed from graph_jobs where id = 'job-3'`).toEqual([
      { status: "cancelled", documents_processed: 1 },
    ]);
  });

  it("allows one active rebuild per project", async () => {
    await queueJob("job-4", "stale");
    await expect(queueJob("job-5", "full")).rejects.toThrow(/graph_jobs_one_active_per_project/);
  });
});
