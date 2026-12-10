import { describe, expect, it } from "vitest";
import {
  applyExtractionConfigInput,
  defaultPipelineFeatures,
  ExtractionConfigConflictError,
  getPipelineStageOrder,
  isSearchIndexLevel,
  mergePipelineFeatures,
  normalizePipelineFeatures,
  normalizeStoredPipelineFeatures,
  pipelineFeatureOverridesSchema,
  pipelineFeaturesSchema,
  pipelineFieldsForSearchIndex,
  pipelineStagePlan,
  SEARCH_INDEX_LEVELS,
  searchIndexLevelOfPipeline,
  searchIndexLevelSchema,
} from "../index.js";

const enabledStages = (features: Parameters<typeof getPipelineStageOrder>[0]) => getPipelineStageOrder(features);

describe("search index levels", () => {
  it("name the four layers in order", () => {
    expect(SEARCH_INDEX_LEVELS).toEqual(["none", "keyword", "hybrid", "deep"]);
    expect(searchIndexLevelSchema.parse("keyword")).toBe("keyword");
    expect(searchIndexLevelSchema.safeParse("semantic").success).toBe(false);
    expect(isSearchIndexLevel("deep")).toBe(true);
    expect(isSearchIndexLevel("fastest")).toBe(false);
  });

  it("write the switches each level fixes", () => {
    expect(pipelineFieldsForSearchIndex("none")).toEqual({ embed: false, indexVectors: false, indexKeyword: false, pageIndex: false });
    expect(pipelineFieldsForSearchIndex("keyword")).toEqual({ embed: false, indexVectors: false, indexKeyword: true });
    expect(pipelineFieldsForSearchIndex("hybrid")).toEqual({ embed: true, indexVectors: true, indexKeyword: false });
    expect(pipelineFieldsForSearchIndex("deep")).toEqual({ embed: true, indexVectors: true, indexKeyword: false });
  });
});

