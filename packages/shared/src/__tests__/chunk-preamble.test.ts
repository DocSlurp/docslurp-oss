import { describe, expect, it } from "vitest";

import { analyzePipelineChange, changedIndexIdentitySettings, indexConfigHash, indexConfigOf } from "../config-change.js";
import { sha256Hex } from "../hash.js";
import {
  defaultPipelineFeatures,
  mergePipelineFeatures,
  normalizePipelineFeatures,
  pipelineVersionFeatures,
  readStoredPipelineSettings,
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
  it("keeps configs stored before chunkPreamble on their old behavior and index identity", () => {
    const on = stored({ contextualChunkPreambles: true });
    const off = stored({ contextualChunkPreambles: false });
    expect(on.chunkPreamble).toBeUndefined();
    expect(resolveChunkPreamble(on)).toBe("contextual");
    expect(resolveChunkPreamble(off)).toBe("none");
    expect(indexConfigHash(indexConfigOf(on))).toBe(legacyHash(on));
    expect(indexConfigHash(indexConfigOf(off))).toBe(legacyHash(off));
  });

  it("gives structural its own index identity, while explicit contextual and none hash like the old booleans", () => {
    const structural = stored({ chunkPreamble: "structural" });
    expect(structural.contextualChunkPreambles).toBe(false);
    const hashes = new Set([stored({}), stored({ contextualChunkPreambles: false }), structural].map((f) => indexConfigHash(indexConfigOf(f))));
    expect(hashes.size).toBe(3);
    expect(indexConfigHash(indexConfigOf(stored({ chunkPreamble: "contextual" })))).toBe(legacyHash(stored({})));
    expect(indexConfigHash(indexConfigOf(stored({ chunkPreamble: "none" })))).toBe(legacyHash(stored({ contextualChunkPreambles: false })));
  });

  it("requires a re-index to move between modes", () => {
    const before = stored({});
    const after = mergePipelineFeatures(before, { chunkPreamble: "structural" } as never);
    expect(resolveChunkPreamble(after)).toBe("structural");
    expect(changedIndexIdentitySettings(before, after)).toEqual(["chunkPreamble"]);
    expect(analyzePipelineChange(before, after, { documents: 3, pages: 10 }).kind).toMatch(/^reindex/);
  });

  it("uses explicit modes over conflicting booleans and versions equivalent chunks alike", () => {
    for (const [mode, legacy] of [["contextual", true], ["none", false]] as const) {
      const previous = stored({ contextualChunkPreambles: legacy });
      const explicit = { ...previous, contextualChunkPreambles: !legacy, chunkPreamble: mode };
      expect(indexConfigOf(explicit)).toEqual(indexConfigOf(previous));
      expect(JSON.stringify(pipelineVersionFeatures(explicit))).toBe(JSON.stringify(pipelineVersionFeatures(previous)));
    }
    expect(pipelineVersionFeatures(stored({ chunkPreamble: "structural" }))).toHaveProperty("chunkPreamble", "structural");
  });

  it("lets an older client's changed boolean set the mode and preserves structural on an echo", () => {
    const structural = stored({ chunkPreamble: "structural" });
    const on = mergePipelineFeatures(structural, { contextualChunkPreambles: true } as never);
    expect(resolveChunkPreamble(on)).toBe("contextual");
    const echoed = mergePipelineFeatures(structural, { contextualChunkPreambles: false, summarize: true });
    expect(resolveChunkPreamble(echoed)).toBe("structural");
    expect(changedIndexIdentitySettings(structural, echoed)).toEqual([]);
    expect(resolveChunkPreamble(mergePipelineFeatures(on, { contextualChunkPreambles: false }))).toBe("none");
    expect(resolveChunkPreamble(mergePipelineFeatures(structural, { chunkPreamble: "none" }))).toBe("none");
  });

  it("defaults to contextual and repairs an invalid stored mode to none", () => {
    expect(resolveChunkPreamble(normalizePipelineFeatures(null))).toBe("contextual");
    const repaired = readStoredPipelineSettings({ contextualChunkPreambles: true, chunkPreamble: "invalid" });
    expect(resolveChunkPreamble(repaired.features)).toBe("none");
    expect(repaired.repairs).toContainEqual({ path: "pipeline.chunkPreamble", reason: "restricted" });
  });
});
