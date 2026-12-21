import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document } from "../models.js";
import { SandboxInfrastructureError } from "../sandbox/types.js";
import { runDocuments } from "./checkpoints.js";
import type { WorkflowState } from "./pipeline.js";
import { remoteImageConcurrency } from "./remote-image-concurrency.js";
import { remoteImageLane } from "./remote-image-lane.js";

const MB = 1024 * 1024;
const doc = (id: string, extra: Partial<Document> = {}) => ({ id, pageCount: 1, sourceBytes: MB, ...extra }) as Document;
const state = (formats: Record<string, string> = {}, docConcurrency = 4) => ({
  docConcurrency, artifactLedger: { readDocument: (id: string) => formats[id] ?? "image" },
}) as unknown as WorkflowState;
const env = (value?: string, mode = "vm") => ({ DOCSLURP_OCR_MODE: mode, ...(value === undefined ? {} : { DOCSLURP_EXTRACT_IMAGE_CONCURRENCY: value }) });

afterEach(() => { vi.restoreAllMocks(); });

describe("remoteImageLane", () => {
  it("is off by default, on an invalid value, and wherever OCR runs on this host", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(remoteImageLane(state(), undefined, env(), 64_000 * MB)).toBeUndefined();
    expect(remoteImageLane(state(), undefined, env("16", "local"), 64_000 * MB)).toBeUndefined();
    for (const bad of ["0", "33", "4.5", "wide"]) expect(remoteImageConcurrency(env(bad))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(4);
    expect(remoteImageLane(state(), undefined, env("16"), 64_000 * MB)?.concurrency).toBe(16);
  });

  it("takes at most half of the free memory, and gives way to the ordinary slots when that is no wider", () => {
    expect(remoteImageLane(state(), undefined, env("16"), 2_000 * MB)?.concurrency).toBe(10);
    expect(remoteImageLane(state(), undefined, env("16"), 800 * MB)).toBeUndefined();
    expect(remoteImageLane(state(), undefined, env("4"), 64_000 * MB)).toBeUndefined();
  });

  it("holds only single images of a known, bounded size", () => {
    const lane = remoteImageLane(state({ pdf: "pdf" }), undefined, env("16"), 64_000 * MB)!;
    expect(lane.member(doc("image"))).toBe(true);
    expect(lane.member(doc("pdf"))).toBe(false);
    expect(lane.member(doc("frames", { pageCount: 2 }))).toBe(false);
    expect(lane.member(doc("large", { sourceBytes: 33 * MB }))).toBe(false);
    expect(lane.member(doc("unknown", { sourceBytes: null }))).toBe(false);
  });
});

describe("runDocuments with a lane", () => {
  /** Runs until released; records how many of each kind ran at once. */
  function tracked() {
    const running = { pdf: 0, img: 0 }, peak = { pdf: 0, img: 0 };
    return { peak, run: async (document: Document) => {
      const kind = document.id.startsWith("pdf") ? "pdf" : "img";
      running[kind] += 1; peak[kind] = Math.max(peak[kind], running[kind]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running[kind] -= 1;
      return document.id;
    } };
  }
  const mixed = Array.from({ length: 30 }, (_, i) => doc(i % 3 === 0 ? `pdf-${i}` : `img-${i}`));
  const lane = (concurrency: number) => ({ concurrency, member: (document: Document) => document.id.startsWith("img") });

  it("bounds each lane on its own and keeps the results in document order", async () => {
    for (const ordinary of [1, 2]) {
      const { peak, run } = tracked();
      expect(await runDocuments(mixed, ordinary, run, lane(8))).toEqual(mixed.map((document) => document.id));
      expect(peak).toEqual({ pdf: ordinary, img: 8 });
    }
  });

  it("without a lane, or without members, runs exactly the ordinary slots", async () => {
    const images = tracked();
    await runDocuments(mixed, 3, images.run);
    expect(images.peak.pdf + images.peak.img).toBeLessThanOrEqual(6);
    let running = 0, peak = 0;
    await runDocuments(mixed, 1, async () => { peak = Math.max(peak, ++running); await Promise.resolve(); running -= 1; }, { concurrency: 8, member: () => false });
    expect(peak).toBe(1);
  });

  it("an infrastructure failure in one lane lets running documents finish and starts no more in either", async () => {
    const started: string[] = [], finished: string[] = [];
    const failure = new SandboxInfrastructureError("sandbox gone");
    await expect(runDocuments(mixed, 1, async (document) => {
      started.push(document.id);
      if (document.id === "img-1") throw failure;
      await new Promise((resolve) => setTimeout(resolve, 10));
      finished.push(document.id);
    }, lane(4))).rejects.toBe(failure);
    expect(started).toHaveLength(5);
    expect(finished).toHaveLength(4);
  });
});

describe("the lane's process-wide memory budget", () => {
  const images = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => doc(`${prefix}-${i}`));

  it("bounds the images of all activities together, and still runs both", async () => {
    // Half of 2,000 MB at 96 MB an image: ten, for the process.
    const lanes = [0, 1].map(() => remoteImageLane(state(), undefined, env("16"), 2_000 * MB)!);
    let running = 0, peak = 0;
    const run = async (document: Document) => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return document.id;
    };
    const [a, b] = [images("a", 30), images("b", 30)];
    const results = await Promise.all([runDocuments(a, 4, run, lanes[0]), runDocuments(b, 4, run, lanes[1])]);
    expect(results).toEqual([a.map((document) => document.id), b.map((document) => document.id)]);
    expect(peak).toBe(10);
  });

  it("a cancelled activity stops waiting at once, starts nothing more and leaves no place taken", async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const first = runDocuments(images("first", 10), 4, () => held, remoteImageLane(state(), undefined, env("16"), 2_000 * MB));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const abort = new AbortController();
    const started: string[] = [];
    const cancelled = runDocuments(images("cancelled", 20), 4, async (document) => { started.push(document.id); }, remoteImageLane(state(), abort.signal, env("16"), 2_000 * MB));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reason = new Error("cancelled");
    abort.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    finish();
    await first;
    expect(started).toEqual([]);
    // Every place is free again.
    let running = 0, peak = 0;
    await runDocuments(images("next", 30), 4, async () => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    }, remoteImageLane(state(), undefined, env("16"), 2_000 * MB));
    expect(peak).toBe(10);
  });
});
