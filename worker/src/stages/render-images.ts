import {
  adaptiveRoutingDecisionSurfaceSchema,
  canonicalDocumentSchema,
  documentLadderPolicy,
  ladderForbidsVision,
  qualityAllowsPageReading,
  VISUAL_CANDIDATE_STATS_KEY,
  type AdaptiveRoutingDecisionSurface,
  type CanonicalDocument,
} from "@docslurp/shared";
import type { Stage } from "../pipeline/pipeline.js";
import { runDocumentStage, runDocuments, skipCompletedPages, completeDocumentPages } from "../pipeline/checkpoints.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import { PdfRasterCache, publishedPageWebpEffort, type RasterPageArtifact } from "../pipeline/pdf-asset-cache.js";
import { type ArtifactStore, keyFromStorageUri } from "../tools/storage.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import type { Config } from "../config.js";
import { loadActiveRoutePlan } from "../routing/active-plan.js";
import { ladderKeepsImageUnread, visionLadderSelection } from "../routing/auto-ladder.js";
import { pagesNeedingPixels } from "../routing/runtime.js";
import { prioritizePagesWithoutNativeText, selectLegacyVisionPages } from "./classify-route.js";
import { resolveRunRoutingV2 } from "../lib/vision-routing-v2.js";
import { visionAllowedForDocument } from "../lib/vision-page-budget.js";
import { pageInRanges, type DocumentPageRanges } from "../pipeline/page-ranges.js";
import {
  applyPageImageReferences,
  fastPageImageCaps,
  pagesKeptAsImage,
} from "../lib/page-image-references.js";
import { recordPageFacts } from "../pipeline/page-facts.js";
import { freeVisualCandidateStats } from "../chart-export/free-stats.js";
import { chartExportActive } from "../chart-export/config.js";
import { freeInlineMode } from "../chart-export/inline.js";
import { TABLE_PREVIEW_SIGNAL } from "../lib/table-region.js";
import { hostPageImagePagesOf } from "../db/document-asset-ledger.js";

export class RenderImagesStage implements Stage {
  readonly name = "render-images";

  constructor(
    private readonly rasters: PdfRasterCache,
    private readonly storage: ArtifactStore,
    private readonly cfg?: Pick<Config, "pageRouterMode">,
  ) {}

