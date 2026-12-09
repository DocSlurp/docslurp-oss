import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePipelineFeatures, type CanonicalDocument } from "@docslurp/shared";

import { fromEnv } from "../config.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { furniturePagesByWindow, StructuredExtractStage } from "../stages/structured-extract.js";
import { generateOpenRouterText } from "../lib/ai.js";
import { droppedPageFurniture, furnitureContextForWindow, furnitureShownInWindow, MAX_FURNITURE_CHARS_PER_WINDOW, nearMatch, pageLinesFromMarkdown, stripMarkdownMarkers } from "../lib/page-furniture-context.js";
import { StorageObjectTooLargeError, type ArtifactStore } from "../tools/storage.js";
import type { Document, ProjectRun } from "../models.js";

vi.mock("../lib/ai.js", () => ({ generateOpenRouterText: vi.fn() }));

const config = { ...fromEnv(), openRouterApiKey: "test-key" };

/** A canonical document from per-page lines (one paragraph block per line). */
function canonical(pages: string[][]): CanonicalDocument {
  let order = 0;
  const blocks = pages.flatMap((lines, index) => lines.map((text) => ({
    id: `b${order}`, type: "paragraph" as const, order: order++, text, headingPath: [], pageNumber: index + 1,
    lineStart: null, lineEnd: null, bbox: null, metadata: {},
  })));
  return {
    documentId: "doc", generator: "test",
    source: { format: "markdown", artifactUri: null, extractor: "test", parser: null, parserArtifactUri: null },
    stats: { blockCount: blocks.length, headingCount: 0, paragraphCount: blocks.length, codeBlockCount: 0, tableCount: 0, pageCount: pages.length },
    blocks,
  };
}

// The footer-only fixture of the production check: the form number and invoice reference are printed only in the
// running header and footer. The OCR text layer has them; the vision read (since #666) leaves them out.
const SOURCE_PAGES = [
  ["Example Corp — Form DS-4417 Rev. 03/2026", "Shipment Confirmation", "November 18, 2026", "Dear Ms. Rivera,",
    "Thank you for your continued partnership with Example Corp.", "Payment is due within thirty days of receipt.",
    "Invoice Ref INV-2026-0042 · Page 1 of 2"],
  ["Example Corp — Form DS-4417 Rev. 03/2026", "| Item | Qty | Price |", "| Pump | 2 | $794.25 |", "Total $1,588.50",
    "Invoice Ref INV-2026-0042 · Page 2 of 2"],
];
const FINAL_PAGES = [
  ["# Shipment Confirmation", "November 18, 2026", "Dear Ms. Rivera,",
    "Thank you for your continued partnership with Example Corp.", "Payment is due within thirty days of receipt."],
  ["| Item | Qty | Price |", "| Pump | 2 | $794.25 |", "**Total** $1,588.50"],
];

