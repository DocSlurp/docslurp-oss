import { describe, expect, it } from "vitest";

import { normalizePipelineFeatures, PII_BLOCKED_DOCUMENT_STATUS, type CanonicalDocument, type PiiMatch } from "@docslurp/shared";

import { fromEnv } from "../config.js";
import { buildCanonicalChunksFromDocument } from "../lib/canonical-document.js";
import type { Document, ProjectRun } from "../models.js";
import { indexableDocuments, isPiiBlockedDocument } from "../pipeline/pii-gate.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { EmbedStage } from "../stages/embed.js";
import { extractTextForEmbedding } from "../stages/embedding-runtime.js";
import { buildSummaryEvidence } from "../stages/summary-evidence.js";
import { readSummarySource } from "../stages/summary-source.js";
import { coerceMarkdownExtractionForVmFloor } from "../pipeline/stage-execution.js";
import { PiiDetectStage, PiiScanIncompleteError, resolvePolicy, type PiiDetectionArtifact, type PiiDetectionSink, type PiiDocumentOutcome } from "../stages/pii-detect.js";
import type { CommandRunner } from "../tools/runner.js";
import { SCAN_ROOT_KEY, ScanRootWriteRefused, type ArtifactStore } from "../tools/storage.js";
import { refreshSummaryEvidence } from "../stages/summary-evidence-refresh.js";

const BUCKET = "test-bucket";
const SSN = "123-45-6789";
const EMAIL = "jane.doe@private.test";

class MemoryStore {
  readonly bucket = BUCKET;
  readonly objects = new Map<string, string>();
  reads = 0;
  uri(key: string) { return `s3://${BUCKET}/${key}`; }
  async getBytes(key: string) {
    this.reads += 1;
    const value = this.objects.get(key);
    if (value === undefined) throw new Error(`missing ${key}`);
    return Buffer.from(value, "utf8");
  }
  async getJson<T>(key: string): Promise<T> { return JSON.parse((await this.getBytes(key)).toString("utf8")) as T; }
  // As the real store (tools/storage.ts): a scan attempt's folder takes writes only through that attempt's own view.
  scanRoot: string | null = null;
  forScanRoot(root: string): MemoryStore {
    const view = Object.create(this) as MemoryStore;
    view.scanRoot = `${root.replace(/\/+$/, "")}/`;
    return view;
  }
  private assertWritable(key: string) {
    if (SCAN_ROOT_KEY.test(key) && !(this.scanRoot !== null && key.startsWith(this.scanRoot))) throw new ScanRootWriteRefused(key);
  }
  async putJson(key: string, value: unknown) { this.assertWritable(key); this.objects.set(key, JSON.stringify(value)); }
  async streamText(key: string, text: string) { this.assertWritable(key); this.objects.set(key, text); }
  async putBytes(key: string, bytes: Uint8Array) { this.assertWritable(key); this.objects.set(key, Buffer.from(bytes).toString("utf8")); }
  async deleteKeys(keys: string[]) { for (const key of keys) this.objects.delete(key); }
  async objectSize(key: string) { const value = this.objects.get(key); return value === undefined ? null : Buffer.byteLength(value); }
  async getByteRange(key: string, start: number, end: number) { return (await this.getBytes(key)).subarray(start, end + 1); }
  json<T>(key: string): T { return JSON.parse(this.objects.get(key) ?? "null") as T; }
}

class RecordingSink implements PiiDetectionSink {
  detections: Array<{ documentId: string; matches: PiiMatch[]; redacted: boolean }> = [];
  outcomes: Array<{ documentId: string; outcome: PiiDocumentOutcome }> = [];
  async recordDetections(documentId: string, _runId: string, matches: PiiMatch[], redacted: boolean) {
    this.detections.push({ documentId, matches, redacted });
  }
  async setDocumentOutcome(documentId: string, outcome: PiiDocumentOutcome) {
    this.outcomes.push({ documentId, outcome });
  }
  async close() {}
}

function canonicalFor(documentId: string): CanonicalDocument {
  return {
    documentId,
    generator: "test",
    source: { format: "markdown", artifactUri: null, extractor: "test", parser: null, parserArtifactUri: null },
    stats: { blockCount: 3, headingCount: 1, paragraphCount: 1, codeBlockCount: 0, tableCount: 1, pageCount: 2 },
    blocks: [
      { id: "b1", type: "heading", order: 0, text: "Employee record", headingPath: [], pageNumber: 1, lineStart: null, lineEnd: null, bbox: null, metadata: {} },
      { id: "b2", type: "paragraph", order: 1, text: `Contact ${EMAIL} about payroll.`, headingPath: ["Employee record"], pageNumber: 1, lineStart: null, lineEnd: null, bbox: null, metadata: {} },
      {
        id: "b3", type: "table", order: 2,
        text: `| Name | SSN |\n| --- | --- |\n| Jane | ${SSN} |`,
        headingPath: ["Employee record"], pageNumber: 2, lineStart: null, lineEnd: null, bbox: null,
        metadata: { cells: [{ columnName: "SSN", rawValue: SSN }], sourceArtifactUri: "s3://test-bucket/raw/source.json" },
      },
    ],
  };
}

