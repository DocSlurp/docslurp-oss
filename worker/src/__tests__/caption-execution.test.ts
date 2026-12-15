import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISTINCT_TEST_PRICING, defaultVisionConfig, installTestPricing, resetPricingProviderForTests } from "@docslurp/shared";

import { captionVisionRoutes, createCaptionExecution } from "../stages/caption-execution.js";

const image = {
  imageBytes: Buffer.from("MVIDIA shipment diagram"),
  mimeType: "image/png",
  policyIdentity: "caption policy with model and prompt v1",
};
const answer = {
  text: "Diagram of a jacket shipment.",
  model: "configured-vision",
  runtime: "openai-compatible",
  provider: "openrouter",
  servedProvider: "upstream",
  outputTokens: 12,
  pageNumber: 7,
};

describe("caption execution", () => {
  it("bounds work while returning items in input order", async () => {
    const execution = createCaptionExecution({ orgId: "org-a", concurrency: 2 });
    const first = deferred<void>();
    const second = deferred<void>();
    const started: number[] = [];
    const items = execution.map([first.promise, second.promise, Promise.resolve()], async (ready, index) => {
      started.push(index);
      await ready;
      return index;
    });

    expect(started).toEqual([0, 1]);
    second.resolve();
    await setImmediate();
    expect(started).toEqual([0, 1, 2]);
    first.resolve();
    await expect(items).resolves.toEqual([0, 1, 2]);
  });

  it.each(["abort", "failure"] as const)("drains active work and stops admitting new jobs on %s", async (kind) => {
    const controller = new AbortController();
    const execution = createCaptionExecution({ orgId: "org-a", signal: controller.signal, concurrency: 2 });
    const blocked = deferred<void>();
    const error = new Error(kind);
    const started: number[] = [];
    const items = execution.map([0, 1, 2], async (id) => {
      started.push(id);
      if (id === 1) await blocked.promise;
      if (id !== 0) return;
      await Promise.resolve();
      if (kind === "abort") controller.abort(error);
      else throw error;
    });
    const settled = vi.fn();
    const rejection = items.catch((reason) => { settled(reason); });
    await setImmediate();
    expect(started).toEqual([0, 1]);
    expect(settled).not.toHaveBeenCalled();
    blocked.resolve();
    await rejection;
    expect(settled).toHaveBeenCalledWith(error);
    expect(started).not.toContain(2);
  });

  it("shares concurrent and later matches with only caption provenance on a hit", async () => {
    const execution = createCaptionExecution({ orgId: "org-a" });
    const ready = deferred<typeof answer>();
    const read = vi.fn(() => ready.promise);
    const first = execution.caption(image, read);
    const duplicate = execution.caption(image, read);
    await setImmediate();
    expect(read).toHaveBeenCalledTimes(1);
    ready.resolve(answer);
    const hit = {
      hit: true, describedTokens: 12, text: answer.text, model: answer.model, runtime: answer.runtime,
      provider: answer.provider, servedProvider: answer.servedProvider,
    };
    await expect(first).resolves.toEqual({ hit: false, output: answer });
    await expect(duplicate).resolves.toEqual(hit);
    await expect(execution.caption(image, read)).resolves.toEqual(hit);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("matches byte and streamed-file identities without retaining the image", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "caption-execution-"));
    try {
      const imagePath = join(scratch, "clip.png");
      await writeFile(imagePath, image.imageBytes);
      const execution = createCaptionExecution({ orgId: "org-a" });
      const read = vi.fn(async () => answer);
      await execution.caption({ imagePath, mimeType: image.mimeType, policyIdentity: image.policyIdentity }, read);
      await expect(execution.caption(image, read)).resolves.toMatchObject({ hit: true });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("refuses reuse across organizations, activity lifetimes, policies, MIME types, and inputs", async () => {
    const read = vi.fn(async () => answer);
    const execution = createCaptionExecution({ orgId: "org-a" });
    await execution.caption(image, read);
    for (const distinct of [
      { ...image, imageBytes: Buffer.from("another diagram") },
      { ...image, mimeType: "image/jpeg" },
      { ...image, policyIdentity: "another configured caption policy" },
    ]) {
      await expect(execution.caption(distinct, read)).resolves.toMatchObject({ hit: false });
    }
    for (const orgId of ["org-a", "org-b", null, " "]) {
      const scope = createCaptionExecution({ orgId });
      await expect(scope.caption(image, read)).resolves.toMatchObject({ hit: false });
      if (!orgId?.trim()) await expect(scope.caption(image, read)).resolves.toMatchObject({ hit: false });
    }
    const { policyIdentity, ...withoutPolicy } = image;
    await expect(execution.caption(withoutPolicy, read)).resolves.toMatchObject({ hit: false });
    await expect(execution.caption(withoutPolicy, read)).resolves.toMatchObject({ hit: false });
    expect(read).toHaveBeenCalledTimes(12);
  });

  it("does not reuse failed, skipped or explicitly nonreusable reads", async () => {
    const execution = createCaptionExecution({ orgId: "org-a" });
    const error = new Error("temporary outage");
    await expect(execution.caption(image, async () => { throw error; })).rejects.toBe(error);
    await expect(execution.caption(image, async () => null)).resolves.toEqual({ hit: false, output: null });
    await expect(execution.caption(image, async () => answer, () => false)).resolves.toMatchObject({ hit: false });
    await expect(execution.caption(image, async () => ({ ...answer, text: "x".repeat(4096) }))).resolves.toMatchObject({ hit: false });
    await expect(execution.caption(image, async () => answer)).resolves.toMatchObject({ hit: false });
    await expect(execution.caption(image, async () => answer)).resolves.toMatchObject({ hit: true });
  });

  it("evicts old captions as the cache fills", async () => {
    const execution = createCaptionExecution({ orgId: "org-a" });
    const read = vi.fn(async () => answer);
    await execution.caption(image, read);
    for (let index = 0; index < 256; index++) {
      await execution.caption({ ...image, imageBytes: Buffer.from(String(index)) }, read);
    }
    await expect(execution.caption(image, read)).resolves.toMatchObject({ hit: false });
    expect(read).toHaveBeenCalledTimes(258);
  });
});

describe("caption routes", () => {
  const configured = {
    ...defaultVisionConfig,
    modelUri: "llm://openrouter/deepseek/deepseek-v4.1-flash-1017",
    remoteFallbackModelUri: defaultVisionConfig.modelUri,
  };
  const originalOnly = { primary: { ...configured, remoteFallbackModelUri: null }, escalation: null };

  beforeEach(() => resetPricingProviderForTests());
  afterEach(() => {
    vi.unstubAllEnvs();
    installTestPricing(DISTINCT_TEST_PRICING);
  });

  it("starts with an eligible, less expensive configured route and permits the original once", () => {
    expect(captionVisionRoutes(configured, "standard")).toEqual({
      primary: { ...originalOnly.primary, modelUri: defaultVisionConfig.modelUri },
      escalation: originalOnly.primary,
    });
  });

  it("keeps the original in a priced service or when hosted models are refused", () => {
    expect(captionVisionRoutes(configured, "local-only")).toEqual(originalOnly);
    vi.stubEnv("DOCSLURP_PRICING_REQUIRED", "1");
    expect(captionVisionRoutes(configured, "standard")).toEqual(originalOnly);
  });

  it("keeps the original when no admitted lower price is known", () => {
    for (const fallback of [null, "llm://openrouter/unknown/model", "llm://openrouter/google/gemini-3.1-flash-lite"]) {
      expect(captionVisionRoutes({ ...configured, remoteFallbackModelUri: fallback }, "standard")).toEqual(originalOnly);
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
