import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

import { normalizePipelineFeatures } from "@docslurp/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryCheckpointStore } from "../pipeline/checkpoint-store-memory.js";

const calls = vi.hoisted(() => ({ embed: 0, inFlight: 0, peak: 0, preamble: 0, progress: 0, pages: [] as number[][] }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  embedMany: vi.fn(async (args: { values: string[] }) => {
    calls.embed++;
    calls.inFlight++;
    calls.peak = Math.max(calls.peak, calls.inFlight);
    // Input-dependent latency: windows finish out of order.
    const digest = createHash("sha256").update(args.values.join("|")).digest();
    await sleep(5 + (digest[0]! % 25));
    calls.inFlight--;
    return {
      // Full requested size: hosted OpenAI vectors shorter than the profile are rejected.
      embeddings: args.values.map((value) => {
        const digest = createHash("sha256").update(value).digest();
        return Array.from({ length: 1536 }, (_, index) => (digest[index % 8]! + 1) / 256);
      }),
      usage: { tokens: args.values.length * 7 },
    };
  }),
}));
vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: () => ({ embedding: (model: string) => ({ model }) }),
  openai: { embedding: (model: string) => ({ model }) },
}));
vi.mock("../lib/ai.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ai.js")>()),
  generateOpenRouterText: vi.fn(async () => {
    calls.preamble++;
    await sleep(20);
    return { text: "A test manual about procedures.", usage: { inputTokens: 100, outputTokens: 10, costCents: 0.01, metadata: {} } };
  }),
}));

import { fromEnv } from "../config.js";
import { buildCanonicalDocumentFromMarkdown } from "../lib/canonical-document.js";
import type { Document, ProjectRun } from "../models.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { EmbedStage, embeddingPageCompletions } from "../stages/embed.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { GUEST_NODE_FLAGS } from "../sandbox/guest-node-flags.js";

class MemoryStorage {
  readonly bucket = "t";
  readonly objects = new Map<string, string>();
  uri(key: string) { return `s3://t/${key}`; }
  async getBytes(key: string) { return Buffer.from(this.objects.get(key) ?? "", "utf8"); }
  async getJson<T>(key: string): Promise<T> { return JSON.parse(this.objects.get(key)!) as T; }
  async putJson(key: string, value: unknown) { this.objects.set(key, JSON.stringify(value)); }
}

function store() {
  const checkpoints = memoryCheckpointStore({
    updateProgress: async () => { calls.progress++; await sleep(1); },
    setPagesStageComplete: async (_run: string, _doc: string, _stage: string, pages: number[]) => { calls.pages.push([...pages]); },
  });
  // No embedding reuse: every document embeds (and pays for) its own chunks.
  checkpoints.content.findEmbeddingReuseRefs = async () => [];
  return checkpoints;
}

const PAGES = 24;
const markdown = Array.from({ length: PAGES }, (_, page) =>
  `# Chapter ${page + 1}\n\n${[1, 2, 3].map((section) =>
    `## Part ${page + 1}.${section}\n\n${`Page ${page + 1} part ${section} lists step ${section} of the procedure. `.repeat(20)}`).join("\n\n")}`,
).join("\n\f");

