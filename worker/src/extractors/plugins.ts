import { formatLogError } from "@docslurp/shared/error-details";
import { candidatesFromPageFacts, FACTS_CANDIDATE_RULES } from "../chart-export/facts-candidates.js";
import { classifyAdaptivePage } from "../stages/classify-route.js";
import { parsePageCostEvidence } from "../lib/page-cost-evidence.js";
/*
 * Extractor plugins: optional providers a deployment loads by configuration, never by import.
 *
 * DocSlurp ships an open default for everything here. A deployment may add one sandboxed PDF extractor (served as the
 * `vm-pdf` extractor id), one image orientation provider, one sandboxed OCR provider (`DOCSLURP_OCR_MODE=vm`) and one page
 * image reader (`DOCSLURP_OCR_PAGE_READER`, a second read of OCR page images in its own VM) by naming plugin modules in DOCSLURP_EXTRACTOR_PLUGINS (comma-separated absolute paths or file: URLs). Each module exports
 * `register(host)`, which returns the plugin.
 *
 * Rules the host enforces:
 * - Fail closed. A named plugin that cannot load is a startup error, and a deployment that asks for the VM extractor
 *   (DOCSLURP_PDF_EXTRACTOR=vm-pdf, DOCSLURP_VM_PDF_INSTALLED=1 or DOCSLURP_SERVICE_PROFILE=service) without a provider is a startup error. The VM route
 *   never falls back to parsing on the worker host.
 * - A sandboxed PDF provider runs every job in a VM or microVM, away from the worker's secrets; a warm VM may serve jobs
 *   of any run or organization (AGENTS.md). Providers receive file paths, not credentials, and return only bounded,
 *   validated output.
 * - Plugins get host classes through `host`, so errors and usage they raise are the worker's own types.
 *
 * Contract details: docs/extraction/extractor-plugins.md.
 */
import { accessSync, constants as fsConstants } from "node:fs";
import { pathToFileURL } from "node:url";
import { activeCapabilityPools, capabilityPoolsInitialized, isDevelopmentEnvironment, normalizeEnvSetting, orgScopedCacheKey, registerServicePoolMember, serviceProfileFromEnv, type CapabilityPoolServiceRegistration, type ServicePoolMember } from "@docslurp/shared";
import { dopplerBinDir, dopplerConverterPath } from "../tools/doppler.js";
import path from "node:path";
import { dopplerImageExtractEnabled } from "./doppler-figures.js";
import {
  DOPPLER_BUILD, DOPPLER_FIGURE_GAP_REASONS, DOPPLER_FIGURE_GAPS_MAX, DOPPLER_IMAGE_EXTRACT_ENV, type DopplerFigureGap, type DopplerImageLimits, localPdfModeRequested, PDF_EXTRACTION_UNCONFIGURED, resolvePdfMode, sandboxedPdfConfigured, type EmbeddedImageFacts, type EmbeddedImageMediaType, type MediaMap, type OrientationResultRecord,
} from "@docslurp/shared";

import { SandboxRunError, type SandboxResult } from "../sandbox/types.js";
import type { UsageEvent } from "../models.js";
import { currentPerfContext } from "../lib/perf-context.js";
import { pageLayoutWalkerUnknown, parsePageLayoutFacts, type LayoutWalkerUnknown, type PageLayoutFacts } from "../lib/page-layout-facts.js";
import { acceptSandboxedPdfFurniture, clearSandboxedPdfFurniture } from "./sandboxed-pdf-furniture.js";
import { acceptSandboxedPdfPageFacts, clearSandboxedPdfPageFacts, sandboxedPdfPageFacts, sandboxedPdfPageFactsLayout, sandboxedPdfPageFactsMathRead } from "./sandboxed-pdf-page-facts.js";
import { settleUnknownGrids, withEncodingRoutes, withScanLayerFacts } from "../lib/page-evidence-doppler.js";
import { dopplerPageFactsMode, type DopplerPageFactsFamily } from "../lib/doppler-page-facts.js";
import { planPageShards, type ShardCostProfile } from "../temporal/page-shards.js";
import { registerShardProfile } from "../temporal/page-shard-profiles.js";
import { modalWorkspace } from "../sandbox/providers/modal/workspace-admission.js";
import { resolveModalImage, type ModalSdk } from "../sandbox/providers/modal/index.js";
import { validBatchProvider, type SandboxedPdfBatchProvider } from "./sandboxed-pdf-batch.js";
import { createTextPoolProvider } from "./text-pool.js";

export const EXTRACTOR_PLUGIN_API_VERSION = 1;
/** The extractor id a registered sandboxed PDF provider serves. */
export const VM_PDF_EXTRACTOR_ID = "vm-pdf";

/** One Markdown extraction in an isolated VM. Paths are absolute and distinct. */
export interface SandboxedPdfJob {
  input: string;
  output: string;
  /**
   * The page facts to compute beside the Markdown: Doppler families added to the basic level (`pdftomarkdown
   * --page-facts-include`, comma-separated), returned as `pageFacts`. Set by the host unless DOCSLURP_DOPPLER_PAGE_FACTS
   * is off (lib/doppler-page-facts.ts dopplerPageFactsRequest: `mathtables`, the math and table encoding words). A
   * provider that cannot compute a family returns facts without it (unknown, never zero); a provider that returns no page
   * facts at all ignores this.
   */
  pageFacts?: { include: DopplerPageFactsFamily[] };
  /**
   * Return the running headers and footers Doppler removed from the Markdown (`pdftomarkdown --furniture-out`,
   * doppler-furniture/1) as `furniture`. Set by the host unless DOCSLURP_DOPPLER_FURNITURE is off; a provider that cannot
   * write them ignores it.
   */
  furniture?: true;
  /** Return embedded images beside the Markdown, from the same VM job. Bounds in pixels, 1..4096. */
  embeddedImages?: { minWidth: number; minHeight: number };
  /**
   * Return Doppler's images (`pdftomarkdown --images-dir`) from the same VM job: the provider writes the folder
   * (`manifest.json` plus `page-NNNN/(image|figure)-NNN.<format>` files, docs/extraction/doppler-figures.md) into `dir`,
   * which the host created empty, and reports `figures` on its result. Only when the provider declares `figures` and
   * DOCSLURP_DOPPLER_IMAGE_EXTRACT is on. `limits` are the host's caps for this document as Doppler flags
   * (`--images-max`, `--images-max-bytes`, `--images-max-file-bytes`, `--scan-max`, `--scan-max-bytes`,
   * `--images-doc-max-bytes`, `--images-batch-pages`, `--images-link-prefix`): a provider passes them so that Doppler's own
   * budgets stop it (a resumable `budget`/`doc_budget`) before the host would refuse the folder.
   */
  figures?: {
    dir: string; limits?: DopplerImageLimits;
    /**
     * Also extract charts from the figure SVGs in the same VM (the free chart rungs, given each figure's words), writing
     * `charts.json` (FIGURE_CHARTS_FILE, doppler-figure-charts@1) into `dir` beside the figures. Only when the provider
     * declares `figures.charts` and the run's chart tier asks for it (chart-export/figure-charts.ts figureChartsRequest).
     * A provider must never fail the figures or the Markdown because the charts failed: it writes a refusal instead.
     */
    charts?: { diagrams: boolean };
  };
}

/**
 * One figure resume (provider `figures.resume`), always for one range: a shard's pages, a gap's pages, or (for an unsharded
 * document) the whole document. Paths are host paths the provider stages into a VM; the host reads nothing of the
 * source. The answer is a figure outcome like SandboxedPdfResult.figures (`extracted`, `partial` with optional `gaps`
 * inside the range, or `failed` with a telemetry-only reason), and the host validates `dir` exactly like a first pass's
 * folder (no figure file it already stores may come back different: `resume-rewrite`).
 *
 * Folder the provider writes into `dir` (created empty):
 * - a range (`pages` set): `shards/<first>-<last>/manifest.jsonl` (4-digit zero padding, the converter's own manifest for
 *   `--images-pages first-last`) and only the new files under `page-NNNN/`;
 * - a whole document (`pages` null): `manifest.jsonl` and only the new files under `page-NNNN/`.
 */
export interface FigureResumeJob {
  /** The document's PDF (the converter checks it against `sourceSha256` and refuses another). */
  input: string;
  sourceSha256: string;
  /**
   * The range's stored manifest (the resume folder holds only it: `--images-resume` with a manifest-only folder), or null
   * for a gap (no manifest ever came back): a fresh figure pass over `pages` (`--images-pages first-last`).
   */
  manifest: string | null;
  /** The range (bound into the manifest's settings digest by `--images-pages`), or null for an unsharded document. */
  pages: [number, number] | null;
  /**
   * Narrow a resume inside the range (Doppler `--images-resume-pages A-B`, not part of the settings digest); null resumes
   * all of it. Always within `pages`; never set for a gap.
   */
  resumePages: [number, number] | null;
  /** Empty folder for the resumed images (layout above). */
  dir: string;
  /** The document's caps as Doppler flags (as for a first pass): a resume never exceeds them. */
  limits: DopplerImageLimits;
  /** Wall-time budget for the VM run; the guest should set `--images-deadline` a margin below it. */
  timeoutMs: number;
}

export interface SandboxedPdfRunContext {
  /** The host's page count for the document, or 0 when unknown. */
  pages: number;
  /** The calibrated shard profile for `shardProfile.key`, when the provider declared one. */
  profile?: () => Promise<ShardCostProfile>;
  /** Record one finished shard's timing in the caller's performance scope. */
  recordTiming(timing: { stage: string; executor: string; pages: number; ms: number; maxRssMiB?: number; shardIndex: number; shardCount: number }): void;
  /** Note progress for the stall watchdog. */
  onProgress(): void;
}

/** A content-addressed image asset; one asset may be drawn by several placements. */
export interface EmbeddedImageAsset {
  sha256: string;
  width: number;
  height: number;
  mediaType: EmbeddedImageMediaType;
  bytes: Buffer;
}

/** Validated images a producer returned for one document: assets plus one fact record per drawn occurrence. */
export interface EmbeddedImageSet {
  pageCount: number;
  first: number;
  last: number;
  minWidth: number;
  minHeight: number;
  encoding: MediaMap["encoding"];
  placementSource: MediaMap["placementSource"];
  assets: EmbeddedImageAsset[];
  placements: EmbeddedImageFacts[];
}

