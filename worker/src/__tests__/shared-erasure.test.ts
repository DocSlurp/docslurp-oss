import { describe, expect, it } from "vitest";
import { createErasureSharing, type ErasureBatch } from "../db/shared-erasure.js";

/** Passes that stop until told to go on, recording what each one covered. */
function harness() {
  const sharing = createErasureSharing();
  const passes: Array<{ ids?: string[]; batch: ErasureBatch; finish: (error?: Error) => void }> = [];
  const erase = (key: string, ids: string[], waitMs = 60) => sharing.erase(key, ids, waitMs, (batch) =>
    new Promise((resolve, reject) => { passes.push({ batch, finish: (error) => error ? reject(error) : resolve() }); }));
  return { sharing, passes, erase };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("shared erasure passes", () => {
  it("takes callers until the delete, then collects everyone later into one following pass", async () => {
    const { sharing, passes, erase } = harness();
    const done: string[] = [];
    const track = (name: string, work: Promise<unknown>) => work.then(() => done.push(name));
    const all = [track("a", erase("t", ["a"])), track("b", erase("t", ["b", "a"]))];
    await settle();
    all.push(track("c", erase("t", ["c"], 5)));
    expect(passes).toHaveLength(1);
    expect(passes[0]!.batch.waitMs()).toBe(5);
    expect(passes[0]!.batch.close()).toEqual(["a", "b", "c"]);

    // The delete is committed: its compaction must not vouch for these.
    all.push(track("d", erase("t", ["d"])), track("e", erase("t", ["e"])));
    await settle();
    expect(passes).toHaveLength(1);
    passes[0]!.finish();
    await settle();
    expect(done.sort()).toEqual(["a", "b", "c"]);
    expect(passes).toHaveLength(2);
    expect(passes[1]!.batch.close()).toEqual(["d", "e"]);
    expect(passes[1]!.batch.callers()).toBe(2);
    passes[1]!.finish();
    await Promise.all(all);
    await settle();
    expect(sharing.activeTables()).toBe(0);
  });

  it("rejects every caller of a failed pass and still runs the next one", async () => {
    const { passes, erase } = harness();
    const failed = Promise.allSettled([erase("t", ["a"]), erase("t", ["b"])]);
    await settle();
    passes[0]!.batch.close();
    const next = erase("t", ["c"]);
    passes[0]!.finish(new Error("compaction failed"));
    expect((await failed).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    await settle();
    expect(passes[1]!.batch.close()).toEqual(["c"]);
    passes[1]!.finish();
    await next;
  });

  it("does not hold one table up for another", async () => {
    const { passes, erase } = harness();
    const work = [erase("t1", ["a"]), erase("t2", ["b"])];
    await settle();
    expect(passes).toHaveLength(2);
    for (const pass of passes) pass.finish();
    await Promise.all(work);
  });
});
