import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fromEnv } from "../../config.js";
import { dropsMostOfPage, isShortRead, transcriptionDropsPage } from "../../lib/near-empty-read.js";
import type { PdfRasterCache } from "../../pipeline/pdf-asset-cache.js";
import { ExtractMarkdownStage } from "../../stages/extract-markdown.js";
import { VisionExtractStage } from "../../stages/vision-extract.js";
import type { CommandRunner } from "../../tools/runner.js";
import type { ArtifactStore } from "../../tools/storage.js";
import { OcrInfrastructureError } from "../mode.js";
import { settleShortReads, splitShortReads } from "../short-reads.js";

const mocks = vi.hoisted(() => ({ scan: vi.fn(), ocr: vi.fn(), authorize: vi.fn() }));
vi.mock("../auto-pdf-scan.js", async (original) => ({ ...(await original<object>()), readAutoPdfScanBatch: mocks.scan }));
vi.mock("../read-document.js", async (original) => ({ ...(await original<object>()), ocrDocument: mocks.ocr }));
vi.mock("../image-frames.js", async (original) => ({ ...(await original<object>()), authorizeOcrRead: mocks.authorize }));
vi.mock("../page-reader-mode.js", async (original) => ({ ...(await original<object>()), autoScanReaderAllows: () => true }));
vi.mock("../../extractors/plugins.js", async (original) => ({ ...(await original<object>()), autoScanPageImageReaderProvider: () => ({ id: "gpu" }) }));

const EMPTY_TABLE = "<table>\n<tbody>\n<tr><td></td></tr>\n</tbody>\n</table>";
const FULL = "MVIDIA ships leather jackets and graphics cards to the harbour warehouse every second Tuesday morning after customs officers inspect each sealed crate. ".repeat(12).trim();
const COVER = "MVIDIA Export Handbook";

describe("near-empty reads", () => {
  it("counts words, not markup", () => {
    expect(isShortRead(`${EMPTY_TABLE.repeat(40)}`)).toBe(true);
    expect(isShortRead(FULL)).toBe(false);
    expect(dropsMostOfPage(FULL, EMPTY_TABLE.repeat(40))).toBe(true);
  });

  it("keeps a read beside a page that is itself short, and a read that holds a quarter of the page", () => {
    expect(dropsMostOfPage(COVER, "MVIDIA")).toBe(false);
    expect(dropsMostOfPage(FULL, FULL.slice(0, Math.ceil(FULL.length * 0.3)))).toBe(false);
  });

  it("protects a readable table, whose tags are not garbled text", () => {
    const row = (i: number) => `<tr><td></td><td>Jackets lot ${i}</td><td>${4100 + i}</td><td></td></tr>`;
    const table = `<table><tbody>${Array.from({ length: 60 }, (_, i) => row(i)).join("")}</tbody></table>`;
    expect(transcriptionDropsPage(table, `# Shipments\n${EMPTY_TABLE}`)).toBe(true);
  });

  it("counts words between comparison signs", () => {
    const stats = `p < 0.05 for the batch. ${FULL} F > 3.2 and a<b throughout, c>d`;
    expect(isShortRead(stats)).toBe(false);
    expect(transcriptionDropsPage(stats.replace(/[<>]/g, " "), stats)).toBe(false);
  });

  it("does not take looped noise for a page of text", () => {
    expect(transcriptionDropsPage("lorem ipsum dolor ".repeat(60), "This page intentionally left blank")).toBe(false);
  });

  it("counts scripts written without spaces", () => {
    expect(dropsMostOfPage("出口管制适用于所有图形处理器订单以及皮夹克批量采购合同".repeat(4), "出口")).toBe(true);
  });

  it("does not protect a garbled text layer", () => {
const garbled = Array.from({ length: 80 }, (_, i) => `\uE001\uE002\uE003\uE004 \uFFFD\uFFFD\uFFFD ab${i}`).join(" ");
    expect(dropsMostOfPage(garbled, "Plain reading")).toBe(true);
    expect(transcriptionDropsPage(garbled, "Plain reading")).toBe(false);
    expect(transcriptionDropsPage(FULL, "Plain reading")).toBe(true);
  });
});

describe("settleShortReads", () => {
  const page = (pageNumber: number, text: string, confidence?: number) => ({ pageNumber, text, reader: "pp", ...(confidence === undefined ? {} : { confidence }) });
  const settle = (reader: ReturnType<typeof page>, ocr: Array<ReturnType<typeof page>>) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    return settleShortReads(splitShortReads([{ ...reader, reader: "page-reader:gpu" }]).short, ocr, "[test]").map(({ text }) => text);
  };
  afterEach(() => vi.restoreAllMocks());

  it("takes the OCR read of a page the reader dropped", () => expect(settle(page(1, EMPTY_TABLE), [page(1, FULL, 0.98)])).toEqual([FULL]));
  it("keeps the reader's cover page", () => expect(settle(page(1, COVER), [page(1, "MV1DIA Exp0rt Handbook", 0.95)])).toEqual([COVER]));
  it("keeps the reader's text over an unsure OCR read", () => expect(settle(page(1, COVER), [page(1, FULL, 0.5)])).toEqual([COVER]));
  it("keeps the reader's text over an OCR read without a confidence, but takes a second reader's", () => {
    expect(settle(page(1, COVER), [page(1, FULL)])).toEqual([COVER]);
    expect(settle(page(1, COVER), [{ ...page(1, FULL), reader: "page-reader:gpu" }])).toEqual([FULL]);
  });
  it("keeps the reader's text when the OCR engine returned no page", () => expect(settle(page(1, COVER), [])).toEqual([COVER]));
});

