import { formatLogError } from "@docslurp/shared/error-details";
import { recordPoolFailover } from "../lib/capability-pools.js";
import type postgres from "postgres";
import sharp from "../tools/isolated-image.js";
import { embeddingSpaceUri, l2Normalize, packSignBits, pageCredits, ladderAllowsOffPlanReads, qualityAllowsPageReading, quantizeInt8 } from "@docslurp/shared";

import { ensurePageRows, markPagesEmbedded } from "../deferred/page-ledger.js";
import {
  resolvePageImageEmbedderWithReason,
  type PageImageEmbedder,
} from "../deferred/page-image-embedders.js";
import type { Document, ProjectRun } from "../models.js";
import { completeDocumentPages, runDocumentStage, runDocuments, runSpentCents, skipCompletedPages } from "../pipeline/checkpoints.js";
import type { PdfRasterCache } from "../pipeline/pdf-asset-cache.js";
import type { Stage, WorkflowState } from "../pipeline/pipeline.js";
import type { PipelineUsageEventLedger } from "../pipeline/usage-ledger.js";
import type { ArtifactStore } from "../tools/storage.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { sniffedPdf } from "../lib/sniffed-pdf.js";
import { PAGE_RENDITION, pageRenditionKey, parseRawRendition, type RawRendition } from "../lib/page-rendition.js";

type Sql = postgres.Sql<Record<string, unknown>>;

export const PAGE_EMBED_WINDOW = 16;
/** Visual Pages: long edge in pixels (never upscaled) and JPEG quality. */
export const PAGE_IMAGE_MAX_EDGE = 1024;
export const PAGE_IMAGE_JPEG_QUALITY = 85;
/** Render density; 96 dpi gives >= 1024 px on the long edge for letter/A4, then sharp downsizes. */
const RENDER_DPI = 96;

export interface PageEmbedDeps {
  sql: Sql;
  rasters: Pick<PdfRasterCache, "renderSelectedPages">;
  storage: Pick<ArtifactStore, "getBytes" | "deleteKeys">;
  embedder: PageImageEmbedder;
  usage: PipelineUsageEventLedger;
  /** The project's visual-pages route (the level that chose the embedder), for the usage record. */
  route?: string;
}

export interface EmbedPageImagesResult {
  embeddedPages: number[];
  /** Set when the call stopped early; pages after the stop were not embedded. */
  stoppedBy?: "cost-cap" | "quality-fast" | "no-vm-rendition";
  /** Pages of an uploaded image without the OCR boundary's rendition: not embedded (never decoded from the customer's bytes). */
  skippedWithoutRendition?: number[];
  /** Pages whose image no parser VM could convert (a sandbox policy refusal): not embedded, never decoded on the host. */
  skippedWithoutVm?: number[];
  inputTokens: number;
  costCents: number;
}


/**
 * Downscales to <= 1024 px on the long edge (never upscaling) and encodes JPEG q85. `sharp` here is tools/isolated-image.ts:
 * outside development the decode runs in the parser VM (image-task.mjs, a VM session checked per command), never on the
 * worker host; with no VM session it throws a SandboxPolicyError and the page is skipped (isVmRefusal).
 */
export async function toPageJpeg(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp(bytes)
      .rotate()
      .resize({ width: PAGE_IMAGE_MAX_EDGE, height: PAGE_IMAGE_MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: PAGE_IMAGE_JPEG_QUALITY })
      .toBuffer(),
  );
}

/**
 * A rendition's pixels as the embedder's JPEG. sharp reads them as raw RGB (no decoder, no colour profile, no EXIF), capped
 * at PAGE_RENDITION's pixel bound.
 */
export async function renditionToPageJpeg(raw: RawRendition): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp(raw.pixels, { raw: { width: raw.width, height: raw.height, channels: 3 }, limitInputPixels: PAGE_RENDITION.maxLongEdge * PAGE_RENDITION.maxLongEdge, failOn: "error" })
      .resize({ width: PAGE_IMAGE_MAX_EDGE, height: PAGE_IMAGE_MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: PAGE_IMAGE_JPEG_QUALITY })
      .toBuffer(),
  );
}

/** A refusal to run the image conversion without a VM session (SandboxPolicyError, possibly wrapped). */
function isVmRefusal(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    if ((current as { name?: unknown }).name === "SandboxPolicyError") return true;
  }
  return false;
}

interface RenderedWindow {
  pages: number[];
  jpegs: Uint8Array[];
}

/**
 * Per-window render -> embed -> store pipeline, reusable for any page subset. Rendering of window
 * N+1 overlaps with embedding of window N; raster artifacts this call created are deleted as soon
 * as their JPEG exists (cache hits belong to other stages and are left alone).
 */