describe("dropped page furniture", () => {
  it("keeps the header and footer lines the final read left out, and no body line it kept", () => {
    const furniture = droppedPageFurniture({ source: canonical(SOURCE_PAGES), final: canonical(FINAL_PAGES), pages: [1, 2] });
    expect(furniture.get(1)).toEqual(["Example Corp — Form DS-4417 Rev. 03/2026", "Invoice Ref INV-2026-0042 · Page 1 of 2"]);
    // Table rows are never furniture; "Total $1,588.50" survives in the final text despite the bold markup.
    expect(furniture.get(2)).toEqual(["Example Corp — Form DS-4417 Rev. 03/2026", "Invoice Ref INV-2026-0042 · Page 2 of 2"]);
  });

  it("does not flag a body line the final read kept with different formatting", () => {
    const source = canonical([["Theorem 2. Let the energy bound E hold for every x in the domain", "Body text that stays.", "Page 3 of 9"]]);
    const final = canonical([["**Theorem 2.** *Let the energy bound* $E$ *hold for every* $x$ *in the domain.*", "Body text that stays."]]);
    expect(droppedPageFurniture({ source, final, pages: [1] }).get(1)).toEqual(["Page 3 of 9"]);
  });

  it("handles a 5,000-page document in one pass over its blocks", () => {
    const body = Array.from({ length: 5_000 }, (_, index) => [`Report title — page ${index + 1}`, ...Array.from({ length: 20 }, (_, line) => `Body line ${line} of page ${index + 1} with ordinary words.`)]);
    const final = body.map((lines) => lines.slice(1));
    const started = performance.now();
    const furniture = droppedPageFurniture({ source: canonical(body), final: canonical(final), pages: body.map((_, index) => index + 1) });
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(furniture.size).toBe(5_000);
    expect(furniture.get(4_321)).toEqual(["Report title — page 4321"]);
  });

  it("never gives back a page the final document withholds for PII", () => {
    const final = canonical(FINAL_PAGES);
    for (const block of final.blocks) if (block.pageNumber === 1) block.metadata = { piiWithheld: true };
    const furniture = droppedPageFurniture({ source: canonical(SOURCE_PAGES), final, pages: [1, 2] });
    expect([...furniture.keys()]).toEqual([2]);
  });

  it("does not return an OCR misreading of a line the vision read kept", () => {
    expect(nearMatch("examplecorpformds4417rev032026", "exarnplecorpformds44i7rev032026")).toBe(true);
    expect(nearMatch("invoicerefinv20260042page1of2", "shipmentconfirmation")).toBe(false);
    const final = canonical([["Shipment Confirmation", "Dear Ms. Rivera, thank you for your order"]]);
    const furniture = droppedPageFurniture({
      source: canonical([[]]), final, pages: [1],
      fallbackLines: new Map([[1, ["Shipment Confirrnation", "Dear Ms. Rivera, thank you for your order", "Form DS-4417 Rev. 03/2026"]]]),
    });
    expect(furniture.get(1)).toEqual(["Form DS-4417 Rev. 03/2026"]);
  });

  it("keeps underscores and asterisks inside values", () => {
    expect(stripMarkdownMarkers("# Acme_Corp_Ltd")).toBe("Acme_Corp_Ltd");
    expect(stripMarkdownMarkers("**Policy** ABC_123_X 2*3*4")).toBe("Policy ABC_123_X 2*3*4");
    expect(stripMarkdownMarkers("- __Form__ DS-4417.")).toBe("Form DS-4417.");
    const source = canonical([["Ref ABC_123_X policy", "Body"]]);
    const fromSource = droppedPageFurniture({ source, final: canonical([["Body"]]), pages: [1] });
    expect(fromSource.get(1)).toEqual(["Ref ABC_123_X policy"]);
    const fromFallback = droppedPageFurniture({ source: canonical([[]]), final: canonical([["Body"]]), pages: [1], fallbackLines: new Map([[1, ["# Acme_Corp_Ltd"]]]) });
    expect(fromFallback.get(1)).toEqual(["Acme_Corp_Ltd"]);
  });

  it("uses no first-pass lines for a page whose final read has no page-numbered text", () => {
    const final = { ...canonical([["Body"]]) };
    final.blocks = final.blocks.map((block) => ({ ...block, pageNumber: null }));
    const furniture = droppedPageFurniture({ source: canonical([[]]), final, pages: [1], fallbackLines: new Map([[1, ["Due 08/16/2026"]]]) });
    expect(furniture.size).toBe(0);
  });

  it("splits first-pass Markdown only for a known page count", () => {
    expect(pageLinesFromMarkdown("Header\n\nBody", 0, new Set([1])).size).toBe(0);
    expect(pageLinesFromMarkdown("Header\n\nBody\n\nFooter", 1, new Set([1])).get(1)).toEqual(["Header", "Body", "Footer"]);
    expect(pageLinesFromMarkdown("A\fB\fC", 2, new Set([1, 2])).size).toBe(0);
    expect(pageLinesFromMarkdown("A head\fB head\n![img](x.png)", 2, new Set([2])).get(2)).toEqual(["B head", "![img](x.png)"]);
  });

  it("keeps Doppler's removals from a page with no text left, without scanning the whole document", () => {
    const final = canonical([["Body of page one"], []]);
    const furniture = droppedPageFurniture({ source: null, final, pages: [1, 2], fallbackExact: true, fallbackMarkdown: false,
      fallbackLines: new Map([[1, ["Body of page one"]], [2, ["Form DS-4417 Rev. 03/2026"]]]) });
    expect(furniture.get(1)).toBeUndefined();
    expect(furniture.get(2)).toEqual(["Form DS-4417 Rev. 03/2026"]);
  });

  it("keeps a removed line whose text the final page has only split across two lines", () => {
    const final = canonical([["Reference Form DS", "4417 Rev. 03/2026 applies"]]);
    const furniture = droppedPageFurniture({ source: null, final, pages: [1], fallbackExact: true, fallbackMarkdown: false,
      fallbackLines: new Map([[1, ["Form DS-4417 Rev. 03/2026"]]]) });
    expect(furniture.get(1)).toEqual(["Form DS-4417 Rev. 03/2026"]);
  });

  it("names as shown only the furniture lines that fit a window's cap", () => {
    const line = "R".repeat(900);
    const furniture = new Map([[1, [line]], [2, [line]], [3, [line]], [4, [line]], [5, [line]], [6, [line]]]);
    const shown = furnitureShownInWindow(furniture, [1, 2, 3, 4, 5, 6]);
    expect([...shown.keys()]).toEqual([1, 2, 3, 4]);
    expect(furnitureContextForWindow(furniture, [1, 2, 3, 4, 5, 6], "m")).not.toContain("Page 5:");
  });

  it("reads only the pages reconciliation changed", () => {
    const furniture = droppedPageFurniture({ source: canonical(SOURCE_PAGES), final: canonical(FINAL_PAGES), pages: [2] });
    expect([...furniture.keys()]).toEqual([2]);
  });

  it("finds nothing when the final read kept its furniture", () => {
    expect(droppedPageFurniture({ source: canonical(SOURCE_PAGES), final: canonical(SOURCE_PAGES), pages: [1, 2] }).size).toBe(0);
  });

  it("labels each line with its page, covers only the window's pages and stays under the cap", () => {
    const furniture = droppedPageFurniture({ source: canonical(SOURCE_PAGES), final: canonical(FINAL_PAGES), pages: [1, 2] });
    const context = furnitureContextForWindow(furniture, [2], "m");
    expect(context).toContain("Page 2: Invoice Ref INV-2026-0042 · Page 2 of 2");
    expect(context).not.toContain("Page 1:");
    expect(furnitureContextForWindow(furniture, [3], "m")).toBe("");
    // A window without page numbers gets every page's lines.
    expect(furnitureContextForWindow(furniture, [], "m")).toContain("Page 1: Example Corp");
    expect(context.startsWith("<<<page-furniture m>>>")).toBe(true);
    expect(context.endsWith("<<<end page-furniture m>>>")).toBe(true);
    const many = new Map(Array.from({ length: 200 }, (_, index) => [index + 1, ["x".repeat(150)]] as [number, string[]]));
    expect(furnitureContextForWindow(many, [], "m").length).toBeLessThan(MAX_FURNITURE_CHARS_PER_WINDOW + 200);
  });
});

