import { formatLogError } from "@docslurp/shared/error-details";
import { createHash } from "node:crypto";
import { assertParseSourceDecided } from "../lib/parse-source.js";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdtemp, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Document } from "../models.js";
import { CommandExitError, type CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { cleanupTempFile } from "../tools/storage.js";
import { documentArtifactRoot } from "../lib/artifact-root.js";
import { trustedTempDownloadPattern } from "../lib/temp-file-names.js";
import { loadNativePdfEngine } from "../native-pdf/loader.js";
import { logNativePdfFallback, NativePdfError } from "../native-pdf/types.js";
import { renderClipNative, renderPagesNative } from "../native-pdf/render.js";
import type { Bbox, NativePdfEngine } from "../native-pdf/types.js";
import { longEdgeCappedDpi, longEdgeCappedEdge, plannedPdftoppmDimensions } from "../lib/raster-bounds.js";
import { readAreaEquivalentsPt, renderedAreaEquivalents } from "@docslurp/shared";
import { ocrMaxLongEdge } from "../lib/ocr-long-edge.js";
import type { PageEquivalentRow } from "../db/page-equivalents.js";
import { recordRenderedPageAreas } from "./page-area-sink.js";
import { pushPerfMetric } from "../lib/perf-context.js";
import { isCommandTeardownError } from "../sandbox/teardown.js";
import { SourceIntegrityError, verifyStagedSource } from "../sandbox/source-integrity.js";
import { registerReadOnlySource, unregisterReadOnlySource } from "../sandbox/paths.js";
import { sniffedPdf } from "../lib/sniffed-pdf.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { readGuestResultFile } from "../lib/guest-result.js";
import {
  fitRasterUpload,
  rasterFitReason,
  modelImageTarget,
  RasterFitUnavailableError,
  readImageHeaderSize,
  type RasterFitReason,
} from "../lib/raster-fit.js";
import { imageDownscaleProvider } from "../extractors/plugins.js";
import type { UsageEvent } from "../models.js";

import {
  pageSizeBinding,
  pageSizeBlocks,
  pageSizesArtifactKey,
  pageSizesArtifactMaxBytes,
  parsePageSizesArtifact,
  pdfPageSizeMemo,
  readPageSizeReuse,
  serializePageSizes,
  isPdfPageRotation,
  sharedBlockMeasurement,
  type PageSizeBinding,
  type PdfPageRotation,
  type PdfPageSize,
  type PdfPageSizeMemo,
} from "./pdf-page-sizes.js";

export type RasterEngineName = "pdftoppm" | "native-pdf";

/** Per-process memo of raster uploads' fit decisions (by document, source, edge and budget), so repeated stages skip the header read. */
const RASTER_FIT_REASON_MEMO_MAX = 4_096;
const rasterFitReasonMemo = new Map<string, RasterFitReason | null>();
type RasterFitOutcome = { sizeBytes: number; widthPx: number; heightPx: number } | { cachedBytes: number } | null;
/** Raster-upload fits in flight in this process, by their document-scoped artifact key: concurrent misses share one VM job. */
const rasterFitsInFlight = new Map<string, Promise<RasterFitOutcome>>();

/**
 * PDF_RASTER_ENGINE=pdftoppm|native-pdf (default pdftoppm). Native renders run inside the worker process,
 * outside WORKER_COMMAND_MAX_RSS_MB: with 8 busy slots x 4 lanes at 150 dpi they added ~670-810 MB to one
 * process (over its 512 MB off-heap budget) for ~2.4x the throughput of parallel pdftoppm children (~31 MB each),
 * so the default stays pdftoppm (ledger o1a2-raster-rss-native-pdf-a88a052-vs-pdftoppm-150dpi).
 */
export function readRasterEngine(value: string | undefined = process.env.PDF_RASTER_ENGINE): RasterEngineName {
  const normalized = value?.trim().toLowerCase();
  return normalized === "native-pdf" ? "native-pdf" : "pdftoppm";
}

export interface RasterCacheOptions {
  engine?: RasterEngineName;
  /** Resolves the native-pdf engine; null/throw means "not available" and the cache falls back to pdftoppm. */
  loadEngine?: () => Promise<NativePdfEngine | null>;
  /** Max parallel native renders (one document handle per lane). */
  concurrency?: number;
  /** Max parallel pdftoppm commands per selected-page render (default `defaultPdftoppmConcurrency`). */
  pdftoppmConcurrency?: number;
  /** Process-wide limiter for sandboxed raster commands (default `sandboxedRasterSlots()`). */
  rasterSlots?: Semaphore;
  /** Overrides the process-wide memo for measured pdfinfo sizes. */
  pageSizeMemo?: PdfPageSizeMemo;
  /** Overrides DOCSLURP_RASTER_PAGE_SIZE_REUSE. */
  pageSizeReuse?: boolean;
}

/** Hard ceiling for `PDF_PDFTOPPM_CONCURRENCY`: each lane is a sandboxed process holding a full-page bitmap. */
export const PDFTOPPM_CONCURRENCY_MAX = 4;

/** pdftoppm lanes per selected-page render: `PDF_PDFTOPPM_CONCURRENCY` (default 2, 1-4). Independent of native lanes. */
export function defaultPdftoppmConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number.parseInt(env.PDF_PDFTOPPM_CONCURRENCY ?? "", 10);
  return Number.isInteger(configured) && configured >= 1 ? Math.min(configured, PDFTOPPM_CONCURRENCY_MAX) : 2;
}

/** Hard ceiling for `PDF_PDFTOPPM_PROCESS_CONCURRENCY`. */
export const PDFTOPPM_PROCESS_CONCURRENCY_MAX = 32;

/**
 * Sandboxed raster commands (pdfinfo, pdftoppm) one worker process runs at once across every document:
 * `PDF_PDFTOPPM_PROCESS_CONCURRENCY` (default 8, 1-32). Per-render lanes multiply with document concurrency;
 * this keeps the total bounded (8 matches eight busy slots at one command each, as before lanes).
 */
export function defaultPdftoppmProcessConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number.parseInt(env.PDF_PDFTOPPM_PROCESS_CONCURRENCY ?? "", 10);
  return Number.isInteger(configured) && configured >= 1 ? Math.min(configured, PDFTOPPM_PROCESS_CONCURRENCY_MAX) : 8;
}

/**
 * Counting semaphore; waiters run in FIFO order and leave the queue when their signal aborts.
 * A task that fails with an unverified command teardown keeps its slot: its processes may still be
 * running, so the capacity stays out of service (bounded, logged and counted) instead of being reused.
 */
export class Semaphore {
  private active = 0;
  private poisonedSlots = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(readonly limit: number) {}

  get inUse(): number {
    return this.active;
  }

  /** Slots held forever by commands whose teardown could not be verified. */
  get poisoned(): number {
    return this.poisonedSlots;
  }

  async run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    let poisoned = false;
    try {
      return await task();
    } catch (error) {
      poisoned = isCommandTeardownError(error);
      throw error;
    } finally {
      if (poisoned) {
        this.poisonedSlots += 1;
        console.error(
          `[worker-capacity] status=slot-poisoned metric=raster_slot_poisoned poisoned=${this.poisonedSlots} limit=${this.limit}`,
        );
        pushPerfMetric({ metric: "raster-slot-poisoned", value: this.poisonedSlots, unit: "count", tags: ["process", "teardown"] });
      } else {
        this.release();
      }
    }
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal!.reason);
      };
      // The releasing task hands its slot straight to this waiter (`active` is not decremented in between).
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      this.waiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }
}