export async function embedPageImages(
  deps: PageEmbedDeps,
  args: {
    document: Document;
    pages: number[];
    run: Pick<ProjectRun, "id" | "orgId" | "projectId"> & { pipeline?: Pick<ProjectRun["pipeline"], "quality"> };
    signal?: AbortSignal;
    windowSize?: number;
    onWindow?: (info: { embedded: number[]; windowIndex: number; windows: number }) => Promise<void> | void;
    /** Called before each window with its estimated cost in cents; return false to stop cleanly. */
    canAfford?: (estimatedCents: number) => boolean;
  },
): Promise<EmbedPageImagesResult> {
  const { document, run, signal } = args;
  const size = Math.max(1, args.windowSize ?? PAGE_EMBED_WINDOW);
  const pages = [...new Set(args.pages)].filter((p) => Number.isInteger(p) && p >= 1).sort((a, b) => a - b);
  const windows: number[][] = [];
  for (let i = 0; i < pages.length; i += size) windows.push(pages.slice(i, i + size));
  const result: EmbedPageImagesResult = { embeddedPages: [], inputTokens: 0, costCents: 0 };
  if (windows.length === 0) return result;
  // Fast reads no page: embedding a page image is a model read that bills Rich. The server refuses Fast with visual
  // indexing; this is the backstop, so nothing is rendered, embedded or charged.
  if (!qualityAllowsPageReading(run.pipeline?.quality)) {
    console.error(`[page-embed] refused under quality fast run=${run.id} document=${document.id} pages=${pages.length}`);
    result.stoppedBy = "quality-fast";
    return result;
  }
  // An Auto ladder limit (pipeline.ladder) plans every model read of a page; embeddings read pages outside that plan. The
  // server refuses visual mode with a limit; this is the backstop (nothing rendered, embedded or charged).
  if (!ladderAllowsOffPlanReads(run.pipeline as never).pageEmbeddings) {
    console.error(`[page-embed] refused under an Auto ladder limit run=${run.id} document=${document.id} pages=${pages.length}`);
    result.stoppedBy = "quality-fast";
    return result;
  }
  if (!run.projectId) throw new Error("page-embed requires a project-scoped run");
  // Page images are decoded in this process (sharp/libvips) to make the JPEG the embedder reads. Only images we produced may
  // be: a PDF page's render, or for an uploaded image the bounded rendition its OCR boundary wrote (lib/page-rendition.ts).
  // The customer's own image bytes are never decoded here; a page without a rendition is skipped and reported.
  const imageUpload = !sniffedPdf(document);
  const projectId = run.projectId;
  await ensurePageRows(deps.sql, document.id, document.pageCount);
  // The conversion runs in the parser VM outside development (toPageJpeg). Without a VM session the page is skipped with a
  // logged refusal: no host fallback. Other errors (VM capacity, a deadline) fail the window and are retried.
  const pageJpeg = async (pageNumber: number, convert: () => Promise<Uint8Array>): Promise<Uint8Array | null> => {
    try {
      return await convert();
    } catch (error) {
      if (!isVmRefusal(error)) throw error;
      console.error(`[page-embed] ALERT refused page image run=${run.id} document=${document.id} page=${pageNumber}: no parser VM to convert it; ` +
        "skipped (never decoded on the worker host)", formatLogError(error));
      (result.skippedWithoutVm ??= []).push(pageNumber);
      return null;
    }
  };

  const renderWindow = async (windowPages: number[]): Promise<RenderedWindow> => {
    if (imageUpload) {
      const out: RenderedWindow = { pages: [], jpegs: [] };
      for (const pageNumber of windowPages) {
        const rendition = await deps.storage.getBytes(pageRenditionKey(document, pageNumber)).catch(() => null);
        if (!rendition) {
          (result.skippedWithoutRendition ??= []).push(pageNumber);
          continue;
        }
        // Re-validated at read time: stored bytes are trusted no more than the boundary's.
        const raw = parseRawRendition(rendition);
        if (!raw) {
          console.warn(`[page-embed] refused a stored rendition run=${run.id} document=${document.id} page=${pageNumber}: not a raw RGB rendition within its caps`);
          (result.skippedWithoutRendition ??= []).push(pageNumber);
          continue;
        }
        const jpeg = await pageJpeg(pageNumber, () => renditionToPageJpeg(raw));
        if (!jpeg) continue;
        out.jpegs.push(jpeg);
        out.pages.push(pageNumber);
      }
      return out;
    }
    const rasters = await deps.rasters.renderSelectedPages({
      document,
      runId: run.id,
      pageNumbers: windowPages,
      dpi: RENDER_DPI,
      signal,
    });
    const transient = rasters.filter((r) => !r.cacheHit).map((r) => r.artifactKey);
    try {
      const out: RenderedWindow = { pages: [], jpegs: [] };
      for (const raster of [...rasters].sort((a, b) => a.pageNumber - b.pageNumber)) {
        if (raster.customerOriginal) throw new Error(`page-embed refused to decode the customer's original bytes document=${document.id}`);
        const bytes = await deps.storage.getBytes(raster.artifactKey);
        const jpeg = await pageJpeg(raster.pageNumber, () => toPageJpeg(bytes));
        if (!jpeg) continue;
        out.jpegs.push(jpeg);
        out.pages.push(raster.pageNumber);
      }
      return out;
    } finally {
      await deps.storage.deleteKeys(transient).catch(() => undefined);
    }
  };

  // Customer credits: a page embedded as an image is read by a model, so it bills as a Rich page (pricing provider).
  const estimate = (windowPages: number) => pageCredits("rich", windowPages);
  if (args.canAfford && !args.canAfford(estimate(windows[0]!.length))) {
    result.stoppedBy = "cost-cap";
    return result;
  }
  let next: Promise<RenderedWindow> | null = renderWindow(windows[0]!);
  for (let index = 0; index < windows.length; index++) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    if (index > 0 && args.canAfford && !args.canAfford(estimate(windows[index]!.length))) {
      result.stoppedBy = "cost-cap";
      await next?.catch(() => undefined); // let the prefetched render clean up its rasters
      break;
    }
    const current = next!;
    next = null;
    const currentWindow = await current;
    if (index + 1 < windows.length) {
      next = renderWindow(windows[index + 1]!);
      next.catch(() => undefined); // surfaced when awaited; avoids unhandled rejection if embedding throws first
    }
    if (currentWindow.pages.length === 0) continue;

    const embedded = await deps.embedder.embedImages(currentWindow.jpegs.map((jpeg) => ({ jpeg })), signal);
    // The call was billed even when its answer is unusable: record it first (provider cost only), then fail.
    const mismatch = embedded.vectors.length !== currentWindow.pages.length;
    deps.usage.record({
        provider: deps.embedder.provider,
        model: deps.embedder.model,
        metric: "page-image-embedding",
        amount: embedded.inputTokens,
        unit: "token",
        inputTokens: embedded.inputTokens,
        costCents: embedded.costCents,
        metadata: {
          documentId: document.id, pages: currentWindow.pages.length, dims: deps.embedder.dims, tokenSource: "api",
          modelConfig: { inputType: "image", dimensions: deps.embedder.dims, batchSize: currentWindow.pages.length, renderDpi: RENDER_DPI },
          modelClass: { visualPagesRoute: deps.route ?? "auto" },
          ...(mismatch ? { outcome: "failed" } : {}),
        },
      }
    );
    if (mismatch) throw new Error(`Embedder returned ${embedded.vectors.length} vectors for ${currentWindow.pages.length} pages`);
    for (const pageNumber of currentWindow.pages) {
      deps.usage.chargeRichPage({ documentId: document.id, pageNumber, readBy: "page-image-embedding", model: deps.embedder.model });
    }

    const rows = currentWindow.pages.map((pageNumber, i) => {
      const unit = l2Normalize(embedded.vectors[i]!);
      const modelUri = embeddingSpaceUri({ provider: deps.embedder.provider, model: deps.embedder.model, dimensions: unit.length });
      const bits = packSignBits(unit);
      const q = quantizeInt8(unit);
      return {
        document_id: document.id,
        page_number: pageNumber,
        model: deps.embedder.model,
        model_uri: modelUri,
        dims: unit.length,
        bits: Buffer.from(bits),
        int8: Buffer.from(q.values.buffer, q.values.byteOffset, q.values.byteLength),
        scale: q.scale,
        project_id: projectId,
        org_id: run.orgId ?? null,
      };
    });
    await deps.sql`
      insert into document_page_vectors ${deps.sql(rows)}
      on conflict (document_id, page_number, model) do update
      set dims = excluded.dims, bits = excluded.bits, int8 = excluded.int8, scale = excluded.scale, model_uri = excluded.model_uri
    `;
    await markPagesEmbedded(deps.sql, document.id, currentWindow.pages, deps.embedder.model, rows[0]?.model_uri ?? null);
    result.embeddedPages.push(...currentWindow.pages);
    result.inputTokens += embedded.inputTokens;
    result.costCents += embedded.costCents;
    await args.onWindow?.({ embedded: currentWindow.pages, windowIndex: index, windows: windows.length });
  }
  if (result.skippedWithoutRendition?.length) {
    console.error(
      `[page-embed] skipped ${result.skippedWithoutRendition.length} page(s) without an OCR-boundary rendition run=${run.id} document=${document.id} ` +
        "(the uploaded image is never decoded in the worker; those pages are indexed by text only)",
    );
    if (result.embeddedPages.length === 0) result.stoppedBy = "no-vm-rendition";
  }
  if (result.skippedWithoutVm?.length && result.embeddedPages.length === 0) result.stoppedBy = "no-vm-rendition";
  return result;
}