/** What a sandboxed PDF run returns: the command result, plus the pages the provider OCR'd, when it knows. */
export interface SandboxedPdfResult extends SandboxResult {
  /**
   * 1-based pages whose text the provider read with OCR (each is billed as an OCR read). Omit when unknown: an unknown
   * fact never raises a charge. Validated by the host: unique integers within the document's page count.
   */
  ocrPages?: number[];
  /** Set by the host: the `text` capability pool member that served the job (capability-pools.ts poolMemberId). */
  poolMemberId?: string;
  /**
   * Structural page layout from the same VM job (pdf-layout-facts@1, the open walker worker/scripts/pdf_layout_facts.py,
   * page numbers of the whole document). Untrusted: the host parses it with its bounded reader and drops pages outside the
   * document. Omit when unknown; missing or malformed facts never authorize a read.
   */
  layoutFacts?: unknown;
  /**
   * Doppler's page facts from the same VM job (doppler-page-facts/1 JSON lines, as a string or the raw bytes; page numbers of
   * the whole document). Untrusted: parsed by the host's strict bounded reader (extractors/sandboxed-pdf-page-facts.ts),
   * bounded by the host's own page count. Omit when unknown; missing or malformed facts never authorize a read or bill.
   */
  pageFacts?: unknown;
  /**
   * The running headers and footers Doppler removed (doppler-furniture/1 JSON lines, as a string or the raw bytes; page numbers
   * of the whole document), when the job asked for `furniture`. Untrusted document text: parsed by the host's strict bounded
   * reader (extractors/sandboxed-pdf-furniture.ts), bounded by the host's own page count, and used only as hint context for
   * structured extraction. Omit when unknown.
   */
  furniture?: unknown;
  /**
   * Required when the job asked for `figures`: `extracted` when the provider wrote the folder (the host still validates
   * all of it), `failed` when Doppler kept the Markdown but could not extract images (its exit status 5). `reason` is raw
   * diagnostic text for telemetry only; it never reaches a user or an API response.
   */
  figures?: ({ status: "extracted" } | { status: "partial" } | { status: "failed"; reason: string }) & {
    /** Doppler's report `images_confined`: whether its renderer confined itself in the VM. Omit when unknown. */
    confined?: boolean;
    /** Doppler's exit status and build (a version or commit), recorded on the document's extraction level. */
    exitCode?: number;
    build?: string;
    /**
     * Page ranges without images and why: at most 128, whole pages within the document, sorted, not overlapping; a reason
     * outside DOPPLER_FIGURE_GAP_REASONS is recorded as `other`. Malformed gaps make the whole answer a failure.
     */
    gaps?: Array<{ first: number; last: number; reason: string }>;
  };
}

/** Upper bound on a provider's Markdown output, checked before the host reads it. */
export const SANDBOXED_PDF_MAX_MARKDOWN_BYTES = 256 * 1024 * 1024;
/** Page bound for `ocrPages` when the host's page count is unknown. */
const MAX_REPORTED_PAGES = 100_000;

export interface SandboxedPdfExtractorProvider {
  /** Stable id for telemetry and command metrics, chosen by the plugin. */
  id: string;
  /** Largest source the provider accepts; larger files are refused before any VM work. */
  maxSourceBytes: number;
  /** Throw when the deployment is not ready (unpinned image, missing control credentials). Never fall back. */
  assertConfigured(): void;
  /** Write Markdown (pages joined by form feeds, one slot per page) to `job.output`. */
  run(job: SandboxedPdfJob, context: SandboxedPdfRunContext, signal?: AbortSignal): Promise<SandboxedPdfResult>;
  /** Upper bound on one run's wall time for this many pages: the remote command budget. */
  timeoutMs(pages: number): number;
  /** Present when the provider can return embedded images beside the Markdown. */
  embeddedImages?: {
    /** Artifact producer id and options digest recorded on every image artifact. */
    producerId: string;
    optionsDigest: string;
    /** Read and fully validate the images a run wrote for `output`. Throws on anything malformed. */
    read(output: string, signal?: AbortSignal): Promise<EmbeddedImageSet>;
  };
  /** Present when the provider can return Doppler figure crops beside the Markdown (SandboxedPdfJob.figures). */
  figures?: {
    producerId: string;
    /**
     * Finish the images a figure pass left resumable, in a VM (`pdftomarkdown --images-resume` with the stored
     * manifest only: no figure file goes back into the VM). Optional: without it, resumable documents stay resumable.
     */
    resume?(job: FigureResumeJob, signal?: AbortSignal): Promise<unknown>;
    /** True when the provider can extract charts from its figures in the same VM (SandboxedPdfJob.figures.charts). */
    charts?: boolean;
  };
  /** Page-shard cost profile: calibration refines the prior from observed shard timings under `key`. */
  shardProfile?: { key: string; prior: ShardCostProfile };
  /**
   * Count a PDF's pages in a VM (the guest's own pdfinfo), for documents whose count intake only estimated (the API never
   * parses PDFs). The worker records it before any stage uses the count or anything bills; without it a VM deployment refuses
   * such PDFs. `usage` is the VM's provider cost. A count the VM could not make throws an error carrying `pageCountOutcome`
   * (lib/pdf-page-count.ts PdfPageCountOutcome: open-failed, encrypted, limit, malformed, killed, unavailable), so a refused
   * document fails the same way in both modes.
   */
  pageCount?(job: { input: string }, signal?: AbortSignal): Promise<{ pages: number; usage?: UsageEvent }>;
  /**
   * Present when the provider can convert many PDFs of one run in one VM job, streaming each file's result as it is ready
   * (the first pass; extractors/sandboxed-pdf-batch.ts). The same isolation rules apply to every file of the batch.
   */
  batch?: SandboxedPdfBatchProvider;
}

/**
 * What orientation decided for one image. The provider decodes pixels; the host only reads this record, after
 * validating it against `orientationResultSchema` and checking `model` equals the provider's id.
 */
export type OrientationResult = OrientationResultRecord;

export interface ImageOrientationProvider {
  id: string;
  /** Conservative cost of one call in cents, admitted before it runs. */
  maxCostCents: number;
  /**
   * Turn one image upright in isolation and write the PNG to `output`. When nothing changed (no turn, no EXIF transform)
   * and the input is a JPEG or PNG, a provider may leave `output` absent or empty: the host then reads the input.
   * Errors carry usage when compute was spent.
   */
  orient(input: string, output: string, signal?: AbortSignal): Promise<{ result: OrientationResult; usage?: UsageEvent }>;
}

/** What a downscale provider reports about the JPEG it wrote; the host validates it and the file's magic bytes and size only. */
export interface ImageDownscaleResult {
  mimeType: "image/jpeg";
  /** The output's pixel size, long edge at most the requested `maxLongEdgePx`. */
  width: number;
  height: number;
  /** The upload's displayed pixel size (EXIF orientation applied). */
  sourceWidth: number;
  sourceHeight: number;
  /** The output file's size in bytes. */
  bytes: number;
}

/**
 * Downscale and re-encode one uploaded raster in isolation (a VM or microVM: the worker never decodes customer pixels). The
 * provider stages `input` (the stored upload, never decoded on the host), decodes it under its own pixel, byte and memory
 * caps, and writes a baseline JPEG to `output` whose long edge is at most `maxLongEdgePx` and whose size is at most
 * `maxBytes`. An input the provider refuses (malformed, too many pixels, a decompression bomb, an unsupported format) throws
 * an error carrying `rasterFitRefused: true`; any other throw is infrastructure (retried, never a host fallback). Every VM
 * run returns or throws its `usage` receipt (on the error or its `cause`); a run without one is logged, counted, and written to
 * the caller's usage ledger as one estimated, unreceipted event at `maxCostCents` (lib/raster-fit.ts).
 */
export interface ImageDownscaleProvider {
  id: string;
  /** Conservative cost of one call in cents. */
  maxCostCents: number;
  /** Largest upload the provider accepts; larger files are refused before any VM work. */
  maxSourceBytes: number;
  downscale(input: string, output: string, options: { maxLongEdgePx: number; maxBytes: number }, signal?: AbortSignal): Promise<{ result: ImageDownscaleResult; usage?: UsageEvent }>;
}

/**
 * One OCR job in an isolated VM. The provider stages `input` (the stored customer file, never decoded on the host) into a
 * fresh VM, runs the fixed `docslurp_ocr.py` CLI there with exactly these settings, and copies back `output` (the CLI's
 * JSON result) and the PNGs it wrote into `imageDir`. Paths are absolute and distinct; `imageDir` exists and is empty.
 */
export interface SandboxedOcrJob {
  input: string;
  kind: "image" | "pdf";
  /**
   * Images only, and only to a provider that declares `supportsRenderOnly`: return the frames (PNG, sizes, rulings, rendition)
   * exactly as a read would, with no recognition: every frame has empty text and no recogniser.
   */
  renderOnly?: true;
  /** 1-based pages (PDF) or frames (multi-frame image) to read; absent reads every frame up to `maxFrames`. */
  pages?: number[];
  output: string;
  imageDir: string;
  /** Recogniser families to try, in order, while a frame's confidence stays below `retryBelow`. */
  recognisers: string[];
  maxAttempts: number;
  retryBelow: number;
  maxFrames: number;
  maxLongEdge: number;
  /** Frames to keep as PNG for an escalation read: below this confidence, or read by one of these recognisers. */
  escalation: { belowConfidence: number; recognisers: string[] } | null;
  /**
   * Write a bounded, normalized PNG rendition of every frame (`rendition-NNNN.png` in imageDir): the only pixels of an
   * uploaded image the worker ever decodes (visual indexing). Absent or null: none.
   */
  rendition?: { maxLongEdge: number; maxBytes: number } | null;
  /**
   * A PDF's shape from structure the worker measured (its walked page count against the pages whose extracted text has no
   * words), never document metadata: `scanned` when every page needs OCR, `mixed` when only some do. Providers may use it
   * to pick a calibrated host; it never changes what is read.
   */
  pdfShape?: "scanned" | "mixed";
  /** Request the pinned quarter-turn classifier for this scanned PDF. */
  normalizeOrientation?: true;
  /** Count each frame's long ruling strokes (OcrFrameRecord.rulings), table routing evidence for Auto. */
  tableRulings?: true;
  /** Bound the retained PNG independently of OCR and its line coordinates. */
  readerPng?: { maxLongEdge: number; maxBytes: number };
}

/** What a sandboxed OCR run returns: the command result. The host reads and validates `job.output` itself. */
export type SandboxedOcrResult = SandboxResult;

/**
 * Job ownership from the stage run context: accounting, fairness caps and placement hints. A provider may run jobs of
 * any organization one after another on a warm unit (compute reuse, AGENTS.md); its results go back only to the job
 * that asked.
 */
export interface SandboxedOcrRunContext {
  tenantKey?: string;
  affinityKey?: string;
  /** Revalidate live authorization (the run is still live) when a provider wants to; an expired/revoked scope returns null. */
  authorizeCohort?: () => Promise<import("@docslurp/shared").ComputeCohortGrant | null>;
  /**
   * OCR work still queued for the job's own run and the fleet's document-stage OCR (runBacklogHint): a capacity hint
   * for placement, never an authorization or a billing figure. Never rejects; resolves undefined when unknown. Absent
   * outside a run.
   */
  runBacklog?: () => Promise<RunBacklogHint | undefined>;
  /**
   * Scanned pages of this job's document still waiting for an OCR job after this one (the document's later batches not yet
   * sent): a placement hint, so a provider can see work coming before it is dispatched. Never an authorization or a billing
   * figure. Absent when unknown (outside a scanned PDF's batches).
   */
  documentQueuedPages?: number;
}

/**
 * Queued OCR page work when it was read: the job's own run's page tasks plus the fleet's document-stage OCR pages still
 * to come (the host's lookup, e.g. runBacklogPages). Fleet-internal: one integer for placement, never shown to users.
 * Consumers must reject a stale value by `observedAt`.
 */
export interface RunBacklogHint {
  /**
   * The run's page tasks still waiting to be claimed, plus pages of every active Fastest run's PDF and image documents
   * not yet through extract-markdown (an upper bound on their OCR: born-digital pages count until extraction).
   */
  queuedPages: number;
  /** When the database answered (epoch ms on this worker's clock). */
  observedAt: number;
}