let processRasterSlots: Semaphore | null = null;

/** The worker process's shared limiter for sandboxed raster commands (sized once, from the environment). */
export function sandboxedRasterSlots(): Semaphore {
  processRasterSlots ??= new Semaphore(defaultPdftoppmProcessConcurrency());
  return processRasterSlots;
}

let rasterEngineUnavailableReported = false;

const defaultLoadEngine = async (): Promise<NativePdfEngine | null> => {
  const loaded = await loadNativePdfEngine();
  return loaded.ok ? loaded.engine : null;
};

export interface CachedPdfSource {
  path: string;
  sha256: string;
  sizeBytes: number;
  cacheHit: boolean;
}

interface SourceEntry {
  path: string;
  sha256: string;
  sizeBytes: number;
}

interface SourceCacheEntry {
  source: Promise<SourceEntry>;
  lastAccess: number;
  borrowers: number;
  retired: boolean;
}

type SourceStorage = Pick<ArtifactStore, "downloadToTempFile">;

/**
 * Organization isolation: a cached source serves only its own run (a run belongs to exactly one organization). The storage
 * key alone is never trusted to separate tenants; the run and its requester are part of the cache key, so no other
 * organization's (or run's) stage can be handed this file.
 */
function sourceCacheKey(document: Pick<Document, "userId" | "runId" | "sourceKey">): string {
  if (!document.runId || !document.userId || !document.sourceKey) throw new Error("PDF source cache needs a run-scoped document");
  return JSON.stringify([document.runId, document.userId, document.sourceKey]);
}

/**
 * Process-local source cache shared by Temporal activities. The Interface owns
 * download, hashing, bounded eviction, and cleanup so callers never materialize
 * the same source independently inside one worker process.
 */
export class PdfSourceCache {
  private readonly entries = new Map<string, SourceCacheEntry>();

  constructor(
    private readonly storage: SourceStorage,
    private readonly maxEntries = 16,
  ) {}

  /**
   * The cached source for `document`, verified against its server hash on every call (a cached entry
   * may serve another document or version with the same key). On a mismatch the entry is dropped and
   * the document refused (SourceIntegrityError). The file is a read-only source for every command
   * (sandbox/paths.ts registerReadOnlySource): activities sharing it can neither write it nor share
   * its directory. Use acquire() when the caller needs the path to survive concurrent eviction.
   */
  async get(document: Document): Promise<CachedPdfSource> {
    const { release, ...source } = await this.borrow(document);
    await release(false);
    return source;
  }

  /** Keep a staged source registered and on disk until the last in-flight reader releases it. */
  async acquire(document: Document): Promise<CachedPdfSource & { release: () => Promise<void> }> {
    return this.borrow(document);
  }

  private async borrow(document: Document): Promise<CachedPdfSource & { release: (trim?: boolean) => Promise<void> }> {
    assertParseSourceDecided(document);
    const key = sourceCacheKey(document);
    let entry = this.entries.get(key);
    const cacheHit = entry !== undefined;
    if (!entry) {
      const evicted = this.evictIdle(1);
      entry = { source: evicted.then(() => this.download(document)), lastAccess: Date.now(), borrowers: 0, retired: false };
      this.entries.set(key, entry);
    }
    entry.lastAccess = Date.now();
    entry.borrowers += 1;
    const held = entry;
    let released = false;
    const release = async (trim = true) => {
      if (released) return;
      released = true;
      held.borrowers -= 1;
      if (held.retired) {
        if (held.borrowers === 0) await this.cleanup(held);
      } else if (trim) {
        await this.evictIdle();
      }
    };
    try {
      const source = await held.source.catch((error: unknown) => {
        if (this.entries.get(key) === held) this.entries.delete(key);
        throw error;
      });
      verifyStagedSource(document, source.sha256);
      await this.evictIdle();
      return { ...source, cacheHit, release };
    } catch (error) {
      if (error instanceof SourceIntegrityError && this.entries.get(key) === held) {
        this.entries.delete(key);
        held.retired = true;
      }
      await release();
      throw error;
    }
  }

  async clear(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map(async (entry) => {
      entry.retired = true;
      if (entry.borrowers === 0) await this.cleanup(entry);
    }));
  }

  private async cleanup(entry: SourceCacheEntry): Promise<void> {
    const source = await entry.source.catch(() => null);
    if (!source) return;
    try {
      await cleanupTempFile(source.path);
      unregisterReadOnlySource(source.path);
    } catch (caughtError) {
      console.warn("[pdf-source-cache] failed to remove staged source", formatLogError(caughtError));
    }
  }

  private async download(document: Document): Promise<SourceEntry> {
    const filePath = await this.storage.downloadToTempFile(
      document.sourceKey,
      trustedTempDownloadPattern("docslurp-source-cache-", document),
    );
    try {
      const [sha256, fileStat] = await Promise.all([hashFile(filePath), stat(filePath)]);
      registerReadOnlySource(filePath);
      return { path: filePath, sha256, sizeBytes: fileStat.size };
    } catch (error) {
      await cleanupTempFile(filePath).catch((caughtError) => console.warn("[pdf-source-cache] failed to remove incomplete staged source", formatLogError(caughtError)));
      throw error;
    }
  }

  private async evictIdle(incoming = 0): Promise<void> {
    // Active readers can temporarily exceed the idle cache budget.
    const excess = this.entries.size + incoming - Math.max(1, this.maxEntries);
    if (excess <= 0) return;
    const idle = [...this.entries]
      .filter(([, entry]) => entry.borrowers === 0)
      .sort(([, left], [, right]) => left.lastAccess - right.lastAccess)
      .slice(0, excess);
    for (const [key] of idle) this.entries.delete(key);
    await Promise.all(idle.map(([, entry]) => this.cleanup(entry)));
  }
}

export interface RasterPageArtifact {
  pageNumber: number;
  artifactKey: string;
  artifactUri: string;
  widthPx: number | null;
  heightPx: number | null;
  sizeBytes: number;
  cacheHit: boolean;
  mimeType: string;
  /** Engine that produced (or, on a cache hit, would have produced) this raster. */
  engine?: RasterEngineName;
  /** Requested density; oversized pages are bounded before allocation. */
  dpi?: number;
  /**
   * The customer's own uploaded bytes passed through as the page image (an image document), not a render this service produced
   * in its parser sandbox or VM. Never decode it in-process (sharp/libvips in the worker): only renders we produced may be. A
   * fitted upload (the VM's JPEG of it, rasterFit) is marked too: it is only ever passed on, never decoded here.
   */
  customerOriginal?: boolean;
  /**
   * Set only for an image upload a caller asked to bound (`rasterFit.boundToEdge`) and the VM fitted: the long edge, in
   * pixels, the returned image is known not to exceed, from the fit's validated result. Absent whenever no VM fit
   * established it (no fit provider in local development, a PDF, no bound asked).
   */
  longEdgeBoundPx?: number;
}