describe("searchIndex input", () => {
  it("is consumed and never stored", () => {
    for (const level of SEARCH_INDEX_LEVELS) {
      const converted = applyExtractionConfigInput({ searchIndex: level }) as Record<string, unknown>;
      expect(converted).not.toHaveProperty("searchIndex");
      expect(converted).toMatchObject(pipelineFieldsForSearchIndex(level));
      expect(pipelineFeaturesSchema.parse({ searchIndex: level })).not.toHaveProperty("searchIndex");
    }
  });

  it("none is Extract only: no chunks, embeddings or index rows", () => {
    const pipeline = normalizePipelineFeatures({ searchIndex: "none" } as never);
    expect(pipeline).toMatchObject({ embed: false, indexVectors: false, indexKeyword: false, pageIndex: false });
    expect(searchIndexLevelOfPipeline(pipeline)).toBe("none");
    const stages = enabledStages(pipeline);
    expect(stages).not.toContain("embed");
    expect(stages).not.toContain("index");
    expect(stages).toContain("extract-markdown");
  });

  it("keyword chunks and indexes text without embedding or vectors", () => {
    const pipeline = normalizePipelineFeatures({ searchIndex: "keyword" } as never);
    expect(pipeline).toMatchObject({ embed: false, indexVectors: false, indexKeyword: true });
    expect(searchIndexLevelOfPipeline(pipeline)).toBe("keyword");
    const stages = enabledStages(pipeline);
    expect(stages).toContain("embed");
    expect(stages).not.toContain("index");
  });

  it("hybrid and deep embed and index vectors", () => {
    for (const level of ["hybrid", "deep"] as const) {
      const pipeline = normalizePipelineFeatures({ searchIndex: level } as never);
      expect(pipeline).toMatchObject({ embed: true, indexVectors: true, indexKeyword: false });
      const stages = enabledStages(pipeline);
      expect(stages).toContain("embed");
      expect(stages).toContain("index");
    }
  });

  it("refuses a value outside the levels", () => {
    expect(() => applyExtractionConfigInput({ searchIndex: "semantic" })).toThrow(ExtractionConfigConflictError);
    expect(pipelineFeaturesSchema.safeParse({ searchIndex: "semantic" }).success).toBe(false);
    expect(pipelineFeatureOverridesSchema.safeParse({ searchIndex: "semantic" }).success).toBe(false);
  });

  it("conflicts with an explicit switch it contradicts, like visuals", () => {
    expect(() => applyExtractionConfigInput({ searchIndex: "none", embed: true })).toThrow(/searchIndex 'none' conflicts with embed=true/);
    expect(() => applyExtractionConfigInput({ searchIndex: "keyword", embed: true })).toThrow(ExtractionConfigConflictError);
    expect(() => applyExtractionConfigInput({ searchIndex: "keyword", indexKeyword: false })).toThrow(/indexKeyword=false/);
    expect(() => applyExtractionConfigInput({ searchIndex: "hybrid", indexVectors: false })).toThrow(/indexVectors=false/);
    expect(() => applyExtractionConfigInput({ searchIndex: "deep", indexKeyword: true })).toThrow(/indexKeyword=true/);
    expect(() => applyExtractionConfigInput({ searchIndex: "none", pageIndex: true })).toThrow(/pageIndex=true/);
    // Agreement is not a conflict.
    expect(() => applyExtractionConfigInput({ searchIndex: "keyword", embed: false, indexVectors: false, indexKeyword: true })).not.toThrow();
    expect(() => applyExtractionConfigInput({ searchIndex: "none", pageIndex: false })).not.toThrow();
  });

  it("is reported by the override schema as a validation issue", () => {
    const result = pipelineFeatureOverridesSchema.safeParse({ searchIndex: "keyword", embed: true });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(["searchIndex"]);
  });

  it("wins over the stored switches of a whole pipeline read back", () => {
    const stored = normalizePipelineFeatures({});
    expect(stored).toMatchObject({ embed: true, indexVectors: true });
    const parsed = pipelineFeaturesSchema.parse({ ...stored, searchIndex: "keyword" });
    expect(parsed).toMatchObject({ embed: false, indexVectors: false, indexKeyword: true });
  });

  it("changes one layer of a project without touching the others", () => {
    const project = normalizePipelineFeatures({ searchIndex: "hybrid", graphRag: false } as never);
    const keyword = mergePipelineFeatures(project, { searchIndex: "keyword" } as never);
    expect(keyword).toMatchObject({ embed: false, indexVectors: false, indexKeyword: true });
    expect(keyword.embedding).toEqual(project.embedding);
    expect(searchIndexLevelOfPipeline(keyword)).toBe("keyword");
    const none = mergePipelineFeatures(project, { searchIndex: "none" } as never);
    expect(searchIndexLevelOfPipeline(none)).toBe("none");
    // Back up to hybrid: vectors come back, the keyword-only switch goes.
    const upgraded = mergePipelineFeatures(keyword, { searchIndex: "hybrid" } as never);
    expect(upgraded).toMatchObject({ embed: true, indexVectors: true, indexKeyword: false });
  });
});

