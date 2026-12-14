import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MalwareScanResult } from "../tools/runner.js";
import { MalwareScanBatcher, quarantineBatchMaxFiles, quarantineConcurrency, quarantineScanBatchSettings } from "./scan-batcher.js";
import { eachDocument, formatDetectConcurrency } from "../stages/format-detect.js";
import type { Document } from "../models.js";

const verdict = (source: string) => ({ status: source.includes("infected") ? "infected" : "clean", stdout: source } as unknown as MalwareScanResult);

describe("malware scan batcher", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("sends a full batch at once and the rest after the window, each caller getting its own file's verdict", async () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const batcher = new MalwareScanBatcher(async (items) => { batches.push(items.map((i) => i.source)); return items.map((i) => verdict(i.source)); }, { maxFiles: 2, windowMs: 250 });
    const a = batcher.scan("/t/a"), b = batcher.scan("/t/infected"), c = batcher.scan("/t/c");
    expect(batches).toEqual([["/t/a", "/t/infected"]]);
    await vi.advanceTimersByTimeAsync(250);
    expect(batches).toEqual([["/t/a", "/t/infected"], ["/t/c"]]);
    expect((await Promise.all([a, b, c])).map((r) => [r.stdout, r.status])).toEqual([["/t/a", "clean"], ["/t/infected", "infected"], ["/t/c", "clean"]]);
  });

  it("a batch answer of the wrong length is an error for every file, never a verdict", async () => {
    const batcher = new MalwareScanBatcher(async (items) => items.slice(1).map((i) => verdict(i.source)), { maxFiles: 2, windowMs: 0 });
    const results = await Promise.allSettled([batcher.scan("/t/a"), batcher.scan("/t/b")]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  });

  it("is on by default; off and bounds come from the environment", () => {
    expect(quarantineScanBatchSettings({})).toEqual({ enabled: true, maxFiles: 32, windowMs: 250, maxFileBytes: 32 * 1024 * 1024 });
    expect(quarantineScanBatchSettings({ DOCSLURP_QUARANTINE_SCAN_BATCH: "off", DOCSLURP_QUARANTINE_SCAN_BATCH_MAX: "1000" })).toMatchObject({ enabled: false, maxFiles: 32 });
  });
  it("removes a pre-flush aborted entry without flushing it into a shared batch, and lets already-flushed batches settle safely (DD-7)", async () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>((resolve) => { releaseBatch = resolve; });
    const batcher = new MalwareScanBatcher(async (items) => {
      batches.push(items.map((i) => i.source));
      if (batches.length === 2) await batchGate;
      return items.map((i) => verdict(i.source));
    }, { maxFiles: 3, windowMs: 200 });

    // Pre-aborted signal rejects immediately without enqueuing.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error("already gone"));
    await expect(batcher.scan("/t/pre-aborted", undefined, alreadyAborted.signal)).rejects.toThrow("already gone");
    expect(batches).toEqual([]);

    // Pre-flush abort removes only the aborted entry; sibling still flushes after window.
    const c1 = new AbortController();
    const p1 = batcher.scan("/t/aborted-in-queue", undefined, c1.signal);
    const p2 = batcher.scan("/t/healthy");
    c1.abort(new Error("inspect failed"));
    await expect(p1).rejects.toThrow("inspect failed");
    await vi.advanceTimersByTimeAsync(200);
    expect((await p2).stdout).toBe("/t/healthy");
    expect(batches).toEqual([["/t/healthy"]]);

    // Post-flush abort does NOT cancel or break the in-flight batch for siblings.
    const c3 = new AbortController();
    const p3 = batcher.scan("/t/flushed-a", undefined, c3.signal);
    const p4 = batcher.scan("/t/flushed-b");
    const p5 = batcher.scan("/t/flushed-c");
    expect(batches).toHaveLength(2);
    c3.abort(new Error("late abort"));
    releaseBatch();
    expect((await Promise.all([p3, p4, p5])).map((r) => r.stdout)).toEqual(["/t/flushed-a", "/t/flushed-b", "/t/flushed-c"]);
  });
});