function setup(action: "flag_for_review" | "block_indexing" | "redact_artifacts", options: {
  allowlistPatterns?: string[];
  withExtraction?: boolean;
  sourceText?: string;
} = {}) {
  const storage = new MemoryStore();
  const sink = new RecordingSink();
  const documentId = "doc-1";
  const prefix = `u1/run-1`;
  const document: Document = {
    parseSourceDecision: "unscanned-allowed",
    id: documentId, userId: "u1", runId: "run-1", filename: options.withExtraction === false ? "notes.txt" : "record.pdf",
    mimeType: options.withExtraction === false ? "text/plain" : "application/pdf",
    sourceKey: `${prefix}/source/${documentId}`, status: "processing", extractionMode: "hybrid", pageCount: 2,
    createdAt: new Date(), updatedAt: new Date(),
  };
  const artifacts: Record<string, string> = {};
  if (options.withExtraction !== false) {
    storage.objects.set(`${prefix}/markdown/candidate-a.md`, `# Employee record\n\nContact ${EMAIL} about payroll.\n\n| Name | SSN |\n| --- | --- |\n| Jane | ${SSN} |\n`);
    storage.objects.set(`${prefix}/canonical/${documentId}.json`, JSON.stringify(canonicalFor(documentId)));
    storage.objects.set(`${prefix}/html/${documentId}.html`, `<p>Contact <a href="mailto:${EMAIL}">${EMAIL}</a></p><td>${SSN}</td>`);
    storage.objects.set(`${prefix}/extraction/${documentId}.contract.json`, JSON.stringify({
      documentId, artifactUri: storage.uri(`${prefix}/markdown/candidate-a.md`),
      pages: [{ pageNumber: 2, text: `Jane ${SSN}` }],
    }));
    artifacts[`${documentId}:markdown`] = storage.uri(`${prefix}/markdown/candidate-a.md`);
    artifacts[`${documentId}:canonical-document`] = storage.uri(`${prefix}/canonical/${documentId}.json`);
    artifacts[`${documentId}:html`] = storage.uri(`${prefix}/html/${documentId}.html`);
    artifacts[`${documentId}:extraction-contract`] = storage.uri(`${prefix}/extraction/${documentId}.contract.json`);
    // Debug artifacts written before pii-detect that it does not rewrite.
    artifacts[`${documentId}:native-pdf-json`] = storage.uri(`${prefix}/parsers/${documentId}.native-pdf.json`);
    artifacts[`${documentId}:vision`] = storage.uri(`${prefix}/vision/${documentId}.json`);
    artifacts[`${documentId}:images`] = storage.uri(`${prefix}/images/${documentId}/manifest.json`);
    artifacts[`${documentId}:retryCount`] = "1";
  } else {
    storage.objects.set(document.sourceKey, options.sourceText ?? "");
  }
  const pipeline = normalizePipelineFeatures({
    piiPolicy: {
      enabled: true,
      patterns: ["ssn", "email"],
      action,
      allowlistPatterns: options.allowlistPatterns ?? [],
    },
  });
  const run = { id: "run-1", userId: "u1", orgId: "o1", projectId: "w1", stage: "pii-detect", status: "processing", pipeline, stats: {}, artifacts } as unknown as ProjectRun;
  const state = WorkflowState.create(run, [document]);
  const stage = new PiiDetectStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), sink);
  return { storage, sink, state, stage, document, prefix, documentId };
}

function piiArtifact(storage: MemoryStore, prefix: string, documentId: string) {
  // Under the scan attempt's own key (`pii/<document>/<attempt>/detections.json`).
  const key = [...storage.objects.keys()].find((candidate) => candidate.startsWith(`${prefix}/pii/${documentId}/`) && candidate.endsWith("/detections.json"));
  return storage.json<PiiDetectionArtifact>(key ?? `${prefix}/pii/${documentId}/missing`);
}

describe("piiPolicy flag_for_review", () => {
  it("records detections and a review flag without touching artifacts or indexing", async () => {
    const { storage, sink, state, stage, document, prefix, documentId } = setup("flag_for_review");
    const before = new Map(storage.objects);

    await stage.run(state);

    expect(sink.detections[0]?.matches.map((match) => [match.patternType, match.pageNumber])).toEqual([
      ["email", 1],
      ["ssn", 2],
    ]);
    expect(sink.detections[0]?.redacted).toBe(false);
    expect(sink.outcomes[0]?.outcome).toMatchObject({ reviewRequired: true, blocked: false, redacted: false, matchCount: 2 });
    for (const [key, value] of before) expect(storage.objects.get(key)).toBe(value);
    expect(document.status).not.toBe(PII_BLOCKED_DOCUMENT_STATUS);
    expect(indexableDocuments(state)).toEqual([document]);
    expect(piiArtifact(storage, prefix, documentId)).toMatchObject({ reviewRequired: true });
    expect(piiArtifact(storage, prefix, documentId)).not.toHaveProperty("matchCount");
    // Fingerprints only; the raw values never reach the audit trail.
    expect(JSON.stringify(sink.detections)).not.toContain(SSN);
    expect(JSON.stringify(piiArtifact(storage, prefix, documentId))).not.toContain(EMAIL);
  });
});