  async run(state: import("../pipeline/pipeline.js").WorkflowState, signal?: AbortSignal): Promise<void> {
    await runDocuments(healthyDocuments(state), state.docConcurrency, async (document) => {
      const key = `${runArtifactRoot(state.run, document.userId)}/images/${document.id}/manifest.json`;
      const artifactSlot = `${document.id}:images`;

      await runDocumentStage(
        state,
        document,
        this.name,
        artifactSlot,
        "selected-page raster cache manifest ready",
        async () => {
          const pageCount = Math.max(1, document.pageCount);
          const allPages = Array.from({ length: pageCount }, (_, index) => index + 1);
          const completedPages = state.store
            ? await state.store.getCompletedPages(state.run.id, document.id, this.name)
            : new Set<number>();
          const remaining = skipCompletedPages(completedPages, allPages);
          const { pageNumbers, request, routed, keptAsImage, unreadPages, tablePreviews = [] } = await this.selectPages(state, document);
          const pages = await this.rasters.renderSelectedPages({
            document,
            runId: state.run.id,
            pageNumbers,
            webpEffort: publishedPageWebpEffort(state.run.runRetentionDays),
            signal,
          });
          for (const page of pages) {
            state.artifactLedger.recordDocument(document.id, `page-${page.pageNumber}`, page.artifactUri);
          }
          // Fast: textless pages keep their image. Table previews supplement native text. Only pages whose
          // image rendered get a reference, so every reference resolves.
          const renderedUris = new Map(pages.map((page) => [page.pageNumber, page.artifactUri]));
          const previewPages = tablePreviews.filter((page) => renderedUris.has(page));
          const keptPages = keptAsImage.filter((pageNumber) => renderedUris.has(pageNumber));
          // A retried stage finds the references already in place (no change) and still reports the pages.
          await applyPageImageReferences({
            state, document, storage: this.storage, manifestUri: this.storage.uri(key),
            pages: [
              ...keptPages.map((pageNumber) => ({ pageNumber, artifactUri: renderedUris.get(pageNumber)! })),
              ...previewPages.map((pageNumber) => ({ pageNumber, artifactUri: renderedUris.get(pageNumber)!, tablePreview: true })),
            ],
          });
          const referencedPages = keptPages;
          // Ingest report facts (best effort; billing never reads them). Textless pages Fast did not render (cap, blank,
          // render failure) are recorded unread.
          const keptSet = new Set(referencedPages);
          const unread = [...new Set([...unreadPages, ...keptAsImage.filter((pageNumber) => !keptSet.has(pageNumber))])];
          if (referencedPages.length > 0 || unread.length > 0) {
            await recordPageFacts(state, [
              ...referencedPages.map((pageNumber) => ({
                documentId: document.id, runId: state.run.id, pageNumber, visionStatus: "kept-as-image" as const,
              })),
              ...unread.map((pageNumber) => ({
                documentId: document.id, runId: state.run.id, pageNumber, visionStatus: "not-read" as const,
              })),
            ]);
          }

          await this.storage.putJson(key, {
            documentId: document.id,
            status: pages.length > 0 ? "ready" : "on-demand",
            selectionSource: routed ? "page-router" : request?.status === "ready" ? "page-triage" : "none",
            supportsScans: true,
            render: {
              engine: pages.find((page) => page.engine)?.engine ?? this.rasters.requestedEngine,
              dpi: pages.find((page) => page.dpi)?.dpi ?? 150,
              policy: "selected-pages-only",
              sourceCoordinateSpace: "page-top-left-points",
              imageCoordinateSpace: "image-pixels-top-left",
              pageCount,
              pages,
            },
            resumedFrom: completedPages.size > 0 ? completedPages.size : undefined,
            ...(keptAsImage.length > 0 || unread.length > 0 ? { keptAsImagePages: referencedPages, unreadPages: unread } : {}),
          });

          await completeDocumentPages(state, document, this.name, remaining, pageCount, false);
          const visualCandidates = await this.freeVisualCandidates(state, document, request);

          return {
            artifactUri: this.storage.uri(key),
            stats: {
              ...(visualCandidates ? { [VISUAL_CANDIDATE_STATS_KEY]: visualCandidates.stats } : {}),
              ...(visualCandidates?.lowConfidence ? { lowConfidenceVisualCandidates: visualCandidates.lowConfidence } : {}),
              rasterPolicy: "selected-pages-only",
              requestedPages: pageNumbers.length,
              ...(previewPages.length ? { tablePreviewPages: previewPages.length } : {}),
              renderedPages: pages.filter((page) => !page.cacheHit).length,
              reusedPages: pages.filter((page) => page.cacheHit).length,
              onDemand: pages.length === 0,
              rasterEngine: pages.find((page) => page.engine)?.engine ?? null,
              skippedPages: completedPages.size,
              processedPages: remaining.length,
              ...(keptAsImage.length > 0 || unread.length > 0 ? { keptAsImagePages: referencedPages.length, unreadPages: unread.length } : {}),
            },
          };
        },
        signal,
      );
    });
  }

