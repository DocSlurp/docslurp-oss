import { describe, expect, it, vi } from "vitest";
import { buildSummaryEvidence, selectSummaryPages, SUMMARY_INPUT_MAX_BYTES, SUMMARY_EVIDENCE_MAX_BYTES } from "../stages/summary-evidence.js";
import { selectSummaryInput } from "../stages/summary-input.js";
import { readSummarySource, SUMMARY_SOURCE_MAX_BYTES } from "../stages/summary-source.js";
const build = (text: string, pageCount: number) => buildSummaryEvidence({ text, pageCount, documentId: "doc", sourceUri: "s3://b/text.md" });

describe("page-aware summary evidence", () => {
  it("retains all text and true page positions for short one/two-page documents", () => {
    const result = build("First page details.\fSecond page details.\f", 2);
    expect(result.sampled).toBe(false);
    expect(result.pageReferences).toBe("verified");
    expect(result.text).toContain("First page details.");
    expect(result.text).toContain("Second page details.");
    expect(result.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
  });
  it("retains opening pages and spreads ten stable samples across 100,000 pages", () => {
    const result = build(Array.from({ length: 100_000 }, (_, i) => `Page content ${i + 1}\n`).join("\f"), 100_000);
    expect(result.pages).toHaveLength(10);
    expect(result.pages.slice(0, 3).map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    expect(result.pages.at(-1)?.pageNumber).toBe(100_000);
    expect(result.sampled).toBe(true);
    expect(result.pages.map((p) => p.pageNumber)).toEqual(selectSummaryPages(100_000, "doc").map((p) => p + 1));
    expect(selectSummaryPages(100_000, "other")).not.toEqual(selectSummaryPages(100_000, "doc"));
  });
  it("bounds dense Unicode pages and JSON escaping, marking clipped data", () => {
    for (const row of ["内容🧪".repeat(40_000), '\\"\t'.repeat(40_000)]) {
      const result = build(Array.from({ length: 12 }, () => row).join("\f"), 12);
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(SUMMARY_INPUT_MAX_BYTES);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(SUMMARY_EVIDENCE_MAX_BYTES);
      expect(result.sampled).toBe(true);
      expect(result.text).not.toContain("�");
    }
  });
  it("deduplicates dense rows without erasing changed product codes or prices", () => {
    const row = "Product ABC-123 | Industrial replacement cartridge | Price $100";
    const changed = "Product ABC-124 | Industrial replacement cartridge | Price $101";
    const result = build(`${row}\n`.repeat(40) + changed, 1);
    expect(result.text.split(row)).toHaveLength(2);
    expect(result.text).toContain(changed);
  });
  it("does not invent page references when extracted boundaries disagree", () => {
    const result = build("No trustworthy page boundaries. ".repeat(10_000), 5000);
    expect(result.pageReferences).toBe("unavailable");
    expect(result.pages).toEqual([]);
    expect(result.sampled).toBe(true);
    expect(result.text).toContain("page unknown");
  });
  it("retains the end of Unicode documents without verified page boundaries", () => {
    const result = build("内容🧪".repeat(10_000) + "Final marker", 5000);
    expect(result.text).toContain("Final marker");
    expect(result.text).not.toContain("�");
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(SUMMARY_INPUT_MAX_BYTES);
  });
});

describe("summary input selection", () => {
  it("collapses repeated catalog rows without erasing changed prices or product codes", () => {
    const row = "Product ABC-123 | Industrial replacement cartridge | Price $100";
    const changed = "Product ABC-124 | Industrial replacement cartridge | Price $101";
    const result = selectSummaryInput(`${row}\n`.repeat(10_000) + changed);
    expect(result.text.split(row)).toHaveLength(2);
    expect(result.text).toContain(changed);
    expect(result.text.length).toBeLessThan(200);
  });

  it("preserves short documents exactly, including empty text", () => {
    for (const text of ["", "# Purpose\n\nA short document.", "x".repeat(SUMMARY_INPUT_MAX_BYTES)]) {
      expect(selectSummaryInput(text)).toEqual({ text, sampled: false });
    }
  });

  it("bounds long input while retaining the outline and evidence across the document", () => {
    const text = Array.from({ length: 100 }, (_, index) =>
      `# Section ${index}\n\n${`Subject ${index}. `.repeat(500)}\n\n`).join("");
    const result = selectSummaryInput(text);
    expect(result.sampled).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(SUMMARY_INPUT_MAX_BYTES);
    expect(result.text).toContain("# Section 0");
    expect(result.text).toContain("# Section 99");
    expect(result.text).toContain("Subject 0.");
    expect(result.text).toContain("Subject 99.");
    expect(result.text).toMatch(/Subject (3\d|6\d)\./);
    expect(selectSummaryInput(text)).toEqual(result);
  });

  it("handles long unstructured and Unicode text without requiring headings", () => {
    const text = "起点" + "内容".repeat(100_000) + "終点";
    const result = selectSummaryInput(text);
    expect(result.sampled).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(SUMMARY_INPUT_MAX_BYTES);
    expect(result.text).toContain("起点");
    expect(result.text).toContain("終点");
  });
});

describe("bounded summary source reads", () => {
  const document = { sourceKey: "source.pdf", mimeType: "application/pdf" };

  it("reads a one- or two-page text artifact completely in one request", async () => {
    const text = Buffer.from("# Short document\n" + "Details. ".repeat(200));
    const storage = { bucket: "b", objectSize: vi.fn(async () => text.length),
      getByteRange: vi.fn(async () => text) };
    const result = await readSummarySource(storage, document, "s3://b/doc.md");
    expect(result).toEqual({ text: text.toString(), sourceBytes: text.length, readBytes: text.length, sampled: false });
    expect(storage.getByteRange).toHaveBeenCalledOnce();
  });

  it("samples a terabyte artifact without allocating or reading the entire object", async () => {
    const size = 1_000_000_000_000;
    const storage = { bucket: "b", objectSize: vi.fn(async () => size),
      getByteRange: vi.fn(async (_key: string, start: number, end: number) => Buffer.alloc(end - start + 1, "x")) };
    const result = await readSummarySource(storage, document, "s3://b/huge.md");
    expect(result?.sampled).toBe(true);
    expect(result?.sourceBytes).toBe(size);
    expect(result?.readBytes).toBe(SUMMARY_SOURCE_MAX_BYTES);
    expect(storage.getByteRange).toHaveBeenCalledTimes(4);
    expect(storage.getByteRange.mock.calls[0]?.[1]).toBe(0);
    expect(storage.getByteRange.mock.calls.at(-1)?.[2]).toBe(size - 1);
  });

  it("never reparses raw PDFs or reads oversized manifests", async () => {
    const storage = { bucket: "b", objectSize: vi.fn(async () => 100_000), getByteRange: vi.fn() };
    expect(await readSummarySource(storage, document, undefined)).toBeNull();
    expect(await readSummarySource(storage, document, "s3://b/huge.json")).toBeNull();
    expect(storage.getByteRange).not.toHaveBeenCalled();
  });

  it("resolves a bounded manifest and rejects cross-bucket references", async () => {
    const manifest = Buffer.from(JSON.stringify({ textArtifactUri: "s3://b/text.md" }));
    const storage = { bucket: "b", objectSize: vi.fn(async (key: string) => key.endsWith("json") ? manifest.length : 4),
      getByteRange: vi.fn(async (key: string) => key.endsWith("json") ? manifest : Buffer.from("text")) };
    expect((await readSummarySource(storage, document, "s3://b/manifest.json"))?.text).toBe("text");
    storage.getByteRange.mockResolvedValue(Buffer.from(JSON.stringify({ textArtifactUri: "s3://other/private.md" })));
    expect(await readSummarySource(storage, document, "s3://b/manifest.json")).toBeNull();
  });

  it("reads only the bounded sidecar and rejects stale document/source bindings", async () => {
    const artifact = buildSummaryEvidence({ text: "page one\fpage two", pageCount: 2,
      documentId: "doc", sourceUri: "s3://b/doc.md" });
    const data = Buffer.from(JSON.stringify(artifact));
    const storage = { bucket: "b", objectSize: vi.fn(async () => data.length), getByteRange: vi.fn(async () => data) };
    const result = await readSummarySource(storage, { ...document, id: "doc" }, "s3://b/doc.md", undefined, "s3://b/evidence.json");
    expect(result?.coverage?.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
    expect(storage.objectSize).toHaveBeenCalledExactlyOnceWith("evidence.json", undefined);
    expect(result?.readBytes).toBe(data.length);
    await expect(readSummarySource(storage, { ...document, id: "other" }, "s3://b/doc.md", undefined, "s3://b/evidence.json")).rejects.toThrow("does not match");
    storage.objectSize.mockResolvedValue(20_000);
    await expect(readSummarySource(storage, { ...document, id: "doc" }, "s3://b/doc.md", undefined, "s3://b/evidence.json")).rejects.toThrow("exceeds");
  });

  it("summarizes the current markdown when a later stage replaced it after the evidence was cut", async () => {
    const evidence = Buffer.from(JSON.stringify(buildSummaryEvidence({ text: "stale extraction text", pageCount: 1,
      documentId: "doc", sourceUri: "s3://b/extracted.md" })));
    const current = Buffer.from("reconciled markdown text");
    const storage = { bucket: "b",
      objectSize: vi.fn(async (key: string) => key === "evidence.json" ? evidence.length : current.length),
      getByteRange: vi.fn(async (key: string) => key === "evidence.json" ? evidence : current) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await readSummarySource(storage, { ...document, id: "doc" }, "s3://b/reconciled.md", undefined, "s3://b/evidence.json");
    expect(result).toMatchObject({ text: "reconciled markdown text", sampled: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stale_summary_evidence document=doc"));
    warn.mockRestore();
  });

  it("falls back to the markdown when the evidence object was deleted", async () => {
    const current = Buffer.from("redacted markdown");
    const storage = { bucket: "b", objectSize: vi.fn(async (key: string) => key === "evidence.json" ? null : current.length),
      getByteRange: vi.fn(async () => current) };
    expect((await readSummarySource(storage, { ...document, id: "doc" }, "s3://b/doc.md", undefined, "s3://b/evidence.json"))?.text)
      .toBe("redacted markdown");
  });

  it("honors cancellation before starting storage work", async () => {
    const storage = { bucket: "b", objectSize: vi.fn(), getByteRange: vi.fn() };
    await expect(readSummarySource(storage, document, "s3://b/doc.md", AbortSignal.abort(new Error("cancelled"))))
      .rejects.toThrow("cancelled");
    expect(storage.objectSize).not.toHaveBeenCalled();
  });
});
