import { describe, expect, it } from "vitest";
import {
  runBriefModelOutputSchema,
  runBriefPiiPolicyFingerprint,
  runBriefQuestionHandleSchema,
  runBriefResponseSchema,
  runBriefSearchableCoverageSchema,
  runBriefTextSha256,
} from "./run-brief.js";

function baseResponse() {
  return {
    runId: "run_mvidia_01",
    executionGeneration: "gen-uuid-1",
    deliveryRevision: 2,
    status: "ready" as const,
    brief: {
      visibleVersion: 1,
      stage: "initial" as const,
      title: "MVIDIA Export Compliance Handbook",
      summary: "Covers bulk GPU purchase orders, leather-jacket requisitions, and export control clauses for MVIDIA shipments.",
      emphasisSpan: "export control clauses",
      groundedPages: [
        {
          documentId: "doc_1",
          documentVersion: 1,
          filename: "mvidia-handbook.pdf",
          pageNumber: 14,
          snippet: "Export controls apply to every bulk GPU shipment leaving regional warehouses.",
          highlightSpan: "Export controls apply",
          readiness: "searchable" as const,
        },
      ],
      typeBuckets: [{ label: "PDF", count: 1 }],
      questions: [
        {
          id: "v1-q1",
          question: "How strict are MVIDIA export controls on bulk GPU orders?",
          groundedPageIndex: 0,
          documentId: "doc_1",
          answerableNow: true,
          blockedReason: null,
        },
      ],
      updatedAt: "2026-12-30T08:00:00.000Z",
    },
    searchableCoverage: {
      hasSearchablePages: true,
      searchablePages: 12,
    },
    failedFiles: { total: 0, items: [] },
    runCounters: {
      status: "processing",
      stage: "embed",
      controlState: null,
      pauseReason: null,
      workerStartedAt: "2026-12-30T07:59:50.000Z",
      pagesCountedAt: "2026-12-30T07:59:52.000Z",
      pagesProcessed: 12,
      pagesTotal: 40,
      totalDocuments: 1,
      processedDocuments: 0,
      failedDocuments: 0,
      updatedAt: "2026-12-30T08:00:00.000Z",
    },
    scanAdvice: null,
  };
}

describe("run-brief shared schemas", () => {
  it("accepts a valid ready response and valid withdrawn tombstone", () => {
    expect(runBriefResponseSchema.parse(baseResponse()).status).toBe("ready");

    const withdrawn = {
      ...baseResponse(),
      status: "withdrawn" as const,
      brief: null,
    };
    expect(runBriefResponseSchema.parse(withdrawn).brief).toBeNull();
  });

  it("enforces status-to-brief stage invariants", () => {
    expect(() =>
      runBriefResponseSchema.parse({
        ...baseResponse(),
        status: "ready",
        brief: null,
      }),
    ).toThrow(/ready status requires brief/);

    expect(() =>
      runBriefResponseSchema.parse({
        ...baseResponse(),
        status: "settled",
        brief: { ...baseResponse().brief, stage: "initial" },
      }),
    ).toThrow(/settled status with brief requires stage 'settled'/);

    expect(() =>
      runBriefResponseSchema.parse({
        ...baseResponse(),
        status: "withdrawn",
      }),
    ).toThrow(/withdrawn status requires null brief/);
  });

  it("rejects mismatched question documentId and answerableNow when searchableCoverage is false", () => {
    const mismatched = baseResponse();
    mismatched.brief.questions[0]!.documentId = "doc_other";
    expect(() => runBriefResponseSchema.parse(mismatched)).toThrow(/documentId must match/);

    const zeroSearchable = baseResponse();
    zeroSearchable.searchableCoverage = { hasSearchablePages: false, searchablePages: 0 };
    expect(() => runBriefResponseSchema.parse(zeroSearchable)).toThrow(/zero searchable coverage/);

    const dupIds = baseResponse();
    dupIds.brief.questions.push({ ...dupIds.brief.questions[0]! });
    expect(() => runBriefResponseSchema.parse(dupIds)).toThrow(/duplicate question id/);

    expect(() =>
      runBriefSearchableCoverageSchema.parse({ hasSearchablePages: true, searchablePages: 0 }),
    ).toThrow(/cannot be true when searchablePages is 0/);
    expect(() =>
      runBriefSearchableCoverageSchema.parse({ hasSearchablePages: false, searchablePages: 3 }),
    ).toThrow(/cannot be false when searchablePages is positive/);
  });

  it("matches node:crypto SHA-256 on Unicode text and remains browser-safe", async () => {
    const { createHash } = await import("node:crypto");
    const unicodeText = "MVIDIA GPU export — café 日本語 🚀 leather jackets #42";
    const expected = createHash("sha256").update(unicodeText, "utf8").digest("hex");
    expect(runBriefTextSha256(unicodeText)).toBe(expected);
  });

  it("rejects unknown fields on model output and question handles", () => {
    expect(() =>
      runBriefModelOutputSchema.parse({
        title: "MVIDIA Manifest",
        summary: "Leather-jacket and GPU export manifest.",
        emphasisSpan: null,
        changed: false,
        quotes: [{ sampleIndex: 0, snippet: "500 jackets shipped.", highlightSpan: null }],
        questions: [{ text: "How many jackets shipped?", sampleIndex: 0 }],
        extraField: "disallowed",
      }),
    ).toThrow();

    expect(() =>
      runBriefQuestionHandleSchema.parse({
        runId: "r1",
        executionGeneration: "g1",
        deliveryRevision: 1,
        questionId: "v1-q1",
        q: "injected free text",
      }),
    ).toThrow();
  });

  it("produces order-invariant PII policy fingerprints and deterministic text hashes", () => {
    const fpA = runBriefPiiPolicyFingerprint({
      enabled: true,
      action: "block_indexing",
      patterns: ["ssn", "email"],
      allowlistPatterns: ["b", "a"],
    });
    const fpB = runBriefPiiPolicyFingerprint({
      enabled: true,
      action: "block_indexing",
      patterns: ["email", "ssn", "email"],
      allowlistPatterns: ["a", "b"],
    });
    const fpOff = runBriefPiiPolicyFingerprint({ enabled: false, action: "block_document", patterns: ["ssn"] });
    const fpOmitted = runBriefPiiPolicyFingerprint({ enabled: true, action: "block_document" });
    const fpExplicitDefaults = runBriefPiiPolicyFingerprint({
      enabled: true,
      action: "block_document",
      patterns: [
        "ssn",
        "credit-card",
        "openai-api-key",
        "anthropic-api-key",
        "github-token",
        "generic-api-key",
        "aws-access-key",
        "stripe-api-key",
        "private-key",
      ],
    });
    const fpEmpty = runBriefPiiPolicyFingerprint({ enabled: true, action: "block_document", patterns: [] });
    expect(fpA).toBe(fpB);
    expect(fpA).not.toBe(fpOff);
    expect(fpOmitted).toBe(fpExplicitDefaults);
    expect(fpOmitted).not.toBe(fpEmpty);
    expect(runBriefTextSha256("MVIDIA GPU order #42")).toMatch(/^[a-f0-9]{64}$/);
  });
});