  /**
   * Free chart/diagram candidate stats whenever chart export is not active (with export on, `vision-extract` records
   * what it exported): the classification this stage already read, plus the stored router plan, media map, Doppler
   * figure index and quarantine counts the document has slots for. Best effort.
   */
  private async freeVisualCandidates(state: import("../pipeline/pipeline.js").WorkflowState, document: import("../models.js").Document, classification: AdaptiveRoutingDecisionSurface | null) {
    // Export on: vision-extract records what it exported, except free-tier inline documents it skips for want of a signal.
    if (chartExportActive(state.run.pipeline) && !freeInlineMode(state.run.pipeline)) return null;
    try {
      return await freeVisualCandidateStats({ storage: this.storage, ledger: state.artifactLedger, document, run: state.run, classification });
    } catch (error) {
      console.warn(`[chart-export] free candidate stats failed document=${document.id} error=${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Pages this document renders, chosen the same way for whole documents and page-range shards. */
  private async selectPages(state: import("../pipeline/pipeline.js").WorkflowState, document: import("../models.js").Document, options: { shard?: boolean } = {}) {
    const request = await this.loadRasterRequest(state, document.id);
    const mimeType = document.mimeType ?? "";
    const isPdf = mimeType === "application/pdf";
    const isImage = mimeType.startsWith("image/");
    // Fast keeps textless pages and can append a preview for tables missing from native text, up to
    // the per-document and per-run caps. Every other textless page stays unread. A document the Auto ladder keeps
    // entirely at the fast rung (pipeline.ladder: no page may go above fast, or an image extraction kept unread under a
    // share, ladderKeepsImageUnread) is kept the same way.
    // A preview accompanies native text regardless of the page reader's decision.
    // The existing render budget applies after textless pages have had first claim.
    const previewCandidates = isPdf && state.run.pipeline.pageImages !== false && state.run.pipeline.preserveImages !== false
      && request?.status === "ready"
      ? request.pages.filter((page) => page.signals.includes(TABLE_PREVIEW_SIGNAL)
          && Number.isSafeInteger(page.pageNumber) && page.pageNumber >= 1 && page.pageNumber <= document.pageCount)
        .map((page) => page.pageNumber)
      : [];
    const ladderPolicy = documentLadderPolicy(state.run.pipeline, Math.max(1, document.pageCount));
    const ladderFast = isImage && ladderKeepsImageUnread(ladderPolicy, { filename: document.filename, mimeType: document.mimeType, sniffedMimeType: document.fileFacts?.sniffedMimeType ?? null });
    if (!qualityAllowsPageReading(ladderPolicy.quality) || ladderFast) {
      if (!isPdf && !isImage) return { pageNumbers: [], request, routed: null, keptAsImage: [], unreadPages: [] };
      const caps = fastPageImageCaps();
      const canonicalDocument = await this.loadCanonicalDocument(state, document.id);
      const selectionArgs = {
        canonicalDocument,
        pageCount: Math.max(1, document.pageCount),
        isImage,
        routing: request,
        maxPages: caps.perDocument,
      };
      const textless = new Set(pagesKeptAsImage(selectionArgs).kept);
      const selection = pagesKeptAsImage({ ...selectionArgs,
        requiredImagePages: isPdf ? await this.hostPageImagePages(state, document) : [],
      });
      // Page images off (pipeline.pageImages: false): a kept page has no stored image either; it stays unread.
      if (state.run.pipeline.pageImages === false) {
        console.log(`[render-images] page images off document=${document.id} run=${state.run.id} unread=${selection.kept.length + selection.unread.length}`);
        return { pageNumbers: [], request, routed: null, keptAsImage: [], unreadPages: [...selection.unread, ...selection.kept].sort((a, b) => a - b) };
      }
      // Give existing scan and ledger renders first claim on the budget. A preview
      // must never displace a scan or make a native page count as unread.
      const previews = new Set<number>();
      const wanted = new Set(selection.kept);
      if (!selection.reason || selection.reason === "cap") {
        for (const n of previewCandidates) {
          if (textless.has(n)) continue;
          if (wanted.size >= caps.perDocument && !wanted.has(n)) continue;
          previews.add(n);
          wanted.add(n);
        }
      }
      // The per-run cap is a Postgres reservation shared by every worker (db/fast-page-image-budget.ts). Without a
      // store to reserve from, nothing renders (fail closed).
      const reserve = state.store?.budgets.reserveFastPageImageRenders.bind(state.store.budgets);
      const granted = wanted.size === 0 || !reserve
        ? 0
        : await reserve({ runId: state.run.id, documentId: document.id, wanted: wanted.size, perRun: caps.perRun });
      const pageNumbers = [...wanted].slice(0, granted).sort((a, b) => a - b);
      // Extra ledger pages can contain valid text. Render their preview without replacing that text.
      const keptAsImage = pageNumbers.filter((page) => textless.has(page));
      const unreadPages = [...selection.unread, ...selection.kept.slice(granted)].sort((a, b) => a - b);
      if (selection.reason || granted < selection.kept.length) {
        const reason = granted < selection.kept.length ? (reserve ? "run-cap" : "run-budget-unavailable") : selection.reason;
        console.warn(
          `[render-images] fast page images limited document=${document.id} run=${state.run.id} ` +
            `reason=${reason} kept=${keptAsImage.length} unread=${unreadPages.length} ` +
            `capPerDocument=${caps.perDocument} capPerRun=${caps.perRun}`,
        );
      }
      return { pageNumbers, request, routed: null, keptAsImage, unreadPages, tablePreviews: pageNumbers.filter((n) => previews.has(n)) };
    }
    // Page images off on a run no vision model reads (Fastest; Smartest always keeps page images): the rasters this
    // stage stores would only be viewer images, so none is rendered. OCR renders its own frames inside its boundary.
    if (state.run.pipeline.pageImages === false && ladderForbidsVision(state.run.pipeline)) {
      return { pageNumbers: [], request, routed: null, keptAsImage: [], unreadPages: [] };
    }
    // Native text-only runs leave previews on demand. Classification can
    // suggest images, but must not override the project feature choices.
    const wantsRasters = state.run.pipeline.preserveImages || state.run.pipeline.visionFallback;
    // Only PDFs and images have a raster form. HTML, text and other
    // split documents keep on-demand previews instead of failing here
    // ("Native image documents only support page 1").
    // Active page router: render exactly the pages whose plan needs pixels (accept-text
    // pages need none). Off/shadow, or no plan for this document: the classification path.
    const routed = wantsRasters && isPdf ? await loadActiveRoutePlan(state, this.storage, document.id, this.cfg) : null;
    const selected = routed
      ? pagesNeedingPixels(routed)
      : wantsRasters && (isPdf || isImage)
        ? selectRasterPagesFromClassification(
            request,
            // With vision on but disallowed for this document (playbook), pre-render nothing; vision renders
            // any further page it needs on demand, and previews render on demand.
            {
              routingV2: resolveRunRoutingV2(state),
              ...(state.run.pipeline.visionFallback &&
                !visionAllowedForDocument(state.run.pipeline, state.artifactLedger.readDocument(document.id, "parser-playbook"), { evidenceRouting: resolveRunRoutingV2(state) })
                ? { maxPages: 0 }
                : {}),
            },
          )
        : [];
    // Pages Doppler left to the host's page image (a scan `--scan-pages copy` could not copy, or a scan copy that failed
    // its checks): the Markdown has no image for them, so a project that keeps page images renders them here.
    const hostPages = state.run.pipeline.preserveImages && isPdf ? await this.hostPageImagePages(state, document) : [];
    // Auto ladder: pages a limit keeps off every model whose content is pixels only are kept as their page image, as Fast
    // keeps them; pages a limit keeps off a model that have a text layer are not rendered for vision.
    const ladder = !routed && isPdf && ladderPolicy.ladder.active && request?.status === "ready"
      ? visionLadderSelection({
        pipeline: state.run.pipeline, runId: state.run.id, documentId: document.id, pageCount: Math.max(1, document.pageCount),
        triage: request.pages, routingV2: resolveRunRoutingV2(state), ledger: state.artifactLedger,
      })
      : null;
    // Pages kept as images are chosen once, by the whole-document pass (page-range shards render only what vision reads):
    // only pages with no extracted text (the same test Fast uses, so a reference never replaces text), under Fast's caps:
    // the per-document cap and the per-run reservation shared by every worker. Without a store to reserve from, nothing
    // is kept (fail closed); pages past a cap stay unread.
    let keepAsImage = new Set<number>();
    let unreadPages: number[] = [];
    let tablePreviews: number[] = [];
    if (!options.shard && (ladder?.keepAsImage.length || previewCandidates.length)) {
      const caps = fastPageImageCaps();
      const selection = pagesKeptAsImage({ canonicalDocument: await this.loadCanonicalDocument(state, document.id),
        pageCount: Math.max(1, document.pageCount), isImage: false, routing: request });
      const textless = new Set(selection.kept);
      const candidates = (ladder?.keepAsImage ?? []).filter((page) => textless.has(page)).sort((a, b) => a - b);
      const previews = selection.reason ? [] : [...new Set(previewCandidates)].filter((page) => !textless.has(page));
      const wanted = [...candidates, ...previews].slice(0, caps.perDocument);
      const reserve = state.store?.budgets.reserveFastPageImageRenders.bind(state.store.budgets);
      const granted = wanted.length === 0 || !reserve
        ? 0
        : await reserve({ runId: state.run.id, documentId: document.id, wanted: wanted.length, perRun: caps.perRun });
      keepAsImage = new Set(candidates.slice(0, granted));
      tablePreviews = wanted.slice(candidates.length, granted);
      unreadPages = candidates.filter((page) => !keepAsImage.has(page));
      if (unreadPages.length > 0) {
        console.warn(`[render-images] ladder page images limited document=${document.id} run=${state.run.id} ` +
          `reason=${!reserve ? "run-budget-unavailable" : granted < wanted.length ? "run-cap" : "document-cap"} kept=${keepAsImage.size} unread=${unreadPages.length} ` +
          `capPerDocument=${caps.perDocument} capPerRun=${caps.perRun}`);
      }
    }
    const capped = new Set(ladder?.keepAsImage ?? []);
    // Pages a limit keeps off every model are not rendered for vision; only those kept as images render.
    const unselected = new Set<number>(ladder?.plan.decisions.filter((decision) => decision.rung === "fast" && !keepAsImage.has(decision.pageNumber)).map((decision) => decision.pageNumber) ?? []);
    for (const page of capped) if (!keepAsImage.has(page)) unselected.add(page);
    const withKept = ladder ? [...new Set([...selected.filter((page) => !unselected.has(page)), ...keepAsImage])].sort((a, b) => a - b) : selected;
    const pageNumbers = isImage
      ? withKept.filter((pageNumber) => pageNumber === 1)
      : hostPages.length || tablePreviews.length ? [...new Set([...withKept, ...hostPages, ...tablePreviews])].sort((a, b) => a - b) : withKept;
    return { pageNumbers, request, routed, keptAsImage: [...keepAsImage].sort((a, b) => a - b), unreadPages, tablePreviews };
  }

  /**
   * The document's pages whose image Doppler left to the host, read-only from its asset ledger: the write still waiting
   * for a checkpoint when there is one (it replaces the stored map), else the stored ledger, scoped to the run's
   * organization. Pages outside the document are dropped. A failed read renders nothing extra and is logged.
   */
  private async hostPageImagePages(state: import("../pipeline/pipeline.js").WorkflowState, document: import("../models.js").Document): Promise<number[]> {
    // The run's organization scopes the read, as it scopes the ledger write (flushAssetLedger).
    const orgId = state.run.orgId;
    if (!orgId) return [];
    const pageCount = Math.max(1, document.pageCount);
    try {
      const pending = state.pendingAssetLedger?.get(document.id);
      const pages = pending
        ? await hostPageImagePagesOf(pending.assets)
        : state.store ? await state.store.assets.listHostPageImagePages({ orgId, documentId: document.id }) : [];
      return pages.filter((pageNumber) => Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= pageCount);
    } catch (error) {
      console.warn(`[render-images] host page images unavailable document=${document.id} error=${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /**
   * Page-range shard: renders this shard's share of the selected pages into the content-keyed
   * raster cache and nothing else. The unsharded pass that follows writes the manifest, ledger
   * entries and checkpoints, and finds these pages as cache hits.
   */
  async runPageRanges(
    state: import("../pipeline/pipeline.js").WorkflowState,
    ranges: DocumentPageRanges,
    signal?: AbortSignal,
  ): Promise<void> {
    const documents = healthyDocuments(state).filter((document) => ranges.has(document.id)
      && state.documentStages?.get(document.id)?.get(this.name)?.status !== "completed");
    await runDocuments(documents, state.docConcurrency, async (document) => {
      signal?.throwIfAborted();
      const { pageNumbers } = await this.selectPages(state, document, { shard: true });
      const mine = pageNumbers.filter((pageNumber) => pageInRanges(pageNumber, ranges.get(document.id)));
      if (mine.length === 0) return;
      await this.rasters.renderSelectedPages({ document, runId: state.run.id, pageNumbers: mine,
        webpEffort: publishedPageWebpEffort(state.run.runRetentionDays), signal });
    });
  }

  private async loadCanonicalDocument(
    state: import("../pipeline/pipeline.js").WorkflowState,
    documentId: string,
  ): Promise<CanonicalDocument | null> {
    const uri = state.artifactLedger.readDocument(documentId, "canonical-document");
    const key = uri ? keyFromStorageUri(uri, this.storage.bucket) : null;
    if (!key) return null;
    try {
      const parsed = canonicalDocumentSchema.safeParse(await this.storage.getJson<unknown>(key));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async loadRasterRequest(
    state: import("../pipeline/pipeline.js").WorkflowState,
    documentId: string,
  ): Promise<AdaptiveRoutingDecisionSurface | null> {
    const uri = state.artifactLedger.readDocument(documentId, "classification");
    if (!uri) return null;
    const key = keyFromStorageUri(uri, this.storage.bucket);
    if (!key) return null;
    try {
      const parsed = adaptiveRoutingDecisionSurfaceSchema.safeParse(
        await this.storage.getJson<unknown>(key),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}

/**
 * Pages to pre-render from a classification. Evidence routing (`routingV2`) renders exactly the pages vision will
 * read (`selectLegacyVisionPages`), so a page is never rendered for a rule that vision does not share and a blank
 * page is never rendered. Earlier runs keep the wider rule (low-confidence text routes also pre-render).
 */
export function selectRasterPagesFromClassification(
  input: unknown,
  options: { maxPages?: number; routingV2?: boolean } = {},
): number[] {
  const parsed = adaptiveRoutingDecisionSurfaceSchema.safeParse(input);
  const artifact = parsed.success ? parsed.data : null;
  if (artifact?.status !== "ready" || !Array.isArray(artifact.pages)) return [];
  const maxPages = options.maxPages === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(options.maxPages));
  if (options.routingV2 === true) {
    return [...new Set(selectLegacyVisionPages(artifact.pages, { routingV2: true }))]
      .filter((pageNumber) => Number.isInteger(pageNumber) && pageNumber > 0)
      .slice(0, maxPages)
      .sort((left, right) => left - right);
  }
  return [...new Set(prioritizePagesWithoutNativeText(artifact.pages)
    .filter((page) =>
      page.extractorHint === "vision-rescue"
      || (typeof page.confidence === "number" && page.confidence < 0.65)
      || page.route === "handwriting-or-degraded"
      // Routes only triage stored by an earlier release carries (no classifier writes them since DocSlurp/app issue 601).
      || page.route === "chart-or-figure"
      || page.route === "image-heavy",
    )
    .map((page) => page.pageNumber)
    .filter((pageNumber): pageNumber is number => Number.isInteger(pageNumber) && (pageNumber ?? 0) > 0))]
    .slice(0, maxPages)
    .sort((left, right) => left - right);
}

export type { RasterPageArtifact };
