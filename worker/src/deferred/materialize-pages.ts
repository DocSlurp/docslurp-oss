import { formatLogError } from "@docslurp/shared/error-details";
import { withPreparedHtmlTables } from "../pipeline/html-table-vm.js";
import { effectiveParseSourceDecision, isUnscannedParseSourceKey } from "../lib/parse-source.js";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import type { JSONValue, Sql } from "postgres";

import {
  buildPricedAiUsageLedgerEvent,
  calculateAiUsageCostCents,
  embeddingRequestConfig,
  embeddingRouteSpaceUri,
  modelRecordUri,
  pageCredits,
  ladderAllowsOffPlanReads,
  ladderForbidsVision,
  pageReadingQuality,
  qualityAllowsPageReading,
  richPagesForOutputTokens,
  type MaterializePagesInput,
  type PipelineFeatures,
  switchDisabled,
  isPageWithheld,
  type PiiPatternType,
  isDeferredMode,
  piiPolicyWithholds,
  withoutPendingScan,
} from "@docslurp/shared";

import type { Config } from "../config.js";
import type { Store } from "../db/store.js";
import { resolveEmbeddingModel } from "../embeddings/resolver.js";
import { runLocalArtifactCommand } from "../extractors/local-artifact-adapters.js";
import { readPdfTextLayer } from "../processor/pdf-text-layer.js";
import { createPiiTextScanner } from "../lib/pii-redaction.js";
import type { Document, EmbeddingProfile } from "../models.js";
import { chunkTextWithMeta, htmlTableSources } from "../pipeline/chunking.js";
import {
  contiguousPageRanges,
  normalizePageNumbers,
  PdfRasterCache,
  PdfSourceCache,
} from "../pipeline/pdf-asset-cache.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { projectVectorLocation } from "../stages/lancedb-location.js";
import type { PipelineUsageEventLedger } from "../pipeline/usage-ledger.js";
import { resolvePolicy } from "../stages/pii-detect.js";
import { loadDocumentPiiWithholding } from "../pipeline/pii-gate.js";
import { recordDeferredPiiMatch } from "../lib/pii-deferred-outcome.js";
import { embedTextChunks, estimateTokens, type RemoteEmbeddingUsage, type VectorBackendRecord } from "../stages/embedding-runtime.js";
import { deleteLanceDbRecords, writeLanceDbRecords } from "../stages/lancedb-writer.js";
import type { CommandRunner } from "../tools/runner.js";
import { sanitizeVisionPageTables } from "../pipeline/vision-tables-vm.js";
import type { ArtifactStore } from "../tools/storage.js";
import { readWithOcr } from "../ocr/engine.js";
import { recordOcrReads } from "../ocr/ledger.js";
import { executeVisionRuntime, isVisionModelRefusal, visionRenderLongEdge, type VisionPrimaryFailure } from "../tools/vision-runtime.js";
import { guardedVisionCall, priceVisionResult, type GuardedVisionOutcome } from "../lib/guarded-vision-call.js";
import { recordVisionRead, type VisionRequestGate } from "../lib/vision-attempt-guard.js";
import { DocumentNotFoundError } from "../db/missing-document.js";
import { invalidateRunBriefsForDocument } from "../db/run-brief-ledger.js";
import { jsonRowsText } from "../db/sql-helpers.js";
import { billLockedMaterializedPages, lockPageRows } from "../db/page-base-fee.js";
import { markPages } from "./page-ledger.js";
import { OcrInfrastructureError } from "../ocr/mode.js";
import { finalizePageExtracts, logFinalizeOutcome, materializedPageRecords, pageExtractStatements, recordPageExtracts, type PageExtractState } from "../pipeline/page-extracts.js";

/** Failure reason for a page Fast left unread because it has no text layer (kept as its page image). */
export const KEPT_AS_IMAGE_REASON = "kept-as-image";
/** A query-time read found no words on the page (final when the OCR engine read it). */
export const EMPTY_PAGE_REASON = "empty-page";
/** Pages with fewer non-space characters than this have no usable text layer. */
export const MIN_TEXT_LAYER_CHARS = 40;
/** Chunks per embedding call. */
export const EMBED_BATCH_CHUNKS = 256;
const CHUNK_MAX_CHARS = 1800;
const OCR_DPI = 150;
const OCR_CONCURRENCY = 3;
const TEXT_LAYER_MAX_BYTES = 32 * 1024 * 1024;
const TEXT_LAYER_TIMEOUT_MS = 60_000;

export interface OcrPageResult {
  text: string;
  model: string;
  provider?: string;
  inputTokens: number;
  outputTokens: number;
  costCents: number;
  metadata?: Record<string, unknown>;
  /** The primary route's billed failure when the fallback read the page; the guarded call records it. */
  primaryFailure?: VisionPrimaryFailure;
}