/** Counts the backlog for a run, 0 unless the run belongs to `orgId` (worker startup binds runBacklogPages; tests). */
export type RunBacklogLookup = (scope: { orgId: string; runId: string }) => Promise<number>;
let runBacklogLookup: RunBacklogLookup | undefined;
const runBacklogCache = new Map<string, { at: number; value: Promise<RunBacklogHint | undefined> }>();
/** One read per run per this window, however many OCR jobs of the run ask. */
export const RUN_BACKLOG_CACHE_MS = 5_000;
const RUN_BACKLOG_CACHE_MAX = 2_000;

export function setExtractorRunBacklog(lookup: RunBacklogLookup | undefined): void {
  runBacklogLookup = lookup;
  runBacklogCache.clear();
}

/**
 * The run's backlog hint, cached per run for RUN_BACKLOG_CACHE_MS (concurrent callers share one read). Unbound lookup,
 * an invalid answer or a failed read resolves undefined (logged), so a consumer falls back to its rule without a hint.
 */
export function runBacklogHint(scope: { orgId: string; runId: string }, now: () => number = Date.now): Promise<RunBacklogHint | undefined> {
  const lookup = runBacklogLookup;
  if (!lookup || !scope.orgId || !scope.runId) return Promise.resolve(undefined);
  const key = orgScopedCacheKey(scope.orgId, "run-backlog", scope.runId);
  const at = now();
  const cached = runBacklogCache.get(key);
  if (cached && at - cached.at >= 0 && at - cached.at < RUN_BACKLOG_CACHE_MS) return cached.value;
  if (runBacklogCache.size >= RUN_BACKLOG_CACHE_MAX) {
    for (const [entry, value] of runBacklogCache) if (at - value.at >= RUN_BACKLOG_CACHE_MS) runBacklogCache.delete(entry);
    if (runBacklogCache.size >= RUN_BACKLOG_CACHE_MAX) runBacklogCache.clear();
  }
  const value = lookup({ orgId: scope.orgId, runId: scope.runId }).then(
    (queuedPages) => {
      if (!Number.isSafeInteger(queuedPages) || queuedPages < 0) {
        console.warn(`[run-backlog] run=${scope.runId} status=invalid-count; no hint`);
        return undefined;
      }
      return { queuedPages, observedAt: now() };
    },
    (error: unknown) => {
      console.warn(`[run-backlog] run=${scope.runId} status=lookup-failed error=${formatLogError(error)}; no hint`);
      // Only this read's entry: a newer read for the run may already have replaced it.
      if (runBacklogCache.get(key)?.value === value) runBacklogCache.delete(key);
      return undefined;
    },
  );
  runBacklogCache.set(key, { at, value });
  return value;
}

export interface SandboxedOcrProvider {
  /** Stable id for telemetry and ledger metadata, chosen by the plugin. */
  id: string;
  /** The provider's guest takes image jobs with `renderOnly`. Without it images are always read by the recogniser first. */
  supportsRenderOnly?: boolean;
  /** The provider's guest returns frame renditions (SandboxedOcrJob.rendition). Without it image uploads get no visual index. */
  renditions?: boolean;
  /** The provider's guest counts frame rulings (SandboxedOcrJob.tableRulings). Without it a guest would refuse the key. */
  tableRulings?: boolean;
  /** Supports reader PNG budgets and reports separately fitted dimensions. */
  readerPng?: boolean;
  /** Largest source the provider accepts; larger files are refused before any VM work. */
  maxSourceBytes: number;
  /** Throw when the deployment is not ready (unpinned image, missing models or credentials). Never fall back. */
  assertConfigured(): void;
  /**
   * Run the job. When the CLI refused the job or its input (a usage, model or input refusal, an internal error, or the CLI
   * killed by its own resource limits), throw an error carrying `ocrRefused: true`: the page fails without a retry. Any
   * other throw (VM creation, capacity, a deadline, a dropped transfer) is treated as infrastructure and retried later.
   */
  run(job: SandboxedOcrJob, signal?: AbortSignal, context?: SandboxedOcrRunContext): Promise<SandboxedOcrResult>;
  /** Upper bound on one run's wall time for this many frames: the remote command budget. */
  timeoutMs(frames: number): number;
}

/**
 * One page image read job: Markdown for page PNGs the OCR boundary (sandboxedOcr VM or the self-hosted sandbox) already
 * wrote and the host validated by PNG signature and size. The provider reads them in a VM or microVM, which may be a warm
 * VM shared by jobs of any run and organization (compute reuse, AGENTS.md): each page's Markdown goes back only to the
 * job that sent it. The VM gets no credentials, no metadata
 * endpoint and no network beyond the job's own connection.
 */
export interface PageImageReadJob {
  /** Tenant scope of every page: accounting, budgets and per-organization fairness caps. */
  scope: { orgId: string; runId: string };
  /** Opaque keys (never document ids) and absolute paths of PNGs the OCR boundary wrote and the host validated by signature and size. */
  pages: Array<{ key: string; imagePath: string }>;
  /**
   * Set by the host when it sent the job because `warm.status` reported a reader ready: the provider must not start or
   * wait for a VM for this job. With no ready VM it rejects the job at once (a `capacity` failure), and the host reads
   * the pages its other way.
   */
  requireReady?: boolean;
  /** If a host drains mid-job, the provider may send pages it never dispatched to one other ready host. */
  retryUnsentOnAnotherHost?: boolean;
  /**
   * Set by the host when it would set aside a read that holds a table (the Auto scan route under its default tables
   * rule): a provider that can tell from a check cheaper than the read that a page holds a table may answer that page
   * `{ status: "declined", reason: "table" }` instead of reading it. The page keeps the host's other route. A provider that
   * cannot tell reads the page as usual. Never set, a `declined` answer is an invalid response.
   */
  declineTables?: boolean;
}

export const PAGE_READER_WARM_STATES = ["none", "booting", "ready", "failed", "refused"] as const;
export type PageReaderWarmState = (typeof PAGE_READER_WARM_STATES)[number];

/** A provider's answer about a reader for one tenant scope (a shared warm VM counts). Telemetry fields are provider-reported and only logged. */
export interface PageReaderWarmStatus {
  /** `none`: nothing started; `booting`; `ready`: a job would start without waiting for a boot; `failed`: the last start failed; `refused`: a cap refused it. */
  state: PageReaderWarmState;
  /** Launch to ready, in milliseconds, once ready. */
  bootMs?: number;
  /** The provider's cost of that boot, in cents (telemetry only; the first job served by the warmed reader records it). */
  bootCostCents?: number;
  /**
   * Reported only once final: the provider cost, in cents, of the reader this scope's own `start` launched, for the VM
   * time no job was charged for (boot, idle, teardown), after that reader is gone and no longer billing (0 when the
   * scope's start launched nothing). The host settles the scope's start-up reservation at this cost, never above the
   * reservation, whenever it sees it (status polls, a periodic pass, worker shutdown). A provider that cannot give a final
   * figure omits it, and the reservation stands for the day (fail closed).
   */
  unusedCostCents?: number;
}

/**
 * Optional non-blocking warm-up of a page image reader (docs/extraction/ocr.md, "Warm start"). The host calls `start`
 * when a run's reader demand reaches its threshold and keeps reading pages its other way (the hosted route) until
 * `status` reports `ready`; only then does it send jobs, marked `requireReady`. Neither method may block, throw for a
 * capacity or boot failure, or send any page or user data: a warm-up starts a VM exactly as a job's lease would, and
 * nothing else. A provider whose VMs serve every organization reports `ready` for any scope while a warm VM has room, so
 * a small run uses an already-warm reader at once, below the threshold.
 */
export interface PageImageReaderWarm {
  /**
   * Optional: the reader pages a run should expect before a warm-up pays for itself, from the provider's own cost model
   * (boot and idle cost against the per-page saving over the hosted route). The host uses it unless the operator sets
   * DOCSLURP_PAGE_READER_WARM_MIN_PAGES.
   */
  minPages?: number;
  /** Optional additional cold-start gate. Each count is a concurrent queue in this run that
   * will check readiness again while draining. Completed and single-pass reads are excluded. */
  shouldStart?(scope: { orgId: string; runId: string }, pendingPages: readonly number[]): boolean;
  /** Completed alternate-route pages and elapsed wall time across all parallel lanes while starting. */
  observeDrain?(pages: number, elapsedMs: number): void;
  /** Begin making a reader ready for `scope` (no-op when one is booting or ready), within the provider's own caps. */
  start(scope: { orgId: string; runId: string }): PageReaderWarmStatus;
  /** A reader's state for `scope` (any warm VM that would take the job), answered from memory. */
  status(scope: { orgId: string; runId: string }): PageReaderWarmStatus;
}

export const PAGE_IMAGE_READ_FAILURES = ["timeout", "refused", "oversized", "invalid", "vm-lost", "capacity"] as const;
export type PageImageReadFailure = (typeof PAGE_IMAGE_READ_FAILURES)[number];

export type PageImageReadResult =
  | { key: string; status: "read"; markdown: string; inputTokens?: number; outputTokens?: number }
  | { key: string; status: "failed"; reason: PageImageReadFailure }
  /** Only for a job with `declineTables`: the provider's pre-read check found a table, and the page was not read. */
  | { key: string; status: "declined"; reason: "table" };

