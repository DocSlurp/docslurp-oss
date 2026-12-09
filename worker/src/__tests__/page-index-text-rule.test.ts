import { describe, expect, it } from "vitest";
import { measuredTextPages, pipelineFeaturesSchema } from "@docslurp/shared";

import { memoryCheckpointStore } from "../pipeline/checkpoint-store-memory.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { PageIndexStage } from "../stages/page-index.js";
import type { ArtifactStore } from "../tools/storage.js";
import type { CommandRunner } from "../tools/runner.js";
import type { Document, ProjectRun } from "../models.js";

function memoryStorage(objects: Map<string, string>): ArtifactStore {
  return {
    bucket: "bucket",
    uri: (key: string) => `s3://bucket/${key}`,
    getJson: async (key: string) => JSON.parse(objects.get(key) ?? "null"),
    putJson: async (key: string, value: unknown) => void objects.set(key, JSON.stringify(value)),
    putBytes: async (key: string, value: Uint8Array) => void objects.set(key, Buffer.from(value).toString("utf8")),
    getBytes: async (key: string) => Buffer.from(objects.get(key) ?? "", "utf8"),
    deleteKeys: async () => undefined,
  } as unknown as ArtifactStore;
}

/** Runs page-index on the Text option (no chunks) over one document whose extracted text is `markdown`. */
async function pageIndex(args: { markdown: string; pageCount: number; format: string; filename: string; mimeType: string }) {
  const document = { id: "doc", userId: "user", filename: args.filename, mimeType: args.mimeType, pageCount: args.pageCount, sourceKey: "source" } as Document;
  const objects = new Map<string, string>([["markdown/doc.md", args.markdown]]);
  const storage = memoryStorage(objects);
  const state = WorkflowState.create({
    id: "run", orgId: "org", userId: "user", projectId: "ws", spentCents: 0, stats: {}, artifacts: {},
    pipeline: pipelineFeaturesSchema.parse({ quality: "fastest" }),
  } as unknown as ProjectRun, [document]);
  state.artifactLedger.recordDocument("doc", "markdown", "s3://bucket/markdown/doc.md");
  state.artifactLedger.recordDocument("doc", "normalizedFormat", args.format);
  const inserted: Array<{ pageNumber: number; text: string }> = [];
  const store = memoryCheckpointStore();
  store.content.insertPages = async (_scope, rows) => void inserted.push(...rows);
  state.store = store;
  await new PageIndexStage({} as CommandRunner, storage).run(state);
  return inserted;
}

const paragraph = (index: number) => `Paragraph ${index} covers habitat lighting, acoustics and crew workload in enough words to read like a handbook section.`;

/**
 * Regression: a multi-page Markdown upload on the Text option completed with no page rows, so keyword search (which on
 * the Text option reads only document_pages) never found its text. Its page count is the text page rule's, and its
 * extracted text had no form feeds (or stray ones that did not match the count), so the strict form-feed split refused it.
 */
describe("page-index: text-rule files", () => {
  it("stores every virtual page of a Markdown file without form feeds", async () => {
    const nonce = "zq1f2e3d4c5b";
    const markdown = ["# Probe 0", `The reference code ${nonce} identifies this probe document.`, ...Array.from({ length: 240 }, (_, index) => paragraph(index)), "Closing marker xylophonequartz."].join("\n\n");
    const pageCount = measuredTextPages(markdown);
    expect(pageCount).toBeGreaterThan(5);

    const rows = await pageIndex({ markdown, pageCount, format: "markdown", filename: "probe.md", mimeType: "text/markdown" });

    expect(rows.map((row) => row.pageNumber)).toEqual(Array.from({ length: pageCount }, (_, index) => index + 1));
    expect(rows[0]!.text).toContain(nonce);
    expect(rows.at(-1)!.text).toContain("xylophonequartz");
    // Nothing lost or duplicated: the pages hold the text's words exactly once.
    const words = (text: string) => text.split(/\s+/).filter(Boolean);
    expect(rows.flatMap((row) => words(row.text))).toEqual(words(markdown));
  });

  it("stores the pages of a Markdown file whose stray form feeds do not match its page count", async () => {
    const body = Array.from({ length: 400 }, (_, index) => paragraph(index));
    // A form feed every 100 paragraphs: 4 form-feed parts against a larger text page count.
    const markdown = body.map((text, index) => (index > 0 && index % 100 === 0 ? `\f${text}` : text)).join("\n\n");
    const pageCount = measuredTextPages(markdown);
    expect(pageCount).toBeGreaterThan(4);

    const rows = await pageIndex({ markdown, pageCount, format: "markdown", filename: "handbook.md", mimeType: "text/markdown" });

    expect(rows).toHaveLength(pageCount);
    expect(rows.every((row) => !row.text.includes("\f"))).toBe(true);
    expect(rows.map((row) => row.text).join("\n")).toContain(paragraph(399));
  });

  it("still stores no pages for a PDF whose form feeds do not match its page count", async () => {
    const rows = await pageIndex({ markdown: "page one\fpage two", pageCount: 5, format: "pdf", filename: "scan.pdf", mimeType: "application/pdf" });
    expect(rows).toEqual([]);
  });
});
