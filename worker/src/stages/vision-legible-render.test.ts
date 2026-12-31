import { afterEach, describe, expect, it, vi } from "vitest";

import type { Config } from "../config.js";
import { DOPPLER_PAGE_FACTS_SLOT, dopplerFolderKey } from "../extractors/doppler-figures.js";
import { LEGIBLE_RENDER_MAX_LONG_EDGE_PX } from "../lib/legible-render.js";
import type { Document } from "../models.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { docLine, jsonl, runLine, scanPage, textPage } from "../test/doppler-page-facts-fixture.js";
import type { CommandRunner } from "../tools/runner.js";
import { VisionExtractStage } from "./vision-extract.js";

afterEach(() => { vi.unstubAllEnvs(); });

const document = {
  id: "doc-1", userId: "user-1", runId: "run-1", artifactRoot: "org-1/run-1", pageCount: 3, mimeType: "application/pdf",
  filename: "mvidia-leather-jacket-export-terms.pdf",
} as Document;

/** Page 1: ordinary body text. Page 2: the fine print of the MVIDIA export terms. Page 3: a pocket-sized scan, no text layer. */
function factsJsonl(): string {
  const dense = textPage(2);
  const pocket = scanPage(3, { geometry: { widthPt: 298, heightPt: 200, rotation: 0, userUnit: 1 } });
  return jsonl([
    docLine(),
    textPage(1),
    { ...dense, text: { ...(dense.text as object), charCount: 9_000, visibleCharCount: 9_000 } },
    { ...pocket, text: { ...(pocket.text as object), charCount: 0, invisibleCharCount: 0, wordCount: 0, invisibleWordCount: 0, textLayer: "none" },
      images: { ...(pocket.images as object), items: [{ ...((pocket.images as { items: object[] }).items[0]), bbox: [0, 0, 298, 200], px: [2480, 1665] }] } },
    runLine(),
  ]);
}

function harness(key = dopplerFolderKey(document, "run-1", "pageFacts")) {
  const reads: string[] = [];
  const storage = {
    bucket: "test",
    uri: (k: string) => `s3://test/${k}`,
    async getBytes(k: string) { reads.push(k); return Buffer.from(factsJsonl()); },
  };
  const state = {
    run: { id: "run-1", orgId: "org-1" },
    artifactLedger: { readDocument: (_id: string, slot: string) => slot === DOPPLER_PAGE_FACTS_SLOT ? `s3://test/${key}` : undefined },
  } as unknown as WorkflowState;
  const stage = new VisionExtractStage({} as CommandRunner, storage as never, {} as Config, {} as never);
  const targets = (pages: number[], maxLongEdgePx?: number) =>
    (stage as unknown as { legibleRenderTargetsFor(s: WorkflowState, d: Document, p: number[], e?: number): Promise<Map<number, number> | undefined> })
      .legibleRenderTargetsFor(state, document, pages, maxLongEdgePx);
  return { targets, reads };
}

describe("legibility targets for a hosted page read", () => {
  it("targets the dense page and the pocket scan, and leaves the ordinary page alone", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { targets } = harness();
    const result = await targets([1, 2, 3]);
    expect([...(result ?? new Map()).keys()]).toEqual([2, 3]);
    expect(result?.get(2)).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
    expect(result?.get(3)).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
    expect(await targets([1])).toBeUndefined();
  });

  it("reads a document's page facts once, however many single-page calls ask", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { targets, reads } = harness();
    await Promise.all([1, 2, 3, 2, 3].map((page) => targets([page])));
    await targets([2]);
    expect(reads).toHaveLength(1);
  });

  it("is switched off by DOCSLURP_LEGIBLE_RENDER=off without reading anything", async () => {
    vi.stubEnv("DOCSLURP_LEGIBLE_RENDER", "off");
    const { targets, reads } = harness();
    expect(await targets([2, 3])).toBeUndefined();
    expect(reads).toHaveLength(0);
  });

  it("ignores page facts stored outside the document's own folder", async () => {
    const { targets, reads } = harness("org-2/run-9/other-document/page-facts.jsonl");
    expect(await targets([2, 3])).toBeUndefined();
    expect(reads).toHaveLength(0);
  });
});