export interface PageImageReaderProvider {
  /** Stable id for telemetry and ledger metadata, chosen by the plugin. */
  id: string;
  /** Model id logged in `[ai-usage]` and usage events; never shown in the product UI. */
  model: string;
  /** Pages one job carries at most. */
  maxPagesPerJob: number;
  /** Largest PNG the provider accepts; the host never sends a larger one. */
  maxImageBytes: number;
  /** Largest Markdown (UTF-8 bytes) one page may return; a larger result fails the job. */
  maxMarkdownBytes: number;
  /**
   * Optional: the longest page-image edge, in pixels, the reader's model reads at (256..4000). vision-extract renders PDF
   * pages for the reader at this size and refuses a PNG whose header reports a longer edge. Without it pages render at the
   * renderer's default size.
   */
  maxLongEdgePx?: number;
  /**
   * Optional: the ISO 3166-1 alpha-2 country where the reader's VMs process pages (`US`, `FR`). vision-extract sends pages
   * to the reader only when the organization's provider-region policy admits that country (`CN`, `HK` and `MO` need
   * allowChinaProviders); a reader without it is never used for vision transcription (fail closed).
   */
  hostCountry?: string;
  /**
   * Optional: the ISO 3166-1 alpha-2 country of the company that operates those VMs, by controlling ownership and
   * jurisdiction as packages/shared/src/provider-regions.ts classifies providers (`CN` for a Chinese-owned cloud wherever
   * it is listed). Vision page reads require it beside `hostCountry`; both must pass the organization's region policy.
   */
  operatorCountry?: string;
  /**
   * Optional: the operator-registered private model route (`llm://private/<alias>/<model>`) this reader serves, with the
   * capability it is registered for. Projects whose privacy mode is `local-only` or `strict-privacy` have pages read by
   * the reader only when this resolves in the operator registry exactly as `privacy.ts` resolves `llm://private` routes
   * (`pageReaderAllowedForPrivacy`); a reader without it, or with a route the registry does not hold, is skipped for them.
   */
  privateRoute?: { modelUri: string; capability: "vision" | "text"; baseUrl?: string };
  /** Throw when the deployment is not ready (unpinned image, missing endpoint). The worker then refuses to start. */
  assertConfigured(): void;
  /**
   * Optional upper estimate of one job's provider cost in cents, for `pages` pages. The host reserves it against the
   * organization's daily reader budget before sending the job (DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS), so
   * concurrent jobs cannot pass the cap together; the job's recorded cost replaces it. Without it the host reserves 0.
   * `requireReady` marks a job that never starts a VM, so its estimate need not cover one starting. `pages` 0 asks for
   * the start alone.
   */
  estimateJobCostCents?(pages: number, options?: { requireReady?: boolean }): number;
  /**
   * Optional: the reader's composite on the page-OCR tier benchmark (0-1, tolerant-markdown@v1 `content`) from a recorded
   * run (`evalRef`). A tier word in DOCSLURP_OCR_PAGE_READER ranks the reader by it (@docslurp/shared selectOcrRoute);
   * without it the reader is unmeasured and never chosen by a tier.
   */
  evalScore?: number;
  evalRef?: string;
  /**
   * Optional non-blocking warm-up. Without it the host sends jobs as soon as pages are ready to read, and a job waits for
   * whatever start-up the provider needs.
   */
  warm?: PageImageReaderWarm;
  /**
   * Optional non-launching readiness probe: whether a reader this worker knows is serving could take a ready-only job
   * (`requireReady`) for the scope now. It never starts, waits for or reserves a VM and must return quickly. Ready-only
   * routes (DOCSLURP_MATH_PAGE_READER=warm) hold pages back from hosted fan-out only while it says true; a provider with
   * `warm` reports readiness through `warm.status` instead. Without either, readiness is unknown: ready-only jobs are still
   * sent (and refused by a cold reader) but no pages are held back for them.
   */
  isReady?(scope: { orgId: string; runId: string }): boolean;
  /**
   * Read the job's pages. Resolves with one result per page it answers (at most one per key) and the provider cost of
   * every VM or request it ran. A rejection that spent compute carries that cost as `pageReaderUsage` (PAGE_READER_USAGE_PROPERTY,
   * read with pageReaderUsageOf); set `ocrRefused: true` when the reader refused the job's input rather than failing to run.
   * A rejection may carry a job-level `reason` from PAGE_IMAGE_READ_FAILURES: `capacity` (the reader is at its caps) makes
   * the host send the document's remaining pages in this run to its fallback instead. Set `pageReaderNoCompute: true`
   * (PAGE_READER_NO_COMPUTE_PROPERTY) only when the job gave way before any compute ran for it; the host then releases the
   * job's reservation on the organization's daily reader budget. Set `pageReaderCostComplete: true`
   * (PAGE_READER_COST_COMPLETE_PROPERTY) when the carried usage is all the job is charged; the host then settles at it.
   * Either way the host keeps the recogniser's text for the job's pages: a page reader never fails a page or document.
   */
  read(job: PageImageReadJob, signal?: AbortSignal): Promise<{ results: PageImageReadResult[]; usage: UsageEvent[] }>;
}

/** The property a page reader's rejection carries its incurred usage on (PageImageReaderProvider.read). */
export const PAGE_READER_USAGE_PROPERTY = "pageReaderUsage";

/**
 * The property a page reader's rejection sets to `true` when the job gave way before any compute was attributable to it,
 * across every attempt inside that `read()` call: no VM or server was created (or a create started), no standby was
 * claimed, no running or booting VM was joined or bound, no hosted request was sent (even one answered 429 or 503), and no
 * page was sent. Use it only with job-level `reason: "capacity"` and no usage, and never after the job's signal fired.
 * The host then releases the job's reservation against the organization's daily reader budget instead of settling it,
 * within a per-organization daily backstop. Set it only when that is certain. A rejection without it, or one that also
 * carries usage, is charged at no less than its reservation (fail closed).
 */
export const PAGE_READER_NO_COMPUTE_PROPERTY = "pageReaderNoCompute";

/**
 * Whether a page reader rejection asserts that no compute ran for the job: the flag is exactly `true`, the error is not a
 * refusal of the job's input, and it carries no usage. Anything less is treated as compute that may have run.
 */
export function pageReaderGaveWayBeforeCompute(error: unknown): boolean {
  if (!error || (typeof error !== "object" && typeof error !== "function")) return false;
  const record = error as Record<string, unknown>;
  if (record[PAGE_READER_NO_COMPUTE_PROPERTY] !== true || record.ocrRefused === true) return false;
  if (record[PAGE_READER_USAGE_PROPERTY] !== undefined && !(Array.isArray(record[PAGE_READER_USAGE_PROPERTY]) && (record[PAGE_READER_USAGE_PROPERTY] as unknown[]).length === 0)) return false;
  return record.usage === undefined;
}

/**
 * The property a page reader's rejection sets to `true` when the usage it carries is everything the job is charged, across
 * every attempt inside that `read()` call and including none: no VM start or request whose cost is still unknown. The host
 * then settles the job's reservation at that usage. Without it a failed job keeps at least its reservation.
 */
export const PAGE_READER_COST_COMPLETE_PROPERTY = "pageReaderCostComplete";

/** Whether a page reader rejection asserts its usage is complete: exactly `true`, with a well-formed usage list. */
export function pageReaderCostComplete(error: unknown): boolean {
  if (!error || (typeof error !== "object" && typeof error !== "function")) return false;
  const record = error as Record<string, unknown>;
  const usage = record[PAGE_READER_USAGE_PROPERTY];
  return record[PAGE_READER_COST_COMPLETE_PROPERTY] === true && Array.isArray(usage) && pageReaderUsageOf(error).length === usage.length
    && usage.every((event: UsageEvent) => typeof event.costCents === "number" && Number.isFinite(event.costCents) && event.costCents >= 0);
}

/** The job-level failure reason a page reader rejection carries (`reason`, one of PAGE_IMAGE_READ_FAILURES), or null. */
export function pageReaderJobFailureOf(error: unknown): PageImageReadFailure | null {
  if (!error || (typeof error !== "object" && typeof error !== "function")) return null;
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === "string" && (PAGE_IMAGE_READ_FAILURES as readonly string[]).includes(reason) ? (reason as PageImageReadFailure) : null;
}

/** The usage a page reader rejection carries (shape-checked; never throws). A single SandboxRunError `usage` counts too. */
export function pageReaderUsageOf(error: unknown): UsageEvent[] {
  if (!error || (typeof error !== "object" && typeof error !== "function")) return [];
  const isEvent = (event: unknown): event is UsageEvent => !!event && typeof event === "object" && typeof (event as { metric?: unknown }).metric === "string";
  const raw = (error as Record<string, unknown>)[PAGE_READER_USAGE_PROPERTY];
  if (!Array.isArray(raw)) { const single = (error as { usage?: unknown }).usage; return isEvent(single) ? [single] : []; }
  return raw.filter(isEvent);
}

export interface ExtractorPlugin {
  apiVersion: typeof EXTRACTOR_PLUGIN_API_VERSION;
  name: string;
  /** Count-only observations from already validated results; never source bytes. */
  costEvidence?: (facts: unknown, text: ReadonlyMap<number, string>, tools: { nominate: typeof candidatesFromPageFacts; rules: typeof FACTS_CANDIDATE_RULES; classify: typeof classifyAdaptivePage }) => ReadonlyMap<number, unknown>;
  sandboxedPdf?: SandboxedPdfExtractorProvider;
  imageOrientation?: ImageOrientationProvider;
  imageDownscale?: ImageDownscaleProvider;
  sandboxedOcr?: SandboxedOcrProvider;
  pageImageReader?: PageImageReaderProvider;
  /** Optional reader for the existing plain vision transcription route. */
  visionPageImageReader?: PageImageReaderProvider;
  /**
   * Optional reader for the Auto scan route (`DOCSLURP_AUTO_SCAN_PAGE_READER`, ocr/auto-pdf-scan.ts). Absent, that route
   * uses `pageImageReader`. The route's own switch, organization scope, budget, privacy and region checks apply unchanged.
   */
  autoScanPageImageReader?: PageImageReaderProvider;
  /**
   * Optional reader for pages read because their math encodings say only a read recovers the formulas (the
   * `encoding-read` math pages of evidence routing; DOCSLURP_MATH_PAGE_READER, stages/math-page-reader.ts). Absent, or
   * with that switch off, those pages keep the run's hosted vision route. Never a fallback for other pages.
   */
  mathPageImageReader?: PageImageReaderProvider;
  /**
   * The capability pool members this plugin's services serve (@docslurp/shared capability-pools.ts): one per service that
   * reads customer pages, its `backend` the service's provider `id`, with where it processes pages (US, EU or an unpinned `global` region,
   * evidence), whether the pool fails over to it automatically, and its measured quality and pages per $1. A service
   * without a member refuses worker start (its region would be unknown). Several plugins may each register a sandboxed PDF
   * provider when every one is a `text` member: the text pool then runs them in pool order with automatic failover.
   */
  poolMembers?: CapabilityPoolServiceRegistration[];
}

/** Host values a plugin uses at runtime. Plugins import only types from the worker. */
export function providerCostEvidence(facts: unknown, text: ReadonlyMap<number, string>, pageCount: number): Map<number, unknown> {
  const out = new Map<number, unknown>();
  if (!facts || !Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 100_000) return out;
  for (const plugin of plugins) {
    if (!plugin.costEvidence) continue;
    try {
      for (const [page, value] of plugin.costEvidence(facts, text, { nominate: candidatesFromPageFacts, rules: FACTS_CANDIDATE_RULES, classify: classifyAdaptivePage })) {
        if (Number.isSafeInteger(page) && page >= 1 && page <= pageCount) out.set(page, parsePageCostEvidence(value));
      }
    } catch { /* A refused observation stays unknown; extraction is independent. */ }
  }
  return out;
}

export interface ExtractorPluginHost {
  apiVersion: typeof EXTRACTOR_PLUGIN_API_VERSION;
  SandboxRunError: typeof SandboxRunError;
  modalWorkspace?: typeof modalWorkspace;
  loadModalSdk(): Promise<ModalSdk>;
  supportsVisionPageImageReader: true;
  /** The worker reads `autoScanPageImageReader` registrations (older workers ignore them). */
  supportsAutoScanPageImageReader: true;
  /** The worker reads `mathPageImageReader` registrations (older workers ignore them). */
  supportsMathPageImageReader: true;
  resolveModalImage(ref: string): string;
  planPageShards: typeof planPageShards;
  currentPerfContext: typeof currentPerfContext;
  /**
   * What the worker's database says owns each document id (organization and run). Providers use it to refuse a batch
   * that names a document outside the job's scope, independently of core's own check. Rejects when the worker has no
   * database bound (setExtractorDocumentOwners): a provider must then refuse the batch, never skip the check.
   */
  documentOwners(documentIds: readonly string[]): Promise<ReadonlyMap<string, { orgId: string | null; runId: string }>>;
  /** Bounded, content-free operational observations; unavailable storage refuses automatic host selection. */
  computeObservations(profileIds: readonly string[]): Promise<import("@docslurp/shared").ComputeObservations>;
  computeAllocationAdmission: import("@docslurp/shared").ComputeAllocationAdmission;
  /**
   * Fleet-wide job admission with per-organization fairness (migration 0186): a provider whose hosts or reader VMs are
   * shared by several workers takes a ticket here before using a slot, so its caps hold across the fleet, not per process.
   * Unbound storage rejects (fail closed).
   */
  computeJobAdmission: import("@docslurp/shared").ComputeJobAdmission;
  authorizeComputeCohort(scope: import("@docslurp/shared").ComputeExecutionScope): Promise<import("@docslurp/shared").ComputeCohortGrant | null>;
  /**
   * Platform compute spend, in cents, recorded across every organization in the last `sinceSeconds` (1 s to 24 h) for
   * one provider and model of `sandbox_compute` usage, read through the usage_attribution view: what a provider's own
   * spend cap compares against. Recorded usage only (a job still running is not in it yet). Rejects when unbound or on a
   * failed read: a provider must treat that as over its cap, never as zero.
   */
  computeSpendCents(query: ComputeSpendQuery): Promise<number>;
  /** The figure outcomes this core accepts: a provider reports `partial` (exit 5, folder kept) only when it is listed. */
  figureOutcomes: readonly ("extracted" | "partial" | "failed")[];
}

