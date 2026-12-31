import { formatLogError } from "@docslurp/shared/error-details";
import { renderReaderRasters } from "./reader-rasters.js";
import { ocrPageHasWords } from "@docslurp/shared";

import { SpendCheckUnavailableError } from "../db/spend-check.js";
import { RunPolicyError } from "../lib/document-failure.js";
import { UnfundedPagesError } from "../pipeline/page-basis.js";
import { OcrRefusedError } from "./mode.js";
import { autoScanPageImageReaderProvider } from "../extractors/plugins.js";
import type { DopplerPageFactsDocument } from "../lib/doppler-page-facts.js";
import { inkCheckVerdict } from "../lib/page-image-evidence.js";
import { latexMathSpans } from "../lib/scan-equation-layout.js";
import { autoScanReadSetAside } from "./page-reader-mode.js";
import { trustedTempDownloadPattern } from "../lib/temp-file-names.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import type { Document } from "../models.js";
import type { PdfRasterCache } from "../pipeline/pdf-asset-cache.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { recordPageEscalation } from "../pipeline/run-milestones.js";
import { sanitizeVisionPageTables } from "../pipeline/vision-tables-vm.js";
import { sha256File } from "../sandbox/source-integrity.js";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";
import { visionPageReaderRegionAllowed } from "../stages/vision-page-reader.js";
import type { CommandRunner } from "../tools/runner.js";
import { cleanupTempFile, type ArtifactStore } from "../tools/storage.js";
import { recordOcrEscalationPages } from "./escalation-stats.js";
import { ocrEscalationEnabled, replayHostedOcrRead } from "./hosted-reader.js";
import type { OcrDocumentPage } from "./read-document.js";
import { loadPageRead, pageReadReusePrefix, savePageRead, type PageReadBinding, type StoredPageReadOutcome } from "./page-read-reuse.js";
import {
  autoScanReaderAllows, checkedPng, ocrPageReaderMaxPages, ocrPageReaderOrgDailyMaxCostCents,
  OCR_PAGE_READER_METRIC, pageReaderCostCapPagesRemaining, pageReaderOrgHasHeadroom, pageReaderPagesRemaining, readPageImagesWithProvider,
  type PageImageInput,
  pageReaderImageBounds,
} from "./page-reader.js";
import { autoScanPageReadReuseEnabled, autoScanPageReaderTableMode, autoScanPageReaderWarmMinPages } from "./page-reader-mode.js";
import {
  logPageReaderWarmSummary, pageReaderWarmGate, pageReaderWarmPolicy, recordPageReaderWarmRouting, releasePageReaderWarmReservation,
} from "./page-reader-warm.js";

/**
 * Compute per-page target long edge (in pixels) for small physical media boxes holding high-DPI scans,
 * strictly bounded by `maxLongEdgePx` and the validated native scan pixel dimensions from Doppler page facts.
 * Normal-sized pages (`defaultEdge >= maxLongEdgePx`) and low-res scans (`nativeLongEdge <= defaultEdge`) are omitted.
 */
export function nativeScanTargetLongEdges(
  pageFacts: DopplerPageFactsDocument | undefined,
  pages: readonly number[],
  maxLongEdgePx: number,
  defaultDpi = 150,
): Map<number, number> | undefined {
  if (!pageFacts) return undefined;
  const targets = new Map<number, number>();
  // Only boost physically small media boxes whose 150-DPI render falls below 1,400 px
  // (leaves standard 300-DPI Letter/A4 scans untouched at 150 DPI with their existing cache keys).
  const smallBoxThresholdPx = Math.min(maxLongEdgePx, 1_400);
  const capPx = Math.min(maxLongEdgePx, 2_048);
  for (const pageNumber of pages) {
    const facts = pageFacts.pages.get(pageNumber);
    const geom = facts?.geometry;
    if (!facts || !geom || !(geom.widthPt > 0) || !(geom.heightPt > 0)) continue;
    const defaultEdge = Math.ceil((Math.max(geom.widthPt, geom.heightPt) * defaultDpi) / 72);
    if (defaultEdge >= smallBoxThresholdPx) continue;
    let nativeLongEdge = 0;
    for (const item of facts.images?.items ?? []) {
      if ((item.coverage ?? 0) < 0.5 || !item.px) continue;
      nativeLongEdge = Math.max(nativeLongEdge, item.px[0], item.px[1]);
    }
    if (nativeLongEdge > defaultEdge) {
      targets.set(pageNumber, Math.min(capPx, Math.round(nativeLongEdge)));
    }
  }
  return targets.size ? targets : undefined;
}

