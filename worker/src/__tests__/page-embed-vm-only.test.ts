import { readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Document } from "../models.js";
import type { PageImageEmbedder } from "../deferred/page-image-embedders.js";

// Where only VMs parse, a PDF page's PNG becomes the embedder's JPEG in the parser VM (tools/isolated-image.ts): the
// worker's own image decoder must never run, and without a VM session the page is skipped, never decoded on the host.
const mocks = vi.hoisted(() => ({ run: vi.fn(), hostDecode: vi.fn(() => { throw new Error("host decoder invoked"); }) }));
vi.mock("sharp", () => ({ default: mocks.hostDecode }));
vi.mock("../tools/runner.js", async (importOriginal) => ({ ...(await importOriginal<object>()), CommandRunner: class { run = mocks.run; } }));

const { embedPageImages } = await import("../stages/page-embed.js");
const { SandboxPolicyError } = await import("../sandbox/types.js");

const document = { id: "d1", userId: "u1", runId: "run-1", filename: "a.pdf", mimeType: "application/pdf", pageCount: 2 } as Document;
const run = { id: "run-1", orgId: "o1", projectId: "w", pipeline: { quality: "auto", ladder: { maxRung: "intelligent" } } } as never;
// A tagged-template stand-in for the database: every statement succeeds with no rows.
const sql = ((..._args: unknown[]) => Promise.resolve([])) as never;

function deps() {
  const embedder: PageImageEmbedder = {
    provider: "test", model: "page-embed-test", dims: 4,
    embedImages: vi.fn(async (images: Array<{ jpeg: Uint8Array }>) => ({ vectors: images.map(() => [1, 0, 0, 0]), inputTokens: 10, costCents: 0 })),
  } as never;
  return {
    sql,
    rasters: { renderSelectedPages: vi.fn(async (args: { pageNumbers: number[] }) => args.pageNumbers.map((pageNumber) => ({
      pageNumber, artifactKey: `r/page-${pageNumber}.png`, cacheHit: false, mimeType: "image/png",
    }))) },
    storage: { getBytes: vi.fn(async () => new Uint8Array(Buffer.from("vm-rendered png bytes"))), deleteKeys: vi.fn(async () => undefined) },
    embedder,
    usage: { record: vi.fn(), chargeRichPage: vi.fn() },
  } as never as Parameters<typeof embedPageImages>[0] & { embedder: PageImageEmbedder };
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DOCSLURP_PROFILE", "service");
  mocks.run.mockReset();
  mocks.hostDecode.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("page-embed where only VMs parse", () => {
  it("converts each PDF page image in the parser VM and never invokes the host decoder", async () => {
    const operations: string[][] = [];
    mocks.run.mockImplementation(async (plan: { args: string[] }) => {
      const [, requestFile, resultFile] = plan.args.filter((arg) => !arg.startsWith("--"));
      const request = JSON.parse(await readFile(requestFile!, "utf8"));
      operations.push(request.operations.map((op: { method: string }) => op.method));
      await writeFile(resultFile!, JSON.stringify({ $bytes: Buffer.from("vm jpeg").toString("base64") }));
    });
    const d = deps();
    const result = await embedPageImages(d, { document, pages: [1, 2], run });
    expect(result.embeddedPages).toEqual([1, 2]);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.run.mock.calls[0]![0].args.some((arg: string) => arg.endsWith("image-task.mjs"))).toBe(true);
    expect(operations[0]).toEqual(["rotate", "resize", "flatten", "jpeg"]);
    expect(mocks.hostDecode).not.toHaveBeenCalled();
    expect(vi.mocked(d.embedder.embedImages).mock.calls[0]![0].map(({ jpeg }) => Buffer.from(jpeg).toString())).toEqual(["vm jpeg", "vm jpeg"]);
  });

  it("skips the pages with a logged refusal when no VM session can run the conversion: no host fallback", async () => {
    mocks.run.mockRejectedValue(new SandboxPolicyError("parser sandbox provider 'local' offers no remote run; refusing to start a parser on the worker host"));
    const d = deps();
    const result = await embedPageImages(d, { document, pages: [1, 2], run });
    expect(result).toMatchObject({ embeddedPages: [], skippedWithoutVm: [1, 2], stoppedBy: "no-vm-rendition" });
    expect(mocks.hostDecode).not.toHaveBeenCalled();
    expect(d.embedder.embedImages).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls.some((call) => String(call[0]).includes("ALERT refused page image"))).toBe(true);
  });

  it("keeps a VM infrastructure failure an error (retried), never a host decode", async () => {
    mocks.run.mockRejectedValue(new Error("VM capacity"));
    await expect(embedPageImages(deps(), { document, pages: [1], run })).rejects.toThrow("VM capacity");
    expect(mocks.hostDecode).not.toHaveBeenCalled();
  });
});
