import { describe, expect, it } from "vitest";

import { analyzePipelineChange, changedIndexIdentitySettings, indexConfigHash, indexConfigOf } from "../config-change.js";
import { sha256Hex } from "../hash.js";
import {
  defaultPipelineFeatures,
  mergePipelineFeatures,
  normalizePipelineFeatures,
  resolveChunkPreamble,
  withNewProjectChunkPreamble,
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

  it("lets an older client's boolean toggle decide the mode on a project that stores chunkPreamble", () => {
    const structural = stored({ chunkPreamble: "structural" });
    const on = mergePipelineFeatures(structural, { contextualChunkPreambles: true } as never);
    expect(resolveChunkPreamble(on)).toBe("contextual");
    const off = mergePipelineFeatures(structural, { contextualChunkPreambles: false } as never);
    expect(resolveChunkPreamble(off)).toBe("none");
    // An unrelated override leaves the stored mode alone.
    expect(resolveChunkPreamble(mergePipelineFeatures(structural, { summarize: true } as never))).toBe("structural");
  });

  it("creates new projects with structural preambles unless the request or a seed chose otherwise", () => {
    expect(resolveChunkPreamble(withNewProjectChunkPreamble(stored({})))).toBe("structural");
    expect(resolveChunkPreamble(withNewProjectChunkPreamble(stored({}), { contextualChunkPreambles: true }))).toBe("contextual");
    expect(resolveChunkPreamble(withNewProjectChunkPreamble(stored({ contextualChunkPreambles: false })))).toBe("none");
    expect(resolveChunkPreamble(withNewProjectChunkPreamble(stored({ chunkPreamble: "contextual" })))).toBe("contextual");
  });
});
