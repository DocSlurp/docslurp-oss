import { ocrPageHasWords } from "@docslurp/shared";

import { SpendCheckUnavailableError } from "../db/spend-check.js";
import { autoScanPageImageReaderProvider } from "../extractors/plugins.js";
import { inkCheckVerdict } from "../lib/page-image-evidence.js";
import { pageHoldsAnyTable } from "../lib/table-region.js";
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
import { loadPageRead, savePageRead, type PageReadBinding, type StoredPageReadOutcome } from "./page-read-reuse.js";
import {
  autoScanReaderAllows, checkedPng, ocrPageReaderMaxPages, ocrPageReaderOrgDailyMaxCostCents,
  OCR_PAGE_READER_METRIC, pageReaderOrgHasHeadroom, pageReaderPagesRemaining, readPageImagesWithProvider,
  type PageImageInput,
  pageReaderImageBounds,
} from "./page-reader.js";
import { autoScanPageReadReuseEnabled, autoScanPageReaderTableMode, autoScanPageReaderWarmMinPages } from "./page-reader-mode.js";
import {
  logPageReaderWarmSummary, pageReaderWarmGate, pageReaderWarmPolicy, recordPageReaderWarmRouting, releasePageReaderWarmReservation,
} from "./page-reader-warm.js";

const FIGURE_BLOCK = /<figure\b[^>]*>[\s\S]*?<\/figure>/gi;

/**
 * Why a reader read of a scan page is set aside for VM OCR, or null when it stands: no words; only figure descriptions
 * (the page's words described, not transcribed); or a table, under `DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES=ocr`, so the
 * page keeps the route it has with the reader off (OCR, then the hosted table read its OCR table evidence selects).
 */
export function autoScanReadSetAside(text: string, tables = autoScanPageReaderTableMode()): "no-words" | "figure-only" | "table" | null {
  if (!ocrPageHasWords(text)) return "no-words";
  if (!ocrPageHasWords(text.replace(FIGURE_BLOCK, " "))) return "figure-only";
  if (tables === "ocr" && pageHoldsAnyTable(text)) return "table";
  return null;
}

