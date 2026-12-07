/*
 * Table rulings from the OCR boundary (docslurp_ocr.py --table-rulings): asked for only from a boundary that makes them (a
 * VM provider whose guest declares them, or the local CLI), validated as bounded counts, and carried per page to the
 * scanned-page table routing (lib/table-region.ts scanTableRegion). Never billing.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ocrResultSchema } from "@docslurp/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerExtractorPlugin, resetExtractorPluginsForTest } from "../extractors/plugins.js";
import { readWithOcr } from "../ocr/engine.js";
import { ocrCliArgs } from "../ocr/local.js";
import { fakeOcrRunner, ocrResultFor } from "../test/fake-ocr.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), "ocr-rulings-"));
  vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => { resetExtractorPluginsForTest(); vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

function provider(tableRulings: boolean | undefined) {
  registerExtractorPlugin({ apiVersion: 1, name: "ocr", sandboxedOcr: {
    id: "test-vm-ocr", ...(tableRulings === undefined ? {} : { tableRulings }), maxSourceBytes: 1e9, assertConfigured() {}, run: vi.fn(), timeoutMs: () => 1,
  } as never });
}

describe("OCR table rulings", () => {
  it("asks a VM guest that declares table rulings for them and carries each page's counts", async () => {
    provider(true);
    const { runner, jobs } = fakeOcrRunner(() => [{ frame: 1, text: "Plant Q1 Q2", rulings: { horizontal: 4, vertical: 3 } }, { frame: 2, text: "Prose" }]);
    const source = path.join(dir, "scan.pdf");
    await writeFile(source, "bytes");
    const outcome = await readWithOcr(runner as never, { source, kind: "pdf", pages: [1, 2], escalation: false });
    try {
      expect(jobs[0]!.tableRulings).toBe(true);
      expect(outcome.pages.map((page) => page.rulings)).toEqual([{ horizontal: 4, vertical: 3 }, undefined]);
    } finally {
      await outcome.dispose();
    }
  });

  it.each([[false], [undefined]])("never sends the key to a guest that does not declare it (tableRulings=%s): it would refuse the job", async (declared) => {
    provider(declared);
    const { runner, jobs } = fakeOcrRunner(() => [{ frame: 1, text: "Page" }]);
    const source = path.join(dir, "scan.pdf");
    await writeFile(source, "bytes");
    await (await readWithOcr(runner as never, { source, kind: "pdf", pages: [1], escalation: false })).dispose();
    expect(jobs[0]!.tableRulings).toBeUndefined();
  });

  it("passes --table-rulings to the CLI only for a job that asks", () => {
    const job = { input: "/in", kind: "image" as const, output: "/out", imageDir: "/img", recognisers: ["multi"], maxAttempts: 1, retryBelow: 0.8, maxFrames: 1, maxLongEdge: 2000, escalation: null };
    expect(ocrCliArgs(job, { modelDir: "/m", manifest: "/x" })).not.toContain("--table-rulings");
    expect(ocrCliArgs({ ...job, tableRulings: true }, { modelDir: "/m", manifest: "/x" })).toContain("--table-rulings");
  });

  it("accepts bounded integer counts and refuses anything else from the boundary", () => {
    const job = { recognisers: ["multi"] } as never;
    const result = (rulings: unknown) => {
      const base = ocrResultFor(job, [{ frame: 1, text: "a" }]) as { frames: Array<Record<string, unknown>> };
      base.frames[0]!.rulings = rulings;
      return ocrResultSchema.safeParse(base).success;
    };
    expect(result({ horizontal: 0, vertical: 1_000 })).toBe(true);
    expect(result({ horizontal: 1_001, vertical: 0 })).toBe(false);
    expect(result({ horizontal: -1, vertical: 0 })).toBe(false);
    expect(result({ horizontal: 1.5, vertical: 0 })).toBe(false);
    expect(result({ horizontal: 1, vertical: 1, boxes: [] })).toBe(false);
    expect(result({ horizontal: 1 })).toBe(false);
  });
});
