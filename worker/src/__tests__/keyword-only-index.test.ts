import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { connect } from "@lancedb/lancedb";
import { lexicalIndexKey, normalizePipelineFeatures, PII_BLOCKED_DOCUMENT_STATUS, type PipelineFeatureOverrides, VectorNamespaceManager } from "@docslurp/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerCalls = vi.hoisted(() => ({ embed: 0, text: 0 }));

vi.mock("../stages/embedding-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../stages/embedding-runtime.js")>();
  return {
    ...actual,
    embedTextChunks: vi.fn(async () => {
      providerCalls.embed += 1;
      throw new Error("keyword-only indexing must not call an embedding model");
    }),
  };
});
vi.mock("../lib/ai.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ai.js")>();
  return {
    ...actual,
    generateOpenRouterText: vi.fn(async () => {
      providerCalls.text += 1;
      throw new Error("keyword-only indexing must not call a text model");
    }),
  };
});

import { fromEnv } from "../config.js";
import { resolveEmbeddingModel } from "../embeddings/resolver.js";
import type { Document, ProjectRun } from "../models.js";
import { memoryCheckpointStore } from "../pipeline/checkpoint-store-memory.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { EmbedStage } from "../stages/embed.js";
import { IndexStage, type DocumentTextIndexer, type StoredChunkRow } from "../stages/index-vectors.js";
import { deleteLanceDbRecords, writeLanceDbRecords } from "../stages/lancedb-writer.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";

/**
 * Keyword search without embeddings, against a real local LanceDB: the embed stage chunks the text and writes
 * text-only rows through the index stage's own text writer, makes no embedding or model call, and fails closed.
 */

class MemoryStorage {
  readonly bucket = "test-bucket";
  readonly objects = new Map<string, string>();
  uri(key: string) { return `s3://${this.bucket}/${key}`; }
  async getBytes(key: string) {
    const value = this.objects.get(key);
    if (value === undefined) throw new Error(`missing ${key}`);
    return Buffer.from(value, "utf8");
  }
  async getJson<T>(key: string): Promise<T> { return JSON.parse((await this.getBytes(key)).toString("utf8")) as T; }
  async putJson(key: string, value: unknown) { this.objects.set(key, JSON.stringify(value)); }
}

const hosted: PipelineFeatureOverrides = {
  embedding: { profile: "cheapest-hosted", modelUri: "llm://openai/text-embedding-3-small", target: "hosted" } as PipelineFeatureOverrides["embedding"],
};

const SECTIONS = [
  ["Overview", "MVIDIA ships bulk GPU orders every quarter and tracks each shipment in the logistics handbook."],
  ["Leather jackets", "The leather jacket allowance covers one jacket per keynote and needs import paperwork."],
  ["Customs", "Import and export paperwork for GPU pallets is filed with the customs broker within two days."],
].map(([title, body]) => `# ${title}\n\n${`${body} `.repeat(14)}`);
const HANDBOOK = SECTIONS.join("\n\n");

let lanceRoot: string;

beforeEach(async () => {
  lanceRoot = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "keyword-only-"));
  vi.stubEnv("LANCEDB_URI", lanceRoot);
  vi.stubEnv("LANCEDB_WRITE_MODE", "direct");
  providerCalls.embed = 0;
  providerCalls.text = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(lanceRoot, { recursive: true, force: true });
});

type Harness = ReturnType<typeof harness>;

