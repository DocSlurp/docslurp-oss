import { afterEach, describe, expect, it, vi } from "vitest";

import { EXTRACTOR_PLUGIN_API_VERSION, registerExtractorPlugin, resetExtractorPluginsForTest, setExtractorRunBacklog, type SandboxedOcrProvider, type SandboxedOcrJob } from "../extractors/plugins.js";
import { runWithOcrQueuedPages, runWithPerfContext } from "../lib/perf-context.js";
import { CommandRunner } from "../tools/runner.js";

const job: SandboxedOcrJob = {
  input: "/input", kind: "image", output: "/output.json", imageDir: "/images",
  recognisers: ["multi"], maxAttempts: 1, retryBelow: 0.8, maxFrames: 1, maxLongEdge: 2000, escalation: null,
};

function register() {
  const run = vi.fn<SandboxedOcrProvider["run"]>(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "ctx-ocr", sandboxedOcr: { id: "ctx-ocr", maxSourceBytes: 1 << 20, assertConfigured: () => undefined, run, timeoutMs: () => 1_000 } });
  return run;
}

describe("sandboxed OCR run context", () => {
  afterEach(() => { resetExtractorPluginsForTest(); setExtractorRunBacklog(undefined); });

  it("passes the run's organization and document to the provider", async () => {
    const run = register();
    const runner = new CommandRunner();
    const plan = await runner.sandboxedOcrRead(job);
    await runWithPerfContext(
      { runId: "r", orgId: "org-a", documentId: "doc-1", scope: "document", stageName: "ocr", pushPerformance: () => {} },
      () => runner.run(plan),
    );
    expect(run).toHaveBeenCalledWith(job, undefined, { tenantKey: "org-a", affinityKey: "doc-1", runBacklog: expect.any(Function) });
  });

  it("does not leak another concurrent organization's context or trust affinity as ownership", async () => {
    const run = register();
    const runner = new CommandRunner();
    await Promise.all(["org-a", "org-b"].map(orgId => runWithPerfContext(
      { runId: orgId, orgId, documentId: "same-document", scope: "document", stageName: "ocr", pushPerformance: () => {} },
      async () => { await Promise.resolve(); await runner.run(await runner.sandboxedOcrRead(job)); },
    )));
    expect(run.mock.calls.map(call => call[2])).toEqual(expect.arrayContaining([
      { tenantKey: "org-a", affinityKey: "same-document", runBacklog: expect.any(Function) },
      { tenantKey: "org-b", affinityKey: "same-document", runBacklog: expect.any(Function) },
    ]));
    await runner.run(await runner.sandboxedOcrRead(job));
    expect(run.mock.calls[2]![2]).toEqual({});
  });

  it("passes no tenant when the stage has no organization, so a provider cannot reuse a VM for it", async () => {
    const run = register();
    const runner = new CommandRunner();
    await runner.run(await runner.sandboxedOcrRead(job));
    expect(run.mock.calls[0]![2]).toEqual({});
  });

  it("reads the backlog of the job's own run, scoped to its organization, only when the provider asks", async () => {
    const lookup = vi.fn(async (scope: { orgId: string; runId: string }) => (scope.orgId === "org-a" ? 42 : 0));
    setExtractorRunBacklog(lookup);
    const run = register();
    const runner = new CommandRunner();
    await runWithPerfContext(
      { runId: "run-a", orgId: "org-a", documentId: "doc-1", scope: "document", stageName: "ocr", pushPerformance: () => {} },
      async () => runner.run(await runner.sandboxedOcrRead(job)),
    );
    expect(lookup).not.toHaveBeenCalled();
    const hint = await run.mock.calls[0]![2]!.runBacklog!();
    expect(lookup).toHaveBeenCalledWith({ orgId: "org-a", runId: "run-a" });
    expect(hint).toEqual({ queuedPages: 42, observedAt: expect.any(Number) });
  });

  it("passes a scanned document's queued OCR pages as a placement hint, only to the job it was set for", async () => {
    const run = register();
    const runner = new CommandRunner();
    await runWithPerfContext(
      { runId: "run-a", orgId: "org-a", documentId: "doc-1", scope: "document", stageName: "ocr", pushPerformance: () => {} },
      async () => {
        await runWithOcrQueuedPages(96, async () => runner.run(await runner.sandboxedOcrRead(job)));
        await runner.run(await runner.sandboxedOcrRead(job));
      },
    );
    expect(run.mock.calls[0]![2]).toMatchObject({ tenantKey: "org-a", documentQueuedPages: 96 });
    expect(run.mock.calls[1]![2]).not.toHaveProperty("documentQueuedPages");
    // Outside a stage's context there is nothing to attach it to, and an invalid count is never passed.
    await runWithOcrQueuedPages(5, async () => runner.run(await runner.sandboxedOcrRead(job)));
    expect(run.mock.calls[2]![2]).toEqual({});
  });
});