async function embedOnce(env: Record<string, string>, documents = ["doc"], pipelineOverrides: Record<string, unknown> = {}, allowFailure = false, text = markdown, runner: Partial<CommandRunner> = {}) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  Object.assign(calls, { embed: 0, inFlight: 0, peak: 0, preamble: 0, progress: 0, pages: [] });
  const storage = new MemoryStorage();
  const docs: Document[] = [];
  const artifacts: Record<string, string> = {};
  for (const id of documents) {
    const key = `u1/run/canonical/${id}.json`;
    const canonical = buildCanonicalDocumentFromMarkdown({ documentId: id, text, pageCount: PAGES, extractor: "test" });
    for (const block of canonical.blocks) block.metadata = { ...block.metadata,
      parserArtifactUri: `s3://t/u1/run/parser/${id}.json`, sourceArtifactUri: `s3://t/u1/run/source/${id}.pdf` };
    await storage.putJson(key, canonical);
    artifacts[`${id}:canonical-document`] = storage.uri(key);
    docs.push({ id, userId: "u1", runId: "run", filename: "manual.pdf", mimeType: "application/pdf", sourceKey: "unused", parseSourceDecision: "original", sourceSha256: createHash("sha256").update(text).digest("hex"),
      status: "processing", extractionMode: "hybrid", pageCount: PAGES, createdAt: new Date(), updatedAt: new Date() });
  }
  const run = {
    id: "run", userId: "u1", orgId: "o1", projectId: "w1", stage: "embed", status: "processing",
    pipeline: { ...normalizePipelineFeatures({ embedding: { profile: "cheapest-hosted", modelUri: "llm://openai/text-embedding-3-small", target: "hosted" } as never }), ...pipelineOverrides },
    stats: {}, artifacts, spentCents: 0,
  } as unknown as ProjectRun;
  const state = WorkflowState.create(run, docs);
  state.docConcurrency = 1;
  const materialized = new Map<string, { id: string; documentId: string; metadata: Record<string, unknown> }>();
  const checkpoints = store();
  checkpoints.content.insertChunks = async (_scope, chunks) => {
    for (const chunk of chunks) materialized.set(chunk.id, structuredClone(chunk));
  };
  state.store = checkpoints;
  let error: unknown;
  await new EmbedStage(runner as CommandRunner, storage as unknown as ArtifactStore, { ...fromEnv(), openRouterApiKey: "k", openAiApiKey: "k" })
    .run(state).catch((caught: unknown) => { error = caught; });
  if (error && !allowFailure) throw error;
  const artifactUri = state.artifactLedger.readDocument(documents[0]!, "embeddings");
  const artifact = artifactUri
    ? await storage.getJson<{ chunks: Array<{ id: string; text: string; vector: number[]; metadata: Record<string, unknown> }> }>(
      artifactUri.replace("s3://t/", ""))
    : { chunks: [] };
  return { state, artifact, materialized, objects: storage.objects, error, calls: { ...calls, pages: calls.pages.map((pages) => [...pages]) } };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe("EmbedStage concurrency", () => {
  it("gives in-run duplicates their own chunk ids and indexable artifact without changing the original", async () => {
    const result = await embedOnce({}, ["first", "second"], { contextualChunkPreambles: false });
    const rows = [...result.materialized.values()];
    const first = rows.filter(chunk => chunk.documentId === "first");
    const second = rows.filter(chunk => chunk.documentId === "second");
    expect(first.length).toBeGreaterThan(0);
    expect(second).toHaveLength(first.length);
    expect(first.every(chunk => chunk.id.startsWith("first-") && chunk.metadata.documentId === "first")).toBe(true);
    expect(second.every(chunk => chunk.id.startsWith("second-") && chunk.metadata.documentId === "second")).toBe(true);
    const copied = JSON.parse(result.objects.get("u1/run/embeddings/second.json")!);
    expect(copied.documentId).toBe("second");
    const secondCanonical = JSON.parse(result.objects.get("u1/run/canonical/second.json")!);
    const secondBlockIds = new Set(secondCanonical.blocks.map((block: { id: string }) => block.id));
    for (const chunk of copied.chunks) {
      expect(chunk.blockIds.every((id: string) => secondBlockIds.has(id))).toBe(true);
      expect(chunk.metadata.canonicalDocumentUri).toBe("s3://t/u1/run/canonical/second.json");
      expect(chunk.metadata.sourceTrace.parserArtifactUri).toBe("s3://t/u1/run/parser/second.json");
      expect(chunk.metadata.sourceTrace.sourceArtifactUri).toBe("s3://t/u1/run/source/second.pdf");
    }
    expect(copied.chunks.map((chunk: { id: string }) => chunk.id)).toEqual(second.map(chunk => chunk.id));
    const original = JSON.parse(result.objects.get("u1/run/embeddings/first.json")!);
    expect(original.documentId).toBe("first");
    expect(original.chunks.every((chunk: { id: string }) => chunk.id.startsWith("first-"))).toBe(true);
    expect(result.state.artifactLedger.readDocument("second", "embeddings")).toBe("s3://t/u1/run/embeddings/second.json");
    expect(result.state.documentStage("second", "embed")?.stats).toMatchObject({ deduplicated: true });
  });

  it("produces the same chunks, ids and vectors at any concurrency, completing pages in order", async () => {
    const serial = await embedOnce({ EMBED_BATCH_CONCURRENCY: "1", EMBED_PROGRESS_INTERVAL_MS: "0", DOCSLURP_EMBED_MAX_WINDOW_CHUNKS: "5" });
    const parallel = await embedOnce({ EMBED_BATCH_CONCURRENCY: "4", EMBED_PROGRESS_INTERVAL_MS: "10000", DOCSLURP_EMBED_MAX_WINDOW_CHUNKS: "5" });

    expect(serial.calls.peak).toBe(1);
    expect(parallel.calls.peak).toBeGreaterThan(1);
    expect(parallel.calls.peak).toBeLessThanOrEqual(4);
    expect(parallel.calls.embed).toBe(serial.calls.embed);
    expect(parallel.artifact.chunks.map((chunk) => [chunk.id, chunk.text, chunk.vector]))
      .toEqual(serial.artifact.chunks.map((chunk) => [chunk.id, chunk.text, chunk.vector]));
    expect(parallel.artifact.chunks.map((chunk) => chunk.metadata.embeddingInputKey))
      .toEqual(serial.artifact.chunks.map((chunk) => chunk.metadata.embeddingInputKey));
    // Pages are marked complete in ascending order, each exactly once.
    const completed = parallel.calls.pages.flat();
    expect(completed).toEqual(Array.from({ length: PAGES }, (_, index) => index + 1));
    expect(serial.calls.pages.flat()).toEqual(completed);

    // No preamble model call (structural preambles); every batch's usage is in the ledger.
    for (const result of [serial, parallel]) {
      const events = result.state.usageLedger.snapshot();
      expect(result.calls.preamble).toBe(0);
      expect(events.filter((event) => event.metric === "contextual-chunk-preamble")).toHaveLength(0);
      expect(events.filter((event) => event.metric === "embedding-tokens")).toHaveLength(result.calls.embed);
    }
    // Progress checkpoints: one per batch when unthrottled, coalesced (plus a final write) when throttled.
    // (Both also carry the stage's own checkpoints and the embed loop's final flush.)
    const stageCheckpoints = serial.calls.progress - serial.calls.embed - 1;
    expect(stageCheckpoints).toBeGreaterThanOrEqual(0);
    expect(parallel.calls.progress - stageCheckpoints).toBeLessThanOrEqual(2);
  });

  it("does not stop at the run cost cap: embedding is provider cost, not a customer charge", async () => {
    const result = await embedOnce(
      { EMBED_BATCH_CONCURRENCY: "4", EMBED_PROGRESS_INTERVAL_MS: "0", DOCSLURP_EMBED_MAX_WINDOW_CHUNKS: "5" },
      ["doc"],
      { contextualChunkPreambles: false, maxCostCents: 1e-9 },
      true,
    );
    expect(result.error).toBeUndefined();
    const embedEvents = result.state.usageLedger.snapshot().filter((event) => event.metric === "embedding-tokens");
    expect(result.calls.embed).toBeGreaterThanOrEqual(1);
    expect(embedEvents).toHaveLength(result.calls.embed);
    expect(embedEvents.every((event) => event.costCents === 0 && event.metadata?.billable === false)).toBe(true);
  });
});

