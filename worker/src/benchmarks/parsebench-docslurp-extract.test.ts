import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandRunner } from "../tools/runner.js";
import { DEFAULT_PARSEBENCH_EXTRACTOR, parseBenchDocSlurpExtractors } from "./parsebench-extractors.js";

vi.mock("../lib/pdf-page-count.js", () => ({ countPdfPages: async () => 2 }));
vi.mock("../native-pdf/engine.js", () => ({ resolveNativePdfEngine: async () => null }));
vi.mock("./native-pdf-arm.js", () => ({ runNativePdfArm: async () => "# Native\n\nNative text of the document, long enough to be a candidate." }));

const { extractMarkdown } = await import("./parsebench-docslurp-extract-cli.js");

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function out(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "parsebench-test-"));
  dirs.push(dir);
  return path.join(dir, "out.md");
}

/** A runner whose Doppler converter is present or absent; stock pdftotext always answers. */
function runner(doppler: boolean) {
  const calls: string[] = [];
  const fake = {
    dopplerMarkdown: async () => { calls.push("doppler"); return { binary: "/usr/lib/doppler/bin/pdftomarkdown", args: [], available: doppler }; },
    extractText: async () => { calls.push("pdftotext"); return { binary: "pdftotext", args: [], available: true }; },
    run: async (plan: { binary: string }) => ({
      stdout: plan.binary.endsWith("pdftomarkdown") ? "# Doppler heading\n\nPage one text.\fPage two text." : "Stock text of the document.",
      stderr: "", exitCode: 0,
    }),
  };
  return { runner: fake as unknown as CommandRunner, calls };
}

describe("ParseBench DocSlurp arm", () => {
  it("defaults to the product's converter", () => {
    expect(DEFAULT_PARSEBENCH_EXTRACTOR).toBe("doppler-md");
    expect(parseBenchDocSlurpExtractors[0]).toBe("doppler-md");
  });

  it("doppler-md runs Doppler's pdftomarkdown and joins its pages", async () => {
    const { runner: fake, calls } = runner(true);
    const outputPath = await out();
    const result = await extractMarkdown({ inputPath: "/in/a.pdf", outputPath, extractor: "doppler-md", runner: fake });
    expect(calls).toEqual(["doppler"]);
    expect(result.metadata.selectedExtractor).toBe("doppler-md");
    expect(result.markdown).toContain("Doppler heading");
    expect(result.markdown).toContain("Page two text.");
    expect(result.markdown).not.toContain("\f");
    expect(await readFile(outputPath, "utf8")).toContain("Page one text.");
  });

  it("doppler-md fails when the converter is not installed, without running another extractor", async () => {
    const { runner: fake, calls } = runner(false);
    await expect(extractMarkdown({ inputPath: "/in/a.pdf", outputPath: await out(), extractor: "doppler-md", runner: fake }))
      .rejects.toThrow(/pdftomarkdown is not installed/);
    expect(calls).toEqual(["doppler"]);
  });

  it("hybrid runs Doppler first and fails without it instead of stepping down to stock text", async () => {
    const present = runner(true);
    const result = await extractMarkdown({ inputPath: "/in/a.pdf", outputPath: await out(), extractor: "hybrid", runner: present.runner });
    expect(present.calls).toContain("doppler");
    expect(result.metadata.candidateScores.map((c: { extractor: string }) => c.extractor)[0]).toBe("doppler-md");

    const absent = runner(false);
    await expect(extractMarkdown({ inputPath: "/in/a.pdf", outputPath: await out(), extractor: "hybrid", runner: absent.runner }))
      .rejects.toThrow(/pdftomarkdown is not installed/);
  });
});