describe("piiPolicy block_indexing", () => {
  it("marks the document blocked with a reason and keeps it out of every index stage", async () => {
    const { sink, state, stage, document } = setup("block_indexing");

    await stage.run(state);

    expect(document.status).toBe(PII_BLOCKED_DOCUMENT_STATUS);
    expect(sink.outcomes[0]?.outcome).toMatchObject({ blocked: true, matchCount: 2, patternTypes: ["email", "ssn"], reason: expect.any(String) });
    expect(state.documentStage(document.id, "pii-detect")?.stats).toMatchObject({ blocked: true });
    expect(indexableDocuments(state)).toEqual([]);
  });

  it("stays blocked from the checkpoint even if the status was overwritten", async () => {
    const { state, stage, document } = setup("block_indexing");
    await stage.run(state);
    document.status = "pii-detect";

    expect(isPiiBlockedDocument(state, document)).toBe(true);
    expect(indexableDocuments(state)).toEqual([]);
  });

  it("embed never reads a blocked document's text", async () => {
    const { storage, state, stage } = setup("block_indexing");
    await stage.run(state);
    state.run.pipeline = normalizePipelineFeatures({ ...state.run.pipeline, embed: true });
    const readsBefore = storage.reads;

    await new EmbedStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv()).run(state);

    expect(storage.reads).toBe(readsBefore);
    expect(state.documentStage("doc-1", "embed")).toBeUndefined();
  });

  it("does not block a clean document", async () => {
    const { sink, state, stage, document } = setup("block_indexing", { withExtraction: false, sourceText: "Nothing sensitive here." });
    await stage.run(state);

    expect(document.status).toBe("processing");
    expect(sink.outcomes[0]?.outcome).toMatchObject({ blocked: false, matchCount: 0, reason: null });
    expect(indexableDocuments(state)).toEqual([document]);
  });
});

describe("piiPolicy redact_artifacts", () => {
  it("redacts the canonical document, markdown, HTML and contract that later stages read", async () => {
    const { storage, sink, state, stage, prefix, documentId } = setup("redact_artifacts");

    await stage.run(state);

    const canonical = storage.json<CanonicalDocument>(`${prefix}/canonical/${documentId}.json`);
    const everything = [...storage.objects.values()].join("\n");
    expect(everything).not.toContain(SSN);
    expect(everything).not.toContain(EMAIL);
    expect(canonical.blocks[1]?.text).toBe("Contact [REDACTED:email] about payroll.");
    expect(canonical.blocks[2]?.metadata).toMatchObject({
      cells: [{ columnName: "SSN", rawValue: "[REDACTED:ssn]" }],
      // Identifier fields are left intact so artifacts still link up.
      sourceArtifactUri: "s3://test-bucket/raw/source.json",
    });
    expect(sink.detections[0]?.redacted).toBe(true);
    expect(piiArtifact(storage, prefix, documentId).redactedArtifacts.sort()).toEqual(
      ["canonical-document", "extraction-contract", "html", "markdown"],
    );

    // What embed would chunk and index is the redacted text.
    const chunks = buildCanonicalChunksFromDocument(canonical, "record.pdf");
    expect(chunks.map((chunk) => chunk.text).join("\n")).toContain("[REDACTED:ssn]");
    expect(JSON.stringify(chunks)).not.toContain(SSN);
    const extracted = await extractTextForEmbedding(
      state.documents[0]!, {} as CommandRunner, storage as unknown as ArtifactStore,
      state.artifactLedger.readDocument(documentId, "markdown"), undefined,
      state.artifactLedger.readDocument(documentId, "canonical-document"),
    );
    expect(extracted.text).toContain("[REDACTED:email]");
    expect(extracted.text).not.toContain(EMAIL);
  });

  it("writes a redacted markdown artifact when embed would otherwise read the raw source", async () => {
    const { storage, state, stage, documentId } = setup("redact_artifacts", {
      withExtraction: false,
      sourceText: `Reach me at ${EMAIL}.`,
    });

    await stage.run(state);

    const markdownUri = state.artifactLedger.readDocument(documentId, "markdown");
    // Under a key of the scan attempt (a delayed writer of a fixed key never changes what the slot serves).
    expect(markdownUri).toMatch(new RegExp(`^s3://test-bucket/u1/run-1/pii/${documentId}/[0-9a-f]{24}/source\\.redacted\\.md$`));
    const extracted = await extractTextForEmbedding(
      state.documents[0]!, {} as CommandRunner, storage as unknown as ArtifactStore, markdownUri, undefined, undefined,
    );
    expect(extracted.text).toBe("Reach me at [REDACTED:email].");
  });
});

describe("piiPolicy allowlistPatterns", () => {
  it("suppresses allowlisted values from detection and redaction", async () => {
    const { storage, sink, stage, state, prefix, documentId } = setup("redact_artifacts", {
      allowlistPatterns: [".*@private\\.test"],
    });

    await stage.run(state);

    expect(sink.detections[0]?.matches.map((match) => match.patternType)).toEqual(["ssn"]);
    const canonical = storage.json<CanonicalDocument>(`${prefix}/canonical/${documentId}.json`);
    expect(canonical.blocks[1]?.text).toContain(EMAIL);
    expect(canonical.blocks[2]?.text).not.toContain(SSN);
  });

  it("does not block a document whose only matches are allowlisted", async () => {
    const { sink, stage, state, document } = setup("block_indexing", {
      allowlistPatterns: [".*@private\\.test", "123-45-6789"],
    });

    await stage.run(state);

    expect(sink.outcomes[0]?.outcome).toMatchObject({ blocked: false, matchCount: 0 });
    expect(document.status).not.toBe(PII_BLOCKED_DOCUMENT_STATUS);
  });
});

