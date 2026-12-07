import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptSandboxedPdfResult, type SandboxedPdfJob } from "./plugins.js";
import { furnitureForResend, sandboxedPdfFurniture } from "./sandboxed-pdf-furniture.js";
import { firstPassBatchOptions } from "../pipeline/first-pass.js";

const stream = (...lines: object[]) => [{ type: "header", schema: "doppler-furniture/1" }, ...lines].map((line) => JSON.stringify(line)).join("\n") + "\n";
const header = (page: number) => ({ type: "line", page, edge: "top", text: "Example Corp - Form DS-4417 Rev. 03/2026" });
const base = { exitCode: 0, stdout: "", stderr: "" };

describe("sandboxed PDF furniture", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes the provider's removed lines off the result and keeps the validated lines for the job", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    const result = acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1), header(2), { type: "end", lines: 2, truncated: false }) }, 2);
    expect(result).not.toHaveProperty("furniture", expect.anything());
    expect(sandboxedPdfFurniture(job)?.lines.map((line) => line.page)).toEqual([1, 2]);
  });

  it("bounds the lines by the host's page count and never refuses the run over them", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1), header(9)) }, 2);
    expect(sandboxedPdfFurniture(job)?.lines.map((line) => line.page)).toEqual([1]);
    for (const furniture of ["garbage", { lines: [] }, Buffer.from([0xff]), "x".repeat(10_000_000)]) {
      expect(() => acceptSandboxedPdfResult(job, { ...base, furniture }, 2)).not.toThrow();
      expect(sandboxedPdfFurniture(job)).toBeUndefined();
    }
  });

  it("forgets an earlier result's lines and drops them unread when furniture is off", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1)) }, 1);
    acceptSandboxedPdfResult(job, base, 1);
    expect(sandboxedPdfFurniture(job)).toBeUndefined();
    vi.stubEnv("DOCSLURP_DOPPLER_FURNITURE", "off");
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1)) }, 1);
    expect(sandboxedPdfFurniture(job)).toBeUndefined();
  });

  it("ignores furniture the job did not ask for", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b" };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1)) }, 1);
    expect(sandboxedPdfFurniture(job)).toBeUndefined();
  });

  it("asks for and keeps a batch file's furniture when the batch asked", async () => {
    const { acceptSandboxedPdfBatchEvent, batchFileJob } = await import("./sandboxed-pdf-batch.js");
    for (const asked of [true, false]) {
      const batch = { scope: { orgId: "o", runId: "r" }, files: [{ documentId: "d", input: "/a.pdf", output: "/a.md", estimatedPages: 1 }],
        options: { math: false, figures: false, ...(asked ? { furniture: true as const } : {}) } } as never;
      acceptSandboxedPdfBatchEvent(batch, { index: 0, phase: "text", pages: 1, result: { ...base, furniture: stream(header(1)) } });
      expect(sandboxedPdfFurniture(batchFileJob(batch, 0)!) !== undefined).toBe(asked);
    }
  });

  it("keeps each batch file's furniture on that file's own job", async () => {
    const { acceptSandboxedPdfBatchEvent, batchFileJob } = await import("./sandboxed-pdf-batch.js");
    const batch = { scope: { orgId: "o", runId: "r" }, options: { math: false, figures: false, furniture: true as const },
      files: [{ documentId: "d0", input: "/a.pdf", output: "/a.md", estimatedPages: 1 }, { documentId: "d1", input: "/b.pdf", output: "/b.md", estimatedPages: 2 }] } as never;
    const line = (page: number, text: string) => ({ type: "line", page, edge: "top", text });
    acceptSandboxedPdfBatchEvent(batch, { index: 1, phase: "text", pages: 2, result: { ...base, furniture: stream(line(2, "Second file footer")) } });
    acceptSandboxedPdfBatchEvent(batch, { index: 0, phase: "text", pages: 1, result: { ...base, furniture: stream(line(1, "First file header")) } });
    expect(sandboxedPdfFurniture(batchFileJob(batch, 0)!)?.lines.map((l) => l.text)).toEqual(["First file header"]);
    expect(sandboxedPdfFurniture(batchFileJob(batch, 1)!)?.lines.map((l) => [l.page, l.text])).toEqual([[2, "Second file footer"]]);
  });

  it("drops later files' furniture unread once a batch has sent its total furniture budget", async () => {
    const { acceptSandboxedPdfBatchEvent, batchFileJob, MAX_BATCH_FURNITURE_BYTES } = await import("./sandboxed-pdf-batch.js");
    const files = [0, 1, 2].map((i) => ({ documentId: `d${i}`, input: `/${i}.pdf`, output: `/${i}.md`, estimatedPages: 1 }));
    const batch = { scope: { orgId: "o", runId: "r" }, options: { math: false, figures: false, furniture: true as const }, files } as never;
    const filler = stream(header(1)) + " ".repeat(Math.ceil(MAX_BATCH_FURNITURE_BYTES / 2));
    acceptSandboxedPdfBatchEvent(batch, { index: 0, phase: "text", pages: 1, result: { ...base, furniture: filler } });
    acceptSandboxedPdfBatchEvent(batch, { index: 1, phase: "text", pages: 1, result: { ...base, furniture: filler } });
    acceptSandboxedPdfBatchEvent(batch, { index: 2, phase: "text", pages: 1, result: { ...base, furniture: stream(header(1)) } });
    expect(batchFileJob(batch, 0)!.furniture).toBe(true);
    expect(batchFileJob(batch, 1)!.furniture).toBeUndefined();
    expect(batchFileJob(batch, 2)!.furniture).toBeUndefined();
    expect(sandboxedPdfFurniture(batchFileJob(batch, 2)!)).toBeUndefined();
  });

  it("re-sends the validated lines, not the guest's bytes, for a stored batch result", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream({ ...header(1), text: "  Form\u0007 DS-4417  " }, { type: "end", lines: 1, truncated: false }) }, 1);
    const resent = furnitureForResend(job)!;
    expect(resent).toContain('"text":"Form DS-4417"');
    const served: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(served, { ...base, furniture: resent }, 1);
    expect(sandboxedPdfFurniture(served)).toEqual(sandboxedPdfFurniture(job));
  });

  it("asks the first pass for removed lines unless DOCSLURP_DOPPLER_FURNITURE is off", () => {
    expect(firstPassBatchOptions({} as never, {}).furniture).toBe(true);
    expect(firstPassBatchOptions({} as never, { DOCSLURP_DOPPLER_FURNITURE: "off" }).furniture).toBeUndefined();
  });
});