type RasterStorage = Pick<ArtifactStore, "objectSize" | "putBytes" | "uri"> & Partial<Pick<ArtifactStore, "getBytes">>;
type RasterRunner = Pick<CommandRunner, "renderPdfPageRange" | "pdfPageSizes" | "run"> & Partial<Pick<CommandRunner, "renderPdfPageWebp">>;

/** PNG remains available for processing, explicit PNG downloads and local development. */
export function publishedPageWebpEffort(retentionDays: number | null | undefined, env = process.env): 1 | 6 | undefined {
  if (env.DOCSLURP_PAGE_IMAGE_FORMAT === "png" || !vmOnlyParsing(env)) return undefined;
  return (retentionDays ?? 0) >= 135 ? 6 : 1;
}

/**
 * Durable selected-page raster Module. Callers provide page numbers and get
 * stable Artifact references; source reuse, range batching, rendering, upload,
 * and cache-hit behavior remain inside the Implementation.
 */
export class PdfRasterCache {
  constructor(
    private readonly runner: RasterRunner,
    private readonly storage: RasterStorage,
    private readonly sources: PdfSourceCache,
    private readonly options: RasterCacheOptions = {},
  ) {}

  /** Requested engine; the effective one also depends on binding availability (see `resolveEngine`). */
  get requestedEngine(): RasterEngineName {
    return this.options.engine ?? readRasterEngine();
  }

  private async resolveEngine(): Promise<{ name: RasterEngineName; engine: NativePdfEngine | null }> {
    if (this.requestedEngine !== "native-pdf") return { name: "pdftoppm", engine: null };
    const engine = await (this.options.loadEngine ?? defaultLoadEngine)().catch((error: unknown) => {
      logNativePdfFallback("raster-engine", error, "pdftoppm");
      return null;
    });
    if (!engine) {
      // Once per process: the requested engine is a process setting, so repeating it per page adds nothing.
      if (!rasterEngineUnavailableReported) {
        rasterEngineUnavailableReported = true;
        logNativePdfFallback("raster-engine", new NativePdfError("NATIVE_PDF_UNAVAILABLE", "PDF_RASTER_ENGINE=native-pdf but the engine is unavailable"), "pdftoppm");
      }
      return { name: "pdftoppm", engine: null };
    }
    return { name: "native-pdf", engine };
  }

  /**
   * Render one clipped region (PDF points, top-left origin) of a page without
   * rasterizing the full page. Returns null when the native engine is not the
   * active raster engine or cannot serve the clip, so callers keep their
   * full-page + crop path.
   */
  async renderClip(args: {
    document: Document;
    pageNumber: number;
    clip: Bbox;
    dpi?: number;
    maxEdgePx?: number;
    signal?: AbortSignal;
  }): Promise<{ bytes: Buffer; widthPx: number | null; heightPx: number | null; mimeType: string; engine: RasterEngineName; dpi: number } | null> {
    if (!sniffedPdf(args.document)) return null;
    const { name, engine } = await this.resolveEngine();
    if (name !== "native-pdf" || !engine) return null;
    const dpi = clampDpi(args.dpi);
    try {
      const source = await this.sources.acquire(args.document);
      try {
        const clip = await renderClipNative(engine, source.path, args.pageNumber, args.clip, {
          dpi,
          maxEdgePx: args.maxEdgePx,
          signal: args.signal,
        });
        return { bytes: clip.bytes, widthPx: clip.widthPx, heightPx: clip.heightPx, mimeType: clip.mimeType, engine: name, dpi };
      } finally {
        await source.release();
      }
    } catch (error) {
      if (args.signal?.aborted) throw error;
      logNativePdfFallback(`raster-clip page=${args.pageNumber}`, error, "full-page render and crop");
      return null;
    }
  }

  /** Local path of the document's cached source file (downloaded once per worker process). */
  async sourcePath(document: Document): Promise<string> {
    return (await this.sources.get(document)).path;
  }

  /** Page sizes (CropBox, points) for the pages first..last from one pdfinfo call. */
  private async pdfPageSizes(
    sourcePath: string,
    first: number,
    last: number,
    signal: AbortSignal,
  ): Promise<Map<number, PdfPageSize>> {
    // Reads the shared cached source; writes nothing (readOnlyInputs keeps its directory read-only).
    const sizePlan = { ...(await this.runner.pdfPageSizes(sourcePath, first, last)), readOnlyInputs: true };
    if (!sizePlan.available) throw new Error("pdfinfo unavailable for bounded rasterization");
    const { stdout } = await this.rasterSlots.run(signal, () => this.runner.run(sizePlan, signal));
    return parsePdfPageSizes(stdout, first, last);
  }

  private get rasterSlots(): Semaphore {
    return this.options.rasterSlots ?? sandboxedRasterSlots();
  }

  /**
   * Sizes of `pages` of `source`: the process memo, then the run's stored pdfinfo sizes, then one sandboxed pdfinfo
   * per aligned block of the pages still unknown. Reuse binds the run, document and staged source hash. Missing
   * measurements and disabled reuse fall back to pdfinfo over the selected ranges. The returned callback persists
   * measurements after authorization and successful rendering.
   */
  private async measurePageSizes(
    document: Document,
    runId: string,
    source: CachedPdfSource,
    pages: number[],
    lanes: number,
    signal: AbortSignal | undefined,
  ): Promise<{ sizes: Map<number, PdfPageSize>; store: () => Promise<void> }> {
    const sizes = new Map<number, PdfPageSize>();
    let store = async () => {};
    if (pages.length === 0) return { sizes, store };
    const reuse = this.options.pageSizeReuse ?? readPageSizeReuse();
    const binding = reuse && pages.every((page) => page <= document.pageCount) ? pageSizeBinding(document, runId, source.sha256) : null;
    const memo = this.options.pageSizeMemo ?? pdfPageSizeMemo();
    const counts = { memo: 0, artifact: 0, pdfinfo: 0, calls: 0 };
    const missing = () => pages.filter((page) => !sizes.has(page));
    const take = (found: ReadonlyMap<number, PdfPageSize>, counter: "memo" | "artifact") => {
      for (const [page, size] of found) {
        // A size stored before rotations were kept is treated as missing, so pdfinfo runs again and the render's planned
        // dimensions stay known instead of becoming null.
        if (sizes.has(page) || size.rotate === undefined) continue;
        sizes.set(page, size);
        counts[counter] += 1;
      }
    };
    if (binding) {
      take(memo.get(binding, pages), "memo");
      const wanted = missing();
      if (wanted.length > 0) {
        const stored = await this.readStoredPageSizes(document.id, binding);
        if (stored) {
          memo.set(binding, stored);
          take(memo.get(binding, wanted), "artifact");
        }
      }
    }
    const unmeasured = missing();
    if (unmeasured.length > 0) {
      // With a binding, whole aligned blocks: a later stage's pages are then usually already known.
      const measured = new Map<number, PdfPageSize>();
      if (binding) {
        await runLanes(pageSizeBlocks(unmeasured, binding.pageCount), lanes, signal, async (range, laneSignal) => {
          try {
            const result = await sharedBlockMeasurement(binding, range, laneSignal, () => {
              counts.calls += 1;
              return this.pdfPageSizes(source.path, range.first, range.last, laneSignal);
            });
            for (const [page, size] of result) measured.set(page, size);
          } catch (error) {
            if (laneSignal.aborted || isCommandTeardownError(error)) throw error;
            // A larger probe can fail where the original selected range succeeds.
          }
        });
      }
      const remaining = unmeasured.filter((page) => !measured.has(page));
      await runLanes(contiguousPageRanges(remaining), lanes, signal, async (range, laneSignal) => {
        counts.calls += 1;
        for (const [page, size] of await this.pdfPageSizes(source.path, range.first, range.last, laneSignal)) measured.set(page, size);
      });
      for (const page of unmeasured) {
        const size = measured.get(page);
        if (size) {
          sizes.set(page, size);
          counts.pdfinfo += 1;
        }
      }
      if (binding && counts.calls > 0) {
        memo.set(binding, measured);
        store = () => this.writeStoredPageSizes(document.id, binding, memo.all(binding));
      }
    }
    console.log(
      `[raster-page-sizes] document=${document.id} pages=${pages.length} memo=${counts.memo} artifact=${counts.artifact} ` +
        `pdfinfo=${counts.pdfinfo} pdfinfo_calls=${counts.calls} reuse=${binding ? "on" : "off"}`,
    );
    pushPerfMetric({ metric: "raster-page-size-pdfinfo-calls", value: counts.calls, unit: "count", tags: ["raster", "page-sizes"] });
    return { sizes, store };
  }

