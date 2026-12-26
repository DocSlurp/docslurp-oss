/** What one shared pass works on. */
export type ErasureBatch = {
  /**
   * Ends the batch and returns every document in it. Call it immediately before the delete commit: whoever asks later
   * goes into the next batch, because this one's compaction could start before their rows are deleted.
   */
  close(): string[];
  /** The shortest lease wait any caller allows. Read it at each use: a caller may join until close(). */
  waitMs(): number;
  callers(): number;
};

type OpenBatch = { ids: Set<string>; waitMs: number; callers: number; done: Promise<void | "missing"> };

/**
 * Lets erasures of one table that overlap in this process share a pass (one delete commit, one compaction).
 *
 * An erasure has to compact the table and prune its history before it may report success, and that takes as long for one
 * document as for hundreds. Cleanup sweeps overlap, so separate passes queue up behind one another on a busy table until
 * they outlast their lease wait and conflict. Here at most one pass runs per table and at most one more waits, whatever
 * the number of callers.
 *
 * Every caller gets the outcome of the pass its documents were in: a failed pass rejects for all of them, and each
 * keeps its durable cleanup rows. The pass itself is the first caller's `run`.
 */
export function createErasureSharing() {
  const tables = new Map<string, { tail: Promise<unknown>; open: OpenBatch | null }>();
  return {
    erase(
      key: string, documentIds: readonly string[], waitMs: number, run: (batch: ErasureBatch) => Promise<void | "missing">,
    ): Promise<void | "missing"> {
      const table = tables.get(key) ?? { tail: Promise.resolve(), open: null };
      tables.set(key, table);
      if (table.open) {
        for (const id of documentIds) table.open.ids.add(id);
        table.open.waitMs = Math.min(table.open.waitMs, waitMs);
        table.open.callers += 1;
        return table.open.done;
      }
      const batch: OpenBatch = { ids: new Set(documentIds), waitMs, callers: 1, done: Promise.resolve() };
      const close = () => {
        if (table.open === batch) table.open = null;
        return [...batch.ids];
      };
      table.open = batch;
      batch.done = table.tail.then(async () => {
        try {
          return await run({ close, waitMs: () => batch.waitMs, callers: () => batch.callers });
        } finally {
          // A pass that ended before its delete (missing table, failed connection) takes no more callers either.
          close();
        }
      });
      const tail = batch.done.catch(() => undefined).then(() => {
        if (table.tail === tail) tables.delete(key);
      });
      table.tail = tail;
      return batch.done;
    },
    activeTables(): number { return tables.size; },
  };
}