/** True when spending `estimatedCents` more keeps the run within `maxCostCents` (no cap: always). */
export function withinCostCap(state: WorkflowState, estimatedCents: number): boolean {
  const cap = state.run.pipeline.maxCostCents;
  if (cap === null || cap === undefined || cap <= 0) return true;
  return runSpentCents(state) + estimatedCents <= cap;
}

export class PageEmbedStage implements Stage {
  readonly name = "page-embed";

  constructor(
    private readonly rasters: Pick<PdfRasterCache, "renderSelectedPages">,
    private readonly storage: ArtifactStore,
    private readonly sql: () => Sql,
    private readonly embedderOverride?: PageImageEmbedder,
  ) {}

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    const pipeline = state.run.pipeline;
    // Fast reads no page (no Rich charge): skip visual embedding entirely; text indexing still runs.
    if (!qualityAllowsPageReading(pipeline.quality) || !ladderAllowsOffPlanReads(pipeline).pageEmbeddings) {
      console.error(`[page-embed] skipped: ${qualityAllowsPageReading(pipeline.quality) ? "an Auto ladder limit" : "quality fast"} does not embed page images run=${state.run.id} documents=${state.documents.length}`);
      return;
    }
    const resolved = this.embedderOverride
      ? { embedder: this.embedderOverride, reason: null }
      : resolvePageImageEmbedderWithReason({ route: pipeline.visualPages?.route ?? "auto", privacyMode: pipeline.privacyMode });
    const embedder = resolved.embedder;
    if (!embedder) {
      // Fail closed without failing the run: no embedder with a stated US or EU region, so no page image leaves the
      // worker. Text indexing still runs; the reason is recorded (log and telemetry).
      console.error(`[page-embed] skipped: page-image embedding is unavailable (${resolved.reason}); register a Jina v5 omni nano private endpoint attesting a US or EU region (DOCSLURP_PRIVATE_MODEL_ENDPOINTS) run=${state.run.id} documents=${state.documents.length}`);
      recordPoolFailover("vision", "page-embed", null, "region");
      return;
    }
    const deps: PageEmbedDeps = {
      sql: this.sql(),
      rasters: this.rasters,
      storage: this.storage,
      embedder,
      usage: state.usageLedger,
      route: pipeline.visualPages?.route ?? "auto",
    };
    await runDocuments(state.documents, state.docConcurrency, async (document) => {
      await runDocumentStage(
        state,
        document,
        this.name,
        `${document.id}:page-embed`,
        "page image vectors stored",
        async () => {
          const pageCount = Math.max(1, document.pageCount);
          const allPages = Array.from({ length: pageCount }, (_, i) => i + 1);
          const done = await deps.sql<{ page_number: number }[]>`
            select page_number from document_page_vectors
            where document_id = ${document.id} and model = ${embedder.model}
          `;
          const todo = skipCompletedPages(new Set(done.map((r) => r.page_number)), allPages);
          const outcome = await embedPageImages(deps, {
            document,
            pages: todo,
            run: state.run,
            signal,
            canAfford: (estimatedCents) => withinCostCap(state, estimatedCents),
          });
          if (outcome.stoppedBy) {
            console.warn(`[page-embed] document=${document.id} stopped by ${outcome.stoppedBy} after ${outcome.embeddedPages.length}/${todo.length} pages`);
          }
          await completeDocumentPages(state, document, this.name, outcome.embeddedPages, pageCount, false);
          const key = `${runArtifactRoot(state.run, document.userId)}/page-embed/${document.id}/manifest.json`;
          await this.storage.putJson(key, {
            documentId: document.id,
            model: embedder.model,
            dims: embedder.dims,
            embeddedPages: outcome.embeddedPages.length,
            reusedPages: pageCount - todo.length,
            stoppedBy: outcome.stoppedBy ?? null,
            remainingPages: todo.length - outcome.embeddedPages.length,
            inputTokens: outcome.inputTokens,
            costCents: outcome.costCents,
          });
          return {
            artifactUri: this.storage.uri(key),
            stats: {
              // The ingest report lists this under skipped stages (reason image-without-vm-rendition).
              ...(outcome.stoppedBy === "no-vm-rendition" ? { skipped: true, reason: "image-without-vm-rendition" } : {}),
              skippedWithoutRendition: outcome.skippedWithoutRendition?.length ?? 0,
              embeddingModel: embedder.model,
              dims: embedder.dims,
              embeddedPages: outcome.embeddedPages.length,
              reusedPages: pageCount - todo.length,
              stoppedBy: outcome.stoppedBy ?? null,
              remainingPages: todo.length - outcome.embeddedPages.length,
              inputTokens: outcome.inputTokens,
              costCents: outcome.costCents,
            },
          };
        },
        signal,
      );
    });
  }
}