describe("quarantine concurrency (DOCSLURP_QUARANTINE_CONCURRENCY)", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("falls back to the document concurrency when unset or invalid (warning once per value); accepts 1 to 64", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(quarantineConcurrency(4, {})).toBe(4);
    expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: "" })).toBe(4);
    expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: " " })).toBe(4);
    expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: "16" })).toBe(16);
    expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: "1" })).toBe(1);
    expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: "64" })).toBe(64);
    expect(warn).not.toHaveBeenCalled();
    for (const bad of ["0", "65", "-1", "-3", "abc", "1.5", "16.5", "100"]) {
      expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: bad })).toBe(4);
    }
    const afterFirst = warn.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    // Repeated invalid values do not spam warnings.
    expect(quarantineConcurrency(4, { DOCSLURP_QUARANTINE_CONCURRENCY: "abc" })).toBe(4);
    expect(warn).toHaveBeenCalledTimes(afterFirst);
  });

  it("caps a batch at the smaller of the batch maximum, stage concurrency, and document count, never below 2 (DD-6)", () => {
    expect(quarantineBatchMaxFiles(32, 4)).toBe(4);
    expect(quarantineBatchMaxFiles(32, 16)).toBe(16);
    expect(quarantineBatchMaxFiles(32, 64)).toBe(32);
    expect(quarantineBatchMaxFiles(32, 1)).toBe(2);
    expect(quarantineBatchMaxFiles(32, 16, 4)).toBe(4);
    expect(quarantineBatchMaxFiles(32, 16, 12)).toBe(12);
    expect(quarantineBatchMaxFiles(32, 4, 12)).toBe(4);
  });

  it("a batcher sized from concurrency 16 sends 12 files in one command where concurrency 4 needed three", async () => {
    for (const [concurrency, expected] of [[16, [12]], [4, [4, 4, 4]]] as const) {
      const sizes: number[] = [];
      const batcher = new MalwareScanBatcher(async (items) => { sizes.push(items.length); return items.map((i) => verdict(i.source)); }, { maxFiles: quarantineBatchMaxFiles(32, concurrency), windowMs: 0 });
      await Promise.all(Array.from({ length: 12 }, (_, i) => batcher.scan(`/t/${i}`)));
      expect(sizes).toEqual(expected);
    }
  });

  it("each caller gets its own wait and the batch size on its own verdict, keeping the scan's lease and exec", async () => {
    vi.useFakeTimers();
    const batcher = new MalwareScanBatcher(async (items) => items.map((i) => ({ ...verdict(i.source), timings: { leaseMs: 5, execMs: 9, batchSize: items.length } })), { maxFiles: 8, windowMs: 100 });
    const first = batcher.scan("/t/a");
    await vi.advanceTimersByTimeAsync(40);
    const second = batcher.scan("/t/b");
    await vi.advanceTimersByTimeAsync(60);
    expect((await first).timings).toEqual({ batchWaitMs: 100, leaseMs: 5, execMs: 9, batchSize: 2 });
    expect((await second).timings).toEqual({ batchWaitMs: 60, leaseMs: 5, execMs: 9, batchSize: 2 });
  });

  it("runs flush inside the surviving sibling's AsyncLocalStorage when the timer opener aborts pre-flush", async () => {
    vi.useFakeTimers();
    const als = new AsyncLocalStorage<string>();
    const observedContexts: Array<string | undefined> = [];
    const batcher = new MalwareScanBatcher(async (items) => {
      observedContexts.push(als.getStore());
      return items.map((item) => verdict(item.source));
    }, { windowMs: 100, maxFiles: 4 });

    const openerAbort = new AbortController();
    const opener = als.run("doc-1-exited", () => batcher.scan("/tmp/a.pdf", undefined, openerAbort.signal));
    const sibling = als.run("doc-2-live", () => batcher.scan("/tmp/b.pdf"));

    openerAbort.abort(new Error("doc-1 inspect failed"));
    await expect(opener).rejects.toThrow("doc-1 inspect failed");

    await vi.advanceTimersByTimeAsync(100);
    expect((await sibling).status).toBe("clean");
    expect(observedContexts).toEqual(["doc-2-live"]);
  });
});

describe("format-detect concurrency (DOCSLURP_FORMAT_DETECT_CONCURRENCY)", () => {
  const docs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d${i}` }) as Document);

  it("runs up to the bound at once (default 8; 1 is one after another)", async () => {
    expect(formatDetectConcurrency({})).toBe(8);
    expect(formatDetectConcurrency({ DOCSLURP_FORMAT_DETECT_CONCURRENCY: "1" })).toBe(1);
    expect(formatDetectConcurrency({ DOCSLURP_FORMAT_DETECT_CONCURRENCY: "99" })).toBe(8);
    for (const bound of [1, 8]) {
      let active = 0, peak = 0;
      const seen: string[] = [];
      await eachDocument(docs(20), bound, async (d) => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 2)); seen.push(d.id); active--; });
      expect(peak).toBe(bound);
      expect(seen).toHaveLength(20);
    }
  });

  it("after a failure starts no further document, lets running ones finish, then throws the first error", async () => {
    const started: string[] = [];
    let running = 0;
    const done = eachDocument(docs(10), 3, async (d) => {
      started.push(d.id); running++;
      await new Promise((r) => setTimeout(r, d.id === "d1" ? 1 : 10));
      running--;
      if (d.id === "d1") throw new Error("unfunded");
    });
    await expect(done).rejects.toThrow("unfunded");
    expect(running).toBe(0);
    expect(started.length).toBeLessThan(10);
  });
});
