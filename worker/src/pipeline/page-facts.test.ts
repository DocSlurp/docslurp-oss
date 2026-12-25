import { describe, expect, it, vi } from "vitest";

import {
  buildPdfPageFacts,
  buildVisionPageFacts,
  parsePdfImagesList,
  plainTextBytes,
  recordPageFacts,
  splitFormFeedPages,
} from "./page-facts.js";

const IMAGES_LIST = `page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio
--------------------------------------------------------------------------------------------
   1     0 image     640   480  rgb     3   8  jpeg   no        12  0    72    72 20.1K 2.2%
   2     1 image    2550  3300  gray    1   1  ccitt  no        20  0   300   300 57.2K 5.6%
   2     2 smask    2550  3300  gray    1   8  image  no        21  0   300   300  1.2K 0.0%
   4     3 image     100   100  rgb     3   8  image  no        30  0    72    72  1.1K 3.7%
   4     4 image     100   100  rgb     3   8  image  no        31  0    72    72  1.1K 3.7%
`;

describe("page facts", () => {
  it("counts collapsed plain-text bytes, so layout padding is not text", () => {
    expect(plainTextBytes("   \n\n  ")).toBe(0);
    expect(plainTextBytes("  Hello   world \n")).toBe(11);
    expect(plainTextBytes("é")).toBe(2);
  });

  it("keeps empty pages in place when splitting on form feeds", () => {
    expect(splitFormFeedPages("one\f\fthree\f", 3)).toEqual(["one", "", "three"]);
    expect(splitFormFeedPages("one\ftwo", 2)).toEqual(["one", "two"]);
    // Misaligned output records nothing rather than shifting pages.
    expect(splitFormFeedPages("one\ftwo", 3)).toBeNull();
    expect(splitFormFeedPages("one\ftwo\f\f\f", 3)).toBeNull();
  });

  it("reads both form-feed conventions, the page count deciding (real-Modal finding F1)", () => {
    // pdftotext terminates every page: 2 pages, the second blank.
    expect(splitFormFeedPages("one\f\f", 2)).toEqual(["one", ""]);
    // Doppler, vm-pdf and native-pdf separate pages: 3 pages, the third blank (it was dropped before).
    expect(splitFormFeedPages("one\ftwo\f", 3)).toEqual(["one", "two", ""]);
    // A 30-page image-only scan from a separating extractor: 29 form feeds, 30 empty pages.
    expect(splitFormFeedPages("\f".repeat(29), 30)).toEqual(Array(30).fill(""));
    expect(splitFormFeedPages("\f".repeat(29), 29)).toEqual(Array(29).fill(""));
  });

  it("parses pdfimages -list, ignoring masks", () => {
    expect([...parsePdfImagesList(IMAGES_LIST)]).toEqual([[1, 1], [2, 1], [4, 2]]);
  });

  it("builds per-page rows for a mixed PDF", () => {
    const rows = buildPdfPageFacts({
      documentId: "doc", runId: "run", pageCount: 4,
      pageText: "Born digital page with text\f\fAnother text page\f\f",
      imagesList: IMAGES_LIST,
    });
    expect(rows.map((row) => [row.pageNumber, row.textBytes, row.imageCount])).toEqual([
      [1, 27, 1], [2, 0, 1], [3, 17, 0], [4, 0, 2],
    ]);
    expect(rows[0]!.factsSource).toBe("pdftotext+pdfimages");
  });

  it("records images without text when the text layer does not line up", () => {
    const rows = buildPdfPageFacts({ documentId: "doc", runId: "run", pageCount: 2, pageText: "a\fb\fc\fd", imagesList: "" });
    expect(rows.map((row) => [row.textBytes, row.imageCount, row.factsSource])).toEqual([
      [null, 0, "pdfimages"], [null, 0, "pdfimages"],
    ]);
    expect(buildPdfPageFacts({ documentId: "doc", runId: "run", pageCount: 2, pageText: null, imagesList: null })).toEqual([]);
  });

  it("labels vision outcomes per page", () => {
    const rows = buildVisionPageFacts({
      documentId: "doc", runId: "run", pageCount: 6,
      selected: [2, 3, 5, 6], processed: [{ pageNumber: 2, text: "scanned words" }],
    });
    expect(rows.map((row) => row.visionStatus)).toEqual([
      "not-selected", "extracted", "failed", "not-selected", "failed", "failed",
    ]);
    expect(rows[1]!.visionTextBytes).toBe(13);
    expect(buildVisionPageFacts({ documentId: "d", runId: "r", pageCount: 2, selected: [], processed: [], costCapped: true })
      .map((row) => row.visionStatus)).toEqual(["cost-cap", "cost-cap"]);
  });

  it("records a page whose table check found no table it lacks as not selected, never as a failed or rejected read", () => {
    const rows = buildVisionPageFacts({
      documentId: "doc", runId: "run", pageCount: 2, selected: [1, 2], processed: [],
      outcomes: new Map([[1, { outcome: "no-new-table", fallbackText: true }], [2, { outcome: "rejected", fallbackText: true }]]),
    });
    expect(rows.map((row) => row.visionStatus)).toEqual(["not-selected", "rejected"]);
  });

  it("records a page another reader filled after its vision read failed as that failed read, not extracted", () => {
    const rows = buildVisionPageFacts({
      documentId: "doc", runId: "run", pageCount: 2, selected: [1, 2],
      processed: [{ pageNumber: 1, text: "ocr words", degradedFrom: "rejected" }, { pageNumber: 2, text: "ocr", degradedFrom: "failed" }],
    });
    // Searchable text with a failed-read status: the ingest report warns (`vision-text-fallback`) instead of a silent success.
    expect(rows.map((row) => row.visionStatus)).toEqual(["rejected", "failed"]);
    expect(rows[0]!.visionTextBytes).toBe(9);
  });

  it("never marks a selected page over-cap: there is no per-document vision page cap", () => {
    const selected = Array.from({ length: 40 }, (_, index) => index + 1);
    const rows = buildVisionPageFacts({
      documentId: "doc", runId: "run", pageCount: 40,
      selected, processed: selected.map((pageNumber) => ({ pageNumber, text: "t" })),
    });
    expect(rows.every((row) => row.visionStatus === "extracted")).toBe(true);
  });

  it("never throws when the write fails", async () => {
    const store = { upsertPageFacts: vi.fn(async () => { throw new Error("db down"); }) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(recordPageFacts({ store: { content: store }, run: { id: "r", orgId: "o" } }, [{ documentId: "d", runId: "r", pageNumber: 1, textBytes: 1 }])).resolves.toBeUndefined();
    expect(store.upsertPageFacts).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