export interface ComputeSpendQuery { provider: string; model: string; sinceSeconds: number }
let computeSpendLookup: ExtractorPluginHost["computeSpendCents"] | undefined;
/** Bind the usage_attribution read behind ExtractorPluginHost.computeSpendCents (worker startup; tests). */
export function setExtractorComputeSpend(lookup: ExtractorPluginHost["computeSpendCents"] | undefined): void {
  computeSpendLookup = lookup;
}

type DocumentOwnersLookup = ExtractorPluginHost["documentOwners"];
let documentOwnersLookup: DocumentOwnersLookup | undefined;
let computeObservationsLookup: ExtractorPluginHost["computeObservations"] | undefined;
let allocationAdmission: ExtractorPluginHost["computeAllocationAdmission"] | undefined;
export function setExtractorComputeAllocationAdmission(admission: ExtractorPluginHost["computeAllocationAdmission"] | undefined): void { allocationAdmission = admission; }
let jobAdmission: ExtractorPluginHost["computeJobAdmission"] | undefined;
export function setExtractorComputeJobAdmission(admission: ExtractorPluginHost["computeJobAdmission"] | undefined): void { jobAdmission = admission; }
function requireJobAdmission(): ExtractorPluginHost["computeJobAdmission"] {
  if (!jobAdmission) throw new SandboxRunError("Compute job admission is not bound in this worker");
  return jobAdmission;
}
function requireAllocationAdmission(): ExtractorPluginHost["computeAllocationAdmission"] {
  if (!allocationAdmission) throw new SandboxRunError("Compute allocation admission is not bound in this worker");
  return allocationAdmission;
}
let computeCohortAuthorizer: ExtractorPluginHost["authorizeComputeCohort"] | undefined;

export function setExtractorComputeCohortAuthorizer(lookup: ExtractorPluginHost["authorizeComputeCohort"] | undefined): void {
  computeCohortAuthorizer = lookup;
}

export async function authorizeComputeCohort(scope: import("@docslurp/shared").ComputeExecutionScope): Promise<import("@docslurp/shared").ComputeCohortGrant | null> {
  if (!computeCohortAuthorizer) throw new SandboxRunError("Compute cohort authorizer is not bound in this worker");
  return await computeCohortAuthorizer(scope);
}

export function setExtractorComputeObservations(lookup: ExtractorPluginHost["computeObservations"] | undefined): void {
  computeObservationsLookup = lookup;
}

/** Bind the database lookup behind ExtractorPluginHost.documentOwners (worker startup; tests). */
export function setExtractorDocumentOwners(lookup: DocumentOwnersLookup | undefined): void {
  documentOwnersLookup = lookup;
}

export interface ExtractorPluginModule {
  register(host: ExtractorPluginHost): ExtractorPlugin | Promise<ExtractorPlugin>;
}

export function createExtractorPluginHost(): ExtractorPluginHost {
  return {
    apiVersion: EXTRACTOR_PLUGIN_API_VERSION,
    SandboxRunError,
    modalWorkspace,
    loadModalSdk: () => import("modal"),
    supportsVisionPageImageReader: true,
    supportsAutoScanPageImageReader: true,
    supportsMathPageImageReader: true,
    resolveModalImage: (ref) => resolveModalImage(ref, undefined),
    planPageShards,
    currentPerfContext,
    documentOwners: async (documentIds) => {
      if (!documentOwnersLookup) throw new SandboxRunError("Document ownership lookup is not bound in this worker");
      return await documentOwnersLookup(documentIds);
    },
    computeObservations: async (profileIds) => {
      if (!computeObservationsLookup) throw new SandboxRunError("Compute observations lookup is not bound in this worker");
      return await computeObservationsLookup(profileIds);
    },
    computeAllocationAdmission: {
      reserve: async (...args) => requireAllocationAdmission().reserve(...args),
      allocated: async (...args) => requireAllocationAdmission().allocated(...args),
      release: async (...args) => requireAllocationAdmission().release(...args),
      unreleased: async (...args) => requireAllocationAdmission().unreleased(...args),
    },
    computeJobAdmission: {
      register: async (...args) => requireJobAdmission().register(...args),
      admit: async (...args) => requireJobAdmission().admit(...args),
      queueHint: async (...args) => {
        const gate = requireJobAdmission();
        if (gate.queueHint) return gate.queueHint(...args);
        return await gate.nearFront?.(...args) ? "front" : "deep";
      },
      nearFront: async (...args) => requireJobAdmission().nearFront?.(...args) ?? false,
      renew: async (...args) => requireJobAdmission().renew(...args),
      release: async (...args) => requireJobAdmission().release(...args),
      demand: async (...args) => requireJobAdmission().demand(...args),
    },
    authorizeComputeCohort,
    computeSpendCents: async (query) => {
      if (!computeSpendLookup) throw new SandboxRunError("Compute spend lookup is not bound in this worker");
      return await computeSpendLookup(query);
    },
    figureOutcomes: SANDBOXED_PDF_FIGURE_OUTCOMES,
  };
}

const plugins: ExtractorPlugin[] = [];
let loadedFrom: string | undefined;

const PROVIDER_ID = /^[a-z][a-z0-9-]{1,63}$/;
/** A model id safe to log and store: no spaces or control characters. */
const PAGE_READER_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** Register a plugin. Exactly one provider per capability; a second one is a configuration error. */
export function registerExtractorPlugin(plugin: ExtractorPlugin): void {
  if (!plugin || plugin.apiVersion !== EXTRACTOR_PLUGIN_API_VERSION) {
    throw new Error(`Extractor plugin API version mismatch: host ${EXTRACTOR_PLUGIN_API_VERSION}`);
  }
  if (!PROVIDER_ID.test(plugin.name ?? "")) throw new Error("Extractor plugin needs a lowercase name");
  const members = validatePoolMembers(plugin);
  const pdf = plugin.sandboxedPdf;
  if (pdf) {
    // A second PDF provider only as a text pool member, beside a first that is one too (the pool orders and fails over).
    const isTextMember = (id: string, list: readonly ServicePoolMember[]) => list.some((member) => member.capability === "text" && member.backend === id);
    const existing = sandboxedPdfProviders();
    if (existing.length && !(isTextMember(pdf.id, members) && existing.every((other) => isTextMember(other.id, poolMembers)))) {
      throw new Error("Only one sandboxed PDF extractor provider may be registered, unless each is a text capability pool member");
    }
    if (existing.some((other) => other.id === pdf.id)) throw new Error(`Sandboxed PDF provider ${pdf.id} is registered twice`);
    if (!PROVIDER_ID.test(pdf.id ?? "")) throw new Error("Sandboxed PDF provider needs a lowercase id");
    if (!Number.isSafeInteger(pdf.maxSourceBytes) || pdf.maxSourceBytes < 1) throw new Error("Sandboxed PDF provider needs maxSourceBytes");
    for (const name of ["assertConfigured", "run", "timeoutMs"] as const) {
      if (typeof pdf[name] !== "function") throw new Error(`Sandboxed PDF provider lacks ${name}()`);
    }
    if (pdf.embeddedImages && (typeof pdf.embeddedImages.read !== "function" || !PROVIDER_ID.test(pdf.embeddedImages.producerId ?? ""))) {
      throw new Error("Sandboxed PDF provider embeddedImages needs read() and a producerId");
    }
    if (pdf.figures && !PROVIDER_ID.test(pdf.figures.producerId ?? "")) throw new Error("Sandboxed PDF provider figures needs a producerId");
    if (pdf.batch !== undefined && !validBatchProvider(pdf.batch)) throw new Error("Sandboxed PDF provider batch needs run() and positive limits");
  }
  const orientation = plugin.imageOrientation;
  if (orientation) {
    if (imageOrientationProvider()) throw new Error("Only one image orientation provider may be registered");
    if (!PROVIDER_ID.test(orientation.id ?? "")) throw new Error("Image orientation provider needs a lowercase id");
    if (typeof orientation.orient !== "function" || !(orientation.maxCostCents >= 0)) throw new Error("Image orientation provider needs orient() and maxCostCents");
  }
  const downscale = plugin.imageDownscale;
  if (downscale) {
    if (imageDownscaleProvider()) throw new Error("Only one image downscale provider may be registered");
    if (!PROVIDER_ID.test(downscale.id ?? "")) throw new Error("Image downscale provider needs a lowercase id");
    if (typeof downscale.downscale !== "function" || !(downscale.maxCostCents >= 0)) throw new Error("Image downscale provider needs downscale() and maxCostCents");
    if (!Number.isSafeInteger(downscale.maxSourceBytes) || downscale.maxSourceBytes < 1) throw new Error("Image downscale provider needs maxSourceBytes");
  }
  const ocr = plugin.sandboxedOcr;
  if (ocr) {
    if (sandboxedOcrProvider()) throw new Error("Only one sandboxed OCR provider may be registered");
    if (!PROVIDER_ID.test(ocr.id ?? "")) throw new Error("Sandboxed OCR provider needs a lowercase id");
    if (!Number.isSafeInteger(ocr.maxSourceBytes) || ocr.maxSourceBytes < 1) throw new Error("Sandboxed OCR provider needs maxSourceBytes");
    for (const name of ["assertConfigured", "run", "timeoutMs"] as const) {
      if (typeof ocr[name] !== "function") throw new Error(`Sandboxed OCR provider lacks ${name}()`);
    }
  }
  if (plugin.pageImageReader && pageImageReaderProvider()) throw new Error("Only one page image reader provider may be registered");
  if (plugin.visionPageImageReader && visionPageImageReaderProvider()) throw new Error("Only one vision page image reader provider may be registered");
  if (plugin.autoScanPageImageReader && registeredAutoScanPageImageReader()) throw new Error("Only one Auto scan page image reader provider may be registered");
  if (plugin.mathPageImageReader && mathPageImageReaderProvider()) throw new Error("Only one math page image reader provider may be registered");
  // One id names one reader: the same object may serve several routes (and plugins), but two distinct readers sharing an
  // id would share id-keyed state (warm start-up reservations, pool members, telemetry), so registration fails closed.
  const readersById = new Map<string, PageImageReaderProvider>();
  for (const registered of plugins) {
    for (const reader of pageReaderSlots(registered)) if (reader && typeof reader.id === "string") readersById.set(reader.id, reader);
  }
  for (const reader of pageReaderSlots(plugin)) {
    if (!reader) continue;
    const existing = typeof reader.id === "string" ? readersById.get(reader.id) : undefined;
    if (existing && existing !== reader) throw new Error(`Page image reader provider id ${JSON.stringify(reader.id)} is already registered by a different reader`);
    if (typeof reader.id === "string") readersById.set(reader.id, reader);
  }
  for (const reader of pageReaderSlots(plugin)) {
    if (!reader) continue;
    if (!PROVIDER_ID.test(reader.id ?? "")) throw new Error("Page image reader provider needs a lowercase id");
    if (typeof reader.model !== "string" || !PAGE_READER_MODEL_ID.test(reader.model)) throw new Error("Page image reader provider needs a model id");
    for (const name of ["maxPagesPerJob", "maxImageBytes", "maxMarkdownBytes"] as const) {
      if (!Number.isSafeInteger(reader[name]) || reader[name] < 1) throw new Error(`Page image reader provider needs a positive ${name}`);
    }
    for (const name of ["assertConfigured", "read"] as const) {
      if (typeof reader[name] !== "function") throw new Error(`Page image reader provider lacks ${name}()`);
    }
    if (reader.maxLongEdgePx !== undefined && !(Number.isSafeInteger(reader.maxLongEdgePx) && reader.maxLongEdgePx >= 256 && reader.maxLongEdgePx <= 4000)) {
      throw new Error("Page image reader provider's maxLongEdgePx must be an integer from 256 to 4000");
    }
    for (const field of ["hostCountry", "operatorCountry"] as const) {
      const value = reader[field];
      if (value !== undefined && !(typeof value === "string" && /^[A-Z]{2}$/.test(value))) {
        throw new Error(`Page image reader provider's ${field} must be an ISO 3166-1 alpha-2 code such as US`);
      }
    }
    if (reader.isReady !== undefined && typeof reader.isReady !== "function") throw new Error("Page image reader provider's isReady must be a function");
    if (reader.estimateJobCostCents !== undefined && typeof reader.estimateJobCostCents !== "function") throw new Error("Page image reader provider's estimateJobCostCents must be a function");
    if (reader.evalScore !== undefined && !(typeof reader.evalScore === "number" && reader.evalScore >= 0 && reader.evalScore <= 1)) throw new Error("Page image reader provider's evalScore must be from 0 to 1");
    if ((reader.evalScore === undefined) !== (reader.evalRef === undefined) || (reader.evalRef !== undefined && (typeof reader.evalRef !== "string" || !reader.evalRef.trim()))) {
      throw new Error("Page image reader provider needs evalScore and evalRef together");
    }
    if (reader.warm !== undefined) {
      const warm = reader.warm;
      if (!warm || typeof warm.start !== "function" || typeof warm.status !== "function") throw new Error("Page image reader provider's warm needs start() and status()");
      if (warm.observeDrain !== undefined && typeof warm.observeDrain !== "function") throw new Error("Page image reader warm.observeDrain must be a function");
      if (warm.shouldStart !== undefined && typeof warm.shouldStart !== "function") throw new Error("Page image reader warm.shouldStart must be a function");
      if (warm.minPages !== undefined && !(Number.isSafeInteger(warm.minPages) && warm.minPages >= 1)) throw new Error("Page image reader provider's warm.minPages must be a positive integer");
    }
  }
  plugins.push(plugin);
  poolMembers.push(...members);
  composite = null;
  if (pdf?.shardProfile) registerShardProfile(pdf.shardProfile.key, pdf.shardProfile.prior);
}