/** Read a bounded batch of PDF pages the native extraction found wordless. The caller OCRs what remains. */
export async function readAutoPdfScanBatch(args: {
  state: WorkflowState;
  document: Document;
  pages: number[];
  rasters: Pick<PdfRasterCache, "renderSelectedPages" | "requestedEngine">;
  storage: Pick<ArtifactStore, "downloadToTempFile" | "getBytes" | "putBytes">;
  runner: CommandRunner;
  signal?: AbortSignal;
}): Promise<{ pages: OcrDocumentPage[]; inkPages: Set<number> }> {
  const { state, document, pages, rasters, storage, runner, signal } = args;
  const result = { pages: [] as OcrDocumentPage[], inkPages: new Set<number>() };
  const { pipeline, orgId, id: runId } = state.run;
  if (!autoScanReaderAllows(pipeline, orgId) || !orgId || !runId || !vmOnlyParsing() || rasters.requestedEngine !== "pdftoppm") {
    return result;
  }
  // A plugin's dedicated Auto scan reader when it registers one, else the page image reader.
  const provider = autoScanPageImageReaderProvider();
  if (!provider || !visionPageReaderRegionAllowed(provider)) return result;

  const logTag = "[ocr] auto-pdf-scan";
  const maxPages = ocrPageReaderMaxPages();
  const orgDailyMaxCostCents = ocrPageReaderOrgDailyMaxCostCents();
  const readerPages = pages.slice(0, pageReaderPagesRemaining(state.usageLedger, document.id, maxPages));
  // An evaluation scope may lower the threshold for this route alone (autoScanPageReaderWarmMinPages).
  const policy = pageReaderWarmPolicy(provider);
  const warm = policy ? { minPages: autoScanPageReaderWarmMinPages() ?? policy.minPages } : null;
  const headroom = readerPages.length > 0 && await pageReaderOrgHasHeadroom(state, orgId, orgDailyMaxCostCents);
  const gate = headroom && warm
    ? await pageReaderWarmGate(provider, { state, logTag, minPages: warm.minPages, orgDailyMaxCostCents }, readerPages.length) : null;
  const readerReady = headroom && (!warm || gate === "ready");
  if (gate && gate !== "ready") {
    // Pages the reader could not take yet keep VM OCR; counted and logged so reader coverage is measurable (a run whose
    // demand stays below the warm threshold never reaches the reader).
    const scope = { orgId, runId };
    recordPageReaderWarmRouting(scope, gate === "warming" ? "hostedWhileWarming" : gate === "below-threshold" ? "hostedBelowThreshold" : "hostedUnavailable", readerPages.length);
    logPageReaderWarmSummary(scope, "auto-scan", document.id, logTag);
  }
  // Reader-first Auto runs are capped at OCR. They can recover previously completed work on retry.
  const durable = ocrEscalationEnabled() ? state.store?.ocrEscalation : undefined;
  if (!readerReady && !durable) return result;

  const downloaded = new Map<number, PageImageInput>();
  try {
    // Rendered within the reader's caps clamped to the global model image caps (pageReaderImageBounds): the VM writes a
    // bounded PNG, and one still over the byte cap is not sent (its pages keep their fallback).
    const bounds = pageReaderImageBounds(provider);
    const rasterArgs = { document, runId, signal, maxLongEdgePx: bounds.maxLongEdgePx };
    const artifacts = readerReady ? await rasters.renderSelectedPages({ ...rasterArgs, pageNumbers: readerPages }) : [];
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
      const imagePath = await storage.downloadToTempFile(raster.artifactKey, trustedTempDownloadPattern("docslurp-auto-scan-", document),
        { maxBytes });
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
      const tables = autoScanPageReaderTableMode();
      const setAside = { "figure-only": 0, table: 0 };
      // An earlier pass of this run already read (or declined) a page from these exact bytes: its outcome stands, with no
      // second read (page-read-reuse.ts; scoped to the organization, run, document, reader, page and image digest).
      const reuse = autoScanPageReadReuseEnabled() ? new Map<number, PageReadBinding>() : null;
      const outcomes = new Map<number, StoredPageReadOutcome>();
      const reused = { kept: 0, setAside: 0 };
      const send: PageImageInput[] = [];
      for (const page of downloaded.values()) {
        if (reuse) {
          const binding = { orgId, runId, documentId: document.id, reader: provider.id, pageNumber: page.pageNumber, imageSha256: await sha256File(page.imagePath) };
          reuse.set(page.pageNumber, binding);
          const prior = await loadPageRead(storage, document, binding, logTag);
          if (prior?.outcome === "kept") {
            reused.kept += 1;
            result.pages.push({ pageNumber: page.pageNumber, text: prior.text, reader: `page-reader:${provider.id}` });
            // The same flat OCR page charge a fresh read makes (one per run and page, so it adds nothing when already charged).
            state.usageLedger.chargeOcrPage({ documentId: document.id, pageNumber: page.pageNumber, readBy: OCR_PAGE_READER_METRIC, model: provider.model });
            continue;
          }
          if (prior?.outcome === "set-aside") {
            reused.setAside += 1;
            continue;
          }
        }
        send.push(page);
      }
      const summary = await readPageImagesWithProvider(send, provider, {
        state, documentId: document.id, mode: "first", maxPages, orgDailyMaxCostCents, signal,
      }, {
        metric: OCR_PAGE_READER_METRIC, logTag, requireCostEstimate: true, requireReady: Boolean(warm), retryUnsentOnAnotherHost: true,
        maxLongEdgePx: bounds.maxLongEdgePx,
        // Under the tables rule a read holding a table is set aside anyway: a reader may decline such pages unread.
        declineTables: tables === "ocr",
        onDeclined: ({ pageNumber }) => {
          setAside.table += 1;
          outcomes.set(pageNumber, { outcome: "set-aside", reason: "table" });
        },
        acceptsText: (text, { pageNumber }) => {
          const reason = autoScanReadSetAside(text, tables);
          if (reason && reason !== "no-words") setAside[reason] += 1;
          if (reason) outcomes.set(pageNumber, { outcome: "set-aside", reason });
          return reason === null;
        },
        onRead: ({ pageNumber }, { text }) => {
          outcomes.set(pageNumber, { outcome: "kept", text });
          result.pages.push({ pageNumber, text, reader: `page-reader:${provider.id}` });
        },
      });
      if (reuse) {
        for (const [pageNumber, outcome] of outcomes) {
          const binding = reuse.get(pageNumber);
          if (binding) await savePageRead(storage, document, binding, outcome, logTag);
        }
        if (reused.kept + reused.setAside > 0) {
          console.log(`${logTag} reused document=${document.id} kept=${reused.kept} setAside=${reused.setAside}: no second read`);
        }
      }
      if (warm && summary.replaced + summary.empty > 0) await releasePageReaderWarmReservation({ orgId, runId });
      if (warm) {
        recordPageReaderWarmRouting({ orgId, runId }, "reader", summary.replaced + reused.kept);
        logPageReaderWarmSummary({ orgId, runId }, "auto-scan", document.id, logTag);
      }
      recordPageEscalation("ocr-page-reader", "replaced", summary.replaced + reused.kept);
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
    if (signal?.aborted || error instanceof SpendCheckUnavailableError) throw error;
    console.warn(`${logTag} document=${document.id} batch interrupted; remaining scans go to VM OCR`);
  } finally {
    for (const { imagePath } of downloaded.values()) await cleanupTempFile(imagePath);
  }
  if (result.pages.length) {
    const { texts } = await sanitizeVisionPageTables(result.pages.map((page) => page.text), runner, { documentId: document.id, signal });
    result.pages.forEach((page, i) => { page.text = texts[i]!; });
  }
  return result;
}