describe("Fastest without semantic search", () => {
  it("stays keyword-searchable through text-only rows", () => {
    expect(applyExtractionConfigInput({ quality: "fastest" })).toMatchObject({ embed: false, indexVectors: false, indexKeyword: true });
    expect(applyExtractionConfigInput({ quality: "fastest", readScans: false })).toMatchObject({ embed: false, indexKeyword: true });
    const pipeline = normalizePipelineFeatures({ quality: "fastest" } as never);
    expect(searchIndexLevelOfPipeline(pipeline)).toBe("keyword");
  });

  it("does not default keyword rows when semantic search is chosen, markdown is off, or searchIndex says otherwise", () => {
    expect(applyExtractionConfigInput({ quality: "fastest", readScans: true })).toMatchObject({ embed: true, indexVectors: true });
    expect(applyExtractionConfigInput({ quality: "fastest", readScans: true })).not.toHaveProperty("indexKeyword");
    expect(applyExtractionConfigInput({ quality: "smartest" })).not.toHaveProperty("indexKeyword");
    expect(applyExtractionConfigInput({ quality: "auto" })).not.toHaveProperty("indexKeyword");
    expect(applyExtractionConfigInput({ quality: "fastest", markdownExtraction: false })).toMatchObject({ indexKeyword: false });
    expect(applyExtractionConfigInput({ quality: "fastest", embed: true })).not.toHaveProperty("indexKeyword", true);
    expect(applyExtractionConfigInput({ quality: "fastest", searchIndex: "none" })).toMatchObject({ embed: false, indexKeyword: false, pageIndex: false });
    expect(applyExtractionConfigInput({ quality: "fastest", searchIndex: "hybrid" })).toMatchObject({ embed: true, indexVectors: true, indexKeyword: false });
  });

  it("leaves an explicit embed: false Extract only, and a stored pipeline as it was stored", () => {
    // An explicit embed or indexVectors decides the index: no keyword rows unless asked for.
    expect(applyExtractionConfigInput({ quality: "fastest", embed: false })).not.toHaveProperty("indexKeyword");
    expect(normalizePipelineFeatures({ quality: "fastest", embed: false } as never)).toMatchObject({ embed: false, indexVectors: false, indexKeyword: false });
    expect(normalizePipelineFeatures({ embed: false } as never)).toMatchObject({ embed: false, indexKeyword: false });
    expect(normalizePipelineFeatures({ quality: "fastest", searchIndex: "none" } as never)).toMatchObject({ embed: false, indexKeyword: false, pageIndex: false });
    expect(normalizePipelineFeatures({ quality: "fastest", embed: false, searchIndex: "keyword" } as never)).toMatchObject({ embed: false, indexKeyword: true });
    expect(normalizePipelineFeatures({ quality: "fastest", embed: false, indexKeyword: true } as never)).toMatchObject({ embed: false, indexKeyword: true });
    // A stored row in the new shape (every switch explicit) keeps its meaning when read back.
    const stored = { quality: "fastest", embed: false, indexVectors: false, pageIndex: true };
    expect(normalizeStoredPipelineFeatures(stored as never, "test")).toMatchObject({ embed: false, indexKeyword: false });
    expect(getPipelineStageOrder(normalizeStoredPipelineFeatures(stored as never, "test"))).not.toContain("embed");
    // Fastest with nothing else said still gets keyword search.
    expect(normalizePipelineFeatures({ quality: "fastest" } as never)).toMatchObject({ embed: false, indexKeyword: true });
  });

  it("drops indexKeyword once embed is on, so an upgrade to hybrid leaves one switch", () => {
    const keyword = normalizePipelineFeatures({ searchIndex: "keyword" } as never);
    const upgraded = mergePipelineFeatures(keyword, { embed: true, indexVectors: true });
    expect(upgraded).toMatchObject({ embed: true, indexVectors: true, indexKeyword: false });
    // A later embed: false is Extract only again, not keyword.
    expect(mergePipelineFeatures(upgraded, { embed: false, indexVectors: false })).toMatchObject({ embed: false, indexVectors: false, indexKeyword: false });
    expect(normalizePipelineFeatures({ embed: true, indexKeyword: true } as never).indexKeyword).toBe(false);
  });

  it("keeps an explicit indexKeyword choice", () => {
    expect(applyExtractionConfigInput({ quality: "fastest", indexKeyword: false })).toMatchObject({ indexKeyword: false });
  });
});