/** Read a bounded batch of PDF pages the native extraction found wordless. The caller OCRs what remains. */
export async function readAutoPdfScanBatch(args: {
  state: WorkflowState;
  document: Document;
  pages: number[];
  rasters: Pick<PdfRasterCache, "renderSelectedPages" | "requestedEngine">;
  storage: Pick<ArtifactStore, "downloadToTempFile" | "getBytes" | "putBytes" | "listKeys">;
  runner: CommandRunner;
  pageFacts?: DopplerPageFactsDocument;
  signal?: AbortSignal;
}): Promise<{ pages: OcrDocumentPage[]; inkPages: Set<number>; failedPages?: Set<number> }> {
  const { state, document, rasters, storage, runner, signal } = args;
  const result = { pages: [] as OcrDocumentPage[], inkPages: new Set<number>(), failedPages: new Set<number>() };
  const { pipeline, orgId, id: runId } = state.run;
  if (!autoScanReaderAllows(pipeline, orgId) || !orgId || !runId || !vmOnlyParsing() || rasters.requestedEngine !== "pdftoppm") {
    return result;
  }
  // A plugin's dedicated Auto scan reader when it registers one, else the page image reader.
  const provider = autoScanPageImageReaderProvider();
  if (!provider || !visionPageReaderRegionAllowed(provider)) return result;

  const logTag = "[ocr] auto-pdf-scan";
  const tables = autoScanPageReaderTableMode();
  // Rendered within the reader's caps clamped to the global model image caps (pageReaderImageBounds): the VM writes a
  // bounded PNG, and one still over the byte cap is not sent (its pages keep their fallback).
  const bounds = pageReaderImageBounds(provider);
  const targetLongEdgeByPage = nativeScanTargetLongEdges(args.pageFacts, args.pages, bounds.maxLongEdgePx);
  const rasterArgs = {
    document, runId, signal, maxLongEdgePx: bounds.maxLongEdgePx,
    ...(targetLongEdgeByPage ? { targetLongEdgeByPage } : {}),
  };
  const download = (key: string) => storage.downloadToTempFile(key, trustedTempDownloadPattern("docslurp-auto-scan-", document), { maxBytes: bounds.maxBytes });
  // The reading a stored outcome must match (page-read-reuse.ts), with the page and the digest of its PNG.
  const reading = { orgId, runId, documentId: document.id, reader: provider.id, model: provider.model, tables } as const;
  const reuse = autoScanPageReadReuseEnabled();

  let pages = args.pages;
  try {
    // An earlier pass of this run already read (or set aside) a page from these exact bytes: its outcome stands, ahead of
    // the page budget, the spend headroom and the warm gate, so the page reads the same as before with no second read.
    if (reuse) {
      const prior = await priorOutcomes({ pages, rasters, rasterArgs, maxBytes: bounds.maxBytes, download, reading, storage, document, logTag });
      const reused = { kept: 0, setAside: 0 };
      for (const [pageNumber, outcome] of prior) {
        result.inkPages.add(pageNumber);
        if (outcome.outcome === "kept") {
          reused.kept += 1;
          result.pages.push({ pageNumber, text: outcome.text, reader: `page-reader:${provider.id}` });
          // The same flat OCR page charge a fresh read makes (one per run and page, so it adds nothing when already charged).
          state.usageLedger.chargeOcrPage({ documentId: document.id, pageNumber, readBy: OCR_PAGE_READER_METRIC, model: provider.model });
        } else reused.setAside += 1;
      }
      if (prior.size) {
        pages = pages.filter((pageNumber) => !prior.has(pageNumber));
        recordPageEscalation("ocr-page-reader", "reused", prior.size);
        console.log(`${logTag} reused document=${document.id} kept=${reused.kept} setAside=${reused.setAside}: no second read`);
      }
    }
  } catch (error) {
    rethrowIfTeardown(error);
    if (signal?.aborted || error instanceof SpendCheckUnavailableError || error instanceof UnfundedPagesError
        || error instanceof RunPolicyError || error instanceof OcrRefusedError) throw error;
    console.warn(`${logTag} document=${document.id} reuse lookup interrupted; the pages are read again`, formatLogError(error));
  }
  if (pages.length) await readFreshPages(pages);
  if (result.pages.length) {
    const { texts } = await sanitizeVisionPageTables(result.pages.map((page) => page.text), runner, { documentId: document.id, signal });
    result.pages.forEach((page, i) => { page.text = texts[i]!; });
    // Reader pages delivered with LaTeX formulas, counted apart from the queued equation read's (vision-extract).
    const latexPages = result.pages.filter((page) => page.reader.startsWith("page-reader:") && latexMathSpans(page.text) > 0).length;
    if (latexPages) {
      recordPageEscalation("ocr-page-reader", "latex", latexPages);
      console.log(`[auto-math] scan-reader run=${runId} document=${document.id} read=${result.pages.length} latexPages=${latexPages}`);
    }
  }
  return result;

  async function readFreshPages(pages: number[]): Promise<void> {
    const maxPages = ocrPageReaderMaxPages();
    const orgDailyMaxCostCents = ocrPageReaderOrgDailyMaxCostCents();
    // A cost-capped run is offered only the pages its remaining spend pays for (the reader's own clamp, read here ahead
    // of the organization headroom check, the warm gate, which can reserve a paid start, and the renders). With none
    // funded nothing below runs: every page keeps the recogniser's read.
    const funded = pageReaderCostCapPagesRemaining(state, OCR_PAGE_READER_METRIC);
    const budgeted = pages.slice(0, pageReaderPagesRemaining(state.usageLedger, document.id, maxPages));
    if (budgeted.length > funded) {
      recordPageEscalation("ocr-page-reader", "cost-cap", budgeted.length - funded);
      console.warn(`${logTag} cost cap document=${document.id}: ${budgeted.length - funded} of ${budgeted.length} pages keep the recogniser`);
    }
    if (funded <= 0) return;
    const readerPages = budgeted.slice(0, funded);
    // An evaluation scope may lower the threshold for this route alone (autoScanPageReaderWarmMinPages).
    const policy = pageReaderWarmPolicy(provider!);
    const warm = policy ? { minPages: autoScanPageReaderWarmMinPages() ?? policy.minPages } : null;
    const headroom = readerPages.length > 0 && await pageReaderOrgHasHeadroom(state, orgId!, orgDailyMaxCostCents, !warm);
    const gate = headroom && warm
      ? await pageReaderWarmGate(provider!, { state, logTag, minPages: warm.minPages, orgDailyMaxCostCents }, readerPages.length) : null;
    const readerReady = headroom && (!warm || gate === "ready");
    if (gate && gate !== "ready") {
      // Pages the reader could not take yet keep VM OCR; counted and logged so reader coverage is measurable (a run whose
      // demand stays below the warm threshold never reaches the reader).
      const scope = { orgId: orgId!, runId };
      recordPageReaderWarmRouting(provider!, scope, gate === "warming" ? "hostedWhileWarming" : gate === "below-threshold" ? "hostedBelowThreshold" : "hostedUnavailable", readerPages.length);
      logPageReaderWarmSummary(provider!, scope, "auto-scan", document.id, logTag);
    }
    // Reader-first Auto runs are capped at OCR. They can recover previously completed work on retry.
    const durable = ocrEscalationEnabled() ? state.store?.ocrEscalation : undefined;
    if (!readerReady && !durable) return;

    const downloaded = new Map<number, PageImageInput>();
    const saves: Promise<void>[] = [];
    try {
      const artifacts = readerReady ? await renderReaderRasters(rasters, { ...rasterArgs, pageNumbers: readerPages }, bounds.maxBytes) : [];
      const replayOnlyPages = durable ? pages.slice(readerReady ? readerPages.length : 0) : [];
      if (replayOnlyPages.length) {
        artifacts.push(...await rasters.renderSelectedPages({ ...rasterArgs, pageNumbers: replayOnlyPages, cachedOnly: true }));
      }
      const wanted = new Set(readerReady ? readerPages : []);
      const maxBytes = bounds.maxBytes;
      for (const raster of artifacts) {
        if (!pages.includes(raster.pageNumber) || downloaded.has(raster.pageNumber) || raster.customerOriginal || raster.mimeType !== "image/png") continue;
        if (durable && raster.cacheHit) {
          const prior = await replayHostedOcrRead(state, durable, { documentId: document.id, pageNumber: raster.pageNumber });
          if (prior && ocrPageHasWords(prior.text)) {
            result.inkPages.add(raster.pageNumber);
            result.pages.push({ pageNumber: raster.pageNumber, text: prior.text, reader: `escalated:${prior.model}` });
            continue;
          }
        }
        if (!wanted.has(raster.pageNumber)) continue;
        const ink = inkCheckVerdict(raster);
        if (ink === "blank") continue;
        if (raster.sizeBytes > maxBytes) {
          // Over the reader's byte budget: the page keeps its OCR-engine text. Logged so the refusal is visible.
          console.warn(`[auto-scan-raster-over-budget] page=${raster.pageNumber} bytes=${raster.sizeBytes} maxBytes=${maxBytes}`);
          continue;
        }
        const imagePath = await download(raster.artifactKey);
        downloaded.set(raster.pageNumber, { pageNumber: raster.pageNumber, imagePath });
        if (ink === "unknown") {
          // Cache hits lack render geometry. Only inspect the fixed header of the VM's own PNG.
          const png = await checkedPng(imagePath, maxBytes);
          if (!png || png.width < 1 || png.height < 1 || Math.max(png.width, png.height) > 4001 ||
              png.width * png.height > 16_000_000 ||
              inkCheckVerdict({ ...raster, widthPx: png.width, heightPx: png.height }) !== "ink") {
            await cleanupTempFile(imagePath);
            downloaded.delete(raster.pageNumber);
            continue;
          }
        }
        result.inkPages.add(raster.pageNumber);
      }
      if (downloaded.size) {
        const setAside = { "figure-only": 0, table: 0 };
        // Each outcome is stored as it lands, so a pass cut short still spares a later pass the reads it paid for.
        const bindings = new Map<number, PageReadBinding>();
        if (reuse) {
          await Promise.all([...downloaded.values()].map(async ({ pageNumber, imagePath }) => {
            bindings.set(pageNumber, { ...reading, pageNumber, imageSha256: await sha256File(imagePath) });
          }));
        }
        const store = (pageNumber: number, outcome: StoredPageReadOutcome) => {
          const binding = bindings.get(pageNumber);
          if (binding) saves.push(savePageRead(storage, document, binding, outcome, logTag));
        };
        const summary = await readPageImagesWithProvider([...downloaded.values()], provider!, {
          state, documentId: document.id, mode: "first", maxPages, orgDailyMaxCostCents, signal,
        }, {
          metric: OCR_PAGE_READER_METRIC, logTag, requireCostEstimate: true, requireReady: Boolean(warm), retryUnsentOnAnotherHost: true,
          maxLongEdgePx: bounds.maxLongEdgePx,
          // Under the tables rule a read holding a table is set aside anyway: a reader may decline such pages unread.
          ...(tables === "ocr" ? { declineTables: true } : {}),
          onDeclined: ({ pageNumber }) => {
            setAside.table += 1;
            store(pageNumber, { outcome: "set-aside", reason: "table" });
          },
          onFailed: ({ pageNumber }) => {
            result.failedPages.add(pageNumber);
          },
          acceptsText: (text, { pageNumber }) => {
            const reason = autoScanReadSetAside(text, tables);
            // A read with no words is not stored: a later pass may read the page again.
            if (reason && reason !== "no-words") {
              setAside[reason] += 1;
              store(pageNumber, { outcome: "set-aside", reason });
            }
            return reason === null;
          },
          onRead: ({ pageNumber }, { text }) => {
            store(pageNumber, { outcome: "kept", text });
            result.pages.push({ pageNumber, text, reader: `page-reader:${provider!.id}` });
          },
        });
        if (warm && summary.replaced + summary.empty + (summary.declined ?? 0) > 0) await releasePageReaderWarmReservation(provider!, { orgId: orgId!, runId });
        if (warm) {
          recordPageReaderWarmRouting(provider!, { orgId: orgId!, runId }, "reader", summary.replaced);
          logPageReaderWarmSummary(provider!, { orgId: orgId!, runId }, "auto-scan", document.id, logTag);
        }
        recordPageEscalation("ocr-page-reader", "replaced", summary.replaced);
        if (setAside.table + setAside["figure-only"] > 0) {
          // Read (or declined unread) but not kept: these pages go to VM OCR like the reader-off route. Logged so reader
          // coverage stays measurable; `declined` of the table count were never read.
          console.log(`${logTag} set-aside document=${document.id} table=${setAside.table} declined=${summary.declined ?? 0} figureOnly=${setAside["figure-only"]} tables=${tables}`);
        }
      }
      const escalated = result.pages.filter((page) => page.reader.startsWith("escalated:")).map((page) => page.pageNumber);
      if (escalated.length) {
        recordOcrEscalationPages(state.artifactLedger, document.id, { escalated, capped: [] });
        recordPageEscalation("ocr-hosted", "replaced", escalated.length);
      }
    } catch (error) {
      rethrowIfTeardown(error);
      if (signal?.aborted || error instanceof SpendCheckUnavailableError || error instanceof UnfundedPagesError
          || error instanceof RunPolicyError || error instanceof OcrRefusedError) throw error;
      console.warn(`${logTag} document=${document.id} batch interrupted; remaining scans go to VM OCR`, formatLogError(error));
    } finally {
      await Promise.all(saves);
      for (const { imagePath } of downloaded.values()) await cleanupTempFile(imagePath);
    }
  }
}

