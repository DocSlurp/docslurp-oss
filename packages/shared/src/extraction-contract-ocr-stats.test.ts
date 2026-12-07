import { describe, expect, it } from "vitest";
import { extractionContractSchema } from "./extraction.js";

const contract = (ocrStats: unknown) => ({
  documentId: "doc", markdown: "text", rawText: "text",
  metadata: {
    tokenCount: 1, chunkCount: 1, ocrStats, extractionTimeMs: 0, extractor: "x", strategy: "x", plausibilityScore: 1,
    plausibilitySignals: { charYield: 1, averageWordLengthPlausibility: 1, whitespacePlausibility: 1, charCount: 4, wordCount: 1 },
  },
});

describe("extraction contract ocrStats", () => {
  it("reads a stored contract whose ocrStats has no method (vision reconciliations before 2026-12-06)", () => {
    expect(extractionContractSchema.parse(contract({ confidence: 0.5, pageCount: 1 })).metadata.ocrStats)
      .toEqual({ method: "unknown", confidence: 0.5, pageCount: 1 });
  });

  it("keeps a stored method and still refuses invalid numbers", () => {
    expect(extractionContractSchema.parse(contract({ method: "vision", confidence: 1, pageCount: 2 })).metadata.ocrStats?.method).toBe("vision");
    expect(extractionContractSchema.safeParse(contract({ method: "vision", confidence: 2, pageCount: 1 })).success).toBe(false);
  });
});