const document = { id: "doc-1", userId: "u1", runId: "run-1", pageCount: 3, mimeType: "application/pdf" };
const ocrPage = (pageNumber: number, text: string) => ({ pageNumber, text, reader: "pp", confidence: 0.98 });
const readerPage = (pageNumber: number, text: string) => ({ pageNumber, text, reader: "page-reader:gpu" });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  vi.stubEnv("DOCSLURP_PROFILE", "service");
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("scanned pages in extract-markdown", () => {
  const read = async () => {
    const storage = { putBytes: async () => undefined, uri: (key: string) => `s3://t/${key}` };
    const stage = new ExtractMarkdownStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), {} as never, {} as never);
    const records = new Map<string, unknown>();
    const state = { run: { id: "run-1", orgId: "org-1", pipeline: {} }, artifactLedger: { record: (k: string, v: unknown) => records.set(k, v), read: (k: string) => records.get(k), readDocument: () => undefined, recordDocument: (_d: string, k: string, v: unknown) => records.set(k, v) } };
    return await (stage as unknown as { ocrScannedPdfPages: (...args: unknown[]) => Promise<{ text: string; pages: number[] } | null> })
      .ocrScannedPdfPages(state, document, { sourcePath: "/x.pdf", split: ["", "", ""], textKey: "k", contentHash: "h" });
  };

  it("sends only unread and short pages to the OCR engine and keeps the fuller read", async () => {
    mocks.scan.mockResolvedValue({ pages: [readerPage(1, COVER), readerPage(2, EMPTY_TABLE + " Form"), readerPage(3, FULL)], inkPages: new Set([1, 2, 3]) });
    mocks.ocr.mockResolvedValue({ pages: [ocrPage(1, "MVIDIA Export Handbock"), ocrPage(2, FULL)], unreadPages: [] });
    const out = await read();
    expect(mocks.ocr.mock.calls[0]![0].pages).toEqual([1, 2]);
    expect(out!.text.split("\f")).toEqual([COVER, FULL, FULL]);
    expect(out!.pages).toEqual([1, 2, 3]);
  });

  it("keeps short reads when the engine is down or does not reach them, instead of failing the document", async () => {
    mocks.scan.mockResolvedValue({ pages: [readerPage(1, COVER), readerPage(2, FULL), readerPage(3, FULL)], inkPages: new Set([1, 2, 3]) });
    mocks.ocr.mockRejectedValueOnce(new OcrInfrastructureError("no VM"));
    expect((await read())!.text.split("\f")[0]).toBe(COVER);
    mocks.ocr.mockResolvedValueOnce({ pages: [], unreadPages: [1] });
    expect((await read())!.pages).toEqual([1, 2, 3]);
  });

  it("still retries when a page nobody read needs the engine", async () => {
    mocks.scan.mockResolvedValue({ pages: [readerPage(1, COVER)], inkPages: new Set([1, 2, 3]) });
    mocks.ocr.mockRejectedValue(new OcrInfrastructureError("no VM"));
    await expect(read()).rejects.toThrow("no VM");
  });
});

describe("scanned pages in vision-extract", () => {
  const read = async (readerOnly = new Set<number>()) => {
    const stage = new VisionExtractStage({} as CommandRunner, {} as ArtifactStore, fromEnv(), { sourcePath: async () => "/x.pdf" } as unknown as PdfRasterCache);
    vi.spyOn(stage as unknown as { loadDopplerPageFacts: () => Promise<null> }, "loadDopplerPageFacts").mockResolvedValue(null);
    const skip = vi.fn();
    const state = { run: { id: "run-1", orgId: "org-1", pipeline: {} } };
    const outputs = await (stage as unknown as { readPagesWithVmOcr: (...args: unknown[]) => Promise<Array<{ pageNumber: number; text: string }>> })
      .readPagesWithVmOcr(state, document, [1, 2], skip, undefined, false, new Set(), readerOnly);
    return { skip, texts: Object.fromEntries(outputs.map((output) => [output.pageNumber, output.text])), count: outputs.length };
  };

  it("keeps the fuller read of a short page, once, without authorizing the page again", async () => {
    mocks.scan.mockResolvedValue({ pages: [readerPage(1, COVER), readerPage(2, "Form")], inkPages: new Set([1, 2]) });
    mocks.ocr.mockResolvedValue({ pages: [ocrPage(1, "MVIDIA Handbock"), ocrPage(2, FULL)], unreadPages: [] });
    expect(await read()).toMatchObject({ texts: { 1: COVER, 2: FULL }, count: 2 });
    expect(mocks.authorize).toHaveBeenCalledTimes(1);
  });

  it("keeps short reads when the engine is down", async () => {
    mocks.scan.mockResolvedValue({ pages: [readerPage(1, COVER), readerPage(2, FULL)], inkPages: new Set([1, 2]) });
    mocks.ocr.mockRejectedValue(new OcrInfrastructureError("no VM"));
    const out = await read();
    expect(out.texts).toEqual({ 1: COVER, 2: FULL });
    expect(out.skip).not.toHaveBeenCalled();
  });

  it("never sends a reader-only page to the OCR engine", async () => {
    mocks.scan.mockResolvedValue({ pages: [readerPage(1, COVER), readerPage(2, FULL)], inkPages: new Set([1, 2]) });
    expect((await read(new Set([1]))).texts).toEqual({ 1: COVER, 2: FULL });
    expect(mocks.ocr).not.toHaveBeenCalled();
  });
});