describe("first-pass furniture under a PII policy", () => {
  const pii = { enabled: true, patterns: ["email"], action: "redact_artifacts", allowlistPatterns: [] };

  it("does not ask the batch for removed lines on a run with a PII policy", () => {
    expect(firstPassBatchOptions({ piiPolicy: pii } as never, {}).furniture).toBeUndefined();
  });

  it("never persists removed lines in the replay cache on a run with a PII policy", async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const path = await import("node:path");
    const { WorkflowState } = await import("../pipeline/pipeline.js");
    const { persistBatchResult } = await import("../pipeline/first-pass.js");
    const dir = await mkdtemp(path.join((await import("node:os")).tmpdir(), "furniture-persist-"));
    try {
      const markdownPath = path.join(dir, "doc.md");
      await writeFile(markdownPath, "One\fTwo");
      const furniture = stream(header(1), { type: "end", lines: 1, truncated: false });
      const document = { id: "doc-1", userId: "user-1", runId: "run-1" };
      for (const policy of [pii, undefined]) {
        const stored = new Map<string, unknown>();
        const storage = { bucket: "b", uri: (key: string) => `s3://b/${key}`, putJson: async (key: string, value: unknown) => void stored.set(key, value) };
        const state = WorkflowState.create({ id: "run-1", orgId: "org", userId: "user-1", projectId: "p", spentCents: 0, stats: {}, artifacts: {},
          pipeline: policy ? { piiPolicy: policy } : {} } as never, [document as never]);
        await persistBatchResult(storage as never, state, document as never, { markdownPath, result: { ...base, furniture } } as never);
        const [value] = [...stored.values()] as Array<{ result: { furniture?: unknown } }>;
        expect(JSON.stringify(value)).toContain('"markdown":"One\\fTwo"');
        if (policy) expect(JSON.stringify(value)).not.toContain("DS-4417");
        else expect(value!.result.furniture).toBe(furniture);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("first-pass replay of removed lines", () => {
  const pii = { enabled: true, patterns: ["email"], action: "redact_artifacts", allowlistPatterns: [] };

  async function primeAndServe(pipeline: Record<string, unknown>, recordedKey: string) {
    const { primeFirstPassResults, serveFirstPassResult, resetFirstPassResultsForTest } = await import("../pipeline/first-pass.js");
    const { FIRST_PASS_CHECKPOINT } = await import("../pipeline/checkpoints.js");
    resetFirstPassResultsForTest();
    const furniture = stream(header(1), { type: "end", lines: 1, truncated: false });
    const document = { id: "doc-1", userId: "user-1", runId: "run-1" };
    const gets: string[] = [];
    const state = {
      run: { id: "run-1", pipeline }, documents: [document], firstPassRun: true, firstPassShard: false, firstPassExtractionDiffers: true,
      documentStage: () => ({ status: "completed", stats: { [FIRST_PASS_CHECKPOINT]: { markdown: true } } }),
      artifactLedger: { readDocument: () => `s3://b/${recordedKey}` },
    };
    const storage = { bucket: "b", getJson: async (key: string) => { gets.push(key); return { documentId: "doc-1", markdown: "One", result: { ...base, furniture } }; } };
    const release = await primeFirstPassResults(state as never, storage as never);
    try {
      const { mkdtemp, rm } = await import("node:fs/promises");
      const path = await import("node:path");
      const dir = await mkdtemp(path.join((await import("node:os")).tmpdir(), "furniture-serve-"));
      try {
        const served = await serveFirstPassResult({ runId: "run-1", documentId: "doc-1" }, { input: "/a", output: path.join(dir, "out.md"), furniture: true });
        return { served, gets };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      await release();
      resetFirstPassResultsForTest();
    }
  }

  it("serves a stored result's removed lines only without a PII policy", async () => {
    expect((await primeAndServe({}, "user-1/run-1/first-pass/doc-1.json")).served?.furniture).toContain("DS-4417");
    const underPii = await primeAndServe({ piiPolicy: pii }, "user-1/run-1/first-pass/doc-1.json");
    expect(underPii.served).not.toBeNull();
    expect(underPii.served?.furniture).toBeUndefined();
  });

  it("never reads a replay result recorded at another key", async () => {
    const other = await primeAndServe({}, "user-2/run-9/first-pass/doc-1.json");
    expect(other.gets).toEqual([]);
    expect(other.served).toBeNull();
  });
});