function harness(args: {
  searchIndex?: "none" | "keyword" | "hybrid";
  pipeline?: PipelineFeatureOverrides;
  orgId?: string | null;
  projectId?: string | null;
  runId?: string;
  documents?: Array<{ id: string; text: string; status?: string }>;
}) {
  const storage = new MemoryStorage();
  const runId = args.runId ?? "run-1";
  const documents: Document[] = (args.documents ?? [{ id: "doc-1", text: HANDBOOK }]).map((entry) => {
    const sourceKey = `u1/${runId}/source/${entry.id}.txt`;
    storage.objects.set(sourceKey, entry.text);
    return {
      parseSourceDecision: "unscanned-allowed",
      id: entry.id, userId: "u1", runId, filename: `${entry.id}.txt`, mimeType: "text/plain",
      sourceKey, status: entry.status ?? "processing", extractionMode: "hybrid", pageCount: 1,
      createdAt: new Date(), updatedAt: new Date(),
    } as Document;
  });
  const pipeline = normalizePipelineFeatures({
    contextualChunkPreambles: false, ...hosted,
    ...(args.searchIndex ? { searchIndex: args.searchIndex } : {}),
    ...args.pipeline,
  } as PipelineFeatureOverrides);
  const run = {
    id: runId, userId: "u1",
    orgId: args.orgId === undefined ? "org-a" : args.orgId,
    projectId: args.projectId === undefined ? "project-1" : args.projectId,
    stage: "embed", status: "processing", pipeline, stats: {}, artifacts: {}, spentCents: 0,
  } as unknown as ProjectRun;
  const state = WorkflowState.create(run, documents);
  const store = memoryCheckpointStore();
  state.store = store;
  const config = fromEnv();

  // The index stage's own text writer, loading chunks the way production does (scoped to org, document and run).
  const loadTextChunks = async (scope: { orgId: string; documentId: string; runId: string }): Promise<StoredChunkRow[]> => {
    expect(scope.orgId).toBe(run.orgId);
    return [...store.content.chunks.values()]
      .filter((chunk) => chunk.documentId === scope.documentId && chunk.runId === scope.runId)
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
      .map((chunk) => ({
        id: chunk.id, chunk_index: chunk.chunkIndex, text: chunk.text, heading_path: chunk.headingPath ?? null,
        page_number: chunk.pageNumber ?? null, token_estimate: chunk.tokenEstimate ?? null, metadata: chunk.metadata ?? null,
      }));
  };
  const indexStage = new IndexStage({} as CommandRunner, storage as unknown as ArtifactStore, config, async () => {}, undefined, loadTextChunks);
  const space = resolveEmbeddingModel(config, pipeline);
  const location = (orgId: string, projectId: string) => VectorNamespaceManager.getEmbeddingLocation(lanceRoot, orgId, projectId, space.model, space.dimensions);

  async function run_(indexDocumentText?: DocumentTextIndexer, deleteVectors: (uri: string, table: string, ids: readonly string[]) => Promise<void> = async () => {}) {
    await new EmbedStage({} as CommandRunner, storage as unknown as ArtifactStore, config, deleteVectors, indexDocumentText).run(state, undefined);
  }
  return { state, store, storage, indexStage, space, location, run: run_, runId, documents };
}

async function tableRows(h: Harness, orgId = "org-a", projectId = "project-1") {
  const { uri, table: name } = h.location(orgId, projectId);
  const db = await connect(uri);
  try {
    if (!(await db.tableNames()).includes(name)) return null;
    const table = await db.openTable(name);
    const rows = await table.query().select(["id", "documentId", "text", "vector", "runId"]).toArray() as Array<{ id: string; documentId: string; text: string; vector: unknown; runId: string }>;
    const indices = (await table.listIndices()).map((index) => index.name);
    table.close();
    return { rows, indices };
  } finally {
    db.close();
  }
}

describe("Extract only (searchIndex none)", () => {
  it("makes no chunks, no embeddings and no LanceDB writes", async () => {
    const h = harness({ searchIndex: "none" });
    expect(h.state.run.pipeline).toMatchObject({ embed: false, indexVectors: false, indexKeyword: false });

    await h.run(h.indexStage.indexDocumentText);

    expect(h.store.content.chunks.size).toBe(0);
    expect(h.store.content.lexicalIndexKeys.size).toBe(0);
    expect(h.state.documentStage("doc-1", "embed")).toBeUndefined();
    expect(h.state.usageLedger.snapshot()).toEqual([]);
    expect(providerCalls).toEqual({ embed: 0, text: 0 });
    expect(await readdir(lanceRoot)).toEqual([]);
    expect(await tableRows(h)).toBeNull();
  });
});

