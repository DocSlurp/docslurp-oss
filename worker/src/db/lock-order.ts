import type { VectorIndex } from "../pipeline/pipeline.js";

/**
 * Lock order for multi-row writes.
 *
 * Postgres locks the rows of a multi-row INSERT ... ON CONFLICT DO UPDATE or
 * UPDATE ... FROM unnest(...) one at a time, in the order it reaches them. Two
 * transactions that write overlapping keys in different orders each hold a row
 * the other wants: `deadlock detected` (40P01), after `deadlock_timeout` with
 * every lock held. On 2026-12-05 a burst of concurrent benchmark runs did this on
 * vector_indexes, whose rows arrived in completion order, and the lock queues
 * that built behind the victims spread to documents and the connection pool.
 *
 * Every writer that can overlap sorts its keys with the helpers here, so
 * overlapping writers queue on the first shared key instead of crossing.
 */

/** Total order on strings by UTF-16 code unit: deterministic in every process, independent of locale. */
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** vector_indexes' conflict key: (document_id, backend, embedding_model, dimension). */
function vectorConflictKey(vector: VectorIndex): [string, string, string, number] {
  return [vector.documentId, vector.backend, vector.embeddingModel, vector.dimension];
}

function compareVectorIndexes(a: VectorIndex, b: VectorIndex): number {
  const [ad, ab, am, adim] = vectorConflictKey(a);
  const [bd, bb, bm, bdim] = vectorConflictKey(b);
  return compareKeys(ad, bd) || compareKeys(ab, bb) || compareKeys(am, bm) || adim - bdim;
}

/**
 * One registration per conflict key (the last one wins, as sequential upserts
 * would leave it; a single statement that touches a key twice fails with
 * "ON CONFLICT DO UPDATE command cannot affect row a second time"), sorted by
 * the conflict key.
 */
export function orderVectorIndexes(vectors: readonly VectorIndex[]): VectorIndex[] {
  const latest = new Map<string, VectorIndex>();
  for (const vector of vectors) latest.set(JSON.stringify(vectorConflictKey(vector)), vector);
  return [...latest.values()].sort(compareVectorIndexes);
}

/**
 * documents.index_config_hash updates for these registrations, sorted by
 * document id. The last registration with a hash wins per document.
 */
export function documentIndexConfigHashes(vectors: readonly VectorIndex[]): Array<[documentId: string, hash: string]> {
  const hashes = new Map<string, string>();
  for (const vector of vectors) if (vector.indexConfigHash) hashes.set(vector.documentId, vector.indexConfigHash);
  return [...hashes.entries()].sort(([a], [b]) => compareKeys(a, b));
}

/** Distinct ids in lock order. */
export function sortedKeys(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort(compareKeys);
}