/** A plugin's page image reader slots, in route order (absent slots included). */
function pageReaderSlots(plugin: ExtractorPlugin): Array<PageImageReaderProvider | undefined> {
  return [plugin.pageImageReader, plugin.visionPageImageReader, plugin.autoScanPageImageReader, plugin.mathPageImageReader];
}

/** Pool members registered by plugins, in registration order. */
const poolMembers: ServicePoolMember[] = [];

/** Each registration must name one of this plugin's own services. */
function validatePoolMembers(plugin: ExtractorPlugin): ServicePoolMember[] {
  if (plugin.poolMembers === undefined) return [];
  if (!Array.isArray(plugin.poolMembers)) throw new Error("Extractor plugin poolMembers must be an array");
  const own: Record<string, string | undefined> = {
    text: plugin.sandboxedPdf?.id,
  };
  const ocrBackends = [plugin.sandboxedOcr?.id, plugin.pageImageReader?.id, plugin.visionPageImageReader?.id, plugin.autoScanPageImageReader?.id, plugin.mathPageImageReader?.id].filter((id): id is string => !!id);
  return plugin.poolMembers.map((registration) => {
    const member = registerServicePoolMember(registration);
    const ok = member.capability === "ocr" ? ocrBackends.includes(member.backend) : own[member.capability] === member.backend;
    if (!ok) throw new Error(`Extractor plugin pool member ${member.id} names backend ${member.backend}, which this plugin does not provide for ${member.capability}`);
    if (poolMembers.some((other) => other.id === member.id)) throw new Error(`Capability pool member ${member.id} is registered twice`);
    if (poolMembers.some((other) => other.capability === member.capability && other.backend === member.backend)) {
      throw new Error(`Capability pool backend ${member.backend} is already registered for ${member.capability}`);
    }
    return member;
  });
}

/** Service pool members registered by plugins (worker lib/capability-pools.ts resolves them into the pools). */
export function poolServiceMembers(): readonly ServicePoolMember[] {
  return [...poolMembers];
}

/** Every registered sandboxed PDF provider, in registration order. */
export function sandboxedPdfProviders(): SandboxedPdfExtractorProvider[] {
  return plugins.flatMap((plugin) => (plugin.sandboxedPdf ? [plugin.sandboxedPdf] : []));
}

let composite: SandboxedPdfExtractorProvider | null = null;

/**
 * The sandboxed PDF provider: the one registered, or, when several are (each a text pool member), one provider that
 * runs them in the text pool's order with automatic failover (extractors/text-pool.ts).
 */
export function sandboxedPdfProvider(): SandboxedPdfExtractorProvider | null {
  const providers = sandboxedPdfProviders();
  if (providers.length <= 1) return providers[0] ?? null;
  // The composite reads the pool order at call time; it is built once and orders its members only after worker startup
  // resolved the pools (before that, startup checks see the first provider's features).
  return composite ??= createTextPoolProvider(providers, () => (capabilityPoolsInitialized() ? activeCapabilityPools().text : null));
}

/** The provider, or a refusal: the VM route never falls back to host parsing. */
export function requireSandboxedPdfProvider(): SandboxedPdfExtractorProvider {
  const provider = sandboxedPdfProvider();
  if (!provider) throw new Error(`The ${VM_PDF_EXTRACTOR_ID} extractor needs a sandboxed PDF provider plugin (DOCSLURP_EXTRACTOR_PLUGINS); refusing local fallback`);
  return provider;
}

const reportedOcrPages = new WeakMap<SandboxedPdfJob, number[]>();
const reportedLayoutFacts = new WeakMap<SandboxedPdfJob, Map<number, PageLayoutFacts>>();
const reportedWalkerUnknown = new WeakMap<SandboxedPdfJob, LayoutWalkerUnknown>();
/** The host's page count for the job's accepted result (bounds the pages settleJobLayout fills). */
const reportedPageCount = new WeakMap<SandboxedPdfJob, number>();
/** settleJobLayout's answer per job, computed once per accepted result. */
const settledLayouts = new WeakMap<SandboxedPdfJob, SettledLayout | null>();
interface SettledLayout { layout: Map<number, PageLayoutFacts>; fromFacts: number; unknown: number; filled: number; walker: number }
const reportedFigures = new WeakMap<SandboxedPdfJob, SandboxedPdfFigureOutcome>();

/**
 * What a figure request came back as. `extracted`: every image the run linked was written (Doppler exit 0). `partial`:
 * Doppler wrote the Markdown and some images, kept the folder and says per image why the rest are missing (exit 5 with
 * manifest version 2). `failed`: no folder to trust (exit 6, or version 1's exit 5). `reason` is telemetry only (bounded,
 * control characters removed); `exitCode` and `build` (the Doppler version or commit) are recorded when the provider says.
 */
export type SandboxedPdfFigureOutcome = ({ status: "extracted" } | { status: "partial" } | { status: "failed"; reason: string }) & {
  confined?: boolean;
  exitCode?: number;
  build?: string;
  /** Page ranges the provider did not extract images for, and why (DopplerFigureGap). */
  gaps?: DopplerFigureGap[];
};
const MAX_FIGURE_REASON_CHARS = 500;

/** The figure outcomes this core accepts (ExtractorPluginHost.figureOutcomes): a plugin may report `partial` only when listed. */
export const SANDBOXED_PDF_FIGURE_OUTCOMES = ["extracted", "partial", "failed"] as const;

/**
 * Parse a provider's `gaps`: at most DOPPLER_FIGURE_GAPS_MAX ranges of whole pages within the document, first <= last,
 * sorted and not overlapping; a reason outside the closed set becomes `other`. Anything else is null (the outcome is refused).
 */
export function parseDopplerFigureGaps(raw: unknown, pageCount: number): DopplerFigureGap[] | null {
  if (!Array.isArray(raw) || raw.length > DOPPLER_FIGURE_GAPS_MAX) return null;
  const maxPage = Number.isSafeInteger(pageCount) && pageCount > 0 ? pageCount : 1_000_000_000;
  const gaps: DopplerFigureGap[] = [];
  let previous = 0;
  for (const item of raw) {
    const gap = item as { first?: unknown; last?: unknown; reason?: unknown } | null;
    if (!gap || typeof gap !== "object") return null;
    const { first, last } = gap;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
    if ((first as number) < 1 || (first as number) > (last as number) || (last as number) > maxPage || (first as number) <= previous) return null;
    previous = last as number;
    const reason = typeof gap.reason === "string" && (DOPPLER_FIGURE_GAP_REASONS as readonly string[]).includes(gap.reason)
      ? gap.reason as DopplerFigureGap["reason"] : "other";
    gaps.push({ first: first as number, last: last as number, reason });
  }
  return gaps;
}

/** Parse a provider's figure outcome (untrusted). Anything that is not a recognised answer is a failure. */
export function parseSandboxedPdfFigureOutcome(raw: unknown, maxReasonChars = MAX_FIGURE_REASON_CHARS, pageCount = 0): SandboxedPdfFigureOutcome {
  const value = raw as { status?: unknown; reason?: unknown; confined?: unknown; exitCode?: unknown; build?: unknown; gaps?: unknown } | undefined;
  let gaps: DopplerFigureGap[] | null = null;
  if (value?.gaps !== undefined) {
    gaps = parseDopplerFigureGaps(value.gaps, pageCount);
    // Malformed gaps (too many, outside the document, out of order, overlapping): nothing of the answer is trusted.
    if (!gaps) return { status: "failed", reason: "provider-reported-invalid-gaps" };
  }
  const extra = {
    ...(gaps && gaps.length > 0 ? { gaps } : {}),
    ...(typeof value?.confined === "boolean" ? { confined: value.confined } : {}),
    ...(Number.isSafeInteger(value?.exitCode) && (value!.exitCode as number) >= 0 && (value!.exitCode as number) <= 255 ? { exitCode: value!.exitCode as number } : {}),
    ...(typeof value?.build === "string" && DOPPLER_BUILD.test(value.build) ? { build: value.build } : {}),
  };
  if (value?.status === "extracted") return { status: "extracted", ...extra };
  if (value?.status === "partial") return { status: "partial", ...extra };
  if (value?.status === "failed") {
    // eslint-disable-next-line no-control-regex
    const reason = typeof value.reason === "string" ? value.reason.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, maxReasonChars) : "";
    return { status: "failed", reason: reason || "unspecified", ...extra };
  }
  // A provider that was asked and did not answer extracted nothing the host may trust.
  return { status: "failed", reason: "provider-reported-no-figure-outcome" };
}