describe("Keyword search (embed off, indexKeyword on)", () => {
  it("stores chunks and text-only rows with a full-text index, stamps the key, and calls no model", async () => {
    const h = harness({ searchIndex: "keyword" });
    expect(h.state.run.pipeline).toMatchObject({ embed: false, indexVectors: false, indexKeyword: true });

    await h.run(h.indexStage.indexDocumentText);

    expect(h.state.documentStage("doc-1", "embed")?.status).toBe("completed");
    const chunks = [...h.store.content.chunks.values()];
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => chunk.documentId === "doc-1" && chunk.runId === "run-1")).toBe(true);

    const written = await tableRows(h);
    expect(written).not.toBeNull();
    expect(written!.rows.map((row) => row.id).sort()).toEqual(chunks.map((chunk) => chunk.id).sort());
    // Rows carry the chunk ids a later hybrid run upserts into, and no vector yet.
    expect(written!.rows.every((row) => /^doc-1-\d{3}$/.test(row.id) && row.runId === "run-1")).toBe(true);
    expect(written!.rows.every((row) => row.vector === null || row.vector === undefined)).toBe(true);
    expect(written!.indices).toContain("text_fts_icu_v2");
    expect(written!.rows.map((row) => row.text).join("\n")).toContain("leather jacket allowance");

    const { uri, table } = h.location("org-a", "project-1");
    const db = await connect(uri);
    const hits = await (await db.openTable(table)).query().fullTextSearch("customs broker", { columns: ["text"] }).limit(5).toArray();
    db.close();
    expect(hits.length).toBeGreaterThan(0);

    expect(h.store.content.lexicalIndexKeys.get("doc-1")).toBe(lexicalIndexKey("run-1", h.space.model, h.space.dimensions));
    // No embedding or model call, and nothing billed.
    expect(providerCalls).toEqual({ embed: 0, text: 0 });
    expect(h.state.usageLedger.snapshot().filter((event) => event.metric === "embedding-tokens")).toEqual([]);
    expect(h.state.documentStage("doc-1", "embed")?.stats).toMatchObject({ keywordOnly: true, embeddingCalls: 0 });
    // The embeddings artifact keeps the chunks without vectors, for graph enrichment.
    const artifact = h.storage.objects.get(`u1/run-1/embeddings/doc-1.json`);
    expect(artifact).toBeDefined();
    expect(JSON.parse(artifact!).chunks.every((chunk: { vector: number[] }) => chunk.vector.length === 0)).toBe(true);
  });

  it("is kept inside its organization and project", async () => {
    const a = harness({ searchIndex: "keyword", orgId: "org-a", runId: "run-a" });
    await a.run(a.indexStage.indexDocumentText);
    const b = harness({ searchIndex: "keyword", orgId: "org-b", runId: "run-b", documents: [{ id: "doc-b", text: "Quarterly keynote budget for org b only." }] });
    await b.run(b.indexStage.indexDocumentText);

    const rowsA = await tableRows(a, "org-a", "project-1");
    const rowsB = await tableRows(a, "org-b", "project-1");
    expect(rowsA!.rows.every((row) => row.documentId === "doc-1" && row.runId === "run-a")).toBe(true);
    expect(rowsB!.rows.every((row) => row.documentId === "doc-b" && row.runId === "run-b")).toBe(true);
    expect(rowsA!.rows.map((row) => row.text).join(" ")).not.toContain("org b only");
    expect(rowsB!.rows.map((row) => row.text).join(" ")).not.toContain("leather jacket");
    // Another project of the same organization has no table at all.
    expect(await tableRows(a, "org-a", "project-2")).toBeNull();
  });

  it("fails closed without tenant ids, writes nothing, and never reaches a model", async () => {
    for (const ids of [{ orgId: null }, { projectId: null }, { orgId: "  " }] as const) {
      const h = harness({ searchIndex: "keyword", ...ids });
      await expect(h.run(h.indexStage.indexDocumentText)).rejects.toThrow(/orgId and projectId/);
      expect(h.store.content.chunks.size).toBe(0);
      expect(h.store.content.lexicalIndexKeys.size).toBe(0);
    }
    expect(await readdir(lanceRoot)).toEqual([]);
    expect(providerCalls).toEqual({ embed: 0, text: 0 });
  });

  it("refuses to finish when it has no way to write the rows", async () => {
    const h = harness({ searchIndex: "keyword" });
    await expect(h.run(undefined)).rejects.toThrow(/text writer/);
    expect(h.store.content.lexicalIndexKeys.size).toBe(0);
    expect(h.state.documentStage("doc-1", "embed")).toBeUndefined();
  });

  it("fails the document, with no key stamped, when the LanceDB write fails", async () => {
    const h = harness({ searchIndex: "keyword" });
    const failing: DocumentTextIndexer = async () => { throw new Error("lancedb unavailable"); };

    await h.run(failing);

    const stage = h.state.documentStage("doc-1", "embed");
    expect(stage?.status).toBe("failed");
    expect(stage?.error).toMatch(/lancedb unavailable/);
    expect(h.store.content.lexicalIndexKeys.size).toBe(0);
    expect(await tableRows(h)).toBeNull();
    expect(providerCalls).toEqual({ embed: 0, text: 0 });
  });

  it("does not stamp a document whose rows were replaced by a vector write", async () => {
    const h = harness({ searchIndex: "keyword" });
    await h.run(async () => ({ written: false }));
    expect(h.state.documentStage("doc-1", "embed")?.status).toBe("completed");
    expect(h.store.content.lexicalIndexKeys.size).toBe(0);
  });

  it("leaves PII-blocked documents and withheld pages out of the rows", async () => {
    const withheldPage = "[Page 2 withheld by the project's privacy policy: contains a payment card number]";
    const h = harness({
      searchIndex: "keyword",
      documents: [
        { id: "doc-clean", text: `# Policy\n\n${"Public policy text about MVIDIA shipping. ".repeat(10)}\n\n${withheldPage}` },
        { id: "doc-blocked", text: "Card 4111 1111 1111 1111 belongs to the blocked document.", status: PII_BLOCKED_DOCUMENT_STATUS },
      ],
    });

    await h.run(h.indexStage.indexDocumentText);

    const written = await tableRows(h);
    expect(written).not.toBeNull();
    const text = written!.rows.map((row) => row.text).join("\n");
    expect(new Set(written!.rows.map((row) => row.documentId))).toEqual(new Set(["doc-clean"]));
    expect(text).toContain("Public policy text");
    expect(text).not.toContain("withheld by the project's privacy policy");
    expect(text).not.toContain("4111");
    expect(h.state.documentStage("doc-blocked", "embed")).toBeUndefined();
    expect([...h.store.content.chunks.values()].every((chunk) => chunk.documentId === "doc-clean")).toBe(true);
    expect([...h.store.content.lexicalIndexKeys.keys()]).toEqual(["doc-clean"]);
  });

  it("a hybrid-to-keyword downgrade leaves no vector of the earlier run behind", async () => {
    const h = harness({ searchIndex: "keyword" });
    const { uri, table } = h.location("org-a", "project-1");
    // What a hybrid run left: rows with vectors for the same chunk ids (and one more), with older text.
    const vector = Array.from({ length: h.space.dimensions }, (_, index) => Math.sin(index + 1));
    await writeLanceDbRecords(uri, table, Array.from({ length: 6 }, (_, index) => ({
      id: `doc-1-${String(index).padStart(3, "0")}`, documentId: "doc-1", chunkIndex: index,
      text: `Unredacted card 4111 1111 1111 1111 in chunk ${index}`, vector,
      metadata: { documentId: "doc-1", sourceKey: "k", filename: "doc-1.txt" },
    })));
    // Another document's vectors in the same table stay.
    await writeLanceDbRecords(uri, table, [{
      id: "doc-2-000", documentId: "doc-2", chunkIndex: 0, text: "Other document", vector,
      metadata: { documentId: "doc-2", sourceKey: "k2", filename: "doc-2.txt" },
    }]);

    await h.run(h.indexStage.indexDocumentText, deleteLanceDbRecords);

    expect(h.state.documentStage("doc-1", "embed")?.status).toBe("completed");
    const written = await tableRows(h);
    const own = written!.rows.filter((row) => row.documentId === "doc-1");
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter((row) => row.vector !== null && row.vector !== undefined)).toEqual([]);
    expect(own.map((row) => row.text).join(" ")).not.toContain("4111");
    expect(written!.rows.filter((row) => row.documentId === "doc-2").map((row) => row.vector === null)).toEqual([false]);
  });

  it("indexes many small files, each through the writer with only its own chunks", async () => {
    // Many small documents: each document's rows go through the writer once, with only its own chunks.
    const documents = Array.from({ length: 12 }, (_, index) => ({ id: `small-${index}`, text: `Small file ${index} about customs paperwork and GPU pallets. `.repeat(3) }));
    const h = harness({ searchIndex: "keyword", documents });
    const sizes: number[] = [];
    await h.run(async (args) => {
      sizes.push(args.recordCount);
      return await h.indexStage.indexDocumentText(args);
    });
    expect(sizes).toHaveLength(12);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(3);
    const written = await tableRows(h);
    expect(new Set(written!.rows.map((row) => row.documentId)).size).toBe(12);
    expect(providerCalls).toEqual({ embed: 0, text: 0 });
  });
});
