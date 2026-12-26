import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ render: vi.fn(), persist: vi.fn(), clear: vi.fn(), receipts: [] as any[] }));
vi.mock("../pipeline/pdf-asset-cache.js", async importOriginal => ({ publishedPageWebpEffort: (await importOriginal<typeof import("../pipeline/pdf-asset-cache.js")>()).publishedPageWebpEffort, PdfRasterCache: class { renderSelectedPages = mocks.render; }, PdfSourceCache: class { clear = mocks.clear; } }));
vi.mock("../db/usage-event-store.js", () => ({ persistScopedUsageEvents: mocks.persist }));
import { AsyncResource } from "node:async_hooks";
import { renderDocumentPage, renderUsageSink } from "./render-page.js";
import { pushUsageEvent } from "../lib/perf-context.js";
import { sandboxScopeStorage } from "../sandbox/session-context.js";
import { PipelineUsageEventLedger } from "../pipeline/usage-ledger.js";
const document = { id: "doc", runId: "run", userId: "owner", mimeType: "application/pdf", status: "completed", pageCount: 3 };
function setup(options: { withheld?: boolean; deleted?: boolean; failCommit?: boolean; existing?: string; metadata?: unknown; lockedMetadata?: unknown; pageImages?: boolean } = {}) {
  const artifacts: Record<string, string> = {};
  const sql = Object.assign(vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("select d.org_id")) return [{ org_id: "org", project_id: "project", status: "completed", metadata: options.metadata ?? {}, withheld: options.withheld ?? false, page_images: options.pageImages ?? true, low:options.existing, high:options.existing }];
    if (query.includes("select execution_generation from project_runs")) return [{ execution_generation: null }];
    if (query.includes("for update of d")) return options.deleted ? [] : [{ status: "completed", metadata: options.lockedMetadata ?? options.metadata ?? {}, withheld: options.withheld ?? false }];
    if (query.includes("update project_runs")) Object.assign(artifacts, values[0]);
    return [];
  }), { json: (value: unknown) => value, unsafe: (text: string) => ({ unsafe: text }), begin: vi.fn(async (fn: (sql: unknown) => Promise<void>) => { if (options.failCommit) throw new Error("transaction failed"); await fn(sql); }) });
  return { artifacts, deps: { store: { stageSql: sql, loadDocument: vi.fn(async () => document) }, runner: {}, storage: {} } as never };
}
beforeEach(() => { let now = 1000; vi.spyOn(Date, "now").mockImplementation(() => now += 25); vi.clearAllMocks(); mocks.receipts.length = 0; mocks.persist.mockImplementation(async (input: unknown) => { mocks.receipts.push(structuredClone({ ...(input as any), client: undefined })); }); vi.stubEnv("STRIPE_SECRET_KEY", ""); vi.stubEnv("DOCSLURP_BILL_COMPUTE", "false"); vi.stubEnv("DOCSLURP_BILL_STORAGE", "false"); mocks.render.mockImplementation(async ({ pageNumbers }: { pageNumbers: number[] }) => { return [{ artifactUri: `s3://page-${pageNumbers[0]}`, cacheHit: false }]; }); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
describe("lazy PDF worker rendering", () => {
  it("refuses withheld, missing and out-of-bounds pages before rasterizing", async () => {
    await expect(renderDocumentPage(setup({ withheld: true }).deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("unavailable");
    await expect(renderDocumentPage(setup().deps, { documentId: "doc", runId: "run", pageNumber: 4 })).rejects.toThrow("not renderable");
    // Page images off for the project: no viewer page image is rendered.
    await expect(renderDocumentPage(setup({ pageImages: false }).deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("Page images are turned off");
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });
  it("page-scoped PII: refuses only the withheld pages, renders the clean ones", async () => {
    const metadata = { pii: { scope: "pages", withheldPages: [2], withheldArtifactUris: ["s3://bucket/source"] } };
    await expect(renderDocumentPage(setup({ withheld: true, metadata }).deps, { documentId: "doc", runId: "run", pageNumber: 2 })).rejects.toThrow("unavailable");
    expect(mocks.render).not.toHaveBeenCalled();
    const { deps, artifacts } = setup({ withheld: true, metadata });
    await renderDocumentPage(deps, { documentId: "doc", runId: "run", pageNumber: 3 });
    expect(artifacts["doc:page-3"]).toBe("s3://page-3");
  });
  it("page-scoped PII: a rescan that withholds the page before the write lock wins", async () => {
    const { deps, artifacts } = setup({ metadata: {}, lockedMetadata: { pii: { scope: "pages", withheldPages: [1] } } });
    await expect(renderDocumentPage(deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("unavailable");
    expect(artifacts).toEqual({});
    expect(mocks.persist).not.toHaveBeenCalled();
  });
  it("fails closed on malformed or document-wide PII outcomes", async () => {
    for (const metadata of [{ pii: { scope: "pages", withheldPages: "2" } }, { pii: { scope: "document" } }, { pii: { blocked: true } }, { pii: { scope: "weird" } }]) {
      await expect(renderDocumentPage(setup({ metadata }).deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("unavailable");
    }
    expect(mocks.render).not.toHaveBeenCalled();
  });
  it("merges concurrent different pages and records scoped stable usage receipts", async () => {
    const { deps, artifacts } = setup();
    await Promise.all([1, 3].map(pageNumber => renderDocumentPage(deps, { documentId: "doc", runId: "run", pageNumber })));
    expect(artifacts).toEqual({ "doc:page-1": "s3://page-1", "doc:page-3": "s3://page-3", "doc:raster-v3-reader-120dpi-page-1": "s3://page-1", "doc:raster-v3-reader-120dpi-page-3": "s3://page-3" });
    expect(mocks.persist).toHaveBeenCalledTimes(2);
    const first = mocks.receipts[0];
    expect(first.scope).toEqual({ orgId: "org", projectId: "project" });
    await renderDocumentPage(setup().deps, { documentId: "doc", runId: "run", pageNumber: 1 });
    expect(mocks.receipts[2].usageEvents[0].id).toBe(first.usageEvents[0].id);
    expect(mocks.clear).toHaveBeenCalledTimes(3);
  });
  it("does not publish or persist usage when the document was deleted or commit fails", async () => {
    await expect(renderDocumentPage(setup({ deleted: true }).deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("unavailable");
    await expect(renderDocumentPage(setup({ failCommit: true }).deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("transaction failed");
    expect(mocks.persist).not.toHaveBeenCalled();
    await renderDocumentPage(setup().deps, { documentId: "doc", runId: "run", pageNumber: 1 });
    expect(mocks.persist).toHaveBeenCalledOnce();
  });
  it("separates export receipts and renders the exact page at its selected quality", async () => {
    await renderDocumentPage(setup().deps, { documentId: "doc", runId: "run", pageNumber: 3 });
    await renderDocumentPage(setup().deps, { documentId: "doc", runId: "run", pageNumber: 3, quality: "export" });
    expect(mocks.render.mock.calls.map(call => [call[0].pageNumbers, call[0].dpi])).toEqual([[[3], 120], [[3], 250]]);
    expect(mocks.receipts[0].usageEvents[0].id).not.toBe(mocks.receipts[1].usageEvents[0].id);
  });
  it("does not publish or bill a render cancelled before publication", async () => {
    const controller = new AbortController();
    mocks.render.mockImplementationOnce(async () => { controller.abort(); return [{ artifactUri: "s3://cancelled" }]; });
    const { deps, artifacts } = setup();
    await expect(renderDocumentPage(deps, { documentId: "doc", runId: "run", pageNumber: 3 }, controller.signal)).rejects.toThrow();
    expect(artifacts).toEqual({});
    expect(mocks.persist).not.toHaveBeenCalled();
  });
  it("does no work for an already-published image", async () => {
    await renderDocumentPage(setup({ existing: "s3://page-1" }).deps, { documentId: "doc", runId: "run", pageNumber: 1 });
    expect(mocks.render).not.toHaveBeenCalled();
  });
});

it("renders the 250-DPI export for any organization but never a sharper reader or an arbitrary DPI", async () => {
  await renderDocumentPage(setup().deps, {
    documentId: "doc",
    runId: "run",
    pageNumber: 1,
    quality: "export",
    dpi: 250,
  });
  expect(mocks.render).toHaveBeenCalledWith(expect.objectContaining({ dpi: 250 }));
  mocks.render.mockClear();
  await expect(
    renderDocumentPage(setup().deps, {
      documentId: "doc",
      runId: "run",
      pageNumber: 1,
      quality: "reader",
      dpi: 250,
    }),
  ).rejects.toMatchObject({ nonRetryable: true });
  await expect(
    renderDocumentPage(setup().deps, {
      documentId: "doc",
      runId: "run",
      pageNumber: 1,
      quality: "export",
      dpi: 999,
    } as never),
  ).rejects.toMatchObject({ nonRetryable: true });
  expect(mocks.render).not.toHaveBeenCalled();
});
it("separates 120 and 250 DPI export receipts for the same document page", async () => {
  await renderDocumentPage(setup().deps, {
    documentId: "doc",
    runId: "run",
    pageNumber: 1,
    quality: "export",
    dpi: 120,
  });
  await renderDocumentPage(setup().deps, {
    documentId: "doc",
    runId: "run",
    pageNumber: 1,
    quality: "export",
    dpi: 250,
  });
  expect(mocks.receipts[0].usageEvents[0].id).not.toBe(
    mocks.receipts[1].usageEvents[0].id,
  );
});
describe("page render VM usage", () => {
  const vmEvent = (wallSeconds: number) => ({ provider: "modal", model: "modal:docslurp-parsers", metric: "sandbox_compute", amount: 0.01, unit: "cent", costCents: 0,
    costRollup: "included", metadata: { billable: false, providerCostCents: 0.01, wallSeconds } }) as never;
  it("records the parser VM's command time and its settled idle tail in the render's ledger", async () => {
    let tail: ((event: unknown) => void) | undefined;
    mocks.render.mockImplementation(async ({ pageNumbers }: { pageNumbers: number[] }) => {
      pushUsageEvent(vmEvent(2));
      // A pooled VM's recorder is bound at command time and called when the session settles (runner.ts).
      tail = AsyncResource.bind((event: unknown) => pushUsageEvent(event as never));
      return [{ artifactUri: `s3://page-${pageNumbers[0]}`, cacheHit: false }];
    });
    const scope = { settle: vi.fn(async () => tail?.(vmEvent(5))) };
    await sandboxScopeStorage.run(scope as never, () => renderDocumentPage(setup().deps, { documentId: "doc", runId: "run", pageNumber: 1 }));
    expect(scope.settle).toHaveBeenCalledTimes(1);
    const events = mocks.receipts[0].usageEvents as Array<{ metric: string; metadata?: { wallSeconds?: number } }>;
    expect(events.filter((event) => event.metric === "sandbox_compute").map((event) => event.metadata?.wallSeconds)).toEqual([2, 5]);
    expect(events.some((event) => event.metric === "worker-page-render")).toBe(true);
  });
  it("reports the VM time of a render whose transaction failed instead of dropping it with the ledger", async () => {
    mocks.render.mockImplementation(async ({ pageNumbers }: { pageNumbers: number[] }) => {
      pushUsageEvent(vmEvent(2));
      return [{ artifactUri: `s3://page-${pageNumbers[0]}`, cacheHit: false }];
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(renderDocumentPage(setup({ failCommit: true }).deps, { documentId: "doc", runId: "run", pageNumber: 1 })).rejects.toThrow("transaction failed");
    const unrecorded = error.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[usage-unrecorded]"));
    expect(unrecorded).toHaveLength(1);
    expect(unrecorded[0]).toContain("metric=sandbox_compute costCents=0.01 run=run: page render failed before its usage persisted");
    expect(mocks.persist).not.toHaveBeenCalled();
  });
  it("logs usage that arrives after the ledger closed instead of dropping it", () => {
    const ledger = new PipelineUsageEventLedger();
    const sink = renderUsageSink(ledger, "run");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sink.push(vmEvent(1));
    sink.close();
    sink.push(vmEvent(3));
    expect(ledger.snapshot()).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("[usage-unrecorded] provider=modal model=modal:docslurp-parsers metric=sandbox_compute costCents=0.01 run=run"));
  });
});