/**
 * Jobs whose figure answer is the first pass's placeholder (pipeline/first-pass.ts serveFirstPassResult): the first pass
 * stores that document's figures and ledger itself. A host-only mark on the job object, never anything the provider sends.
 */
const firstPassServedJobs = new WeakSet<SandboxedPdfJob>();
export function markFirstPassServedFigures(job: SandboxedPdfJob): void {
  firstPassServedJobs.add(job);
}
export function firstPassServedFigures(job: SandboxedPdfJob | undefined): boolean {
  return !!job && firstPassServedJobs.has(job);
}

function figureOutcome(job: SandboxedPdfJob, raw: unknown, pages: number): SandboxedPdfFigureOutcome | undefined {
  if (!job.figures) {
    if (raw !== undefined) throw new SandboxRunError("Sandboxed PDF provider returned unrequested figures");
    return undefined;
  }
  return parseSandboxedPdfFigureOutcome(raw, MAX_FIGURE_REASON_CHARS, pages);
}

/**
 * Validate a provider run's `ocrPages` against the page count and keep them for the job. A malformed list refuses the
 * run: provider output is untrusted, and billing evidence must not be guessed from it.
 */
export function acceptSandboxedPdfResult(job: SandboxedPdfJob, result: SandboxedPdfResult, pages: number, options: { glyphs?: boolean } = {}): SandboxedPdfResult {
  reportedOcrPages.delete(job);
  reportedLayoutFacts.delete(job);
  reportedWalkerUnknown.delete(job);
  reportedPageCount.delete(job);
  settledLayouts.delete(job);
  reportedFigures.delete(job);
  clearSandboxedPdfPageFacts(job);
  const figures = figureOutcome(job, result.figures, pages);
  if (figures) reportedFigures.set(job, figures);
  if (result.figures !== undefined) result = { ...result, figures: undefined };
  const pageFacts = result.pageFacts;
  if (pageFacts !== undefined) result = { ...result, pageFacts: undefined };
  clearSandboxedPdfFurniture(job);
  const furniture = result.furniture;
  if (furniture !== undefined) result = { ...result, furniture: undefined };
  if (Number.isSafeInteger(pages) && pages > 0) reportedPageCount.set(job, Math.min(pages, MAX_REPORTED_PAGES));
  if (result.layoutFacts !== undefined) {
    // Routing evidence, not billing evidence: a malformed payload is dropped (routing then has no layout facts), never repaired.
    const layout = parsePageLayoutFacts(result.layoutFacts, Number.isSafeInteger(pages) && pages > 0 ? pages : MAX_REPORTED_PAGES);
    // A whole file the walker could not walk (a page tree that does not check out, say): counted, so it is never silent.
    const walkerUnknown = pageLayoutWalkerUnknown(result.layoutFacts, Number.isSafeInteger(pages) && pages > 0 ? pages : MAX_REPORTED_PAGES);
    if (walkerUnknown) {
      reportedWalkerUnknown.set(job, walkerUnknown);
      console.warn(`[vm-pdf] layout walker unknown reason=${walkerUnknown.reason} pages=${walkerUnknown.pages}`);
    }
    if (layout.size > 0) reportedLayoutFacts.set(job, layout);
    else if (!walkerUnknown) console.warn("[vm-pdf] layout facts unusable; routing continues without them");
    result = { ...result, layoutFacts: undefined };
  }
  const raw: unknown = result.ocrPages;
  let ocrPages: number[] | undefined;
  if (raw !== undefined) {
    const bound = Number.isSafeInteger(pages) && pages > 0 ? pages : MAX_REPORTED_PAGES;
    if (!Array.isArray(raw) || raw.length > bound ||
        raw.some((page) => !Number.isSafeInteger(page) || page < 1 || page > bound) || new Set(raw).size !== raw.length) {
      throw new SandboxRunError(`Sandboxed PDF provider returned invalid ocrPages (expected unique pages 1..${bound})`, result.usage);
    }
    ocrPages = [...(raw as number[])].sort((a, b) => a - b);
    reportedOcrPages.set(job, ocrPages);
  }
  // Last, once nothing else can refuse the result: page facts bounded by the host's own count only (without one, dropped).
  // `glyphs`: the run read math, so its facts are not walker-parity facts (acceptSandboxedPdfPageFacts).
  acceptSandboxedPdfPageFacts(job, pageFacts, pages, process.env, { glyphs: options.glyphs === true });
  acceptSandboxedPdfFurniture(job, furniture, pages);
  return ocrPages ? { ...result, ocrPages } : result;
}

/** Pages whose ruled grids the walker itself reported (layout source per page: walker; the rest came from facts or stay unknown). */
function walkerPages(reported: ReadonlyMap<number, PageLayoutFacts> | undefined): number {
  let pages = 0;
  for (const page of reported?.values() ?? []) if (page.grids !== null) pages += 1;
  return pages;
}

/** A page neither the walker nor the page facts could describe: everything unknown, its grids too (routed as tables). */
const UNKNOWN_PAGE: PageLayoutFacts = { images: null, tables: null, words: null, grids: null, tableCoverage: null, gridsUnknown: true };

/**
 * The job's layout with its unknown grids settled from its Doppler page facts, or null when it has no page facts. Every
 * page 1..the host's page count gets an entry (council #2 F1/F2): a page the walker left out (it failed for the whole
 * file, for that chunk, or for that page; its time budget ran out) takes the page facts' grids where they know them, and
 * is otherwise marked gridsUnknown. Only grids come from the facts for such a page (outside `use` mode they steer nothing
 * else). A run that returned no layout facts and no walker reason is left without layout facts. Computed once per
 * accepted result.
 */
function settleJobLayout(job: SandboxedPdfJob): SettledLayout | null {
  if (settledLayouts.has(job)) return settledLayouts.get(job)!;
  const facts = sandboxedPdfPageFacts(job);
  const reported = reportedLayoutFacts.get(job) ?? sandboxedPdfPageFactsLayout(job);
  let settled: SettledLayout | null = null;
  // Only a job that has layout facts to settle: the walker's, the facts' own (`use`), or a walker that said why it could
  // not walk the file. A run that returned no layout at all keeps routing without one, as before (store mode).
  // Without page facts (core refused them, or a non-walker source the guest marked), a layout that says it is partial (a
  // gridsUnknown page or a walker reason) still gets every page: the missing ones unknown, routed as tables (council #2
  // re-check N1).
  if (!facts && reported && (reportedWalkerUnknown.has(job) || [...reported.values()].some((page) => page.gridsUnknown === true))) {
    const layout = new Map(reported);
    const last = reportedPageCount.get(job) ?? Math.max(0, ...layout.keys());
    let filled = 0;
    for (let page = 1; page <= last; page += 1) if (!layout.has(page)) { layout.set(page, { ...UNKNOWN_PAGE }); filled += 1; }
    const unknown = [...layout.values()].filter((page) => page.gridsUnknown === true).length;
    settled = { layout: new Map([...layout].sort(([a], [b]) => a - b)), fromFacts: 0, unknown, filled, walker: walkerPages(reported) };
  }
  if (facts && (reported || reportedWalkerUnknown.has(job))) {
    const base = new Map(reported ?? []);
    let last = reportedPageCount.get(job) ?? 0;
    if (last === 0) for (const page of [...base.keys(), ...facts.pages.keys()]) last = Math.max(last, page);
    let filled = 0;
    for (let page = 1; page <= last; page += 1) {
      if (base.has(page)) continue;
      base.set(page, { ...UNKNOWN_PAGE });
      filled += 1;
    }
    const { layout: gridsSettled, fromFacts, unknown } = settleUnknownGrids(base, facts);
    // Doppler's math and table encodings for each page (absent where unknown), only in DOCSLURP_DOPPLER_PAGE_FACTS=use:
    // `store` never steers routing. classify-route then reads them only with DOCSLURP_ENCODING_FACTS_ROUTING on, and they
    // can only add table routes and reads. Also carry scan-layer evidence (textLayer, invisibleWords, largestImageCoverage)
    // when the walker omitted them so downstream OCR-layer detection sees full-page embedded-OCR scans.
    const { layout } = dopplerPageFactsMode() === "use"
      ? withEncodingRoutes(withScanLayerFacts(gridsSettled, facts), facts, { mathRead: sandboxedPdfPageFactsMathRead(job) })
      : { layout: gridsSettled };
    settled = { layout: new Map([...layout].sort(([a], [b]) => a - b)), fromFacts, unknown, filled, walker: walkerPages(reported) };
  }
  settledLayouts.set(job, settled);
  return settled;
}

/**
 * The validated layout facts a finished job returned, or undefined when it returned none usable. With page facts in hand
 * (layout source selective, both or facts), unknown grids are settled from them and every page has an entry
 * (settleJobLayout); with DOCSLURP_DOPPLER_PAGE_FACTS=use, their layout stands in when the walker returned none.
 */
export function sandboxedPdfLayoutFacts(job: SandboxedPdfJob): Map<number, PageLayoutFacts> | undefined {
  const settled = settleJobLayout(job);
  if (settled) return settled.layout;
  return reportedLayoutFacts.get(job) ?? sandboxedPdfPageFactsLayout(job);
}

/** How many of the job's pages had unknown walker grids settled from page facts, were left unknown (routed as tables), or
 * were missing from the walker's layout and filled in. */
export function sandboxedPdfGridSettlement(job: SandboxedPdfJob): { fromFacts: number; unknown: number; filled: number; walker: number } | undefined {
  const settled = settleJobLayout(job);
  return settled ? { fromFacts: settled.fromFacts, unknown: settled.unknown, filled: settled.filled, walker: settled.walker } : undefined;
}

/** The whole-file reason the provider's layout walker reported for a finished job (a fixed slug and a page count), if any. */
export function sandboxedPdfLayoutWalkerUnknown(job: SandboxedPdfJob): LayoutWalkerUnknown | undefined {
  return reportedWalkerUnknown.get(job);
}

/** Where `sandboxedPdfLayoutFacts` came from: the provider's layout walker, or its page facts (`use` mode). */
export function sandboxedPdfLayoutFactsSource(job: SandboxedPdfJob): "vm-pdf" | "vm-pdf-facts" | undefined {
  if (reportedLayoutFacts.has(job)) return "vm-pdf";
  return sandboxedPdfLayoutFacts(job) ? "vm-pdf-facts" : undefined;
}

/**
 * Figures a failed job salvaged (the provider's `error.figures`, published into `job.figures.dir`; only when the host
 * declares `partial` in figureOutcomes): the shards that finished before the failure. Parsed as untrusted; anything but
 * `extracted` or `partial` salvages nothing.
 */
const salvagedFigures = new WeakMap<SandboxedPdfJob, SandboxedPdfFigureOutcome>();
export function noteSalvagedFigures(job: SandboxedPdfJob, error: unknown, pages: number): void {
  salvagedFigures.delete(job);
  const raw = (error as { figures?: unknown } | null)?.figures;
  if (!job.figures || raw === undefined) return;
  const outcome = parseSandboxedPdfFigureOutcome(raw, MAX_FIGURE_REASON_CHARS, pages);
  if (outcome.status !== "failed") salvagedFigures.set(job, outcome);
}
export function sandboxedPdfSalvagedFigures(job: SandboxedPdfJob): SandboxedPdfFigureOutcome | undefined {
  const outcome = salvagedFigures.get(job);
  salvagedFigures.delete(job);
  return outcome;
}

