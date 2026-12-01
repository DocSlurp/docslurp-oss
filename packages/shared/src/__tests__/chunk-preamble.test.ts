import { describe, expect, it } from "vitest";

import { analyzePipelineChange, changedIndexIdentitySettings, contextualPreambleTwin, indexConfigHash, indexConfigOf } from "../config-change.js";
import { sha256Hex } from "../hash.js";
import {
  defaultPipelineFeatures,
  mergePipelineFeatures,
  normalizePipelineFeatures,
  resolveChunkPreamble,
  type PipelineFeatures,
} from "../index.js";

const stored = (patch: Record<string, unknown>) => normalizePipelineFeatures({ ...defaultPipelineFeatures, ...patch } as never);

/** The identity hash as computed before chunk preamble modes existed. */
function legacyHash(features: PipelineFeatures): string {
  const config = indexConfigOf(features);
  const { chunking } = config;
  return sha256Hex(JSON.stringify([
    config.embeddingModel,
    config.dims,
    [chunking.chunkOverlap, chunking.contextualChunkPreambles, chunking.lateChunking, chunking.lateChunkingWindow],
    [...config.vectorBackends].sort(),
    ["normalization-v1", config.normalize ?? null],
  ])).slice(0, 32);
}

describe("chunk preamble modes", () => {
  it("embeds every project with structural preambles, legacy stored configs included", () => {
    expect(resolveChunkPreamble(stored({}))).toBe("structural");
    expect(resolveChunkPreamble(stored({ contextualChunkPreambles: true }))).toBe("structural");
    expect(resolveChunkPreamble({ contextualChunkPreambles: true })).toBe("structural");
    expect(resolveChunkPreamble({})).toBe("structural");
    // The retired mode is accepted on input and stored as structural.
    const contextual = stored({ chunkPreamble: "contextual" });
    expect(contextual.chunkPreamble).toBe("structural");
    expect(contextual.contextualChunkPreambles).toBe(true);
  });

  it("keeps preambles off where a project turned them off", () => {
    expect(resolveChunkPreamble(stored({ contextualChunkPreambles: false }))).toBe("none");
    const none = stored({ chunkPreamble: "none" });
    expect(resolveChunkPreamble(none)).toBe("none");
    expect(none.contextualChunkPreambles).toBe(false);
    // `none` keeps its pre-mode identity: those projects need no re-index.
    expect(indexConfigHash(indexConfigOf(none))).toBe(legacyHash(stored({ contextualChunkPreambles: false })));
    expect(indexConfigHash(indexConfigOf(stored({ contextualChunkPreambles: false })))).toBe(legacyHash(stored({ contextualChunkPreambles: false })));
  });

  it("moves legacy contextual configs to the structural identity, and the twin names the identity their documents carry", () => {
    const legacy = stored({ contextualChunkPreambles: true });
    const config = indexConfigOf(legacy);
    expect(indexConfigHash(config)).toBe(indexConfigHash(indexConfigOf(stored({ chunkPreamble: "structural" }))));
    expect(indexConfigHash(config)).not.toBe(legacyHash(legacy));
    const twin = contextualPreambleTwin(config);
    expect(twin && indexConfigHash(twin)).toBe(legacyHash(legacy));
    expect(twin?.embeddingModel).toBe(config.embeddingModel);
    expect(contextualPreambleTwin(indexConfigOf(stored({ chunkPreamble: "none" })))).toBeNull();
  });

  it("requires a re-index to turn preambles on or off", () => {
    const before = stored({});
    expect(changedIndexIdentitySettings(before, mergePipelineFeatures(before, { chunkPreamble: "structural" } as never))).toEqual([]);
    const after = mergePipelineFeatures(before, { chunkPreamble: "none" } as never);
    expect(resolveChunkPreamble(after)).toBe("none");
    expect(changedIndexIdentitySettings(before, after)).toEqual(["chunkPreamble"]);
    expect(analyzePipelineChange(before, after, { documents: 3, pages: 10 }).kind).toMatch(/^reindex/);
  });

  it("lets an older client's boolean decide whether preambles are on", () => {
    const none = stored({ chunkPreamble: "none" });
    expect(resolveChunkPreamble(mergePipelineFeatures(none, { contextualChunkPreambles: true } as never))).toBe("structural");
    const structural = stored({ chunkPreamble: "structural" });
    expect(resolveChunkPreamble(mergePipelineFeatures(structural, { contextualChunkPreambles: false } as never))).toBe("none");
    // An echoed `true` (what a structural project now reports) keeps structural.
    expect(resolveChunkPreamble(mergePipelineFeatures(structural, { contextualChunkPreambles: structural.contextualChunkPreambles } as never))).toBe("structural");
    expect(resolveChunkPreamble(mergePipelineFeatures(structural, { summarize: true } as never))).toBe("structural");
  });
});