describe("piiPolicy withheld debug artifacts", () => {
  const debugUris = [
    "s3://test-bucket/u1/run-1/images/doc-1/manifest.json",
    "s3://test-bucket/u1/run-1/parsers/doc-1.native-pdf.json",
    "s3://test-bucket/u1/run-1/source/doc-1",
    "s3://test-bucket/u1/run-1/vision/doc-1.json",
  ];

  it("redact_artifacts withholds everything it did not rewrite, including the source", async () => {
    const { sink, state, stage } = setup("redact_artifacts");
    await stage.run(state);

    // And the fixed-key originals it read: the slots now name its copies, and a delayed writer may change the originals.
    expect(sink.outcomes[0]?.outcome.withheldArtifactUris).toEqual([...debugUris,
      "s3://test-bucket/u1/run-1/canonical/doc-1.json",
      "s3://test-bucket/u1/run-1/extraction/doc-1.contract.json",
      "s3://test-bucket/u1/run-1/html/doc-1.html",
      "s3://test-bucket/u1/run-1/markdown/candidate-a.md",
    ].sort());
    const copies = ["markdown", "canonical-document", "extraction-contract"].map((slot) => state.artifactLedger.readDocument("doc-1", slot)!);
    copies.push(state.artifactLedger.read("doc-1:html")!);
    for (const uri of copies) {
      expect(uri).toMatch(/^s3:\/\/test-bucket\/u1\/run-1\/pii\/doc-1\/[0-9a-f]{24}\//);
      expect(sink.outcomes[0]?.outcome.withheldArtifactUris).not.toContain(uri);
    }
  });

  it("block_indexing withholds every artifact, including the unredacted markdown and canonical", async () => {
    const { sink, state, stage } = setup("block_indexing");
    await stage.run(state);

    const withheld = sink.outcomes[0]?.outcome.withheldArtifactUris ?? [];
    expect(withheld).toEqual(expect.arrayContaining([
      ...debugUris,
      "s3://test-bucket/u1/run-1/markdown/candidate-a.md",
      "s3://test-bucket/u1/run-1/canonical/doc-1.json",
      "s3://test-bucket/u1/run-1/html/doc-1.html",
      "s3://test-bucket/u1/run-1/extraction/doc-1.contract.json",
    ]));
    expect(withheld.some((uri) => uri.includes("/pii/"))).toBe(false);
  });

  it("flag_for_review and clean documents withhold nothing", async () => {
    const flagged = setup("flag_for_review");
    await flagged.stage.run(flagged.state);
    expect(flagged.sink.outcomes[0]?.outcome.withheldArtifactUris).toEqual([]);

    const clean = setup("redact_artifacts", { withExtraction: false, sourceText: "Nothing sensitive." });
    await clean.stage.run(clean.state);
    expect(clean.sink.outcomes[0]?.outcome.withheldArtifactUris).toEqual([]);
  });

  it("keeps the redacted fallback markdown servable", async () => {
    const { sink, state, stage } = setup("redact_artifacts", { withExtraction: false, sourceText: `Mail ${EMAIL}` });
    await stage.run(state);
    expect(sink.outcomes[0]?.outcome.withheldArtifactUris).toEqual(["s3://test-bucket/u1/run-1/source/doc-1"]);
  });
});

describe("piiPolicy redact_artifacts and summary evidence", () => {
  function withEvidence(options: Parameters<typeof setup>[1] = {}) {
    const ctx = setup("redact_artifacts", options);
    const markdownUri = ctx.state.artifactLedger.readDocument(ctx.documentId, "markdown")!;
    const evidenceKey = `${ctx.prefix}/summary-evidence/${ctx.documentId}.json`;
    // Extraction cut the evidence from the unredacted text, bound to the markdown URI.
    ctx.storage.objects.set(evidenceKey, JSON.stringify(buildSummaryEvidence({
      text: `Contact ${EMAIL} about payroll.\fJane ${SSN}`, pageCount: 2, documentId: ctx.documentId, sourceUri: markdownUri,
    })));
    ctx.state.artifactLedger.recordDocument(ctx.documentId, "summary-evidence", ctx.storage.uri(evidenceKey));
    return { ...ctx, evidenceKey };
  }

  it("rebuilds the evidence from the redacted markdown so the summary never sees the raw values", async () => {
    const { storage, state, stage, document, documentId, evidenceKey, sink } = withEvidence();
    await stage.run(state);

    // Rebuilt under the scan attempt's key; the pre-scan evidence is deleted.
    expect(storage.objects.has(evidenceKey)).toBe(false);
    const evidenceUri = state.artifactLedger.readDocument(documentId, "summary-evidence")!;
    expect(evidenceUri).toMatch(/\/pii\/doc-1\/[0-9a-f]{24}\/summary-evidence\.json$/);
    const evidence = storage.objects.get(evidenceUri.replace("s3://test-bucket/", ""))!;
    expect(evidence).not.toContain(SSN);
    expect(evidence).not.toContain(EMAIL);
    expect(evidence).toContain("[REDACTED:ssn]");
    expect(sink.outcomes[0]?.outcome).toMatchObject({ redacted: true });
    const source = await readSummarySource(storage, document, state.artifactLedger.readDocument(documentId, "markdown"),
      undefined, state.artifactLedger.readDocument(documentId, "summary-evidence"));
    expect(source?.text).toContain("[REDACTED:email]");
    expect(source?.text).not.toContain(SSN);
  });

  it("never rewrites, withholds or deletes a reprocessed copy's source files: it copies them (R21 HIGH-1)", async () => {
    const ctx = setup("redact_artifacts");
    const { storage, state, stage, documentId, sink } = ctx;
    // A partial reprocess seeded the source document's files (another run's) into this document's slots.
    const sourceRoot = "u1/run-0";
    const reused: Record<string, string> = {};
    for (const slot of ["markdown", "canonical-document", "html", "extraction-contract"]) {
      const current = state.artifactLedger.readDocument(documentId, slot)!;
      const key = current.replace("s3://test-bucket/u1/run-1/", `${sourceRoot}/`);
      storage.objects.set(key, storage.objects.get(current.replace("s3://test-bucket/", ""))!);
      state.artifactLedger.recordDocument(documentId, slot, storage.uri(key));
      reused[slot] = key;
    }
    const evidenceKey = `${sourceRoot}/summary-evidence/doc-0.json`;
    storage.objects.set(evidenceKey, JSON.stringify(buildSummaryEvidence({
      text: `Jane ${SSN}`, pageCount: 2, documentId, sourceUri: storage.uri(reused.markdown!),
    })));
    state.artifactLedger.recordDocument(documentId, "summary-evidence", storage.uri(evidenceKey));
    const before = new Map(Object.values(reused).map((key) => [key, storage.objects.get(key)]));

    await stage.run(state);

    // The source's files are untouched and still there; this document's slots name redacted copies of its own.
    for (const [key, bytes] of before) expect(storage.objects.get(key), key).toBe(bytes);
    expect(storage.objects.has(evidenceKey)).toBe(true);
    for (const slot of [...Object.keys(reused), "summary-evidence"]) {
      expect(state.artifactLedger.readDocument(documentId, slot), slot).toMatch(/^s3:\/\/test-bucket\/u1\/run-1\/pii\/doc-1\/[0-9a-f]{24}\//);
    }
    const outcome = sink.outcomes[0]!.outcome;
    expect(outcome.redacted).toBe(true);
    for (const key of [...Object.values(reused), evidenceKey]) expect(outcome.withheldArtifactUris, key).not.toContain(storage.uri(key));
  });

  // R22 HIGH-1: production runs pii-detect more than once in one run: a first-pass scan, then the ordinary one once vision
  // or chart export replaced the Markdown (firstPassCheckpointStale), or a retry of an attempt that flushed its copies.
  // The later attempt reads the earlier attempt's copies and must complete with the outcome one attempt has.
  const rerun = (state: WorkflowState, documentId: string, how: "first-pass" | "retry", token: string) => {
    if (how === "first-pass") state.firstPassShard = false;
    else state.setDocumentStage({ ...state.documentStage(documentId, "pii-detect")!, status: "processing" });
    state.setStageAttemptToken(documentId, "pii-detect", token);
  };
  it.each([
    ["block_indexing", "first-pass"], ["block_indexing", "retry"], ["redact_artifacts", "first-pass"], ["redact_artifacts", "retry"],
  ] as const)("a second pii-detect attempt in the same run (%s, after a %s attempt) completes with one attempt's outcome (R22 HIGH-1)", async (action, how) => {
    const once = setup(action);
    once.state.setStageAttemptToken(once.documentId, "pii-detect", "attempt-1");
    await once.stage.run(once.state);

    const ctx = setup(action);
    const { storage, state, stage, documentId, sink } = ctx;
    if (how === "first-pass") state.firstPassShard = true;
    state.setStageAttemptToken(documentId, "pii-detect", "attempt-1");
    await stage.run(state);
    const slots = ["markdown", "canonical-document", "extraction-contract", "html"];
    const first = Object.fromEntries(slots.map((slot) => [slot, state.artifactLedger.readDocument(documentId, slot)]));
    rerun(state, documentId, how, "attempt-2");
    await stage.run(state);
    expect(state.documentStage(documentId, "pii-detect")?.status).toBe("completed");
    for (const slot of slots) {
      const now = state.artifactLedger.readDocument(documentId, slot);
      if (now === undefined) continue;
      // A copy of this attempt (a slot the first attempt copied now names the second's copy), holding no raw value.
      if (/\/pii\/doc-1\/[0-9a-f]{24}\//.test(first[slot] ?? "")) expect(now, slot).not.toBe(first[slot]);
      // The bytes one attempt leaves in the slot (as main, whose retry read and rewrote its own fixed keys).
      const single = once.state.artifactLedger.readDocument(once.documentId, slot);
      expect(storage.objects.get(now.replace("s3://test-bucket/", "")), slot)
        .toBe(single === undefined ? undefined : once.storage.objects.get(single.replace("s3://test-bucket/", "")));
    }
    // The same decision (a retry reads the redacted text and carries the earlier attempt's findings, as on main).
    const decision = (outcome: PiiDocumentOutcome) => ({ action: outcome.action, blocked: outcome.blocked, redacted: outcome.redacted, scope: outcome.scope, redactedPages: outcome.redactedPages });
    expect(decision(sink.outcomes.at(-1)!.outcome)).toEqual(decision(once.sink.outcomes.at(-1)!.outcome));
    expect(ctx.document.status).toBe(once.document.status);
  });

  it("a first-pass scan, then a vision reconciliation, then the ordinary scan: completes, the evidence stays in this run (R22 HIGH-1, MED-1)", async () => {
    const { storage, state, stage, documentId, document, prefix, sink } = withEvidence();
    state.firstPassShard = true;
    state.setStageAttemptToken(documentId, "pii-detect", "first-pass");
    await stage.run(state);
    expect(state.artifactLedger.readDocument(documentId, "summary-evidence")).toMatch(/\/pii\/doc-1\/[0-9a-f]{24}\/summary-evidence\.json$/);
    // Vision reconciliation writes new Markdown from the unredacted reading, and refreshes the evidence from it.
    const reconciled = `${prefix}/markdown-reconciled/${documentId}.md`;
    storage.objects.set(reconciled, `# Employee record\n\nContact ${EMAIL} about payroll.\n\n| Name | SSN |\n| --- | --- |\n| Jane | ${SSN} |\n\nReconciled by vision.\n`);
    state.artifactLedger.recordDocument(documentId, "markdown", storage.uri(reconciled));
    storage.objects.set(`${prefix}/canonical-reconciled/${documentId}.json`, JSON.stringify(canonicalFor(documentId)));
    state.artifactLedger.recordDocument(documentId, "canonical-document", storage.uri(`${prefix}/canonical-reconciled/${documentId}.json`));
    await refreshSummaryEvidence({ storage: storage as unknown as ArtifactStore, ledger: state.artifactLedger, document,
      text: storage.objects.get(reconciled)!, sourceUri: storage.uri(reconciled), textIsStored: true, runRoot: prefix });
    const visionEvidence = state.artifactLedger.readDocument(documentId, "summary-evidence")!;
    expect(visionEvidence).toBe(storage.uri(`${prefix}/summary-evidence/${documentId}.json`));
    rerun(state, documentId, "first-pass", "ordinary");
    await stage.run(state);
    expect(state.documentStage(documentId, "pii-detect")?.status).toBe("completed");
    const evidence = state.artifactLedger.readDocument(documentId, "summary-evidence")!;
    expect(evidence).toMatch(/\/pii\/doc-1\/[0-9a-f]{24}\/summary-evidence\.json$/);
    expect(storage.objects.get(evidence.replace("s3://test-bucket/", ""))).not.toContain(SSN);
    // The vision-time evidence (raw values) is deleted and withheld, as main deleted its fixed key.
    expect(storage.objects.has(`${prefix}/summary-evidence/${documentId}.json`)).toBe(false);
    expect(sink.outcomes.at(-1)!.outcome.withheldArtifactUris).toContain(visionEvidence);
  });

  it("a partial reprocess that reuses the source's evidence: a refresh writes this run's evidence, which this run's scan deletes and withholds (R22 MED-1)", async () => {
    const { storage, state, stage, documentId, document, prefix, sink } = setup("redact_artifacts");
    // The source document's scan copy of its evidence (another run), seeded into this copy's slot.
    const sourceEvidence = `u1/run-0/pii/doc-0/${"a".repeat(24)}/summary-evidence.json`;
    storage.objects.set(sourceEvidence, JSON.stringify(buildSummaryEvidence({ text: "Clean text", pageCount: 2, documentId, sourceUri: "s3://test-bucket/u1/run-0/x.md" })));
    state.artifactLedger.recordDocument(documentId, "summary-evidence", storage.uri(sourceEvidence));
    const before = storage.objects.get(sourceEvidence);
    // A vision pass on the copy finds a value and refreshes the evidence: into this run's folder, never the source's.
    const markdownUri = state.artifactLedger.readDocument(documentId, "markdown")!;
    await refreshSummaryEvidence({ storage: storage as unknown as ArtifactStore, ledger: state.artifactLedger, document,
      text: `Jane ${SSN}`, sourceUri: markdownUri, runRoot: prefix });
    const refreshed = state.artifactLedger.readDocument(documentId, "summary-evidence")!;
    expect(refreshed).toBe(storage.uri(`${prefix}/summary-evidence/${documentId}.json`));
    expect([...storage.objects.keys()].filter((key) => key.startsWith("u1/run-0/summary-evidence"))).toEqual([]);
    await stage.run(state);
    expect(storage.objects.get(sourceEvidence)).toBe(before);
    expect(storage.objects.has(`${prefix}/summary-evidence/${documentId}.json`)).toBe(false);
    expect(sink.outcomes.at(-1)!.outcome.withheldArtifactUris).toContain(refreshed);
    expect(sink.outcomes.at(-1)!.outcome.withheldArtifactUris).not.toContain(storage.uri(sourceEvidence));
  });

  it("deletes the evidence when the redacted markdown cannot be read back", async () => {
    const { storage, state, stage, document, documentId, prefix, evidenceKey } = withEvidence();
    // Markdown slot points at a non-UTF-8 object: there is no text to rebuild from.
    storage.objects.set(`${prefix}/markdown/candidate-a.md`, "\uFFFD");
    const getBytes = storage.getBytes.bind(storage);
    storage.getBytes = async (key: string) => key.endsWith("candidate-a.md") ? Buffer.from([0xff, 0xfe, 0xfd]) : getBytes(key);
    await stage.run(state);

    expect(storage.objects.has(evidenceKey)).toBe(false);
    expect(await readSummarySource(storage, document, undefined, undefined,
      state.artifactLedger.readDocument(documentId, "summary-evidence"))).toBeNull();
  });
});

describe("piiPolicy with Markdown extraction \"disabled\" under the VM-only floor (DocSlurp/app issue 599)", () => {
  it("scans the extraction artifact the summary reads: PII in front matter, a title and a link definition is withheld", async () => {
    const { storage, sink, state, stage, document, documentId, prefix } = setup("block_indexing");
    // The run asked for no extraction; hydration under the floor turned it back on (stage-execution.ts), so the text every
    // stage reads is the one artifact extraction wrote, never the source file.
    state.run.pipeline = coerceMarkdownExtractionForVmFloor({ pipeline: normalizePipelineFeatures({ ...state.run.pipeline, markdownExtraction: false }) }, true).pipeline;
    expect(state.run.pipeline.markdownExtraction).toBe(true);
    storage.objects.delete(`${prefix}/canonical/${documentId}.json`);
    delete (state.run.artifacts as Record<string, string>)[`${documentId}:canonical-document`];
    storage.objects.set(`${prefix}/markdown/candidate-a.md`, `---\nowner: ${EMAIL}\n---\n<title>${EMAIL}</title>\n\n[unused]: mailto:${EMAIL}\n\nBody text.\n`);
    await stage.run(state);
    expect(document.status).toBe(PII_BLOCKED_DOCUMENT_STATUS);
    expect(sink.outcomes[0]?.outcome).toMatchObject({ blocked: true });
    expect(sink.outcomes[0]?.outcome.patternTypes).toContain("email");
    // Every email in the artifact (front matter, title, link definition) was found, plus the one in the HTML rendering.
    expect(sink.detections[0]?.matches.filter((match) => match.patternType === "email").length).toBeGreaterThanOrEqual(3);
    expect(indexableDocuments(state)).toEqual([]);
  });
});

describe("piiPolicy fails closed when text cannot be read", () => {
  async function runExpectingFailure(mutate: (ctx: ReturnType<typeof setup>) => void) {
    const ctx = setup("block_indexing");
    mutate(ctx);
    await ctx.stage.run(ctx.state);
    return ctx;
  }

  it.each([
    ["the markdown", (ctx: ReturnType<typeof setup>) => ctx.storage.objects.delete(`${ctx.prefix}/markdown/candidate-a.md`)],
    ["the canonical document", (ctx: ReturnType<typeof setup>) => ctx.storage.objects.delete(`${ctx.prefix}/canonical/${ctx.documentId}.json`)],
    ["the extraction contract", (ctx: ReturnType<typeof setup>) => ctx.storage.objects.delete(`${ctx.prefix}/extraction/${ctx.documentId}.contract.json`)],
    ["the HTML rendering", (ctx: ReturnType<typeof setup>) => ctx.storage.objects.delete(`${ctx.prefix}/html/${ctx.documentId}.html`)],
  ])("does not report %s as clean when it cannot be read", async (_name, mutate) => {
    const { sink, state, document } = await runExpectingFailure(mutate);
    // The stage did not complete as "no PII": no clean outcome was recorded and nothing is indexable.
    expect(sink.outcomes).toEqual([]);
    expect(sink.detections).toEqual([]);
    expect(document.status).not.toBe("completed");
    expect(state.documentStages.get(document.id)?.get("pii-detect")?.status).not.toBe("completed");
  });

  it("does not skip a markdown artifact that is not valid UTF-8", async () => {
    const { storage, sink, state, document, prefix } = setup("block_indexing");
    const original = storage.getBytes.bind(storage);
    storage.getBytes = async (key: string) => key.endsWith("candidate-a.md") ? Buffer.from([0xff, 0xfe, 0x41, 0xc3]) : original(key);
    await new PiiDetectStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), sink).run(state);
    expect(sink.outcomes).toEqual([]);
    expect(state.documentStages.get(document.id)?.get("pii-detect")?.status).not.toBe("completed");
    expect(prefix).toBeTruthy();
  });

  it("fails when the source text cannot be extracted instead of treating it as empty", async () => {
    const { storage, sink, state, document } = setup("block_indexing", { withExtraction: false, sourceText: "SSN 123-45-6789" });
    storage.objects.delete(document.sourceKey);
    await new PiiDetectStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), sink).run(state);
    expect(sink.outcomes).toEqual([]);
    expect(state.documentStages.get(document.id)?.get("pii-detect")?.status).not.toBe("completed");
  });

  it("refuses a policy that names a pattern this worker cannot detect", () => {
    const pipeline = normalizePipelineFeatures({ piiPolicy: { enabled: true, patterns: ["ssn"], action: "block_indexing", allowlistPatterns: [] } });
    (pipeline.piiPolicy as { patterns: string[] }).patterns = ["ssn", "uk-nino"];
    expect(() => resolvePolicy(pipeline)).toThrow(PiiScanIncompleteError);
    (pipeline.piiPolicy as { enabled: boolean }).enabled = false;
    expect(() => resolvePolicy(pipeline)).not.toThrow();
  });
});