/** The figure outcome of a finished job that asked for figures, or undefined when it did not ask. */
export function sandboxedPdfFigures(job: SandboxedPdfJob): SandboxedPdfFigureOutcome | undefined {
  return reportedFigures.get(job);
}

/** The validated pages a finished job reported it OCR'd, or undefined when the provider did not say. */
const reportedPoolMembers = new WeakMap<SandboxedPdfJob, string>();

/** Record the text pool member that served `job` (the runner, after accepting its result). */
export function noteSandboxedPdfPoolMember(job: SandboxedPdfJob, memberId: string | null | undefined): void {
  if (memberId) reportedPoolMembers.set(job, memberId);
  else reportedPoolMembers.delete(job);
}

/** The text pool member id (capability-pools.ts poolMemberId) that converted `job`'s pages, for per-page records. */
export function sandboxedPdfPoolMember(job: SandboxedPdfJob): string | undefined {
  return reportedPoolMembers.get(job);
}

export function sandboxedPdfOcrPages(job: SandboxedPdfJob): number[] | undefined {
  return reportedOcrPages.get(job);
}

export function imageOrientationProvider(): ImageOrientationProvider | null {
  return plugins.find((plugin) => plugin.imageOrientation)?.imageOrientation ?? null;
}

export function imageDownscaleProvider(): ImageDownscaleProvider | null {
  return plugins.find((plugin) => plugin.imageDownscale)?.imageDownscale ?? null;
}

export function sandboxedOcrProvider(): SandboxedOcrProvider | null {
  return plugins.find((plugin) => plugin.sandboxedOcr)?.sandboxedOcr ?? null;
}

/** The provider, or a refusal: VM OCR never falls back to the worker host or to another reader. */
export function requireSandboxedOcrProvider(): SandboxedOcrProvider {
  const provider = sandboxedOcrProvider();
  if (!provider) throw new Error("DOCSLURP_OCR_MODE=vm needs a sandboxed OCR provider plugin (DOCSLURP_EXTRACTOR_PLUGINS); refusing local fallback");
  return provider;
}

export function pageImageReaderProvider(): PageImageReaderProvider | null {
  return plugins.find((plugin) => plugin.pageImageReader)?.pageImageReader ?? null;
}

export function visionPageImageReaderProvider(): PageImageReaderProvider | null {
  return plugins.find((plugin) => plugin.visionPageImageReader)?.visionPageImageReader ?? null;
}

function registeredAutoScanPageImageReader(): PageImageReaderProvider | null {
  return plugins.find((plugin) => plugin.autoScanPageImageReader)?.autoScanPageImageReader ?? null;
}

/** The Auto scan route's reader: a registered `autoScanPageImageReader`, else the page image reader (the open default). */
export function autoScanPageImageReaderProvider(): PageImageReaderProvider | null {
  return registeredAutoScanPageImageReader() ?? pageImageReaderProvider();
}

/** The math page route's reader (`mathPageImageReader`): only an explicit registration, never the general page reader. */
export function mathPageImageReaderProvider(): PageImageReaderProvider | null {
  return plugins.find((plugin) => plugin.mathPageImageReader)?.mathPageImageReader ?? null;
}

/** The generic ids of the capabilities registered plugins provide (`vm-pdf`, `image-orientation`, `image-downscale`, `vm-ocr`, `page-reader`). */
export function loadedPluginCapabilities(): string[] {
  return [
    ...(sandboxedPdfProvider() ? [VM_PDF_EXTRACTOR_ID] : []),
    ...(imageOrientationProvider() ? ["image-orientation"] : []),
    ...(imageDownscaleProvider() ? ["image-downscale"] : []),
    ...(sandboxedOcrProvider() ? ["vm-ocr"] : []),
    ...(pageImageReaderProvider() || visionPageImageReaderProvider() || registeredAutoScanPageImageReader() || mathPageImageReaderProvider() ? ["page-reader"] : []),
  ];
}

export function registeredExtractorPlugins(): readonly string[] {
  return plugins.map((plugin) => plugin.name);
}

/** The modules DOCSLURP_EXTRACTOR_PLUGINS names, as absolute file URLs. */
export function extractorPluginSpecifiers(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.DOCSLURP_EXTRACTOR_PLUGINS?.trim() ?? "";
  if (!raw) return [];
  return raw.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
    if (item.startsWith("file:")) return new URL(item).href;
    if (!path.isAbsolute(item)) throw new Error(`DOCSLURP_EXTRACTOR_PLUGINS entries must be absolute paths: ${item}`);
    return pathToFileURL(item).href;
  });
}

/**
 * Load the configured plugins once per process, then check the configuration asks for nothing missing. Throws on any
 * failure: a worker that was told to use a plugin must not start without it.
 */
export async function loadExtractorPlugins(
  env: NodeJS.ProcessEnv = process.env,
  importModule: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<readonly string[]> {
  const specifiers = extractorPluginSpecifiers(env);
  const key = specifiers.join(",");
  if (loadedFrom !== undefined) {
    if (loadedFrom !== key) throw new Error("Extractor plugins are already loaded from a different DOCSLURP_EXTRACTOR_PLUGINS");
    return registeredExtractorPlugins();
  }
  const host = createExtractorPluginHost();
  for (const specifier of specifiers) {
    let module: Partial<ExtractorPluginModule>;
    try {
      module = (await importModule(specifier)) as Partial<ExtractorPluginModule>;
    } catch (error) {
      throw new Error(`Extractor plugin failed to load: ${specifier}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof module.register !== "function") throw new Error(`Extractor plugin exports no register(host): ${specifier}`);
    registerExtractorPlugin(await module.register(host));
  }
  loadedFrom = key;
  assertExtractorPluginConfiguration(env);
  // Generic capability ids only: plugin names and details are the plugin's own to log.
  const capabilities = loadedPluginCapabilities();
  if (capabilities.length) console.log(`[extractor-plugins] loaded api=${EXTRACTOR_PLUGIN_API_VERSION} providers=${capabilities.join(",")}`);
  return registeredExtractorPlugins();
}

/**
 * Refuse to start on a misconfigured deployment. PDFs are Doppler's, in a VM or (customer-owned only) on this host:
 *  - an unknown DOCSLURP_PDF_EXTRACTOR, DOCSLURP_PDF_MODE or DOCSLURP_VM_PDF_INSTALLED;
 *  - a VM selection (or the service profile) without a sandboxed PDF provider;
 *  - a provider loaded without the VM selection (PDFs would otherwise not run in it);
 *  - DOCSLURP_PDF_MODE=local beside a VM selection or a loaded provider, or outside DOCSLURP_SERVICE_PROFILE=self-hosted, or
 *    without Doppler's pdftomarkdown installed;
 *  - DOCSLURP_DOPPLER_IMAGE_EXTRACT on without the VM route and a provider that returns figures.
 * With neither a VM nor local mode the worker starts (other formats still run) and says loudly that PDFs are refused.
 */
export function assertExtractorPluginConfiguration(env: NodeJS.ProcessEnv = process.env, deps: { dopplerInstalled?: () => boolean } = {}): void {
  const sandboxed = sandboxedPdfConfigured(env);
  const local = localPdfModeRequested(env);
  if (sandboxed && !sandboxedPdfProvider()) {
    throw new Error(`DOCSLURP_PDF_MODE=vm, DOCSLURP_PDF_EXTRACTOR=${VM_PDF_EXTRACTOR_ID}, DOCSLURP_VM_PDF_INSTALLED=1 or DOCSLURP_SERVICE_PROFILE=service needs a sandboxed PDF provider in DOCSLURP_EXTRACTOR_PLUGINS; refusing to start rather than parse PDFs on the worker host`);
  }
  // A loaded VM PDF provider means this deployment reads PDFs in VMs; the selection must be explicit.
  if (!sandboxed && sandboxedPdfProvider()) {
    throw new Error(`a sandboxed PDF provider is loaded but ${VM_PDF_EXTRACTOR_ID} is not selected; set DOCSLURP_PDF_MODE=vm (or DOCSLURP_PDF_EXTRACTOR=${VM_PDF_EXTRACTOR_ID}) rather than let PDFs fall back to the worker host; refusing to start`);
  }
  if (local) {
    if (sandboxed) throw new Error(`DOCSLURP_PDF_MODE=local parses PDFs on the worker host, and this deployment runs PDFs only in ${VM_PDF_EXTRACTOR_ID}; unset it`);
    const devMachine = normalizeEnvSetting(env.DOCSLURP_PROFILE) === "dev" && isDevelopmentEnvironment(env);
    if (serviceProfileFromEnv(env) !== "self-hosted" && !devMachine) {
      throw new Error("DOCSLURP_PDF_MODE=local parses customer PDFs on the worker host and is only for customer-owned execution: it needs DOCSLURP_PROFILE=selfhost (or DOCSLURP_SERVICE_PROFILE=self-hosted); refusing to start");
    }
    if (!(deps.dopplerInstalled ?? (() => dopplerConverterInstalled(env)))()) {
      throw new Error(`DOCSLURP_PDF_MODE=local needs Doppler's pdftomarkdown and pdfpagecount at ${dopplerBinDir(env)}, and prlimit on PATH (worker images ship them; DOCSLURP_DOPPLER_BIN_DIR points elsewhere); refusing to start`);
    }
    console.warn("[pdf] mode=local: Doppler (doppler-md) parses customer PDFs on the worker host, in the parser sandbox, not a VM (customer-owned execution)");
  }
  // Figure extraction is a VM feature: Doppler crops figures only inside the PDF VM, never on this host.
  if (dopplerImageExtractEnabled(env)) {
    if (!sandboxed || !sandboxedPdfProvider()?.figures) {
      throw new Error(`${DOPPLER_IMAGE_EXTRACT_ENV}=1 needs the ${VM_PDF_EXTRACTOR_ID} PDF route with a provider that returns Doppler figures; refusing to start`);
    }
    console.log(`[pdf] doppler figures on (${DOPPLER_IMAGE_EXTRACT_ENV}=1)`);
  }
  const mode = resolvePdfMode(env);
  if (mode === "off") console.error(`[pdf] mode=off: ${PDF_EXTRACTION_UNCONFIGURED}; PDFs will be refused`);
  else if (mode === "vm") console.log(`[pdf] mode=vm extractor=${VM_PDF_EXTRACTOR_ID}`);
}

/** Local mode's PDF tools: the converter, the structural page counter, and prlimit (the counter's external memory limit). */
function dopplerConverterInstalled(env: NodeJS.ProcessEnv): boolean {
  try {
    accessSync(dopplerConverterPath(env), fsConstants.X_OK);
    accessSync(path.join(dopplerBinDir(env), "pdfpagecount"), fsConstants.X_OK);
    if (!(env.PATH ?? "").split(path.delimiter).some((dir) => { try { accessSync(path.join(dir, "prlimit"), fsConstants.X_OK); return true; } catch { return false; } })) return false;
    return true;
  } catch {
    return false;
  }
}

/** Test hook. */
export function resetExtractorPluginsForTest(): void {
  plugins.length = 0;
  poolMembers.length = 0;
  composite = null;
  loadedFrom = undefined;
}