/** Side-effecting edges, injectable so tests need no poppler, vision model, embedder or LanceDB. */
export interface PageMaterializerOps {
  /** Text layer for pages first..last (inclusive), one string per page. */
  extractText(document: Document, range: { first: number; last: number }, signal?: AbortSignal): Promise<string[]>;
  /** Rasterize + vision-OCR one page. */
  /** `gate` admits every vision request the read sends (the run's vision attempt guard). */
  ocrPage(document: Document, page: number, ctx: { runId: string; pipeline: PipelineFeatures; signal?: AbortSignal; gate: VisionRequestGate }): Promise<OcrPageResult>;
  /**
   * Fastest's query-time read: the OCR engine (no model) reads PDF pages without a text layer. Charges every page it
   * read with words as one OCR page on `usage` (recordOcrReads) and returns those pages in `charged`.
   */
  readPagesWithOcrEngine(document: Document, pages: number[], ctx: { usage: PipelineUsageEventLedger; signal?: AbortSignal }): Promise<{ pages: Array<{ pageNumber: number; text: string }>; charged: number[] }>;
  embed(args: {
    chunks: string[];
    profile: EmbeddingProfile;
    pipeline: PipelineFeatures;
    onRemoteUsage: (usage: RemoteEmbeddingUsage) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<{ vectors: number[][]; totalTokens?: number; costCents?: number }>;
  writeVectors(uri: string, table: string, records: VectorBackendRecord[], signal?: AbortSignal): Promise<void>;
  /** Deletes LanceDB rows by id (stale chunks of a re-chunked page). Missing table is a no-op. */
  deleteVectors(uri: string, table: string, ids: string[]): Promise<void>;
}

export interface PageMaterializerDeps {
  sql: Sql;
  store: Store;
  storage: ArtifactStore;
  runner: CommandRunner;
  config: Config;
  usage: PipelineUsageEventLedger;
  now?: () => number;
  /** Overrides for the external edges (tests); defaults use poppler, the vision runtime, `embedTextChunks` and LanceDB. */
  ops?: Partial<PageMaterializerOps>;
  /** Shared PDF source/raster cache; one per worker process is ideal. */
  rasterCache?: PdfRasterCache;
}

export interface MaterializePagesResult {
  indexed: number[];
  blocked: number[];
  failed: Array<{ page: number; reason: string }>;
  costCredits: number;
}

const rasterCaches = new WeakMap<object, PdfRasterCache>();

function defaultRasterCache(deps: PageMaterializerDeps): PdfRasterCache {
  if (deps.rasterCache) return deps.rasterCache;
  let cache = rasterCaches.get(deps.storage);
  if (!cache) {
    cache = new PdfRasterCache(deps.runner as never, deps.storage as never, new PdfSourceCache(deps.storage));
    rasterCaches.set(deps.storage, cache);
  }
  return cache;
}

function defaultOps(deps: PageMaterializerDeps): PageMaterializerOps {
  const raster = () => defaultRasterCache(deps);
  return {
    async extractText(document, range, signal) {
      const count = range.last - range.first + 1;
      if (document.mimeType !== "application/pdf") return Array.from({ length: count }, () => "");
      const sourcePath = await raster().sourcePath(document);
      const out = await readPdfTextLayer(
        runLocalArtifactCommand, sourcePath, range,
        { maxBytes: TEXT_LAYER_MAX_BYTES, timeoutMs: TEXT_LAYER_TIMEOUT_MS },
        signal,
      );
      // pdftotext separates pages with a form feed.
      const pages = out.toString("utf8").split("\f");
      return Array.from({ length: count }, (_, i) => pages[i] ?? "");
    },
    async ocrPage(document, page, ctx) {
      // Fail closed: Fastest (and Read scans off) never sends a page to a vision model.
      if (!qualityAllowsPageReading(ctx.pipeline.quality) || ladderForbidsVision(ctx.pipeline)) throw new Error(`quality fastest does not read page ${page} with a vision model`);
      const [artifact] = await raster().renderSelectedPages({
        document, runId: ctx.runId, pageNumbers: [page], dpi: OCR_DPI,
        ...(visionRenderLongEdge(ctx.pipeline.vision) !== undefined ? { maxLongEdgePx: visionRenderLongEdge(ctx.pipeline.vision)! } : {}),
        signal: ctx.signal,
      });
      if (!artifact) throw new Error(`could not render page ${page}`);
      const imagePath = await deps.storage.downloadToTempFile(artifact.artifactKey, `page-${page}-*.png`);
      try {
        const result = await executeVisionRuntime({
          imagePath,
          mimeType: artifact.mimeType,
          outputPath: `${imagePath}.vision.json`,
          vision: ctx.pipeline.vision,
          cfg: deps.config,
          runner: deps.runner,
          privacyMode: ctx.pipeline.privacyMode,
          signal: ctx.signal,
          gate: ctx.gate,
          visionModelFromProfile: ctx.pipeline.visionModelFromProfile,
        });
        // Priced on the route that served it: 0 on a local, loopback or private route, list price on a billed one.
        const costCents = priceVisionResult(result, deps.config);
        return {
          text: result.text,
          model: result.route.model,
          provider: result.route.provider,
          ...(result.primaryFailure ? { primaryFailure: result.primaryFailure } : {}),
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          costCents,
          metadata: { ...result.costMetadata, runtime: result.runtime, usageSource: result.usageSource, rasterArtifactUri: artifact.artifactUri },
        };
      } finally {
        await rm(`${imagePath}.vision.json`, { force: true });
        await rm(path.dirname(imagePath), { recursive: true, force: true });
      }
    },
    async readPagesWithOcrEngine(document, pages, ctx) {
      if (document.mimeType !== "application/pdf") return { pages: [], charged: [] };
      const source = await raster().sourcePath(document);
      const outcome = await readWithOcr(deps.runner as never, { source, kind: "pdf", pages, escalation: false, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      try {
        const charged = recordOcrReads(ctx.usage, document.id, outcome, { stage: "materialize", kind: "pdf" });
        return { pages: outcome.pages.map((page) => ({ pageNumber: page.pageNumber, text: page.text })), charged };
      } finally {
        await outcome.dispose();
      }
    },
    async embed(args) {
      return await embedTextChunks({
        chunks: args.chunks,
        profile: args.profile,
        config: deps.config,
        privacyMode: args.pipeline.privacyMode,
        runner: deps.runner,
        signal: args.signal,
        onRemoteUsage: args.onRemoteUsage,
      });
    },
    async writeVectors(uri, table, records, signal) {
      await writeLanceDbRecords(uri, table, records, signal);
    },
    async deleteVectors(uri, table, ids) {
      await deleteLanceDbRecords(uri, table, ids);
    },
  };
}

interface PreparedPage {
  page: number;
  text: string;
}

/**
 * Heading path for a page from the flat `document_maps.nodes` array
 * (`{ id, title, parentId, physicalStart, physicalEnd, ... }`): the title chain, via `parentId`,
 * of the deepest node whose physical range contains the page.
 */
export function headingPathsFromMap(nodes: unknown): (page: number) => string[] {
  type Node = { id: string; title: string; parentId: string | null; start: number; end: number };
  const byId = new Map<string, Node>();
  const ranged: Node[] = [];
  if (Array.isArray(nodes)) {
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") continue;
      const n = raw as Record<string, unknown>;
      if (typeof n.id !== "string" || typeof n.title !== "string") continue;
      const node: Node = {
        id: n.id,
        title: n.title.trim(),
        parentId: typeof n.parentId === "string" ? n.parentId : null,
        start: typeof n.physicalStart === "number" ? n.physicalStart : NaN,
        end: typeof n.physicalEnd === "number" ? n.physicalEnd : NaN,
      };
      byId.set(node.id, node);
      if (Number.isFinite(node.start) && Number.isFinite(node.end)) ranged.push(node);
    }
  }
  return (page) => {
    let best: Node | null = null;
    let bestSpan = Infinity;
    for (const node of ranged) {
      if (node.start > page || page > node.end) continue;
      const span = node.end - node.start;
      // Deepest = narrowest range; later nodes win ties (children follow parents).
      if (span <= bestSpan) { best = node; bestSpan = span; }
    }
    const path: string[] = [];
    const seen = new Set<string>();
    for (let cur = best; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) ?? null : null) {
      seen.add(cur.id);
      if (cur.title) path.unshift(cur.title);
    }
    return path;
  };
}

type PageRow = { id: string; documentId: string; runId: string; userId: string; pageNumber: number; text: string; tokenEstimate: number };
type ChunkRow = {
  id: string; documentId: string; runId: string; userId: string; chunkIndex: number; text: string;
  headingPath: string[]; pageNumber: number; tokenEstimate: number; metadata: Record<string, unknown>;
};

/** Store.insertPages on the publication transaction. Returns whether any existing page row had its text or page number replaced. */
async function insertPageRows(client: Sql, documentId: string, pages: PageRow[]): Promise<boolean> {
  if (pages.length === 0) return false;
  const rows = pages.map((page) => ({
    id: page.id, document_id: page.documentId, run_id: page.runId, user_id: page.userId,
    page_number: page.pageNumber, text: page.text, token_estimate: page.tokenEstimate,
  }));
  const [result] = await client<{ replaced: boolean }[]>`
    with incoming as (
      select r.id, r.document_id, r.run_id, r.user_id, r.page_number, r.text, r.token_estimate
      from jsonb_to_recordset(${jsonRowsText(rows)}::text::jsonb) as r(
        id text, document_id text, run_id text, user_id text, page_number integer, text text, token_estimate integer
      )
    ),
    prior as (
      select p.id, p.page_number, p.text
      from document_pages p
      join incoming inc on inc.id = p.id
      where p.document_id = ${documentId}
    ),
    written as (
      insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate)
      select inc.id, inc.document_id, inc.run_id, inc.user_id, inc.page_number, inc.text, inc.token_estimate
      from incoming inc
      on conflict (id) do update
      set run_id = excluded.run_id,
          user_id = excluded.user_id,
          page_number = excluded.page_number,
          text = excluded.text,
          token_estimate = excluded.token_estimate
      where document_pages.document_id = excluded.document_id
      returning id, page_number, text
    )
    select coalesce(bool_or(pr.id is not null and (pr.text is distinct from w.text or pr.page_number is distinct from w.page_number)), false) as replaced
    from written w
    left join prior pr on pr.id = w.id
  `;
  return result?.replaced === true;
}

/** Store.insertChunks on the publication transaction. */
async function insertChunkRows(client: Sql, chunks: ChunkRow[]): Promise<void> {
  for (let from = 0; from < chunks.length; from += 1000) {
    const rows = chunks.slice(from, from + 1000).map((chunk) => ({
      id: chunk.id, document_id: chunk.documentId, run_id: chunk.runId, user_id: chunk.userId, chunk_index: chunk.chunkIndex,
      text: chunk.text, heading_path: chunk.headingPath, page_number: chunk.pageNumber, token_estimate: chunk.tokenEstimate,
      metadata: client.json(chunk.metadata as JSONValue), content_hash: null, pipeline_version: null,
    }));
    await client`
      insert into document_chunks ${client(rows, "id", "document_id", "run_id", "user_id", "chunk_index", "text", "heading_path",
        "page_number", "token_estimate", "metadata", "content_hash", "pipeline_version")}
      on conflict (id) do update
      set document_id = excluded.document_id, run_id = excluded.run_id, user_id = excluded.user_id,
          chunk_index = excluded.chunk_index, text = excluded.text, heading_path = excluded.heading_path,
          page_number = excluded.page_number, token_estimate = excluded.token_estimate, metadata = excluded.metadata,
          content_hash = excluded.content_hash, pipeline_version = excluded.pipeline_version
    `;
  }
}

/** Store.linkChunksToPages on the publication transaction. */
async function linkChunksToPageRows(client: Sql, documentId: string, runId: string): Promise<void> {
  await client`
    update document_chunks c
    set parent_page_id = p.id
    from document_pages p
    where c.document_id = ${documentId} and c.run_id = ${runId}
      and p.document_id = ${documentId} and p.run_id = ${runId}
      and c.page_number = p.page_number and c.parent_page_id is null
  `;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

/**
 * Parse -> PII-check -> chunk -> embed -> index the requested pages of one document.
 * The caller owns the claim (`claimPages`); this marks each page `indexed`, `blocked-pii`
 * or `failed`. Chunk ids, which are also the LanceDB row ids, are generation-specific:
 * `${documentId}:p${page}:g${generation}:c${i}`, with a fresh generation per call (see step 5).
 */
export async function materializePageRange(
  deps: PageMaterializerDeps,
  input: MaterializePagesInput & { document: Document; pipeline: PipelineFeatures; run: WorkflowState["run"] },
): Promise<MaterializePagesResult> {
  const ops: PageMaterializerOps = { ...defaultOps(deps), ...deps.ops };
  const { document, pipeline, run, documentId } = input;
  const result: MaterializePagesResult = { indexed: [], blocked: [], failed: [], costCredits: 0 };
  const pages = normalizePageNumbers(input.pages, document.pageCount);
  if (pages.length === 0) return result;
  const [sourceVersion] = await deps.sql<{ materialization_generation: number; source_materialization_blocked: boolean }[]>`
    select materialization_generation, source_materialization_blocked from documents where id = ${documentId}
  `;
  if (!sourceVersion) throw new DocumentNotFoundError(documentId);
  if (sourceVersion.source_materialization_blocked) {
    await markPages(deps.sql, documentId, pages, "failed", { claimedBy: input.runId, failureReason: "source-content-invalidated" });
    result.failed = pages.map(page => ({ page, reason: "source-content-invalidated" }));
    return result;
  }
  // Fail closed (council R7-H1): a document with no parse decision from this build's quarantine (quarantined before it) is
  // never read from its upload; its pages fail until a reprocess re-quarantines it.
  if (effectiveParseSourceDecision(document) === "unscanned" || isUnscannedParseSourceKey(document.sourceKey)) {
    console.error(`[worker-source] status=parse-source-unscanned metric=parse_source_unscanned document=${documentId} run=${input.runId} pages=${pages.length}`);
    await markPages(deps.sql, documentId, pages, "failed", { claimedBy: input.runId, failureReason: "source-unscanned" });
    result.failed = pages.map(page => ({ page, reason: "source-unscanned" }));
    return result;
  }

  const failed = new Map<number, string>();
  const released: number[] = [];
  const prepared = new Map<number, PreparedPage>();
  /** Pages a model read with non-empty content, and the Rich pages each read is worth. */
  const modelReads = new Map<number, number>();
  // The model that read each page here, as its usage row names it, for the page extract record.
  const readModelUris = new Map<number, string>();
  /** Customer credits of each page's read (Rich charges buffered in the ledger). */
  const readCents = new Map<number, number>();
  /** Pages the OCR engine read here (Fastest): kept like a model read so a retry does not read them again. */
  const ocrReads = new Set<number>();
  /** Read text of pages this call read with no PII match, kept on the page row if the page then fails. */
  const keptReads = new Map<number, string>();
  let spentCents = 0;
  /** This publication's id generation: its chunk and vector ids are never written by another call. */
  const generation = randomBytes(6).toString("hex");

  // 0. Pages an earlier run read (one Rich charge, committed) and then failed after the read: index the kept read,
  // with no model call and no new charge (billLockedMaterializedPages stamps them without one). Retention purge,
  // a PII block and a human correction clear read_text; a purged run's documents never reuse one either way.
  // The model that made a kept read is the one its reading run's usage row names (`metadata.modelUri`, stamped on every
  // model call): it goes on this publication's page extract record. Only kept reads look it up (by run id, indexed).
  const storedRows = await deps.sql<{ page_number: number; read_text: string; read_model_uri: string | null }[]>`
    select s.page_number, s.read_text, (
      select au.metadata ->> 'modelUri' from usage_attribution au
      where au.run_id = s.read_billed_run and au.metadata ->> 'documentId' = s.document_id
        and au.metadata ->> 'pageNumber' = s.page_number::text and au.metadata ? 'modelUri'
      order by au.created_at desc limit 1
    ) as read_model_uri
    from document_page_states s
    join documents d on d.id = s.document_id
    join project_runs r on r.id = d.run_id
    where s.document_id = ${documentId} and s.page_number = any(${pages}::int[])
      and s.read_billed_run is not null and s.read_text is not null and s.state <> 'blocked-pii'
      and r.artifacts_purged_at is null
  `;
  const storedReads = new Map(storedRows.map((row) => [row.page_number, row.read_text]));
  const storedModelUris = new Map(storedRows.flatMap((row) => row.read_model_uri ? [[row.page_number, row.read_model_uri] as const] : []));

  // 1. Text layer per contiguous range, then OCR only pages without one.
  const texts = new Map<number, string>();
  for (const range of contiguousPageRanges(pages)) {
    try {
      const rangeTexts = await ops.extractText(document, range);
      rangeTexts.forEach((text, i) => texts.set(range.first + i, text));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Text layer unavailable: treat every page as needing OCR.
      for (let p = range.first; p <= range.last; p += 1) texts.set(p, "");
      console.warn(`[materialize] text layer failed for ${documentId} p${range.first}-${range.last}: ${reason}`, formatLogError(error));
    }
  }
  // Quality decides how pages without a text layer are read here: Smartest by vision transcription, Fastest by the OCR
  // engine (never a model), and Fastest with Read scans off not at all (kept as page images that render on demand).
  // An Auto ladder above-fast share (pipeline.ladder.maxEscalationShare.aboveFast) is planned per document at ingest; query-time reads
  // have no document-wide plan to count against, so they read no page under one (fail closed: the page stays an image). Query-time reads are plain transcription (the
  // ocr rung), so maxRung and the above-ocr share change nothing here.
  // DOCSLURP_DISABLE: `ai` stops every model read here; `ai-rescue` stops reads of pages without a text layer.
  const offPlanReads = ladderAllowsOffPlanReads(pipeline).pageReads && !switchDisabled(process.env, "ai-rescue");
  // Flat per-option pricing: the run's pinned class is what its pages bill, so a range never reads above it. The project's
  // settings are re-read for every range (materialize-activity.ts withSourcePipeline) and may have been raised since the
  // run was pinned: a run pinned below Rich makes no model read, and a run pinned Fast reads no page.
  const pinnedClass = deps.usage.optionPageClass();
  const pinForbidsVision = pinnedClass !== null && pinnedClass !== "rich";
  const readsPages = qualityAllowsPageReading(pipeline.quality) && !ladderForbidsVision(pipeline) && offPlanReads && !pinForbidsVision;
  const ocrEngineReads = !readsPages && (ladderForbidsVision(pipeline) || pinForbidsVision) && pinnedClass !== "fast" && qualityAllowsPageReading(pageReadingQuality(pipeline))
    && offPlanReads && document.mimeType === "application/pdf";
  const ocrPages: number[] = [];
  const ocrEnginePages: number[] = [];
  // Pages the OCR engine read and found empty: final (an OCR read is not charged, so a re-read would be free VM work).
  const ocrEmptyPages = new Set<number>();
  const keptUnread: number[] = [];
  const budgetCents = input.maxCredits > 0 ? input.maxCredits : Infinity; // 1 credit = 1 cent
  for (const page of pages) {
    const stored = storedReads.get(page);
    if (stored !== undefined) {
      prepared.set(page, { page, text: stored });
      continue;
    }
    const text = texts.get(page) ?? "";
    const hasTextLayer = text.replace(/\s+/g, "").length >= MIN_TEXT_LAYER_CHARS;
    // Text-layer pages bill as Fast pages, or at the run's option class under flat per-option pricing (charged by
    // billLockedMaterializedPages as they turn indexed). At an option price they count against the query's credit budget;
    // a page that does not fit stays claimable.
    if (hasTextLayer && pinnedClass && spentCents + pageCredits(pinnedClass, 1) > budgetCents) {
      released.push(page);
      failed.set(page, "credit-limit");
    } else if (hasTextLayer) {
      if (pinnedClass) spentCents += pageCredits(pinnedClass, 1);
      prepared.set(page, { page, text });
    }
    else if (readsPages) ocrPages.push(page);
    else if (ocrEngineReads) ocrEnginePages.push(page);
    else keptUnread.push(page);
  }
  for (const page of keptUnread) failed.set(page, KEPT_AS_IMAGE_REASON);
  // Every OCR request passes the run's vision attempt guard (page bound, rejection breaker, the org's
  // rolling uncharged-attempt bound), beside this materialization's own credit budget.
  const guardHost = { run, visionAttempts: deps.store?.visionAttempts ?? null };
  // Fastest: the OCR engine reads what the credit budget covers at the OCR page price; the rest stay claimable.
  if (ocrEnginePages.length > 0) {
    const ocrCost = pageCredits(deps.usage.optionPageClass() ?? "ocr", 1);
    const affordable = Number.isFinite(budgetCents) ? Math.max(0, Math.floor((budgetCents - spentCents) / ocrCost)) : ocrEnginePages.length;
    const reading = ocrEnginePages.slice(0, affordable);
    for (const page of ocrEnginePages.slice(affordable)) {
      released.push(page);
      failed.set(page, "credit-limit");
    }
    if (reading.length > 0) {
      try {
        const read = await ops.readPagesWithOcrEngine(document, reading, { usage: deps.usage });
        const charged = new Set(read.charged);
        const returned = new Map(read.pages.map((page) => [page.pageNumber, page.text]));
        for (const page of reading) {
          if (charged.has(page)) {
            spentCents += ocrCost;
            readCents.set(page, ocrCost);
          }
          const text = returned.get(page);
          if (text === undefined) failed.set(page, "ocr-unread");
          else if (text.replace(/\s+/g, "").length === 0) {
            failed.set(page, EMPTY_PAGE_REASON);
            ocrEmptyPages.add(page);
          }
          else {
            prepared.set(page, { page, text });
            ocrReads.add(page);
          }
        }
      } catch (error) {
        // An OCR boundary that could not run (capacity, a timeout) is retried by the activity, never a permanent kept page.
        if (error instanceof OcrInfrastructureError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[materialize] OCR engine read failed for ${documentId} pages ${reading.join(",")}: ${reason.slice(0, 300)}`, formatLogError(error));
        for (const page of reading) failed.set(page, KEPT_AS_IMAGE_REASON);
      }
    }
  }
  await mapLimit(ocrPages, OCR_CONCURRENCY, async (page) => {
    if (spentCents >= budgetCents) {
      released.push(page);
      failed.set(page, "credit-limit");
      return;
    }
    let guarded: GuardedVisionOutcome<OcrPageResult>;
    try {
      guarded = await guardedVisionCall({
        host: guardHost,
        vision: pipeline.vision,
        cfg: deps.config,
        target: { documentId, pageNumber: page, purpose: "page" },
        record: (usage) => deps.usage.record(usage),
        metadata: { materializedBy: input.reason, sessionId: input.sessionId },
        call: (gate) => ops.ocrPage(document, page, { runId: input.runId, pipeline, gate }),
        // Customer credits: a page the vision model transcribed here bills Rich (the usage ledger charges it, once per run and
        // page); that request leaves the org's uncharged count. Provider cost is ours.
        onResult: (ocr, gate) => {
          recordVisionRead(deps.usage, gate, { documentId, pageNumber: page }, {
            provider: ocr.provider ?? "vision-runtime",
            model: ocr.model,
            metric: "page-analysis",
            amount: 1,
            unit: "page",
            costCents: ocr.costCents,
            inputTokens: ocr.inputTokens,
            outputTokens: ocr.outputTokens,
            // The read completed (onResult): no provider metadata key may mark it otherwise (usage-ledger readCompleted).
            metadata: { ...ocr.metadata, documentId, pageNumber: page, materializedBy: input.reason, sessionId: input.sessionId, outcome: "completed" },
          });
        },
      });

    } catch (error) {
      if (isVisionModelRefusal(error, { includePolicyDenials: true })) {
        failed.set(page, "model-refused");
        return;
      }
      // A page rejected on every attempt (or failed after billing) was recorded with its provider
      // spend by the guarded call (unbilled: no customer credits); the guard bounds that spend.
      failed.set(page, error instanceof Error ? error.message : String(error));
      return;
    }
    if (!guarded.admitted) {
      // Refused by the run's or org's attempt bound: the page stays claimable for later.
      released.push(page);
      failed.set(page, `vision-stopped:${guarded.stop.reason}`);
      return;
    }
    const ocr = guarded.result;
    const richPages = richPagesForOutputTokens(ocr.outputTokens);
    // Flat per-option pricing: a pinned run's page owes its option price, whatever the read's output length.
    const optionClass = deps.usage.optionPageClass();
    const cost = optionClass ? pageCredits(optionClass, 1) : pageCredits("rich", richPages);
    spentCents += cost;
    readCents.set(page, cost);
    if (ocr.text.replace(/\s+/g, "").length === 0) failed.set(page, "empty-page");
    else {
      prepared.set(page, { page, text: ocr.text });
      modelReads.set(page, richPages);
      const uri = modelRecordUri({ provider: ocr.provider ?? "vision-runtime", model: ocr.model });
      if (uri) readModelUris.set(page, uri);
    }
  });

  // Model HTML tables: every model-read page of this document goes to the parser VM in one job (vision-tables-vm.ts).
  const modelRead = [...prepared.values()].filter((entry) => modelReads.has(entry.page));
  if (modelRead.length) {
    const { texts, stats } = await sanitizeVisionPageTables(modelRead.map((entry) => entry.text), deps.runner, { documentId });
    modelRead.forEach((entry, index) => { entry.text = texts[index]!; });
    if (stats.pages) console.log(`[vision-tables] document=${documentId} pages=${stats.pages} tables=${stats.tables} escapedPages=${stats.escapedPages} rawRegions=${stats.rawRegions}${stats.rawRegions ? ` rawReasons=${JSON.stringify(stats.rawReasons)}` : ""} vmCalls=${stats.vmCalls} vmMs=${stats.vmMs}`);
  }

  // 2. PII check with the project policy.
  const policy = resolvePolicy(pipeline);
  const scan = policy.enabled && policy.patterns.length > 0
    ? createPiiTextScanner(policy.patterns, policy.allowlistPatterns)
    : null;
  const blocked: number[] = [];
  /** Pages with any PII match: their read is never kept, so a retry re-reads under the policy in force then. */
  const piiMatched = new Set<number>();
  // Pages the document's ingest scan withheld stay withheld, whatever this read finds (page-scoped PII, one helper).
  // Pages not scanned yet are what this read is about to scan: only what the policy withheld is dropped here.
  const recorded = withoutPendingScan(await loadDocumentPiiWithholding(deps.sql as never, documentId));
  for (const entry of [...prepared.values()]) {
    if (!isPageWithheld(recorded, entry.page)) continue;
    piiMatched.add(entry.page);
    prepared.delete(entry.page);
    blocked.push(entry.page);
  }
  /** Pages this read matched (not already withheld), with the kinds of PII found: recorded before anything is indexed. */
  const newMatches = new Map<number, PiiPatternType[]>();
  /** Pages whose read text this batch scanned. */
  const scannedNow = new Set<number>();
  if (scan) {
    for (const entry of [...prepared.values()]) {
      scannedNow.add(entry.page);
      const scanned = scan(entry.text, entry.page);
      if (scanned.matches.length === 0) continue;
      piiMatched.add(entry.page);
      newMatches.set(entry.page, [...new Set(scanned.matches.map((match) => match.patternType))]);
      // Deferred pages are read one by one: block_indexing withholds the page that matched; block_document (below)
      // blocks the whole document.
      if (policy.action === "block_indexing" || policy.action === "block_document") {
        prepared.delete(entry.page);
        blocked.push(entry.page);
      } else if (policy.action === "redact_artifacts") {
        entry.text = scanned.redacted;
      }
    }
  }

  // A match is recorded on the document before anything of this batch is indexed, exactly as the ingest scan records it
  // (pii-deferred-outcome.ts): the page (types, findings, its image and the source withheld), merged with any earlier
  // outcome under the row lock. `block_document` (or every page withheld) blocks the document, and nothing of this
  // batch is indexed. Redaction records the redacted pages, whose images are then withheld.
  // Under a withholding or redaction policy in a deferred mode, the pages this read scanned are added to the
  // document's scan: their pixels and text become servable (unless withheld), and the source once every page is.
  // A page that was read and came back empty was read too: it counts as scanned (it holds no text to match).
  for (const [page, reason] of failed) if (reason === "empty-page") scannedNow.add(page);
  const scanProgress = scan && piiPolicyWithholds(policy) && isDeferredMode(pipeline)
    ? { scan: { pages: new Set([...scannedNow]), reset: false } }
    : {};
  if (newMatches.size > 0) {
    const merged = await deps.sql.begin((tx) => recordDeferredPiiMatch(tx as never, documentId, {
      pages: newMatches, action: policy.action, runId: input.runId, pageCount: document.pageCount,
      sourceUri: deps.storage.uri(document.sourceKey), ...scanProgress,
      matches: (text) => scan!(text).matches.length > 0,
    }));
    // Null: the document was withheld whole meanwhile (a concurrent read); fail closed for this batch too.
    if (merged?.blocked || (merged === null && policy.action !== "flag_for_review")) {
      for (const entry of [...prepared.values()]) { prepared.delete(entry.page); blocked.push(entry.page); }
    }
  } else if (scanProgress.scan && scannedNow.size > 0) {
    // Nothing matched: one locked update records the scanned pages (none when the scan is already complete).
    await deps.sql.begin((tx) => recordDeferredPiiMatch(tx as never, documentId, {
      // No match: nothing is withheld, so the source URI is not used.
      pages: new Map(), action: policy.action, runId: input.runId, pageCount: document.pageCount,
      sourceUri: "", ...scanProgress,
    }));
  }

  // 3. Chunk, with map headings when a document map exists.
  const mapRows = await deps.sql<{ nodes: unknown }[]>`select nodes from document_maps where document_id = ${documentId}`;
  const headingFor = headingPathsFromMap(mapRows[0]?.nodes);
  const chunks: Array<{ id: string; page: number; index: number; text: string; headingPath: string[] }> = [];
  await withPreparedHtmlTables([...prepared.values()].flatMap(entry => htmlTableSources(entry.text)), deps.runner, () => {
  for (const entry of [...prepared.values()].sort((a, b) => a.page - b.page)) {
    const mapHeading = headingFor(entry.page);
    let i = 0;
    for (const meta of chunkTextWithMeta(entry.text, CHUNK_MAX_CHARS)) {
      chunks.push({
        id: `${documentId}:p${entry.page}:g${generation}:c${i}`,
        page: entry.page,
        index: (entry.page - 1) * 1000 + i,
        text: meta.text,
        headingPath: meta.headingPath.length > 0 ? meta.headingPath : mapHeading,
      });
      i += 1;
    }
    if (i === 0) {
      prepared.delete(entry.page);
      failed.set(entry.page, "empty-page");
    } else if ((modelReads.has(entry.page) || ocrReads.has(entry.page)) && !piiMatched.has(entry.page)) {
      // A redacted read is not kept: a later block_indexing policy could not find the PII it removed.
      keptReads.set(entry.page, entry.text);
    }
  }
  });

  // 4. Embed (batched). Nothing is published yet: pages, chunks and vectors are written in step 5, only for pages
  // this run still holds.
  const profile = resolveEmbeddingModel(deps.config, pipeline);
  let dims = profile.dimensions;
  const vectors: number[][] = [];
  if (chunks.length > 0) {
    try {
      for (let from = 0; from < chunks.length; from += EMBED_BATCH_CHUNKS) {
        const batch = chunks.slice(from, from + EMBED_BATCH_CHUNKS);
        let recordedRemote = false;
        const embedded = await ops.embed({
          chunks: batch.map((c) => c.text),
          profile,
          pipeline,
          onRemoteUsage: async ({ inputTokens, chunks: n, served, nativeFailover, costCents, costMetadata }) => {
            recordedRemote = true;
            // The host that answered: the native endpoint for an OpenRouter-routed Perplexity embedding, else the profile's own.
            const provider = served?.provider ?? profile.provider;
            const model = served?.model ?? profile.model;
            const priced = buildPricedAiUsageLedgerEvent({
              provider, model, metric: "embedding-tokens", inputTokens,
              ...(costCents !== undefined ? { costCents, metadata: costMetadata } : {}),
            }, { fallback: { costPer1kInputTokens: deps.config.costPer1kInputTokens, costPer1kOutputTokens: 0 } });
            deps.usage.record({
              provider, model, metric: "embedding-tokens",
              amount: inputTokens, unit: "token", inputTokens, costCents: priced.costCents,
              metadata: { ...priced.metadata, ...(served ? { transport: "native" } : nativeFailover ? { transport: "openrouter-failover" } : {}), documentId, runtime: "remote", dimensions: profile.dimensions, chunks: n,
                tokenSource: "api", materializedBy: input.reason, sessionId: input.sessionId,
                modelConfig: embeddingRequestConfig({ ...profile, batchSize: EMBED_BATCH_CHUNKS }), modelClass: { embeddingProfile: profile.profile } },
            });
          },
        });
        if (embedded.vectors.length !== batch.length) throw new Error("embedding provider returned a different number of vectors");
        // Search filters vectors on the recorded model and dimension: a vector of another size would be unsearchable.
        const badVector = embedded.vectors.findIndex((vector) => !Array.isArray(vector) || vector.length !== profile.dimensions);
        if (profile.dimensions > 0 && badVector >= 0) {
          throw new Error(`embedding dimension mismatch: ${profile.model} is recorded as ${profile.dimensions} dimensions but vector ${from + badVector} has ${embedded.vectors[badVector]?.length ?? 0}`);
        }
        vectors.push(...embedded.vectors);
        if (!recordedRemote) {
          const tokens = embedded.totalTokens ?? batch.reduce((sum, c) => sum + estimateTokens(c.text), 0);
          deps.usage.record({
            provider: profile.provider, model: profile.model, metric: "embedding-tokens",
            amount: tokens, unit: "token", inputTokens: tokens,
            costCents: profile.runtime === "remote" ? undefined : 0,
            metadata: { documentId, runtime: profile.runtime, dimensions: profile.dimensions, chunks: batch.length,
              tokenSource: embedded.totalTokens !== undefined ? "api" : "estimate", materializedBy: input.reason, sessionId: input.sessionId,
              modelConfig: embeddingRequestConfig({ ...profile, batchSize: EMBED_BATCH_CHUNKS }), modelClass: { embeddingProfile: profile.profile } },
          });
        }
      }
      dims = profile.dimensions > 0 ? profile.dimensions : vectors[0]?.length ?? dims;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const page of [...prepared.keys()]) failed.set(page, reason);
      prepared.clear();
    }
  }

  // 5. Publish and bill, fenced on the claim and on the run. The vectors are written first, outside every lock; then one
  // short transaction takes, in the canonical order (projects, run, document, page rows, extract rows), the locks below,
  // checks the run is live with no cancel requested, and publishes only the pages this run still holds
  // (`claimed_by_run = runId`): document_pages, document_chunks, stale-chunk cleanup, the state transition and
  // (query/backfill) the billing decision. A page this run lost publishes nothing, cleans up nothing and is billed by its
  // owner. Another run cannot claim, publish or bill these pages while the rows are locked.
  //
  // Lock order: projects FOR KEY SHARE (the run's and the document's: a project delete, which cascades through runs and
  // documents, waits before it locks anything this publication needs), then the run row (FOR UPDATE when this call bills,
  // the lock billLockedMaterializedPages takes, so it is never upgraded; FOR NO KEY UPDATE otherwise, the lock every update
  // of the run takes), then the document FOR NO KEY UPDATE (the lock a completion's documents UPDATE takes), then its page
  // rows and extract rows. A cancel, failure or refusal (run, then documents) and a project delete therefore queue
  // behind the publication or the publication behind them; neither waits on the other in a cycle.
  //
  // Liveness: docslurp_assert_stage_write(run, true) (migration 0205) refuses a run that is gone, ended (failed,
  // completed, cancelled, blocked, dead-letter) or has a cancel requested. A materialize range is new work, never a
  // stage already in flight that a cancel lets finish, so a requested cancel stops it as an ended run does. Checked once
  // before the vectors are written (a run that already ended writes none) and again under the run row lock, which holds
  // to commit: a cancel that committed meanwhile refuses the publication (rolled back, the vectors deleted), and a later
  // one waits for it to commit.
  //
  // Vectors: LanceDB is outside Postgres. Their ids are this call's generation (`${documentId}:p${page}:g${generation}:c${i}`),
  // written by no other run or attempt, so deleting them can never remove another publication's vectors: not when a
  // rolled-back publication's cleanup runs after a retry has republished the page, and not when a stale cleanup runs late.
  // The committed document_chunks rows name the live generation. Vectors of pages the transaction does not publish (lost
  // claims, revoked or invalidated reads) are deleted after it commits.
  //
  // Visibility: a vector is searchable only through a committed document_chunks row with its id. These records carry
  // no LanceDB hydration columns (the native backfill skips deferred chunks too), so both the Postgres and the native
  // (SEARCH_LANCEDB_NATIVE) vector paths hydrate them from document_chunks by id; vectors of an attempt that rolled
  // back are never served. They are deleted best effort, only when the transaction certainly rolled back (see the
  // catch below). Stale vectors (chunks this publication replaced) are deleted after the commit; their chunk rows went
  // with it, so they are already unsearchable.
  const rangePages = [...new Set([...pages])].sort((a, b) => a - b);
  const claimedBy = input.runId;
  const billsHere = input.reason !== "full-index";
  const location = projectVectorLocation(run, { model: profile.model, dimensions: dims }, deps.config.lancedb.root);
  let written: string[] = [];
  /** Customer credits of this call's committed billing decisions (billLockedMaterializedPages `credits`). */
  let chargedCredits = 0;
  let discard: string[] = [];
  let staleIds: string[] = [];
  let held = new Set<number>();
  let owned: number[] = [];
  const batches: Array<{ commit(): void }> = [];
  /** The transaction body finished: an error after this is from COMMIT, whose outcome is unknown. */
  let bodyDone = false;
  // A range that ends without committing its billing decision (the run ended or has a cancel requested, the document
  // went, the transaction rolled back) bills none of its reads: its buffered OCR and Rich read charges for these pages
  // are dropped, provider usage only, as a revoked source's are, so the progress flush after it persists no charge.
  // A later claim reads, and charges, the page once.
  const dropReadCharges = () => deps.usage.takeRichPageCharges(documentId, (page) => rangePages.includes(page)).commit();
  /** Held pages whose vectors were not written (the unlocked look did not find them held): released, never published. */
  const unwritten: number[] = [];
  try {
    await deps.sql`select docslurp_assert_stage_write(${claimedBy}, true)`;
    // An unlocked look first, so work already lost writes no vectors: pages another run holds now, a kept read cleared
    // meanwhile, a revoked source. The locked checks below decide; this only saves writes.
    const [source] = await deps.sql<{ materialization_generation: number | null; source_materialization_blocked: boolean | null }[]>`
      select materialization_generation, source_materialization_blocked from documents where id = ${documentId}`;
    const sourceCurrent = source !== undefined && !source.source_materialization_blocked
      && source.materialization_generation === sourceVersion.materialization_generation;
    const unlocked = sourceCurrent ? await deps.sql<{ page_number: number; claimed_by_run: string | null; read_text: string | null }[]>`
      select page_number, claimed_by_run, read_text from document_page_states
      where document_id = ${documentId} and page_number = any(${rangePages}::int[])` : [];
    const writable = new Set(unlocked
      .filter((row) => row.claimed_by_run === claimedBy && (!storedReads.has(row.page_number) || row.read_text === storedReads.get(row.page_number)))
      .map((row) => row.page_number));
    let publishChunks = chunks.map((c, i) => ({ ...c, vector: vectors[i] })).filter((c) => prepared.has(c.page) && writable.has(c.page));
    if (publishChunks.length > 0) {
      try {
        written = publishChunks.map((c) => c.id);
        await ops.writeVectors(location.uri, location.table, publishChunks.map((c) => ({
          id: c.id, documentId, chunkIndex: c.index, text: c.text, vector: c.vector!,
          metadata: { documentId, sourceKey: document.sourceKey, filename: document.filename, pageNumber: c.page },
        })));
      } catch (error) {
        // A partial write leaves ids with no chunk row of this publication: unsearchable, deleted below.
        const reason = error instanceof Error ? error.message : String(error);
        for (const page of new Set(publishChunks.map((c) => c.page))) { failed.set(page, reason); prepared.delete(page); }
        discard = written;
        written = [];
        publishChunks = [];
      }
    }
    await deps.sql.begin(async (tx) => {
      const client = tx as unknown as Sql;
      await client`
        select p.id from projects p
        where p.id in (select r.project_id from project_runs r where r.id = ${claimedBy}
          union all select d.project_id from documents d where d.id = ${documentId})
        order by p.id for key share
      `;
      // Lock BOTH the claiming run and the source document's run (when distinct) in stable ascending
      // order BEFORE locking the document row so page/chunk FK checks on `document.runId` never invert
      // lock order against retention sweeps holding `project_runs FOR UPDATE`.
      const lockClaimedRun = async () => {
        if (billsHere) {
          await client`select docslurp_assert_stage_write(coalesce((select r.id from project_runs r where r.id = ${claimedBy} for update), ${claimedBy}), true)`;
        } else {
          await client`select docslurp_assert_stage_write(coalesce((select r.id from project_runs r where r.id = ${claimedBy} for no key update), ${claimedBy}), true)`;
        }
      };
      const lockSourceRun = async () => {
        await client`select id from project_runs where id = ${document.runId} for key share`;
      };
      if (document.runId && document.runId !== claimedBy) {
        if (document.runId < claimedBy) {
          await lockSourceRun();
          await lockClaimedRun();
        } else {
          await lockClaimedRun();
          await lockSourceRun();
        }
      } else {
        await lockClaimedRun();
      }
      // A document deleted meanwhile took its ledger rows with it: stop the range (the activity reports it), never
      // mistake the missing rows for a lost claim.
      const [exists] = await client`select materialization_generation, source_materialization_blocked
        from documents where id = ${documentId} for no key update`;
      if (!exists) throw new DocumentNotFoundError(documentId);
      const sourceInvalidated = exists.source_materialization_blocked || exists.materialization_generation !== sourceVersion.materialization_generation;
      // The revocation is durable even if subsequent page locking/refusal fails.
      if (sourceInvalidated) deps.usage.takeRichPageCharges(documentId, page => rangePages.includes(page)).commit();
      const locked = await lockPageRows(client as unknown as Sql<Record<string, unknown>>, documentId, rangePages);
      held = new Set(locked.filter((row) => row.claimed_by_run === claimedBy).map((row) => row.page_number));
      if (sourceInvalidated) {
        // Hold the document lock through refusal: invalidation writers take the
        // same lock before touching page content. No fresh or reused read may
        // publish, retain text, or bill after its source generation is revoked.
        await markPages(client, documentId, rangePages, "failed", { claimedBy, failureReason: "source-content-invalidated" });
        for (const page of rangePages) failed.set(page, "source-content-invalidated");
        // None of the written vectors is published: deleted after the commit.
        discard = [...discard, ...written];
        written = [];
        bodyDone = true;
        return;
      }
      // A retained read can be cleared during extraction/embedding. Revalidate
      // it under the same page lock used by invalidation, before any searchable
      // rows are written. Never resurrect the copied old content.
      for (const row of locked) {
        if (!held.has(row.page_number) || !storedReads.has(row.page_number)) continue;
        if (row.read_text !== storedReads.get(row.page_number)) {
          prepared.delete(row.page_number);
          keptReads.delete(row.page_number);
          modelReads.delete(row.page_number);
          failed.set(row.page_number, "stored-read-invalidated");
        }
      }
      // A page held now whose vectors were not written (the unlocked look above saw another holder) publishes and bills
      // nothing: released unseen, its read charge dropped (below), for a later claim to read again.
      for (const page of [...prepared.keys()]) {
        if (!held.has(page) || writable.has(page)) continue;
        prepared.delete(page);
        keptReads.delete(page);
        modelReads.delete(page);
        released.push(page);
        failed.set(page, "vectors-not-written");
        unwritten.push(page);
      }
      if (unwritten.length > 0) batches.push(deps.usage.takeRichPageCharges(documentId, (page) => unwritten.includes(page)));
      // Only the pages this run still holds, with a read still valid and vectors written, are published; the other
      // written vectors are deleted after the commit (a rollback deletes them all).
      publishChunks = publishChunks.filter((c) => held.has(c.page) && prepared.has(c.page));
      const publishedIds = new Set(publishChunks.map((c) => c.id));
      discard = [...discard, ...written.filter((id) => !publishedIds.has(id))];
      written = written.filter((id) => publishedIds.has(id));
      const publishedPages = [...prepared.values()].filter((p) => held.has(p.page));
      const replacedExistingPage = await insertPageRows(client, documentId, publishedPages.map((p) => ({
        id: `${documentId}-page-${String(p.page).padStart(4, "0")}`, documentId, runId: document.runId, userId: document.userId,
        pageNumber: p.page, text: p.text, tokenEstimate: estimateTokens(p.text),
      })));
      await insertChunkRows(client, publishChunks.map((c) => ({
        id: c.id, documentId, runId: document.runId, userId: document.userId, chunkIndex: c.index,
        text: c.text, headingPath: c.headingPath, pageNumber: c.page, tokenEstimate: estimateTokens(c.text),
        metadata: { pageNumber: c.page, materializedBy: input.reason, deferred: true, generation },
      })));
      if (publishChunks.length > 0) await linkChunksToPageRows(client, documentId, document.runId);

      // Stale chunks of re-chunked pages (and blocked pages that were indexed before), on held pages only.
      const cleanPages = [...new Set([...publishedPages.map((p) => p.page), ...blocked])].filter((page) => held.has(page));
      if (cleanPages.length > 0) {
        const keep = new Set(publishChunks.map((c) => c.id));
        // Every earlier generation of the page (and the pre-generation `:p<page>:c<i>` ids).
        const patterns = cleanPages.map((p) => `${documentId}:p${p}:%`);
        const existing = await client<{ id: string }[]>`
          select id from document_chunks where document_id = ${documentId} and id like any(${patterns}::text[])
        `;
        staleIds = existing.map((r) => r.id).filter((id) => !keep.has(id));
        if (staleIds.length > 0) await client`delete from document_chunks where document_id = ${documentId} and id = any(${staleIds}::text[])`;
      }

      // Ledger transitions, each fenced to pages this run still holds. A page's cost_credits is the customer charge
      // its billing decision committed (set below by billLockedMaterializedPages); 0 until then, and for full-index
      // pages, which the run completion fee bills.
      const moved = await markPages(client, documentId, publishedPages.map((p) => p.page), "indexed",
        { costCredits: 0, embeddingModel: profile.model, embeddingModelUri: embeddingRouteSpaceUri(profile, profile.dimensions), claimedBy });
      const ownedBlocked = blocked.filter((page) => held.has(page));
      if (ownedBlocked.length > 0) await markPages(client, documentId, ownedBlocked, "blocked-pii", { failureReason: "pii-policy", claimedBy });
      if (replacedExistingPage || ownedBlocked.length > 0) {
        await invalidateRunBriefsForDocument(client as never, documentId);
      }
      const byReason = new Map<string, number[]>();
      for (const [page, reason] of failed) {
        if (!held.has(page) || released.includes(page)) continue;
        byReason.set(reason, [...(byReason.get(reason) ?? []), page]);
      }
      // An OCR-engine read that found an empty page is final: re-reading it would only spend VM time for no charge. An
      // empty vision read stays claimable (its one charge is recorded; a later read adds none).
      for (const [reason, group] of byReason) {
        const final = group.filter((page) => ocrEmptyPages.has(page));
        const retry = group.filter((page) => !ocrEmptyPages.has(page));
        if (final.length > 0) await markPages(client, documentId, final, "failed", { failureReason: reason, claimedBy, exhausted: true });
        if (retry.length > 0) await markPages(client, documentId, retry, "failed", { failureReason: reason, claimedBy });
      }
      const ownedReleased = released.filter((page) => held.has(page));
      if (ownedReleased.length > 0) await markPages(client, documentId, ownedReleased, "unseen", { claimedBy });
      owned = moved.sort((a, b) => a - b);
      // Page extract records for the pages this run holds, and their final rows: the query-time read publishes them now.
      if (run.orgId) {
        const extracts: PageExtractState = { run: { id: claimedBy, orgId: run.orgId, projectId: run.projectId },
          pendingPageExtracts: [], pendingPageExtractTags: [] };
        recordPageExtracts(extracts, document, materializedPageRecords({
          published: owned, modelRead: (page) => modelReads.has(page) || storedReads.has(page),
          blocked: ownedBlocked, failed: [...failed].filter(([page]) => held.has(page) && !released.includes(page)),
          keptAsImageReason: KEPT_AS_IMAGE_REASON,
          // A kept read from an earlier claim is named by its reading run's usage row (looked up with the kept text).
          readModelUri: (page) => readModelUris.get(page) ?? storedModelUris.get(page),
        }));
        if (extracts.pendingPageExtracts.length > 0) {
          for (const statement of pageExtractStatements(client as unknown as Sql<Record<string, unknown>>, extracts.pendingPageExtracts, [])) await statement;
          const finalizeScope = { orgId: run.orgId, runId: claimedBy, documentIds: [documentId], pages: extracts.pendingPageExtracts.map((row) => row.page_number) };
          const [demote, promote] = finalizePageExtracts(client as unknown as Sql<Record<string, unknown>>, finalizeScope);
          await demote;
          logFinalizeOutcome(await promote, finalizeScope);
        }
      }
      // markPages cleared the kept reads of pages it indexed or blocked.

      const lost = rangePages.filter((page) => !held.has(page));
      if (billsHere) {
        // A genuine model read of a page this run lost is recorded on the page row: the page's one charge is Rich
        // whichever run publishes it (billLockedMaterializedPages), and only through that run's decision.
        const lostReads = lost.filter((page) => modelReads.has(page));
        if (lostReads.length > 0) {
          await client`
            update document_page_states s
            set model_read_run = coalesce(s.model_read_run, ${claimedBy}),
                model_read_pages = coalesce(s.model_read_pages, r.pages)
            from unnest(${lostReads}::int[], ${lostReads.map((page) => modelReads.get(page)!)}::int[]) as r(page, pages)
            where s.document_id = ${documentId} and s.page_number = r.page
          `;
        }
        // Held pages this call read (a pending Rich charge) that did not index: the read is the page's one charge.
        // Pages with any PII match (blocked or redacted) keep no text.
        const movedSet = new Set(moved);
        const failedReads = new Map([...held]
          .filter((page) => readCents.has(page) && !movedSet.has(page) && !released.includes(page))
          .map((page) => [page, blocked.includes(page) ? null : keptReads.get(page) ?? null]));
        const outcome = await billLockedMaterializedPages(client as unknown as Sql<Record<string, unknown>>, {
          runId: claimedBy, documentId, requested: publishedPages.map((p) => p.page).sort((a, b) => a - b), moved: movedSet,
          ledger: deps.usage, modelReads: new Map(lostReads.map((page) => [page, modelReads.get(page)!])), failedReads,
        });
        if (outcome.richBatch) batches.push(outcome.richBatch);
        chargedCredits = outcome.credits;
      }
      // Reads of pages this run lost (failed, empty or published elsewhere) stay provider usage: their pending Rich
      // charges are dropped, never persisted as a customer charge. Owned pages keep theirs (a read page that then
      // failed still bills Rich).
      if (lost.length > 0) {
        const lostSet = new Set(lost);
        const dropped = deps.usage.takeRichPageCharges(documentId, (page) => lostSet.has(page));
        if (dropped.events.length > 0) {
          console.warn(`[materialize] run=${claimedBy} document=${documentId} lost pages ${lost.join(",")}; dropped their pending Rich charges (provider usage only)`);
        }
        batches.push(dropped);
      }
      bodyDone = true;
    });
  } catch (error) {
    // A failed write's ids never got a chunk row. The ids written in full are this generation's own; delete them only
    // when the transaction certainly rolled back (the body threw). An error from COMMIT itself (a dropped connection)
    // may follow a commit that landed, whose chunk rows name these ids: they stay, unsearchable if it did roll back.
    if (!bodyDone) dropReadCharges();
    const rollback = bodyDone ? discard : [...written, ...discard];
    if (bodyDone && written.length > 0) {
      console.warn(`[materialize] commit outcome unknown for ${documentId} (${formatLogError(error)}); kept ${written.length} vectors of generation ${generation}`);
    }
    if (rollback.length > 0) {
      await ops.deleteVectors(location.uri, location.table, rollback).catch(async (cleanup: unknown) => {
        console.warn(`[materialize] vector rollback failed for ${documentId}: ${formatLogError(cleanup)}`);
        await queueOrphanVectors(deps.sql, run, documentId, { model: profile.model, dimensions: dims }, rollback);
      });
    }
    // Vectors kept because COMMIT's outcome is unknown: the sweep deletes those no committed chunk row names.
    if (bodyDone && written.length > 0) await queueOrphanVectors(deps.sql, run, documentId, { model: profile.model, dimensions: dims }, written);
    throw error;
  }
  for (const batch of batches) batch.commit();
  const unpublished = [...staleIds.filter(() => Boolean(run.orgId && run.projectId)), ...discard];
  if (unpublished.length > 0) {
    await ops.deleteVectors(location.uri, location.table, unpublished).catch(async (error: unknown) => {
      console.warn(`[materialize] stale vector cleanup failed for ${documentId}: ${formatLogError(error)}`);
      await queueOrphanVectors(deps.sql, run, documentId, { model: profile.model, dimensions: dims }, unpublished);
    });
  }

  // 6. Result: only what this run published and owns.
  const lostPages = rangePages.filter((page) => !held.has(page));
  if (lostPages.length > 0) {
    console.warn(`[materialize] run=${input.runId} document=${documentId} lost its claim on pages ${lostPages.join(",")}; published and billed nothing for them`);
  }
  result.indexed = owned;
  result.blocked = blocked.filter((page) => held.has(page)).sort((a, b) => a - b);
  for (const [page, reason] of [...failed].sort((a, b) => a[0] - b[0])) {
    if (held.has(page)) result.failed.push({ page, reason });
  }
  // Customer credits of the call: only the charges its billing decisions committed. A page an earlier read already
  // paid for (read_billed_run), reads dropped to provider usage and embedding batches (provider cost) add nothing.
  // Full-index pages are billed by the run completion fee.
  result.costCredits = Math.round(chargedCredits * 10_000) / 10_000;
  return result;
}

/** Delay before the sweep checks queued vector ids, so an in-flight COMMIT has settled. */
const ORPHAN_VECTOR_GRACE_MINUTES = 15;

/**
 * Hands vector ids whose delete failed (or whose commit outcome is unknown) to storage_cleanup_queue
 * (`vector_rows`). The sweep deletes, in the project's own LanceDB database, only the ids no document_chunks
 * row names (superseded-purge.ts drainStorageCleanupQueue), so a live publication's vectors are never removed.
 * Best effort: a failure is logged; such vectors stay unsearchable (no chunk row hydrates them).
 */
export async function queueOrphanVectors(
  sql: Sql,
  scope: { orgId?: string | null; projectId?: string | null },
  documentId: string,
  space: { model: string; dimensions: number },
  ids: string[],
): Promise<void> {
  if (ids.length === 0 || !scope.orgId || !scope.projectId) return;
  const target = `${documentId}#${randomBytes(8).toString("hex")}`;
  const payload = { projectId: scope.projectId, documentId, embeddingModel: space.model, dimension: space.dimensions, ids };
  try {
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values ('vector_rows', ${scope.orgId}, ${target}, ${sql.json(payload as never)}, 'materialize-orphan-vectors',
        now() + (${ORPHAN_VECTOR_GRACE_MINUTES} * interval '1 minute'))
    `;
  } catch (error) {
    console.warn(`[materialize] could not queue ${ids.length} orphan vectors of ${documentId}: ${formatLogError(error)}`);
  }
}
