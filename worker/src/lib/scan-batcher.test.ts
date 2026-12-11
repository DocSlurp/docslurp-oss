import { afterEach, describe, expect, it, vi } from "vitest";

import type { MalwareScanResult } from "../tools/runner.js";
import { MalwareScanBatcher, quarantineScanBatchSettings } from "./scan-batcher.js";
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
