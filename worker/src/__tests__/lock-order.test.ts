import { describe, expect, it } from "vitest";

import { documentIndexConfigHashes, orderVectorIndexes, sortedKeys } from "../db/lock-order.js";
import type { VectorIndex } from "../pipeline/pipeline.js";

function vector(documentId: string, overrides: Partial<VectorIndex> = {}): VectorIndex {
  return { documentId, backend: "lancedb", bucket: "b", path: `p/${documentId}`, embeddingModel: "m", dimension: 768, ...overrides };
}

/** Deterministic Fisher-Yates (LCG), so a failure reproduces. */
function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const key = (v: VectorIndex) => `${v.documentId}|${v.backend}|${v.embeddingModel}|${v.dimension}`;

describe("lock order for multi-row writes", () => {
  it("sorts vector registrations by the vector_indexes conflict key", () => {
    const arrival = [
      vector("doc-c"),
      vector("doc-a", { dimension: 1024 }),
      vector("doc-b", { backend: "pgvector" }),
      vector("doc-a"),
      vector("doc-b"),
      vector("doc-a", { embeddingModel: "l" }),
    ];
    expect(orderVectorIndexes(arrival).map(key)).toEqual([
      "doc-a|lancedb|l|768",
      "doc-a|lancedb|m|768",
      "doc-a|lancedb|m|1024",
      "doc-b|lancedb|m|768",
      "doc-b|pgvector|m|768",
      "doc-c|lancedb|m|768",
    ]);
  });

  it("gives every arrival order the same statement order", () => {
    const rows = Array.from({ length: 40 }, (_, index) => vector(`doc-${(index * 7919) % 40}`, { dimension: 256 * (1 + (index % 3)) }));
    const forward = orderVectorIndexes(rows).map(key);
    const reversed = orderVectorIndexes([...rows].reverse()).map(key);
    const shuffled = orderVectorIndexes(shuffle(rows, 42)).map(key);
    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
  });

  it("keeps one row per conflict key, the last registration winning (one statement may touch a key once)", () => {
    const ordered = orderVectorIndexes([vector("doc-a", { path: "old" }), vector("doc-b"), vector("doc-a", { path: "new" })]);
    expect(ordered.map((v) => [v.documentId, v.path])).toEqual([["doc-a", "new"], ["doc-b", "p/doc-b"]]);
  });

  it("orders index config hash updates by document id, last hash winning", () => {
    expect(documentIndexConfigHashes([
      vector("doc-z", { indexConfigHash: "z1" }),
      vector("doc-a", { indexConfigHash: "a1" }),
      vector("doc-m"),
      vector("doc-a", { indexConfigHash: "a2", dimension: 1024 }),
    ])).toEqual([["doc-a", "a2"], ["doc-z", "z1"]]);
  });

  it("sorts ids by code unit, not locale", () => {
    expect(sortedKeys(["b", "B", "a", "_", "a"])).toEqual(["B", "_", "a", "b"]);
  });
});