  /** The run's stored sizes for this exact source, or null (absent, unreadable or refused). */
  private async readStoredPageSizes(documentId: string, binding: PageSizeBinding): Promise<Map<number, PdfPageSize> | null> {
    if (!this.storage.getBytes) return null;
    const key = pageSizesArtifactKey(binding);
    let bytes: Buffer;
    try {
      bytes = await this.storage.getBytes(key, { maxBytes: pageSizesArtifactMaxBytes(binding.pageCount) });
    } catch (error) {
      if (isCommandTeardownError(error)) throw error;
      const name = error instanceof Error ? error.name : "unknown";
      const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
      if (name !== "NoSuchKey" && name !== "NotFound" && status !== 404) {
        console.warn(`[raster-page-sizes] document=${documentId} source=pdfinfo status=read-failed error=${name}`, formatLogError(error));
      }
      return null;
    }
    const parsed = parsePageSizesArtifact(bytes, binding);
    if (!parsed.ok) {
      console.warn(`[raster-page-sizes] document=${documentId} source=pdfinfo status=refused reason=${parsed.reason}`);
      return null;
    }
    return parsed.sizes;
  }

  /** Store every pdfinfo size known for this source (best effort: a failed write only costs a later pdfinfo). */
  private async writeStoredPageSizes(documentId: string, binding: PageSizeBinding, sizes: ReadonlyMap<number, PdfPageSize>): Promise<void> {
    if (sizes.size === 0 || !this.storage.getBytes) return;
    try {
      await this.storage.putBytes(pageSizesArtifactKey(binding), serializePageSizes(binding, sizes), "application/json");
    } catch (error) {
      if (isCommandTeardownError(error)) throw error;
      console.warn(`[raster-page-sizes] document=${documentId} source=pdfinfo status=store-failed error=${formatLogError(error)}`);
    }
  }

  /** Source-bound point dimensions for checking a crop, including when the raster itself is cached. */
  async pageSizeForCrop(document: Document, runId: string, pageNumber: number, signal?: AbortSignal): Promise<PdfPageSize | null> {
    if (!sniffedPdf(document) || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > document.pageCount) return null;
    const source = await this.sources.acquire(document);
    try {
      const lanes = this.options.pdftoppmConcurrency ?? defaultPdftoppmConcurrency();
      const { sizes } = await this.measurePageSizes(document, runId, source, [pageNumber], lanes, signal);
      return sizes.get(pageNumber) ?? null;
    } finally {
      await source.release();
    }
  }

  private static fitMemoKey(document: Document, maxLongEdgePx: number, maxBytes: number): string {
    const known = typeof document.sourceBytes === "number" && Number.isSafeInteger(document.sourceBytes) && document.sourceBytes > 0 ? document.sourceBytes : null;
    return `${document.id}:${document.sourceKey}:${known ?? "?"}:${maxLongEdgePx}:${maxBytes}`;
  }

  /** A fit decision known without any I/O (an over-budget byte count, or this process's memo); undefined when unknown. */
  private memoizedFitReason(document: Document, maxLongEdgePx: number, maxBytes: number): RasterFitReason | null | undefined {
    const known = typeof document.sourceBytes === "number" && Number.isSafeInteger(document.sourceBytes) && document.sourceBytes > 0 ? document.sourceBytes : null;
    if (known !== null && known > maxBytes) return "bytes";
    return rasterFitReasonMemo.get(PdfRasterCache.fitMemoKey(document, maxLongEdgePx, maxBytes));
  }

  /**
   * Whether a raster upload needs fitting before any model reads it (lib/raster-fit.ts rasterFitReason): its byte size (the
   * loader's count, else the staged copy's), then, only when that is within budget, the bounded header read the vision runtime
   * already runs on every image it sends. Never decodes pixels. Memoized per process for the document's source.
   */
  private async rasterUploadFitReason(document: Document, maxLongEdgePx: number, maxBytes: number): Promise<RasterFitReason | null> {
    const known = typeof document.sourceBytes === "number" && Number.isSafeInteger(document.sourceBytes) && document.sourceBytes > 0 ? document.sourceBytes : null;
    if (known !== null && known > maxBytes) return "bytes";
    const memoKey = PdfRasterCache.fitMemoKey(document, maxLongEdgePx, maxBytes);
    const source = await this.sources.acquire(document);
    let reason: RasterFitReason | null;
    try {
      const bytes = known ?? (await stat(source.path)).size;
      reason = rasterFitReason({ bytes, size: bytes > maxBytes ? null : await readImageHeaderSize(source.path), maxBytes, maxLongEdgePx });
    } finally {
      await source.release();
    }
    if (rasterFitReasonMemo.size >= RASTER_FIT_REASON_MEMO_MAX) rasterFitReasonMemo.delete(rasterFitReasonMemo.keys().next().value!);
    rasterFitReasonMemo.set(memoKey, reason);
    return reason;
  }

  /**
   * Fit one raster upload in the downscale provider's VM and cache the JPEG under `key` (document-scoped). The output was
   * checked by magic bytes, exact size, its bounded frame header and the provider's bounded record (lib/raster-fit.ts).
   * Returns null only in local development with no provider (nothing stored). Concurrent calls for one key share one fit.
   */
  private fitImageToKey(args: Parameters<PdfRasterCache["runImageFit"]>[0]): Promise<RasterFitOutcome> {
    let inFlight = rasterFitsInFlight.get(args.key);
    if (!inFlight) {
      inFlight = this.runImageFit(args).finally(() => rasterFitsInFlight.delete(args.key));
      rasterFitsInFlight.set(args.key, inFlight);
    }
    return inFlight;
  }

