import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePipelineFeatures, summaryScanAvailable, summaryTreeSwitchWarnings } from "@docslurp/shared";

import { fromEnv } from "../config.js";
import { buildPageOffsetsJsonl, pageOffsetsKey } from "../lib/page-offsets.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { DocumentSummaryStage } from "./document-summary.js";
import { buildScanPrompt, DOC_TYPES, parseScanReply } from "./summary-scan.js";

const { generate, record, extract } = vi.hoisted(() => ({ generate: vi.fn(), record: vi.fn(), extract: vi.fn() }));
vi.mock("../lib/ai.js", () => ({ generateOpenRouterText: generate }));
vi.mock("../pipeline/checkpoints.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../pipeline/checkpoints.js")>(),
  runDocumentStage: async (_s: unknown, _d: unknown, _n: string, _slot: string, _m: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("../stages/summary-source.js", () => ({ readSummarySource: extract }));
vi.mock("../stages/embedding-runtime.js", () => ({
  embedTextChunks: async () => ({ vectors: [[0.1, 0.2]], totalTokens: 5 }),
  estimateTokens: () => 5,
  embeddingCallCostCents: () => 0,
}));
vi.mock("../embeddings/resolver.js", () => ({
  resolveEmbeddingModel: () => ({ model: "local-embedding", provider: "local", runtime: "local", dimensions: 2 }),
}));

const BUCKET = "bkt";
const MD_KEY = "run/doc/markdown/d.md";
const EV_KEY = "run/doc/summary-evidence/d.json";
const MD_URI = `s3://${BUCKET}/${MD_KEY}`;
const EV_URI = `s3://${BUCKET}/${EV_KEY}`;

function fakeStore(objects: Map<string, Buffer>, overrides: Partial<{ failRange: (key: string, start: number) => boolean; sizeOf: (key: string) => number | null }> = {}) {
  const putJson = vi.fn();
  const store = {
    bucket: BUCKET,
    putJson,
    uri: (key: string) => `s3://${BUCKET}/${key}`,
    objectSize: async (key: string) => overrides.sizeOf ? overrides.sizeOf(key) : objects.get(key)?.length ?? null,
    getByteRange: async (key: string, start: number, end: number) => {
      if (overrides.failRange?.(key, start)) throw new Error("boom");
      const bytes = objects.get(key);
      if (!bytes) throw new Error("missing");
      return bytes.subarray(start, end + 1);
    },
  };
  return { store: store as unknown as ArtifactStore, putJson };
}

function pagesText(count: number, text = (n: number) => `Content of page ${n}.`): string[] {
  return Array.from({ length: count }, (_, i) => text(i + 1));
}

function seed(pages: string[], opts: { sourceUri?: string; documentId?: string } = {}) {
  const markdown = Buffer.from(pages.join("\f"));
  const index = buildPageOffsetsJsonl({ markdown, pageCount: pages.length, documentId: opts.documentId ?? "doc", sourceUri: opts.sourceUri ?? MD_URI })!;
  return new Map<string, Buffer>([[MD_KEY, markdown], [pageOffsetsKey(EV_KEY), Buffer.from(index)]]);
}


describe("flag", () => {
  it("is on only for on, 1, true, yes; unset and unknown are off", () => {
    expect(summaryScanAvailable({})).toBe(false);
    for (const value of ["on", "1", "TRUE", " yes "]) expect(summaryScanAvailable({ DOCSLURP_SUMMARY_SCAN: value }), value).toBe(true);
    for (const value of ["off", "0", "", "maybe", "enabled"]) expect(summaryScanAvailable({ DOCSLURP_SUMMARY_SCAN: value }), value).toBe(false);
    expect(summaryTreeSwitchWarnings({ DOCSLURP_SUMMARY_SCAN: "maybe" })[0]).toContain("DOCSLURP_SUMMARY_SCAN");
  });
});


describe("reply parsing", () => {
  it("accepts a well-formed reply and ignores the proposals it carries", () => {
    const parsed = parseScanReply(JSON.stringify({ docType: "invoice", topics: ["a", "b"], summary: " An invoice. ", next: [{ do: "stop", reason: "answered" }] }));
    expect(parsed.state).toEqual({ docType: "invoice", topics: ["a", "b"], summary: "An invoice." });
    expect(parsed).not.toHaveProperty("next");
    expect(parseScanReply("```json\n" + JSON.stringify({ docType: "other", topics: [], summary: "x" }) + "\n```").state.docType).toBe("other");
  });
  it("throws on bad JSON, an out-of-enum type, a missing summary and a non-object", () => {
    expect(() => parseScanReply("Sure! here is the summary")).toThrow();
    expect(() => parseScanReply(JSON.stringify({ docType: "x", topics: [], summary: "s" }))).toThrow(/docType/);
    expect(() => parseScanReply(JSON.stringify({ docType: "book", topics: "a", summary: "s" }))).toThrow();
    expect(() => parseScanReply(JSON.stringify({ docType: "book", topics: [], summary: "  " }))).toThrow();
    expect(() => parseScanReply("[]")).toThrow();
    expect(DOC_TYPES).toContain("other");
  });
  it("clips topics to six of at most 40 characters, strips control characters and drops duplicates", () => {
    const { state } = parseScanReply(JSON.stringify({
      docType: "manual",
      topics: ["t1\u001b[31m", "T1", "t1[31M", "x".repeat(100), "a‮b", 7, "t5", "t6", "t7", "t8"],
      summary: "Sum\u0000mary\u009b.",
    }));
    expect(state.topics).toEqual(["t1[31m", "T1", "x".repeat(40), "ab", "t5", "t6"]);
    expect(state.summary).toBe("Summary.");
  });
});

describe("prompt assembly", () => {
  it("keeps the evidence text and the file name inside the untrusted block only", () => {
    const built = buildScanPrompt({ fileName: "EVIL-NAME\u0000.pdf", evidenceText: "[Page 12]\nSLICE-TEXT", pagesRead: 10, pagesTotal: 300 });
    const open = built.prompt.indexOf(`<${built.untrustedTag}>`);
    const close = built.prompt.lastIndexOf(`</${built.untrustedTag}>`);
    expect(open).toBeGreaterThan(0);
    for (const needle of ["SLICE-TEXT", "[Page 12]", "EVIL-NAME"]) {
      const at = built.prompt.indexOf(needle);
      expect(at, needle).toBeGreaterThan(open);
      expect(at, needle).toBeLessThan(close);
      expect(built.system).not.toContain(needle);
    }
    const trusted = built.prompt.slice(0, open);
    expect(trusted).toContain("Pages read so far: 10 of 300");
    expect(trusted).not.toContain("SLICE-TEXT");
    expect(built.prompt).not.toContain("\u0000");
  });

  it("is the evaluated first-round prompt, word for word", () => {
    const built = buildScanPrompt({ fileName: "a.pdf", evidenceText: "x", pagesRead: 1, pagesTotal: 2 });
    const text = built.system + built.prompt;
    expect(text).toContain("You are reading it in rounds: the first round shows pages sampled from across the document");
    expect(text).toContain("Result so far: none yet (this is the first round)");
    expect(text).toContain('"next": optional list of what to read next');
    expect(text).toContain('"do":"stop"');
  });
});

// --- The stage, end to end with a fake model ----------------------------------------------------------------------

const EVIDENCE_PAGES = [1, 2, 3, 50, 100, 150, 200, 250, 299, 300];
const reply = (docType: string, topics: string[], next?: unknown) => JSON.stringify({ docType, topics, summary: `Summary of a ${docType}.`, ...(next ? { next } : {}) });

function setup(opts: { pages?: string[]; redacted?: boolean; objects?: Map<string, Buffer> } = {}) {
  const pages = opts.pages ?? pagesText(300);
  const objects = opts.objects ?? seed(pages);
  const { store, putJson } = fakeStore(objects);
  extract.mockResolvedValue({
    text: "Evidence selected.\n" + EVIDENCE_PAGES.map((p) => `[Page ${p}/${pages.length}]\nEVIDENCE ${p}`).join("\n"),
    sourceBytes: 5000, readBytes: 5000, sampled: true,
    coverage: { totalPages: pages.length, pageReferences: "verified", pages: EVIDENCE_PAGES.map((pageNumber) => ({ pageNumber, clipped: false })) },
  });
  const ledger = new Map([["doc:markdown", MD_URI], ["doc:summary-evidence", EV_URI]]);
  const state = {
    run: { id: "run", pipeline: normalizePipelineFeatures({ summarize: true }) },
    documents: [{ id: "doc", userId: "user", filename: "report.pdf", pageCount: pages.length }],
    docConcurrency: 1,
    artifactLedger: { readDocument: (id: string, slot: string) => ledger.get(`${id}:${slot}`), read: () => undefined, record: () => undefined },
    documentStage: opts.redacted ? () => ({ stats: { redacted: true } }) : undefined,
    usageLedger: { enqueue: () => null, record }, pendingPerformance: [],
  } as unknown as WorkflowState;
  const run = () => new DocumentSummaryStage({} as CommandRunner, store, { ...fromEnv(), openRouterApiKey: "test" }).run(state);
  return { run, putJson };
}

function modelReplies(replies: Array<string | Error>) {
  let i = 0;
  generate.mockImplementation(async () => {
    const next = replies[Math.min(i++, replies.length - 1)]!;
    if (next instanceof Error) throw next;
    return { text: next, finishReason: "stop", usage: { inputTokens: 100, outputTokens: 50, costCents: 0.01 } };
  });
}

const artifact = (putJson: ReturnType<typeof vi.fn>) => putJson.mock.calls.find((c) => String(c[0]).includes("/summaries/doc.json"))?.[1] as Record<string, any>;

describe("DocumentSummaryStage with DOCSLURP_SUMMARY_SCAN", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("DOCSLURP_SUMMARY_SCAN", "on");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("makes one call for a large document: labels and summary, no page reads, proposals ignored", async () => {
    // A leftover setting from the removed multi-round design changes nothing.
    vi.stubEnv("DOCSLURP_SUMMARY_SCAN_MAX_CALLS", "6");
    modelReplies([reply("contract", ["a", "b"], [{ do: "read", unit: "page", at: 77 }]), "must not be called"]);
    const { run, putJson } = setup();
    await run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0].prompt).toContain("EVIDENCE 299");
    const stored = artifact(putJson);
    expect(stored.labels).toEqual({ docType: "contract", topics: ["a", "b"] });
    expect(stored.scan).toMatchObject({ steps: 1, stoppedBy: "steps", pagesTotal: 300 });
    expect(stored.scan.pagesRead).toBeLessThan(300);
    expect(stored.summary).toContain("Summary of a contract.");
    expect(stored.sourceSelection.coverage.pages.map((p: { pageNumber: number }) => p.pageNumber)).toEqual(EVIDENCE_PAGES);
    const rows = record.mock.calls.map(([e]) => e).filter((e) => e.metric === "summary-generation");
    expect(rows.filter((e) => e.amount === 1)).toHaveLength(1);
    expect(rows.filter((e) => e.amount === 0)).toHaveLength(1);
  });

  it("records the document's one usage unit once when the scan's first step fails and the single call answers", async () => {
    modelReplies(["not json", "A plain one-paragraph summary."]);
    const { run } = setup();
    await run();
    const rows = record.mock.calls.map(([e]) => e).filter((e) => e.metric === "summary-generation");
    expect(rows.reduce((sum, e) => sum + e.amount, 0)).toBe(1);
    expect(rows.reduce((sum, e) => sum + e.inputTokens, 0)).toBe(200);
    expect(rows.find((e) => e.amount === 1)).toMatchObject({ inputTokens: 100, outputTokens: 50 });
  });

  it("retries a cut-off reply once at double the output tokens, with the same reasoning", async () => {
    let call = 0;
    generate.mockImplementation(async () => {
      call++;
      return call === 1
        ? { text: "{\"docType\":", finishReason: "length", usage: { inputTokens: 10, outputTokens: 640, costCents: 0.01 } }
        : { text: reply("manual", ["m"]), finishReason: "stop", usage: { inputTokens: 10, outputTokens: 20, costCents: 0.01 } };
    });
    const { run, putJson } = setup();
    await run();
    const [first, second] = [generate.mock.calls[0]![0], generate.mock.calls[1]![0]];
    expect(second.maxOutputTokens).toBe(first.maxOutputTokens * 2);
    expect(second.textGeneration.reasoningEfforts["document-summary"]).toBe(first.textGeneration.reasoningEfforts["document-summary"]);
    expect(record.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(artifact(putJson).labels.docType).toBe("manual");
  });

  it("falls back to today's single call when round 1 does not parse", async () => {
    modelReplies(["not json", "A plain one-paragraph summary."]);
    const { run, putJson } = setup();
    await run();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]![0].system).toContain("Generate a one-paragraph summary");
    expect(artifact(putJson).labels).toBeUndefined();
    expect(artifact(putJson).scan).toBeUndefined();
    expect(artifact(putJson).summary).toContain("A plain one-paragraph summary.");
  });

  it("needs no page index and labels a redacted document from its evidence; a small document gets one call", async () => {
    // No page index and no Markdown object: the labelled call reads only the evidence text.
    modelReplies([reply("contract", ["a"])]);
    const bare = setup({ objects: new Map() });
    await bare.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(artifact(bare.putJson).labels).toEqual({ docType: "contract", topics: ["a"] });

    // The evidence of a redacted document is rebuilt from the redacted text, so it is labelled like any other.
    vi.clearAllMocks();
    modelReplies([reply("contract", ["a"])]);
    const redacted = setup({ redacted: true });
    await redacted.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(artifact(redacted.putJson).labels).toEqual({ docType: "contract", topics: ["a"] });

    const wholeDocument = { text: "short", sourceBytes: 5, readBytes: 5, sampled: false, coverage: { totalPages: 3, pageReferences: "verified", pages: [{ pageNumber: 1, clipped: false }, { pageNumber: 2, clipped: false }, { pageNumber: 3, clipped: false }] } };
    vi.clearAllMocks();
    modelReplies([reply("form", ["tax"])]);
    const small = setup();
    extract.mockResolvedValue(wholeDocument);
    await small.run();
    // One call, no page reads, and the document's one usage unit.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0].prompt).toContain("short");
    expect(artifact(small.putJson).labels).toEqual({ docType: "form", topics: ["tax"] });
    expect(artifact(small.putJson).scan).toMatchObject({ steps: 1, stoppedBy: "exhausted", pagesRead: 3, pagesTotal: 3 });
    expect(artifact(small.putJson).summary).toContain("Summary of a form.");
    expect(record.mock.calls.map(([e]) => e).filter((e) => e.metric === "summary-generation").reduce((sum, e) => sum + e.amount, 0)).toBe(1);

    // A reply that cannot be used falls back to today's single call.
    vi.clearAllMocks();
    modelReplies(["not json", "A plain summary."]);
    const fallback = setup();
    extract.mockResolvedValue(wholeDocument);
    await fallback.run();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(artifact(fallback.putJson).labels).toBeUndefined();
    expect(artifact(fallback.putJson).summary).toContain("A plain summary.");
  });

  it("with the flag off makes one call with today's prompt and writes no new fields", async () => {
    vi.stubEnv("DOCSLURP_SUMMARY_SCAN", "");
    modelReplies(["A plain summary."]);
    const { run, putJson } = setup();
    await run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0].maxOutputTokens).toBe(256);
    expect(generate.mock.calls[0]![0].system).toContain("Generate a one-paragraph summary");
    const stored = artifact(putJson);
    expect(stored).not.toHaveProperty("labels");
    expect(stored).not.toHaveProperty("scan");
  });

  it("never logs page text, labels, summaries or file names", async () => {
    modelReplies([reply("contract", ["SECRET-TOPIC"])]);
    const { run } = setup();
    await run();
    const logged = JSON.stringify([...(console.info as any).mock.calls, ...(console.warn as any).mock.calls]);
    for (const needle of ["SECRET-TOPIC", "Summary of a", "report.pdf", "Content of page"]) expect(logged).not.toContain(needle);
  });
});