/**
 * Outcomes an earlier pass of this run stored for these pages, by page: only for a page whose PNG is already cached under
 * this run (nothing is rendered here) and whose stored binding matches the page's reading and the digest of those bytes.
 */
async function priorOutcomes(args: {
  pages: number[];
  rasters: Pick<PdfRasterCache, "renderSelectedPages">;
  rasterArgs: { document: Document; runId: string; signal?: AbortSignal; maxLongEdgePx: number; targetLongEdgeByPage?: ReadonlyMap<number, number> };
  maxBytes: number;
  download: (key: string) => Promise<string>;
  reading: Omit<PageReadBinding, "pageNumber" | "imageSha256">;
  storage: Pick<ArtifactStore, "getBytes" | "putBytes" | "listKeys">;
  document: Document;
  logTag: string;
}): Promise<Map<number, StoredPageReadOutcome>> {
  const found = new Map<number, StoredPageReadOutcome>();
  // One listing of this document's records for this reading: only pages with a record are downloaded and hashed.
  const prefix = pageReadReusePrefix(args.document, args.reading);
  const listed = await args.storage.listKeys({ prefix, maxKeys: 10_000 });
  const recorded = new Set(listed.keys.map((key) => Number(/^page-(\d+)-/.exec(key.slice(prefix.length))?.[1])).filter(Number.isSafeInteger));
  const candidates = args.pages.filter((pageNumber) => recorded.has(pageNumber));
  if (!candidates.length) return found;
  const cached = await renderReaderRasters(args.rasters, { ...args.rasterArgs, pageNumbers: candidates, cachedOnly: true }, args.maxBytes);
  await Promise.all(cached.map(async (raster) => {
    if (!candidates.includes(raster.pageNumber) || raster.customerOriginal || raster.mimeType !== "image/png" || raster.sizeBytes > args.maxBytes) return;
    const imagePath = await args.download(raster.artifactKey);
    let imageSha256: string;
    try {
      imageSha256 = await sha256File(imagePath);
    } finally {
      await cleanupTempFile(imagePath);
    }
    const prior = await loadPageRead(args.storage, args.document, { ...args.reading, pageNumber: raster.pageNumber, imageSha256 }, args.logTag);
    if (prior) found.set(raster.pageNumber, prior);
  }));
  return found;
}