  private async runImageFit(args: {
    document: Document;
    input: string;
    key: string;
    pageNumber: number;
    maxLongEdgePx: number;
    maxBytes: number;
    reason: RasterFitReason;
    recordUsage?: (event: UsageEvent) => void;
    signal?: AbortSignal;
  }): Promise<RasterFitOutcome> {
    // A slower source download can outlive another request's entire fit. Recheck inside the
    // shared promise so a stale miss cannot launch another VM job after that promise settled.
    const cachedBytes = await this.storage.objectSize(args.key);
    if (cachedBytes !== null) return { cachedBytes };
    const scratch = await mkdtemp(path.join(tmpdir(), "docslurp-raster-fit-"));
    try {
      const output = path.join(scratch, "fit.jpg");
      const sourceBytes = (await stat(args.input)).size;
      const fitted = await fitRasterUpload({
        input: args.input, output, sourceBytes, maxLongEdgePx: args.maxLongEdgePx, maxBytes: args.maxBytes, documentId: args.document.id,
        ...(args.recordUsage ? { recordUsage: args.recordUsage } : {}), ...(args.signal ? { signal: args.signal } : {}),
      });
      if (!fitted) return null;
      const bytes = await readFile(output);
      args.signal?.throwIfAborted();
      await this.storage.putBytes(args.key, bytes, "image/jpeg");
      const { result } = fitted;
      console.log(`[raster-fit] document=${args.document.id} page=${args.pageNumber} reason=${args.reason} source_bytes=${sourceBytes} ` +
        `source=${result.sourceWidth}x${result.sourceHeight} output=${result.width}x${result.height} output_bytes=${bytes.byteLength} ` +
        `edge=${args.maxLongEdgePx} max_bytes=${args.maxBytes} elapsed_ms=${fitted.elapsedMs}`);
      pushPerfMetric({ metric: "raster-fit-ms", value: fitted.elapsedMs, unit: "ms", tags: ["raster", "fit", args.reason],
        metadata: { sourceBytes, outputBytes: bytes.byteLength, sourcePixels: result.sourceWidth * result.sourceHeight, outputPixels: result.width * result.height } });
      return { sizeBytes: bytes.byteLength, widthPx: fitted.result.width, heightPx: fitted.result.height };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async renderSelectedPages(args: {
    document: Document;
    runId: string;
    pageNumbers: number[];
    dpi?: number;
    /**
     * Longest rendered edge in pixels, for a vision model trained on that size (vision-request-profile.ts). Lowers each
     * PDF page's DPI from its measured point size. Renders get their own keys.
     */
    maxLongEdgePx?: number;
    /**
     * Optional per-page target long edge in pixels (bounded by `maxLongEdgePx` and native embedded scan pixels)
     * so small physical media boxes holding high-DPI scans are not downsampled below native clarity at 150 DPI.
     */
    targetLongEdgeByPage?: ReadonlyMap<number, number>;
    /**
     * Set by a caller that sends a raster upload to a model: an upload over the byte budget (visionImageMaxBytes), over the
     * long edge (`maxLongEdgePx`, else rasterUploadLongEdge) or with a header that cannot be sized is fitted in the image
     * downscale provider's VM to a JPEG under its own key (lib/raster-fit.ts), cached once per document, edge and budget.
     * The worker never decodes it. `recordUsage` receives the VM's spend; without it the spend goes to the enclosing stage's
     * usage ledger (recordRasterFitUsage). PDF renders are never fitted here.
     */
    rasterFit?: {
      recordUsage?: (event: UsageEvent) => void;
      /**
       * Always fit the upload to `maxLongEdgePx` in the VM, whatever its header says (by default only the hard cap triggers a
       * fit), and report the bound on the result (`longEdgeBoundPx`). For a read priced at a size measured at that edge (Auto's
       * compact image table reads): the bound rests on the VM's validated output, never on the customer's own header, and
       * the worker still never decodes the image.
       */
      boundToEdge?: true;
    };
    /** Only for published PDF page images. Internal rasters use their existing PNG cache. */
    webpEffort?: 1 | 6;
    /** Look up existing rasters without rendering a cache miss. */
    cachedOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<RasterPageArtifact[]> {
    const dpi = clampDpi(args.dpi);
    const maxLongEdgePx = args.maxLongEdgePx;
    if (maxLongEdgePx !== undefined && !(Number.isInteger(maxLongEdgePx) && maxLongEdgePx >= 256 && maxLongEdgePx <= 4_000)) {
      throw new Error("maxLongEdgePx must be an integer from 256 to 4000");
    }
    const edgeSuffix = maxLongEdgePx !== undefined ? `-edge${maxLongEdgePx}` : "";
    const pageNumbers = normalizePageNumbers(args.pageNumbers, args.document.pageCount);
    if (pageNumbers.length === 0) return [];

    const isPdf = sniffedPdf(args.document);
    if (!isPdf && pageNumbers.some((pageNumber) => pageNumber !== 1)) {
      throw new Error(`Native image documents only support page 1, received ${pageNumbers.join(",")}`);
    }
    const webpEffort = isPdf ? args.webpEffort : undefined;
    // A model caller's raster upload (rasterFit) over the byte budget or the long edge, or whose header cannot be sized, is
    // fitted in a VM (refused without a provider where only VMs parse); local development with no provider keeps sending it as
    // uploaded. A small, in-bounds upload is stored as uploaded with no VM job. Other callers (the viewer, publishing) get the
    // upload as it is, and the vision runtime bounds whatever it sends (lib/vision-image-guard.ts). PDF renders are never
    // re-encoded here: every reader keeps the PNG or WebP it expects, and the model boundary fits an oversize one.
    const target = modelImageTarget(maxLongEdgePx);
    const maxBytes = target.maxBytes;
    const fitAvailable = args.rasterFit !== undefined && (imageDownscaleProvider() !== null || vmOnlyParsing());
    const fitEdge = target.targetLongEdgePx;
    // A caller bounding the image to its own edge always gets the VM's fit at that edge; otherwise only the hard cap fits.
    const boundToEdge = args.rasterFit?.boundToEdge === true && maxLongEdgePx !== undefined;
    // Keyed by encoding, target edge and byte budget: a derivative made for other bounds is never served in their place.
    const fitDir = `fit-${target.encoding}-edge${fitEdge}-max${maxBytes}`;
    const fitKey = `${documentArtifactRoot(args.document, args.runId)}/images/${args.document.id}/${fitDir}/page-1.jpg`;
    // Triggered only by the hard cap (never by a caller's smaller edge alone). A decision memoized in this process costs no
    // storage call; a fitted JPEG already cached is reused with no source read; otherwise the bounded header read decides.
    let fitReason: RasterFitReason | null = null;
    let cachedFit: number | null = null;
    if (!isPdf && fitAvailable && boundToEdge) {
      cachedFit = await this.storage.objectSize(fitKey);
      fitReason = cachedFit !== null ? "cached" : "bound";
    } else if (!isPdf && fitAvailable) {
      const memo = this.memoizedFitReason(args.document, target.triggerLongEdgePx, maxBytes);
      if (memo !== null) cachedFit = await this.storage.objectSize(fitKey);
      fitReason = memo !== undefined ? memo
        : cachedFit !== null ? "cached" : await this.rasterUploadFitReason(args.document, target.triggerLongEdgePx, maxBytes);
    }
    const fit = fitReason !== null;
    if (fit && !imageDownscaleProvider()) {
      console.error(`[raster-fit] ALERT document=${args.document.id} reason=${fitReason} no image downscale provider: refusing the image instead of decoding it on the host`);
      throw new RasterFitUnavailableError();
    }
    const outputMimeType = isPdf ? (webpEffort ? "image/webp" : "image/png") : fit ? "image/jpeg" : args.document.mimeType;
    const extension = extensionForImageMimeType(outputMimeType);

    // Engines get separate key spaces so an A/B run never mixes their pixels.
    // Per-page targetLongEdge overrides are honored only by the VM pdftoppm path, so select pdftoppm when any requested page has one.
    const validTargetLongEdge = (pageNumber: number): number | undefined => {
      const targetEdge = args.targetLongEdgeByPage?.get(pageNumber);
      return targetEdge !== undefined && Number.isInteger(targetEdge) && targetEdge >= 256 && targetEdge <= 4_000
        ? targetEdge : undefined;
    };
    const hasTargetLongEdges = isPdf && pageNumbers.some((pageNumber) => validTargetLongEdge(pageNumber) !== undefined);
    const resolved = isPdf && !webpEffort && !hasTargetLongEdges ? await this.resolveEngine() : { name: "pdftoppm" as RasterEngineName, engine: null };
    const pageEdgeSuffix = (pageNumber: number): string => {
      const targetEdge = validTargetLongEdge(pageNumber);
      return targetEdge !== undefined ? `${edgeSuffix}-min${targetEdge}` : edgeSuffix;
    };
    const dpiDirFor = (pageNumber: number): string => {
      return resolved.name === "native-pdf" ? `v2-${dpi}dpi${edgeSuffix}-native-pdf` : `v2-${dpi}dpi${pageEdgeSuffix(pageNumber)}`;
    };
    const keys = new Map(pageNumbers.map((pageNumber) => [
      pageNumber,
      fit ? fitKey : `${documentArtifactRoot(args.document, args.runId)}/images/${args.document.id}/${dpiDirFor(pageNumber)}/page-${pageNumber}.${extension}`,
    ]));
    let engineName: RasterEngineName = resolved.name;
    const existing = new Map<number, number | null>();
    await Promise.all(pageNumbers.map(async (pageNumber) => {
      existing.set(pageNumber, fit ? cachedFit : await this.storage.objectSize(keys.get(pageNumber)!));
    }));
    // A prior VM capacity fallback may have published the PNG under its own extension.
    if (webpEffort) await Promise.all(pageNumbers.filter(page => existing.get(page) === null).map(async page => {
      const pngKey = keys.get(page)!.replace(/\.webp$/, ".png");
      const size = await this.storage.objectSize(pngKey);
      if (size !== null) {
        keys.set(page, pngKey);
        existing.set(page, size);
      }
    }));
    const missing = args.cachedOnly ? [] : pageNumbers.filter((pageNumber) => existing.get(pageNumber) === null);
    const generated = new Map<number, { sizeBytes: number; widthPx: number | null; heightPx: number | null }>();
    // A rendered page's area bills as the pixels a reader reads: the page at 300 dpi under the read cap, measured as an
    // uploaded image frame's (readAreaEquivalentsPt, the estimator's measure), whatever DPI this render used, so every
    // option bills the same page alike. Only rendered pages record it; with the default cap it is 1 for every page. It is
    // recorded and authorized (recordRenderedPageAreas) before the page's bytes are cached, so a cache hit was authorized.
    const readArea = (widthPt: number, heightPt: number) => readAreaEquivalentsPt(widthPt, heightPt, ocrMaxLongEdge());

    if (missing.length > 0) {
      const source = await this.sources.acquire(args.document);
      try {
        if (!isPdf && fit) {
          const stored = await this.fitImageToKey({ document: args.document, input: source.path, key: keys.get(1)!, pageNumber: 1, maxLongEdgePx: fitEdge,
            maxBytes, reason: fitReason!, ...(args.rasterFit?.recordUsage ? { recordUsage: args.rasterFit.recordUsage } : {}), ...(args.signal ? { signal: args.signal } : {}) });
          if (!stored) throw new Error("Raster fit unavailable for a fitted key");
          if ("cachedBytes" in stored) existing.set(1, stored.cachedBytes);
          else generated.set(1, stored);
        } else if (!isPdf) {
          const bytes = await readFile(source.path);
          await this.storage.putBytes(keys.get(1)!, bytes, outputMimeType);
          generated.set(1, { sizeBytes: bytes.byteLength, widthPx: null, heightPx: null });
        }
        let nativeDone = false;
        if (isPdf && resolved.engine) {
          let rendered: Awaited<ReturnType<typeof renderPagesNative>> | null = null;
          try {
            rendered = await renderPagesNative(resolved.engine, source.path, missing, {
              dpi,
              ...(maxLongEdgePx !== undefined ? { maxLongEdgePx } : {}),
              concurrency: this.options.concurrency,
              signal: args.signal,
            });
          } catch (error) {
            if (args.signal?.aborted) throw error;
            logNativePdfFallback("raster-render", error, "pdftoppm");
          }
          if (rendered && missing.every((pageNumber) => rendered.has(pageNumber))) {
            const areas: PageEquivalentRow[] = [];
            for (const [pageNumber, page] of rendered) {
              // From the page's point size, as the pdftoppm path; the rendered pixels only when no size came back.
              if (page.widthPt && page.heightPt) areas.push({ pageNumber, area: readArea(page.widthPt, page.heightPt) });
              else if (page.widthPx && page.heightPx) areas.push({ pageNumber, area: renderedAreaEquivalents(page.widthPx, page.heightPx, ocrMaxLongEdge()) });
            }
            // Measured and authorized before any page is cached, outside the engine fallback: a refusal (an unfunded run is
            // paused) or a failed record stops here and leaves nothing a retry would skip.
            await recordRenderedPageAreas(args.runId, args.document, areas);
            for (const [pageNumber, page] of rendered) {
              await this.storage.putBytes(keys.get(pageNumber)!, page.bytes, "image/png");
              generated.set(pageNumber, { sizeBytes: page.bytes.byteLength, widthPx: page.widthPx, heightPx: page.heightPx });
            }
            nativeDone = true;
          }
        }
        if (isPdf && !nativeDone && resolved.engine) {
          // Keys are engine-scoped, so a fallback render must land under the pdftoppm key space.
          engineName = "pdftoppm";
          for (const pageNumber of pageNumbers) {
            keys.set(pageNumber, `${documentArtifactRoot(args.document, args.runId)}/images/${args.document.id}/v2-${dpi}dpi${pageEdgeSuffix(pageNumber)}/page-${pageNumber}.${extension}`);
          }
          await Promise.all(pageNumbers.map(async (pageNumber) => {
            existing.set(pageNumber, await this.storage.objectSize(keys.get(pageNumber)!));
          }));
        }
        const pdftoppmPages = isPdf && !nativeDone
          ? pageNumbers.filter((pageNumber) => existing.get(pageNumber) === null)
          : [];
        const scratch = await mkdtemp(path.join(tmpdir(), "docslurp-raster-"));
        try {
          // Reused pdfinfo measurements size the selected pages before bounded same-size render batches.
          const lanes = this.options.pdftoppmConcurrency ?? defaultPdftoppmConcurrency();
          const { sizes, store: storePageSizes } = await this.measurePageSizes(args.document, args.runId, source, pdftoppmPages, lanes, args.signal);
          if (pdftoppmPages.some((pageNumber) => !sizes.has(pageNumber))) throw new Error("PDF page dimensions unavailable; refusing unbounded rasterization");
          // Each rendered page's read area, measured and authorized before anything renders or is cached.
          await recordRenderedPageAreas(args.runId, args.document, pdftoppmPages.map((pageNumber) => {
            const size = sizes.get(pageNumber)!;
            return { pageNumber, area: readArea(size.widthPt, size.heightPt) };
          }));
          // Each lossless encode pipes one page straight from Poppler to the guest encoder.
          const batchAdjacent = !webpEffort && process.env.DOCSLURP_PDF_RASTER_BATCHING === "on";
          const batches: Array<{ first: number; last: number; dpi: number; edge: number }> = [];
          for (const pageNumber of pdftoppmPages) {
            const size = sizes.get(pageNumber)!;
            const targetEdge = validTargetLongEdge(pageNumber);
            const maxDimPt = Math.max(size.widthPt, size.heightPt);
            const desiredDpi = targetEdge !== undefined && maxDimPt > 0
              ? Math.max(dpi, Math.min(600, Math.ceil((targetEdge * 72) / maxDimPt)))
              : dpi;
            const pageMaxEdge = targetEdge !== undefined
              ? (maxLongEdgePx !== undefined ? Math.min(maxLongEdgePx, targetEdge) : targetEdge)
              : maxLongEdgePx;
            const renderDpi = longEdgeCappedDpi(size.widthPt, size.heightPt, desiredDpi, pageMaxEdge);
            const edge = longEdgeCappedEdge(size.widthPt, size.heightPt, renderDpi, pageMaxEdge);
            const previous = batches.at(-1);
            // At most two ordinary pages per command. Keep large renders single, with the existing edge and slot limits.
            if (batchAdjacent && previous && previous.first === previous.last && previous.last + 1 === pageNumber &&
                previous.dpi === renderDpi && previous.edge === edge && edge * edge * 8 <= 32 * 1024 * 1024) {
              previous.last = pageNumber;
            } else {
              batches.push({ first: pageNumber, last: pageNumber, dpi: renderDpi, edge });
            }
          }
          await runLanes(batches, lanes, args.signal, async (batch, signal) => {
            // Each process reads the source read-only and writes only into its own bounded output directory.
            const laneDir = await mkdtemp(path.join(scratch, "docslurp-page-"));
            let rasterDeadline: number | undefined;
            let rasterSignal = signal;
            if (webpEffort) {
              const pageNumber = batch.first;
              const output = path.join(laneDir, `page-${pageNumber}.webp`);
              const plan = await this.runner.renderPdfPageWebp?.(source.path, output, pageNumber, batch.dpi, batch.edge, webpEffort);
              if (!plan?.available) throw new Error("VM WebP page raster unavailable");
              let encoded = true;
              try {
                await this.rasterSlots.run(signal, () => {
                  const budgetMs = plan.timeoutMs ?? 60_000;
                  rasterDeadline = performance.now() + budgetMs;
                  rasterSignal = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
                  return this.runner.run(plan, rasterSignal);
                });
              } catch (error) {
                if (rasterSignal.aborted || !(error instanceof CommandExitError) || error.exitCode !== 75) throw error;
                encoded = false;
                keys.set(pageNumber, keys.get(pageNumber)!.replace(/\.webp$/, ".png"));
              }
              if (encoded) {
                const { bytes, widthPx, heightPx } = await readLosslessWebpPage(output, batch.edge);
                signal.throwIfAborted();
                await this.storage.putBytes(keys.get(pageNumber)!, bytes, outputMimeType);
                generated.set(pageNumber, { sizeBytes: bytes.byteLength, widthPx, heightPx });
                return;
              }
            }
            const stem = `page-${batch.first}-${batch.last}`;
            const rendered = await this.runner.renderPdfPageRange(
              source.path, path.join(laneDir, stem), batch.first, batch.last, batch.dpi, batch.edge,
            );
            if (!rendered.available) throw new Error("pdftoppm unavailable for selected-page rasterization");
            const paired = batch.first !== batch.last;
            const pairOutputLimit = 36 * 1024 * 1024;
            await this.rasterSlots.run(rasterSignal, () => {
              const remainingMs = rasterDeadline === undefined ? undefined : Math.floor(rasterDeadline - performance.now());
              if (remainingMs !== undefined && remainingMs < 1) throw new Error("PDF raster budget expired before PNG fallback");
              return this.runner.run({
                ...rendered, readOnlyInputs: true,
                ...(remainingMs !== undefined ? { requiresVm: true, timeoutMs: remainingMs, maxOutputBytes: 64 * 1024 * 1024 } : {}),
                ...(paired ? { maxOutputBytes: pairOutputLimit } : {}),
              }, rasterSignal);
            });

            const files = new Map<number, string>();
            for (const filename of await readdir(laneDir)) {
              if (!filename.startsWith(`${stem}-`)) continue;
              const suffix = filename.slice(stem.length + 1).match(/^(\d+)\.png$/);
              if (!suffix) continue;
              const pageNumber = Number(suffix[1]);
              if (files.has(pageNumber)) throw new Error(`pdftoppm produced duplicate output for page ${pageNumber}`);
              files.set(pageNumber, filename);
            }
            if (paired && files.size !== 2) throw new Error("pdftoppm did not produce exactly two pages");
            let pairBytes = 0;
            for (let pageNumber = batch.first; pageNumber <= batch.last; pageNumber += 1) {
              const filename = files.get(pageNumber);
              if (!filename) throw new Error(`pdftoppm did not produce page ${pageNumber}`);
              if (!paired) continue;
              signal.throwIfAborted();
              const file = path.join(laneDir, filename);
              const info = await lstat(file);
              if (!info.isFile()) throw new Error("Invalid raster output file");
              // Sizes from the file system only: the PNG the VM wrote is never read here (its header could claim anything).
              pairBytes += info.size;
              if (pairBytes > pairOutputLimit) throw new Error(`Invalid raster output for page ${pageNumber}`);
            }
            for (let pageNumber = batch.first; pageNumber <= batch.last; pageNumber += 1) {
              const bytes = await readRasterOutput(path.join(laneDir, files.get(pageNumber)!));
              // The 8-byte PNG signature, a fixed comparison (no header is parsed): anything else fails the render instead of
              // being stored and cached as image/png.
              if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
                throw new Error(`Invalid raster output for page ${pageNumber}: not a PNG`);
              }
              signal.throwIfAborted();
              // Dimensions from the render plan (pdfinfo's size and rotation, the edge chosen here), never from the PNG's header:
              // accurate to one pixel (plannedPdftoppmDimensions), metadata only.
              const planned = plannedPdftoppmDimensions(sizes.get(pageNumber)!, batch.edge);
              await this.storage.putBytes(keys.get(pageNumber)!, bytes, "image/png");
              generated.set(pageNumber, { sizeBytes: bytes.byteLength, widthPx: planned?.widthPx ?? null, heightPx: planned?.heightPx ?? null });
            }
          });
          const unrendered = pdftoppmPages.filter((pageNumber) => !generated.has(pageNumber));
          if (unrendered.length > 0) throw new Error(`pdftoppm did not render pages ${unrendered.join(",")}`);
          args.signal?.throwIfAborted();
          await storePageSizes();
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      } finally {
        await source.release();
      }
    }

    const available = args.cachedOnly ? pageNumbers.filter((pageNumber) => existing.get(pageNumber) !== null) : pageNumbers;
    return await Promise.all(available.map(async (pageNumber) => {
      const key = keys.get(pageNumber)!;
      const generatedPage = generated.get(pageNumber);
      return {
        pageNumber,
        artifactKey: key,
        artifactUri: this.storage.uri(key),
        widthPx: generatedPage?.widthPx ?? null,
        heightPx: generatedPage?.heightPx ?? null,
        sizeBytes: generatedPage?.sizeBytes ?? existing.get(pageNumber) ?? 0,
        cacheHit: existing.get(pageNumber) !== null,
        ...(isPdf ? {} : { customerOriginal: true }),
        // Fitted in the VM at fitEdge (its output validated, cached under a key that names the edge): never the header's word.
        ...(!isPdf && boundToEdge && fit ? { longEdgeBoundPx: fitEdge } : {}),
        mimeType: webpEffort && key.endsWith(".png") ? "image/png" : outputMimeType,
        engine: isPdf ? engineName : undefined,
        // A long-edge cap lowers each page's DPI from its own size, and a per-page target raises it: the requested DPI
        // would mis-scale coordinates, so such a render reports none.
        dpi: isPdf && maxLongEdgePx === undefined && validTargetLongEdge(pageNumber) === undefined ? dpi : undefined,
      };
    }));
  }
}

function clampDpi(dpi: number | undefined): number {
  return Math.max(72, Math.min(300, Math.round(dpi ?? 150)));
}

function extensionForImageMimeType(mimeType: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/gif") return "gif";
  return "png";
}

export function normalizePageNumbers(pageNumbers: number[], pageCount: number): number[] {
  const maxPage = Math.max(1, Math.floor(pageCount));
  return [...new Set(pageNumbers
    .filter((pageNumber) => Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= maxPage))]
    .sort((left, right) => left - right);
}

export function contiguousPageRanges(pageNumbers: number[]): Array<{ first: number; last: number }> {
  const normalized = [...new Set(pageNumbers)].sort((left, right) => left - right);
  const ranges: Array<{ first: number; last: number }> = [];
  for (const pageNumber of normalized) {
    const current = ranges.at(-1);
    if (current && pageNumber === current.last + 1) current.last = pageNumber;
    else ranges.push({ first: pageNumber, last: pageNumber });
  }
  return ranges;
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Runs `task` over `items` on at most `lanes` concurrent lanes. Each task gets a signal linked to `signal` that
 * aborts on the first failure, so sibling commands stop; every lane drains before the first error is rethrown.
 */
export async function runLanes<T>(
  items: readonly T[],
  lanes: number,
  signal: AbortSignal | undefined,
  task: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  // A misconfigured lane count (NaN, 0, Infinity) must still run every item, never zero lanes.
  const laneCount = Number.isFinite(lanes) && lanes >= 1 ? Math.floor(lanes) : 1;
  const controller = new AbortController();
  const forward = () => controller.abort(signal!.reason);
  if (signal?.aborted) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  let cursor = 0;
  let failure: { error: unknown } | null = null;
  try {
    await Promise.all(Array.from({ length: Math.min(laneCount, items.length) }, async () => {
      while (cursor < items.length && !failure) {
        try {
          controller.signal.throwIfAborted();
          await task(items[cursor++]!, controller.signal);
        } catch (error) {
          failure ??= { error };
          controller.abort(error);
        }
      }
    }));
  } finally {
    signal?.removeEventListener("abort", forward);
  }
  if (failure) throw (failure as { error: unknown }).error;
}

/**
 * Per-page sizes from `pdfinfo -f first -l last` ("Page    N size: W x H pts"). A one-page call may print the
 * unnumbered "Page size:" form instead; it applies to `first` only when first === last. Only lines after the last
 * line-start "Pages:" count: metadata such as the title prints before it and may contain newlines.
 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** cwebp emits a single VP8L chunk for the opaque PPM input. Read its fixed header only. */
async function readLosslessWebpPage(file: string, maxEdge: number): Promise<{ bytes: Buffer; widthPx: number; heightPx: number }> {
  const bytes = await readGuestResultFile(file, 64 * 1024 * 1024);
  const invalid = () => new Error("Invalid lossless WebP raster output");
  if (bytes.length < 26 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 16) !== "WEBPVP8L" || bytes[20] !== 0x2f) throw invalid();
  const chunkSize = bytes.readUInt32LE(16);
  const dimensions = bytes.readUInt32LE(21);
  const widthPx = (dimensions & 0x3fff) + 1;
  const heightPx = ((dimensions >>> 14) & 0x3fff) + 1;
  // Poppler can ceil one side a pixel past the planned edge, including on square pages.
  if (bytes.readUInt32LE(4) !== bytes.length - 8 || chunkSize <= 5 ||
      20 + chunkSize + (chunkSize % 2) !== bytes.length ||
      dimensions >>> 28 !== 0 || Math.max(widthPx, heightPx) > maxEdge + 1 ||
      Math.min(widthPx, heightPx) > maxEdge || widthPx * heightPx > 16_000_000) throw invalid();
  return { bytes, widthPx, heightPx };
}

/** A raster the VM wrote, read only when it is a regular file reached without following a link (local sandbox job dirs). */
async function readRasterOutput(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Invalid raster output file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function parsePdfPageSizes(stdout: string, first: number, last: number): Map<number, PdfPageSize> {
  const sizes = new Map<number, PdfPageSize>();
  const rotations = new Map<number, PdfPageRotation>();
  const lines = stdout.split(/\r?\n/);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) if (/^Pages:\s/.test(lines[index]!)) start = index + 1;
  if (start < 0) return sizes;
  let single: { widthPt: number; heightPt: number } | null = null;
  let singleRotation: PdfPageRotation | undefined;
  for (const line of lines.slice(start)) {
    const numbered = line.match(/^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/);
    if (numbered) {
      const pageNumber = Number(numbered[1]);
      if (pageNumber >= first && pageNumber <= last && !sizes.has(pageNumber)) {
        sizes.set(pageNumber, { widthPt: Number(numbered[2]), heightPt: Number(numbered[3]) });
      }
      continue;
    }
    // "Page    N rot:  R": the rotation pdftoppm applies, so a render's pixel size is planned without reading its PNG.
    const rotated = line.match(/^Page\s+(\d+)\s+rot:\s+(\d+)\s*$/);
    if (rotated) {
      const pageNumber = Number(rotated[1]), rotate = Number(rotated[2]);
      if (pageNumber >= first && pageNumber <= last && !rotations.has(pageNumber) && isPdfPageRotation(rotate)) rotations.set(pageNumber, rotate);
      continue;
    }
    const unnumbered = line.match(/^Page size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/);
    if (unnumbered && !single) single = { widthPt: Number(unnumbered[1]), heightPt: Number(unnumbered[2]) };
    const unnumberedRotation = line.match(/^Page rot:\s+(\d+)\s*$/);
    if (unnumberedRotation && singleRotation === undefined && isPdfPageRotation(Number(unnumberedRotation[1]))) singleRotation = Number(unnumberedRotation[1]) as PdfPageRotation;
  }
  if (first === last && !sizes.has(first) && single) {
    sizes.set(first, single);
    if (singleRotation !== undefined && !rotations.has(first)) rotations.set(first, singleRotation);
  }
  for (const [pageNumber, rotate] of rotations) {
    const size = sizes.get(pageNumber);
    if (size) size.rotate = rotate;
  }
  return sizes;
}