describe("structured extraction with page furniture", () => {
  const schema = { type: "object", properties: { total: { type: "string" }, formNumber: { type: "string" }, invoiceRef: { type: "string" } } };
  const document = { id: "doc", userId: "user", runId: "run", filename: "footer-only.pdf", mimeType: "application/pdf", pageCount: 2, sourceKey: "s", pageCountSource: "counted" } as Document;
  const finalMarkdown = FINAL_PAGES.map((lines) => lines.join("\n\n")).join("\f");

  function setup(withReconciliation: boolean, options: { piiPolicy?: Record<string, unknown>; recordDocumentId?: string; imageOnly?: { firstPass: string | null; recordSlot?: boolean; mixed?: boolean }; final?: string[][]; removed?: string | null } = {}) {
    const objects = new Map<string, unknown>([
      ["markdown/doc.md", options.final ? options.final.map((lines) => lines.join("\n\n")).join("\f") : finalMarkdown],
      ["canonical-reconciled/doc.json", canonical(options.final ?? FINAL_PAGES)],
      ...(typeof options.removed === "string" ? [["user/run/doppler/doc/furniture.jsonl", options.removed] as [string, unknown]] : []),
      // An image-only document read straight by vision: the canonical document before vision has no text.
      ["canonical/doc.json", options.imageOnly ? canonical(options.imageOnly.mixed ? [SOURCE_PAGES[0]!, []] : [[], []]) : canonical(SOURCE_PAGES)],
      ...(options.imageOnly?.firstPass != null ? [["doppler/doc/document.md", options.imageOnly.firstPass] as [string, unknown]] : []),
      ["canonical-reconciliation/doc.json", { documentId: options.recordDocumentId ?? "doc", changedPages: [1, 2], decisions: [], sourceCanonicalUri: "s3://bucket/canonical/doc.json" }],
    ]);
    const storage = {
      bucket: "bucket",
      uri: (key: string) => `s3://bucket/${key}`,
      getBytes: async (key: string, readOptions?: { maxBytes?: number }) => {
        if (!objects.has(key)) throw Object.assign(new Error(`missing ${key}`), { name: "NoSuchKey" });
        const data = Buffer.from(String(objects.get(key)), "utf8");
        if (readOptions?.maxBytes !== undefined && data.byteLength > readOptions.maxBytes) throw new StorageObjectTooLargeError(key, data.byteLength, readOptions.maxBytes);
        return data;
      },
      putJson: async (key: string, value: unknown) => void objects.set(key, value),
      getJson: async (key: string) => {
        if (!objects.has(key)) throw Object.assign(new Error(`missing ${key}`), { name: "NoSuchKey" });
        return objects.get(key);
      },
    } as unknown as ArtifactStore;
    const state = WorkflowState.create({
      id: "run", orgId: "org", userId: "user", projectId: "ws", spentCents: 0, stats: {}, artifacts: {},
      pipeline: { ...normalizePipelineFeatures({ outputSchema: schema }), ...(options.piiPolicy ? { piiPolicy: options.piiPolicy } : {}) },
    } as unknown as ProjectRun, [document]);
    state.artifactLedger.recordDocument(document.id, "markdown", "s3://bucket/markdown/doc.md");
    state.artifactLedger.recordDocument(document.id, "canonical-document", "s3://bucket/canonical-reconciled/doc.json");
    if (withReconciliation) state.artifactLedger.recordDocument(document.id, "canonical-reconciliation", "s3://bucket/canonical-reconciliation/doc.json");
    if (options.imageOnly && (options.imageOnly.firstPass != null || options.imageOnly.recordSlot)) state.artifactLedger.recordDocument(document.id, "doppler-markdown", "s3://bucket/doppler/doc/document.md");
    if (options.removed !== undefined) state.artifactLedger.recordDocument(document.id, "doppler-furniture", "s3://bucket/user/run/doppler/doc/furniture.jsonl");
    return { storage, state, objects };
  }

  // The born-digital footer-only fixture read from its text layer: Doppler removed the identical running header on both
  // pages (and kept the footer, whose page number differs), and no page went through vision.
  const BORN_DIGITAL_FINAL = SOURCE_PAGES.map((lines) => lines.slice(1));
  const removedHeaders = (text = "Example Corp - Form DS-4417 Rev. 03/2026") => [
    JSON.stringify({ type: "header", schema: "doppler-furniture/1" }),
    JSON.stringify({ type: "line", page: 1, edge: "top", text }),
    JSON.stringify({ type: "line", page: 2, edge: "top", text }),
    JSON.stringify({ type: "end", lines: 2, truncated: false }),
  ].join("\n") + "\n";

  it("finds a field printed only in a repeated running header Doppler removed from a text-layer read", async () => {
    const { storage, state, objects } = setup(false, { final: BORN_DIGITAL_FINAL, removed: removedHeaders() });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).toContain("Page 1: Example Corp - Form DS-4417 Rev. 03/2026");
    expect(request.prompt).toMatch(/<<<page-furniture [0-9a-f]{16}>>>/);
    // The footer is still in the Markdown, so it is not repeated as furniture.
    expect(request.prompt).not.toContain("Page 1: Invoice Ref");
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.formNumber!.value).toBe("DS-4417");
    expect(envelope.fields.invoiceRef!.value).toBe("INV-2026-0042");
    // The document's Markdown is not rewritten.
    expect(objects.get("markdown/doc.md")).toBe(BORN_DIGITAL_FINAL.map((lines) => lines.join("\n\n")).join("\f"));
  });

  it("carries the removed header of a page with no text left in the window after it", async () => {
    const { storage, state } = setup(false, { final: [BORN_DIGITAL_FINAL[0]!, []], removed: removedHeaders() });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).toContain("Page 2: Example Corp - Form DS-4417 Rev. 03/2026");
  });

  it("assigns blank pages to the next window, and later pages to the last one only when nothing was cut off", () => {
    const windows = [{ text: "a", pages: [1, 3] }, { text: "b", pages: [6] }];
    expect(furniturePagesByWindow({ windows, truncated: false, pagesTotal: 8 })).toEqual([[1, 2, 3], [4, 5, 6, 7, 8]]);
    expect(furniturePagesByWindow({ windows, truncated: true, pagesTotal: 8 })).toEqual([[1, 2, 3], [4, 5, 6]]);
    expect(furniturePagesByWindow({ windows: [{ text: "a", pages: [] }], truncated: false, pagesTotal: 3 })).toEqual([[]]);
  });

  it("adds Doppler's removed lines to what vision reconciliation dropped, once each", async () => {
    const { storage, state } = setup(true, { removed: removedHeaders("Example Corp — Form DS-4417 Rev. 03/2026") });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt.match(/Page 1: Example Corp — Form DS-4417/g)).toHaveLength(1);
    expect(request.prompt).toContain("Page 2: Invoice Ref INV-2026-0042 · Page 2 of 2");
  });

  it("gives Doppler's removed lines no context on a run with a PII policy", async () => {
    const { storage, state } = setup(false, { final: BORN_DIGITAL_FINAL, removed: removedHeaders(), piiPolicy: { enabled: true, patterns: ["email"], action: "redact_artifacts", allowlistPatterns: [] } });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
    expect(request.prompt).not.toContain("Form DS-4417");
  });

  it("reads the Markdown alone when the removed-lines file is missing or refused", async () => {
    for (const removed of [null, "not a furniture stream\n", removedHeaders().replace("doppler-furniture/1", "doppler-furniture/9")]) {
      vi.mocked(generateOpenRouterText).mockClear();
      const { storage, state, objects } = setup(false, { final: BORN_DIGITAL_FINAL, removed });
      await new StructuredExtractStage(storage, config).run(state);
      const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
      expect(request.prompt).not.toContain("page-furniture");
      expect((objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> }).fields.invoiceRef!.value).toBe("INV-2026-0042");
    }
  });

  it("fails the document on a transient error reading the removed-lines file", async () => {
    const { storage, state, objects } = setup(false, { final: BORN_DIGITAL_FINAL, removed: removedHeaders() });
    const getBytes = storage.getBytes.bind(storage);
    (storage as unknown as { getBytes: (key: string) => Promise<Buffer> }).getBytes = async (key: string) => {
      if (key === "user/run/doppler/doc/furniture.jsonl") throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return getBytes(key);
    };
    await new StructuredExtractStage(storage, config).run(state).catch(() => undefined);
    expect(vi.mocked(generateOpenRouterText)).not.toHaveBeenCalled();
    expect(objects.has("user/run/structured/doc.json")).toBe(false);
  });

  it("keeps a removed header whose identifier appears nowhere else, even when its other words do", async () => {
    const final = BORN_DIGITAL_FINAL.map((lines, index) => index === 0 ? [...lines, "Example Corp Form Rev. 03/2026 instructions"] : lines);
    const { storage, state } = setup(false, { final, removed: removedHeaders() });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).toContain("Page 1: Example Corp - Form DS-4417 Rev. 03/2026");
  });

  it("reads no removed-lines file a slot names outside this document's own folder", async () => {
    const { storage, state, objects } = setup(false, { final: BORN_DIGITAL_FINAL, removed: removedHeaders() });
    // Another organization's document in the same bucket.
    objects.set("other-user/other-run/doppler/doc-9/furniture.jsonl", removedHeaders());
    state.artifactLedger.recordDocument(document.id, "doppler-furniture", "s3://bucket/other-user/other-run/doppler/doc-9/furniture.jsonl");
    const getBytes = vi.spyOn(storage, "getBytes");
    await new StructuredExtractStage(storage, config).run(state);
    expect(getBytes.mock.calls.map(([key]) => key)).not.toContain("other-user/other-run/doppler/doc-9/furniture.jsonl");
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
  });

  it("refuses an oversized removed-lines file before buffering it, and reads the Markdown alone", async () => {
    const huge = removedHeaders() + " ".repeat(2_000_000);
    const { storage, state } = setup(false, { final: BORN_DIGITAL_FINAL, removed: huge });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
  });

  it("sends and reads no removed lines once DOCSLURP_DOPPLER_FURNITURE is off", async () => {
    vi.stubEnv("DOCSLURP_DOPPLER_FURNITURE", "off");
    try {
      const { storage, state } = setup(false, { final: BORN_DIGITAL_FINAL, removed: removedHeaders() });
      const getBytes = vi.spyOn(storage, "getBytes");
      await new StructuredExtractStage(storage, config).run(state);
      expect(getBytes.mock.calls.map(([key]) => key)).not.toContain("user/run/doppler/doc/furniture.jsonl");
      const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
      expect(request.prompt).not.toContain("page-furniture");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("drops a removed line the final page still has", async () => {
    const { storage, state } = setup(false, { final: BORN_DIGITAL_FINAL, removed: removedHeaders("Invoice Ref INV-2026-0042 · Page 1 of 2") });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("Page 1: Invoice Ref");
  });

  beforeEach(() => {
    vi.mocked(generateOpenRouterText).mockReset();
    // A model that answers from what it is shown: a field is found only when its text is in the prompt.
    vi.mocked(generateOpenRouterText).mockImplementation((async (request: { prompt: string }) => {
      const field = (needle: string, value: string) => request.prompt.includes(needle)
        ? { value, confidence: 0.9, evidence: [{ text: needle }] }
        : { value: null, confidence: 0.1, evidence: [] };
      return {
        text: JSON.stringify({ fields: {
          total: field("$1,588.50", "$1,588.50"),
          formNumber: field("Form DS-4417", "DS-4417"),
          invoiceRef: field("Invoice Ref INV-2026-0042", "INV-2026-0042"),
        } }),
        finishReason: "stop",
        usage: { inputTokens: 100, outputTokens: 10 },
      };
    }) as never);
  });

  it("finds fields printed only in a running header or footer the vision read left out", async () => {
    const { storage, state, objects } = setup(true);
    await new StructuredExtractStage(storage, config).run(state);

    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).toContain("Page 1: Example Corp — Form DS-4417 Rev. 03/2026");
    // The block is explained in the trusted part of the prompt and delimited by a run-derived marker.
    const marker = /<<<page-furniture ([0-9a-f]{16})>>>/.exec(request.prompt)?.[1];
    expect(marker).toBeDefined();
    expect(request.system + request.prompt).toContain(`<<<end page-furniture ${marker}>>>`);
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown; evidence: Array<{ text: string; pageNumber: number | null }> }> };
    expect(envelope.fields.total!.value).toBe("$1,588.50");
    expect(envelope.fields.formNumber!.value).toBe("DS-4417");
    expect(envelope.fields.invoiceRef!.value).toBe("INV-2026-0042");
    // Evidence found only in the furniture still names its page when only one page carries it.
    expect(envelope.fields.formNumber!.evidence[0]!.pageNumber).toBeNull(); // printed on both pages
    expect(envelope.fields.total!.evidence[0]!.pageNumber).toBe(2);
    // The document's Markdown is not rewritten.
    expect(objects.get("markdown/doc.md")).toBe(finalMarkdown);
  });

  it("recovers the header and footer of an image-only document from the first pass's OCR Markdown", async () => {
    const firstPass = SOURCE_PAGES.map((lines) => lines.join("\n\n")).join("\f");
    const { storage, state, objects } = setup(true, { imageOnly: { firstPass } });
    await new StructuredExtractStage(storage, config).run(state);

    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).toContain("Page 1: Example Corp — Form DS-4417 Rev. 03/2026");
    expect(request.prompt).toContain("Page 2: Invoice Ref INV-2026-0042 · Page 2 of 2");
    // Body lines the vision read kept are not repeated as furniture.
    expect(request.prompt).not.toContain("Page 1: Dear Ms. Rivera,");
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.formNumber!.value).toBe("DS-4417");
    expect(envelope.fields.invoiceRef!.value).toBe("INV-2026-0042");
    expect(objects.get("markdown/doc.md")).toBe(finalMarkdown);
  });

  it("gives no context for an image-only document whose first-pass Markdown does not split into its pages", async () => {
    const { storage, state, objects } = setup(true, { imageOnly: { firstPass: SOURCE_PAGES.flat().join("\n\n") } });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.formNumber!.value).toBeNull();
  });

  it("gives no context for an image-only document with no first-pass Markdown", async () => {
    const { storage, state } = setup(true, { imageOnly: { firstPass: null } });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
  });

  it("reads the Markdown alone when the recorded first-pass Markdown is missing", async () => {
    const { storage, state, objects } = setup(true, { imageOnly: { firstPass: null, recordSlot: true } });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
    expect((objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> }).fields.total!.value).toBe("$1,588.50");
  });

  it("fails the document on a transient error reading the first-pass Markdown", async () => {
    const firstPass = SOURCE_PAGES.map((lines) => lines.join("\n\n")).join("\f");
    const { storage, state, objects } = setup(true, { imageOnly: { firstPass } });
    const getBytes = storage.getBytes.bind(storage);
    (storage as unknown as { getBytes: (key: string) => Promise<Buffer> }).getBytes = async (key: string) => {
      if (key === "doppler/doc/document.md") throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return getBytes(key);
    };
    await new StructuredExtractStage(storage, config).run(state).catch(() => undefined);
    expect(vi.mocked(generateOpenRouterText)).not.toHaveBeenCalled();
    expect(objects.has("user/run/structured/doc.json")).toBe(false);
  });

  it("gives an image-only document no context on a run with a PII policy", async () => {
    const firstPass = SOURCE_PAGES.map((lines) => lines.join("\n\n")).join("\f");
    const { storage, state } = setup(true, { imageOnly: { firstPass }, piiPolicy: { enabled: true, patterns: ["email"], action: "redact_artifacts", allowlistPatterns: [] } });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
    expect(request.prompt).not.toContain("Form DS-4417");
  });

  it("uses the first-pass lines only for the pages with no text before vision", async () => {
    // Page 1 had text before vision (its own header line is changed so a fallback use would show); page 2 had none.
    const firstPass = [["First pass header that must not be used"], SOURCE_PAGES[1]!].map((lines) => lines.join("\n\n")).join("\f");
    const { storage, state } = setup(true, { imageOnly: { firstPass, mixed: true } });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).toContain("Page 1: Example Corp — Form DS-4417 Rev. 03/2026");
    expect(request.prompt).toContain("Page 2: Invoice Ref INV-2026-0042 · Page 2 of 2");
    expect(request.prompt).not.toContain("First pass header");
  });

  it("does not read the first-pass Markdown when every changed page had text before vision", async () => {
    const { storage, state } = setup(true);
    state.artifactLedger.recordDocument(document.id, "doppler-markdown", "s3://bucket/doppler/doc/document.md");
    const getBytes = vi.spyOn(storage, "getBytes");
    await new StructuredExtractStage(storage, config).run(state);
    expect(getBytes.mock.calls.map(([key]) => key)).not.toContain("doppler/doc/document.md");
  });

  it("reads the Markdown alone when vision changed no page", async () => {
    const { storage, state, objects } = setup(false);
    await new StructuredExtractStage(storage, config).run(state);

    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("Running headers and footers");
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.total!.value).toBe("$1,588.50");
    expect(envelope.fields.formNumber!.value).toBeNull();
  });

  it("gives no furniture context on a run with a PII policy (the pre-vision text is not redacted)", async () => {
    const { storage, state, objects } = setup(true, { piiPolicy: { enabled: true, patterns: ["email"], action: "redact_artifacts", allowlistPatterns: [] } });
    await new StructuredExtractStage(storage, config).run(state);

    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
    expect(request.prompt).not.toContain("Form DS-4417");
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.formNumber!.value).toBeNull();
  });

  it("ignores a reconciliation record that names another document", async () => {
    const { storage, state } = setup(true, { recordDocumentId: "other-doc" });
    await new StructuredExtractStage(storage, config).run(state);
    const [request] = vi.mocked(generateOpenRouterText).mock.calls[0]!;
    expect(request.prompt).not.toContain("page-furniture");
  });

  it("fails the stage on a transient storage error instead of reading less text", async () => {
    const { storage, state, objects } = setup(true);
    const getJson = storage.getJson.bind(storage);
    (storage as unknown as { getJson: (key: string) => Promise<unknown> }).getJson = async (key: string) => {
      if (key === "canonical-reconciliation/doc.json") throw Object.assign(new Error("throttled"), { name: "SlowDown" });
      return getJson(key);
    };
    await new StructuredExtractStage(storage, config).run(state).catch(() => undefined);
    // The document's read fails (and is retried by the stage machinery); nothing is answered from the Markdown alone.
    expect(vi.mocked(generateOpenRouterText)).not.toHaveBeenCalled();
    expect(objects.has("user/run/structured/doc.json")).toBe(false);
  });

  it("reads the Markdown alone when the reconciliation record is not JSON", async () => {
    const { storage, state, objects } = setup(true);
    const getJson = storage.getJson.bind(storage);
    (storage as unknown as { getJson: (key: string) => Promise<unknown> }).getJson = async (key: string) => {
      if (key === "canonical-reconciliation/doc.json") return JSON.parse("{truncated");
      return getJson(key);
    };
    await new StructuredExtractStage(storage, config).run(state);
    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.total!.value).toBe("$1,588.50");
    expect(envelope.fields.formNumber!.value).toBeNull();
  });

  it("still extracts from the Markdown when the reconciliation record cannot be read", async () => {
    const { storage, state, objects } = setup(true);
    objects.delete("canonical/doc.json");
    await new StructuredExtractStage(storage, config).run(state);

    const envelope = objects.get("user/run/structured/doc.json") as { fields: Record<string, { value: unknown }> };
    expect(envelope.fields.total!.value).toBe("$1,588.50");
    expect(envelope.fields.formNumber!.value).toBeNull();
  });
});