describe("EmbedStage chunk preamble modes", () => {
  it("structural embeds Document, Section and Pages with no Context line and no model call", async () => {
    const result = await embedOnce({}, ["doc"], { chunkPreamble: "structural" });
    expect(result.calls.preamble).toBe(0);
    expect(result.artifact.chunks.length).toBeGreaterThan(0);
    for (const chunk of result.artifact.chunks) {
      expect(chunk.text).toMatch(/^Document: manual\.pdf\n/);
      expect(chunk.text).not.toContain("Context:");
    }
    expect(result.artifact.chunks.some((chunk) => /\nSection: .+\n/.test(chunk.text) && /\nPages: \d/.test(chunk.text))).toBe(true);
  });

  it("embeds structural preambles for a config stored before modes existed, or one asking for the retired contextual mode", async () => {
    for (const pipeline of [{ contextualChunkPreambles: true }, { chunkPreamble: "contextual" }, {}] as const) {
      const on = await embedOnce({}, ["doc"], pipeline);
      expect(on.calls.preamble).toBe(0);
      expect(on.artifact.chunks.every((chunk) => chunk.text.startsWith("Document: manual.pdf\n") && !chunk.text.includes("Context:"))).toBe(true);
    }
    const off = await embedOnce({}, ["doc"], { contextualChunkPreambles: false });
    expect(off.calls.preamble).toBe(0);
    expect(off.artifact.chunks.some((chunk) => chunk.text.startsWith("Document:"))).toBe(false);
  });
});

describe("embedding page completion", () => {
  it("waits for every chunk of a page, including overlap across windows", () => {
    expect(embeddingPageCompletions([
      { pageNumber: 1, pageNumbers: [1, 2] },
      { pageNumber: 2 },
      { pageNumbers: [2, 3] },
      { pageNumber: 4 },
    ], [{ chunkIndexes: [0, 1] }, { chunkIndexes: [2, 3] }])).toEqual([[1], [2, 3, 4]]);
  });

  it("does not invent physical pages for unanchored or invalid chunks", () => {
    expect(embeddingPageCompletions([
      { pageNumber: null }, { pageNumbers: [0, -1, 1.5, 8, 8] },
    ], [{ chunkIndexes: [0] }, { chunkIndexes: [1] }])).toEqual([[], [8]]);
  });
});