describe("pipeline contract", () => {
  it("leaves every existing pipeline as it was", () => {
    expect(defaultPipelineFeatures.indexKeyword).toBe(false);
    const stored = pipelineFeaturesSchema.parse({ embed: true, indexVectors: true });
    expect(stored.indexKeyword).toBe(false);
    expect(searchIndexLevelOfPipeline(stored)).toBe("hybrid");
    expect(pipelineFeaturesSchema.parse({ embed: false, indexVectors: false }).indexKeyword).toBe(false);
    // Without either switch there is no embed stage.
    expect(enabledStages(normalizePipelineFeatures({ embed: false, indexVectors: false }))).not.toContain("embed");
  });

  it("runs the embed stage for embedding or keyword rows, and the index stage only for vectors", () => {
    const embedItem = pipelineStagePlan.find((item) => item.stage === "embed")!;
    const indexItem = pipelineStagePlan.find((item) => item.stage === "index")!;
    const base = defaultPipelineFeatures;
    expect(embedItem.isEnabled({ ...base, embed: true })).toBe(true);
    expect(embedItem.isEnabled({ ...base, embed: false, indexVectors: false, indexKeyword: true })).toBe(true);
    expect(embedItem.isEnabled({ ...base, embed: false, indexVectors: false, indexKeyword: false })).toBe(false);
    expect(indexItem.isEnabled({ ...base, embed: false, indexVectors: false, indexKeyword: true })).toBe(false);
    expect(indexItem.isEnabled({ ...base, embed: true, indexVectors: true })).toBe(true);
  });

  it("keeps indexVectors tied to embed", () => {
    const refused = pipelineFeaturesSchema.safeParse({ embed: false, indexVectors: true, indexKeyword: true });
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error.issues.some((issue) => issue.path.join(".") === "indexVectors")).toBe(true);
  });

  it("lets graph features run on keyword-indexed chunks, and only then without embeddings", () => {
    for (const feature of ["graphRag", "entityIndex", "graphCommunitySummaries"] as const) {
      const keyword = pipelineFeaturesSchema.safeParse({ embed: false, indexVectors: false, indexKeyword: true, [feature]: true });
      expect(keyword.success, feature).toBe(true);
      const nothing = pipelineFeaturesSchema.safeParse({ embed: false, indexVectors: false, indexKeyword: false, [feature]: true });
      expect(nothing.success, feature).toBe(false);
      if (!nothing.success) expect(nothing.error.issues[0]?.message).toMatch(/embed or indexKeyword/);
    }
    const graph = normalizePipelineFeatures({ embed: false, indexVectors: false, indexKeyword: true, entityIndex: true });
    expect(enabledStages(graph)).toEqual(expect.arrayContaining(["embed", "graph-enrich"]));
  });

  it("keeps the summary tree on embeddings and vectors", () => {
    const tree = { summaryTree: { enabled: true } };
    expect(pipelineFeaturesSchema.safeParse({ embed: false, indexVectors: false, indexKeyword: true, ...tree }).success).toBe(false);
    expect(pipelineFeaturesSchema.safeParse({ embed: true, indexVectors: true, ...tree }).success).toBe(true);
  });

  it("derives the level from the switches", () => {
    const hybrid = normalizePipelineFeatures({});
    expect(searchIndexLevelOfPipeline(hybrid)).toBe("hybrid");
    expect(searchIndexLevelOfPipeline({ ...hybrid, graphRag: true })).toBe("deep");
    expect(searchIndexLevelOfPipeline({ ...hybrid, entityIndex: true })).toBe("deep");
    expect(searchIndexLevelOfPipeline({ ...hybrid, graphCommunitySummaries: true })).toBe("deep");
    expect(searchIndexLevelOfPipeline({ ...hybrid, summaryTree: { ...hybrid.summaryTree, enabled: true } })).toBe("deep");
    expect(searchIndexLevelOfPipeline({ ...hybrid, embed: false, indexVectors: false, indexKeyword: true })).toBe("keyword");
    expect(searchIndexLevelOfPipeline({ ...hybrid, embed: false, indexVectors: false, indexKeyword: false })).toBe("none");
    // Embedding without vectors is not searchable from this pipeline.
    expect(searchIndexLevelOfPipeline({ embed: true, indexVectors: false })).toBe("none");
  });
});