describe("piiPolicy detections carry honest offsets", () => {
  it("records UTF-8 byte offsets next to UTF-16 character offsets for multibyte text", async () => {
    const { storage, sink, state, stage, prefix, documentId } = setup("flag_for_review", { withExtraction: false, sourceText: "é😀 SSN 123-45-6789" });
    await stage.run(state);
    const [match] = sink.detections[0]!.matches;
    const text = "é😀 SSN 123-45-6789";
    expect(match?.charOffset).toBe(text.indexOf("123"));
    expect(match?.byteOffset).toBe(Buffer.byteLength(text.slice(0, text.indexOf("123"))));
    // The stage artifact is fetchable by the document's users: category, page and source only, no offsets or fingerprint.
    expect(piiArtifact(storage, prefix, documentId).pages).toEqual([{ pageNumber: null, categories: ["ssn"], sources: ["source-text"] }]);
    // No count of matches is tenant-visible: not in the artifact, not in the stage stats.
    expect(JSON.stringify(piiArtifact(storage, prefix, documentId))).not.toContain("matchCount");
  });
});

describe("piiPolicy and stored HTML table cells", () => {
  // Stored cells are never written on a PII-policy run; one left behind (an older worker, a toggled flag) must not
  // outlive the redaction or block of its document.
  it.each(["redact_artifacts", "block_indexing"] as const)("%s deletes the document's stored table cells", async (action) => {
    const { storage, state, stage, prefix, documentId } = setup(action);
    const key = `${prefix}/table-cells/${documentId}.json`;
    storage.objects.set(key, JSON.stringify({ schema: "docslurp.html-table-cells.v3", tables: [["0".repeat(64), [[1, 1, 1, 1, 0, SSN]]]] }));
    await stage.run(state);
    expect(storage.objects.has(key)).toBe(false);
    if (action === "redact_artifacts") expect([...storage.objects.values()].join("\n")).not.toContain(SSN);
  });

  it("a failed delete is retried even when the retry finds nothing left to redact", async () => {
    const { storage, state, stage, prefix, documentId, document } = setup("redact_artifacts");
    const key = `${prefix}/table-cells/${documentId}.json`;
    storage.objects.set(key, JSON.stringify({ tables: [["0".repeat(64), [[1, 1, 1, 1, 0, SSN]]]] }));
    const markdownKey = `${prefix}/markdown/candidate-a.md`;
    const original = storage.objects.get(markdownKey);
    const deleteKeys = storage.deleteKeys.bind(storage);
    let failures = 1;
    storage.deleteKeys = async (keys: string[]) => {
      if (failures-- > 0) throw new Error("SlowDown: please reduce your request rate");
      await deleteKeys(keys);
    };
    await stage.run(state).catch(() => undefined);
    // The delete comes first: the failed attempt left the cells and redacted nothing.
    expect(storage.objects.has(key)).toBe(true);
    expect(storage.objects.get(markdownKey)).toBe(original);
    // Retry, against the same store, after the scanned text was already redacted (as if a redaction write had landed):
    // it finds no matches and still deletes the cells.
    for (const [objectKey, value] of storage.objects) {
      if (objectKey !== key) storage.objects.set(objectKey, value.replaceAll(SSN, "[REDACTED:ssn]").replaceAll(EMAIL, "[REDACTED:email]"));
    }
    const retry = WorkflowState.create(state.run, [{ ...document, status: "processing" }]);
    await stage.run(retry);
    expect(storage.objects.has(key)).toBe(false);
  });

  it("also deletes them when a completed pii-detect checkpoint is replayed", async () => {
    const { storage, state, stage, prefix, documentId } = setup("block_indexing");
    await stage.run(state);
    const key = `${prefix}/table-cells/${documentId}.json`;
    storage.objects.set(key, "{}");
    // The document's pii-detect checkpoint is complete: the stage skips its scan but still deletes the cells.
    await stage.run(state);
    expect(state.documentStage(documentId, "pii-detect")?.status).toBe("completed");
    expect(storage.objects.has(key)).toBe(false);
  });

  it("flag_for_review leaves them (nothing is redacted or withheld)", async () => {
    const { storage, state, stage, prefix, documentId } = setup("flag_for_review");
    const key = `${prefix}/table-cells/${documentId}.json`;
    storage.objects.set(key, "{}");
    await stage.run(state);
    expect(storage.objects.has(key)).toBe(true);
  });
});
