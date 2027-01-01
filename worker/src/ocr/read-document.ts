/*
 * OCR of one document's pages for a pipeline stage: the configured boundary's read (engine.ts), billed per page
 * (ledger.ts), then the optional page reader (page-reader.ts) and the escalation reads (escalation.ts). In `hosted` mode, a stored image's bytes go to the hosted reader
 * as uploaded. Every refusal throws; the caller fails the page or document and never substitutes another reader.
 */
import { formatLogError } from "@docslurp/shared/error-details";
import { pageImageReaderProvider } from "../extractors/plugins.js";
import { baseOcrCheckpoint, type OcrCheckpointStorage } from "./checkpoint.js";
import { ocrMaxLongEdge } from "./engine.js";
import { ocrOrientationPolicy } from "./orientation-policy.js";
import { effectiveOcrLanguageSetting } from "./languages.js";
import { pinnedOcrModelEntries } from "./models.js";
import { lstat, readFile } from "node:fs/promises";

import type { WorkflowState } from "../pipeline/pipeline.js";
import type { CommandRunner } from "../tools/runner.js";
import { OCR_DEFAULT_MAX_FRAMES, readWithOcr, type OcrPageRead, type OcrReadOutcome } from "./engine.js";
import { escalateOcrPages, type EscalationSummary } from "./escalation.js";
import { HOSTED_OCR_MAX_BYTES, HOSTED_OCR_MIME_TYPES, HostedOcrSkipped, ocrEscalationEnabled, type HostedOcrReader } from "./hosted-reader.js";
import { imageTooManyFramesError } from "./image-frames.js";
import { autoImageRenderFirst } from "./page-reader-mode.js";
import { pageReaderReadyNow, pageReaderWarmPolicy } from "./page-reader-warm.js";
import { recordOcrCompute, recordOcrReads } from "./ledger.js";
import { sanitizeVisionPageTables } from "../pipeline/vision-tables-vm.js";
import { OcrRefusedError, resolveOcrMode } from "./mode.js";
import { ladderForbidsVision } from "@docslurp/shared";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";
import { sandboxedOcrProvider, type PageImageReaderProvider } from "../extractors/plugins.js";
import { autoImageReaderCanServe, autoImageReaderFor, pageReaderImageBounds, ocrPageReaderKeepFrames, ocrPageReaderMode, readOcrPagesWithConfiguredReader, type PageReaderSummary } from "./page-reader.js";
import { settleShortReads, splitShortReads } from "./short-reads.js";

export interface OcrDocumentInput {
  runner: Pick<CommandRunner, "run" | "sandboxedOcrRead" | "localOcrRead">;
  /** The run state: its usage ledger, and its run (tenant scope and cost cap) for the page reader, which never reads without it. */
  state: Pick<WorkflowState, "usageLedger"> & { run?: WorkflowState["run"] };
  checkpointStorage?: OcrCheckpointStorage;
  /** Recovery gets one VM recogniser pass, without escalating back to a page model. */
  recogniserOnly?: boolean;
  documentId: string;
  /** Stored file (private temp copy); never decoded on the host. */
  source: string;
  kind: "image" | "pdf";
  /** The stored file's MIME type, for hosted mode. */
  mimeType?: string | null;
  pages?: number[];
  languageSetting?: string;
  /** Hosted reader for escalation (vm/local) and for hosted mode; absent disables both. */
  hostedReader?: HostedOcrReader | null;
  stage: string;
  /**
   * Called with the frames the boundary read, after the frame cap check and before any page is charged or escalated: an
   * image's page basis and spend authorization (image-frames.ts). A throw refuses the document with nothing charged.
   */
  beforeCharging?: (frames: number) => Promise<void>;
  /**
   * An image's frames the run can pay for (image-frames.ts affordableImageFrames), asked before the read starts: the boundary
   * reads no more. When the image had more frames than that, refuseUnfundedFrames refuses it (the run left paused) and nothing
   * is charged.
   */
  frameBudget?: (max: number) => Promise<number>;
  /** Refuses an image with more frames than `frameBudget` funded (image-frames.ts refuseUnfundedImageFrames); never returns. */
  refuseUnfundedFrames?: (budget: number) => Promise<never>;
  /** Ask the boundary for a bounded rendition of every frame (visual indexing); returned as bytes on each page. */
  rendition?: { maxLongEdge: number; maxBytes: number };
  /** The PDF's measured shape (SandboxedOcrJob.pdfShape): host routing only. */
  pdfShape?: "scanned" | "mixed";
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface OcrDocumentPage {
  pageNumber: number;
  text: string;
  reader: string;
  /** The recogniser's mean confidence for the page in [0, 1], when it reported one and its read was kept. */
  confidence?: number | null;
  /** Why an escalation candidate kept its first read (escalation.ts). */
  escalationHeld?: "capped" | "unfunded";
  /** The boundary's validated rendition of the frame (raw RGB with its header), read before its scratch directory is removed. */
  rendition?: { bytes: Buffer; width: number; height: number };
  /** The frame's decoded pixel size (page area equivalents of an uploaded image). */
  sourceWidth?: number;
  sourceHeight?: number;
  /** Long ruling strokes the boundary counted on the frame (table routing evidence), when it counted them. */
  rulings?: { horizontal: number; vertical: number };
}

export interface OcrDocumentResult {
  mode: "vm" | "local" | "hosted";
  pages: OcrDocumentPage[];
  /** Pages charged as Rich reads by this call. */
  chargedPages: number[];
  truncatedFrames: boolean;
  /** Requested pages the boundary did not reach (past its frame cap); the caller fails them. */
  unreadPages: number[];
  escalation: EscalationSummary | null;
  /** The page reader's work on this document (DOCSLURP_OCR_PAGE_READER); absent when it is off. */
  pageReader?: PageReaderSummary | null;
}

/** True when the run's quality forbids a Vision read of a page (Fastest: the ladder never reaches the intelligent rung). */
export function runForbidsModelReads(run: { pipeline?: unknown } | null | undefined): boolean {
  if (!run?.pipeline) return false;
  return ladderForbidsVision(run.pipeline as Parameters<typeof ladderForbidsVision>[0]);
}

/** Off unless the operator turns it on and the VM provider can render without reading. */
function imageRenderFirstEnabled(env: NodeJS.ProcessEnv): boolean {
  return autoImageRenderFirst(env) && sandboxedOcrProvider()?.supportsRenderOnly === true;
}

export async function ocrDocument(input: OcrDocumentInput): Promise<OcrDocumentResult> {
  const env = input.env ?? process.env;
  const mode = resolveOcrMode(env);
  if (mode === "off") throw new OcrRefusedError("OCR is off (DOCSLURP_OCR_MODE=off)", "off");
  // Hosted mode is the operator's OCR engine (one flat Scan page per read), so Fastest keeps it.
  if (mode === "hosted") return await hostedDocument(input);
  let outcome: OcrReadOutcome | null = null;
  // Only primary image extraction can use the Auto scan reader. Recovery stays recogniser-only and
  // a capped ladder never enables hosted escalation, even when the image reader is on.
  const modelReadsForbidden = input.recogniserOnly === true || runForbidsModelReads(input.state.run);
  const autoReader = input.kind === "image" && input.stage === "extract-markdown" && mode === "vm"
    && !input.recogniserOnly ? autoImageReaderFor(input.state.run, env) : null;
  const autoImage = autoReader !== null;
  const pageReaderMode = modelReadsForbidden && !autoImage ? "off" : ocrPageReaderMode(env);
  const hostedEscalation = !modelReadsForbidden && Boolean(input.hostedReader) && ocrEscalationEnabled(env);
  const keepFrames = ocrPageReaderKeepFrames(pageReaderMode);
  const reader = keepFrames && (modelReadsForbidden ? autoReader : pageImageReaderProvider());
  const limits = reader ? pageReaderImageBounds(reader, env) : null;
  const readerPng = limits && limits.maxBytes >= 65536 && limits.maxLongEdgePx >= 256
    ? { maxLongEdge: limits.maxLongEdgePx, maxBytes: limits.maxBytes } : null;
  const budget = input.kind === "image" && input.frameBudget ? Math.max(1, Math.min(OCR_DEFAULT_MAX_FRAMES, await input.frameBudget(OCR_DEFAULT_MAX_FRAMES))) : null;
  const run = input.state.run;
  const orientation = mode === "vm" && input.kind === "pdf" ? ocrOrientationPolicy(input.pdfShape, env) : null;
  const checkpoint = mode === "vm" && input.checkpointStorage && run ? await baseOcrCheckpoint({
    storage: input.checkpointStorage, state: input.state, scope: [run.orgId ?? run.userId, run.userId, run.id],
    documentId: input.documentId, stage: input.stage, source: input.source, signal: input.signal,
    settings: { kind: input.kind, pages: input.pages ?? null, language: effectiveOcrLanguageSetting(input.languageSetting, env),
      maxLongEdge: ocrMaxLongEdge(env), models: [...pinnedOcrModelEntries()], budget, hostedEscalation, pageReaderMode, keepFrames, readerPng, rendition: input.rendition ?? null,
      ...(orientation ? { orientation } : {}) },
  }) : null;
  try {
    outcome = await checkpoint?.load() ?? null;
    const reused = outcome !== null;
    // Reader first (DOCSLURP_AUTO_IMAGE_RENDER_FIRST): only while the reader can take the page now, so a cold or capped reader
    // never costs a render before the recogniser's read. Anything but an accepted read goes on below, exactly as without it.
    const readerFirst = !reused && autoImage && modelReadsForbidden && !input.pages && keepFrames === "all"
      && imageRenderFirstEnabled(env)
      && await autoImageReaderCanServe({ state: input.state, documentId: input.documentId }, env)
      ? await readImageReaderFirst(input, env, readerPng) : null;
    let chargedPages: number[] = [];
    let recognised: OcrPageRead[] = [];
    let pageReader = readerFirst?.pageReader ?? null;
    if (readerFirst?.outcome) {
      outcome = readerFirst.outcome;
      chargedPages = [1];
    } else {
      outcome ??= await readWithOcr(input.runner, {
        ...(budget !== null && budget < OCR_DEFAULT_MAX_FRAMES ? { maxFrames: budget } : {}),
        source: input.source,
        kind: input.kind,
        ...(input.pages ? { pages: input.pages } : {}),
        ...(input.languageSetting ? { languageSetting: input.languageSetting } : {}),
        escalation: hostedEscalation,
        ...(readerPng ? { readerPng } : {}),
        ...(keepFrames ? { keepFrames } : {}),
        ...(input.rendition ? { rendition: input.rendition } : {}),
        ...(input.kind === "pdf" && input.pdfShape ? { pdfShape: input.pdfShape } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        env,
      });
      // An image with more frames than one file may hold is refused before anything is charged: reading its first frames would
      // publish part of it under a bill that claims the whole file.
      if (input.kind === "image" && outcome.truncatedFrames) {
        if (budget !== null && budget < OCR_DEFAULT_MAX_FRAMES) {
          // The image has more frames than the run can pay for: refused with the run paused, nothing charged.
          if (input.refuseUnfundedFrames) await input.refuseUnfundedFrames(budget);
          throw new Error(`image ${input.documentId} has more frames than the run's credits cover (${budget} funded) and no refusal path`);
        }
        throw imageTooManyFramesError(input.documentId);
      }
      await input.beforeCharging?.(outcome.pages.length);
      if (!reused) await checkpoint?.save(outcome);
      // The recogniser's reads are billed first; an escalation read of the same page is the same Rich page (the ledger sums
      // readers per page), with its own provider cost.
      chargedPages = recordOcrReads(input.state.usageLedger, input.documentId, outcome, {
        stage: input.stage, kind: input.kind, replay: reused,
      });
      recognised = outcome.pages.map((page) => ({ ...page }));
      // The page reader reads first, in its own VM; a page it read leaves escalation, the rest keep the recogniser's text.
      // A reader that already had this image keeps its answer: it is never asked twice in one attempt.
      if (pageReaderMode !== "off" && !readerFirst?.readerTried) {
        pageReader = await readOcrPagesWithConfiguredReader(outcome, {
          autoImage, state: input.state, documentId: input.documentId, ...(input.signal ? { signal: input.signal } : {}),
        }, env);
      }
    }
    if (!reused && autoImage && !readerFirst?.readerTried && pageReader?.skipped["image-refused"] && pageReader.attempted === 0) {
      pageReader = await retryOversizedImage(input, outcome, env, checkpoint) ?? pageReader;
    }
    pageReader = restoreDroppedPages(outcome, recognised, pageReader, input.documentId);
    const escalation = input.hostedReader && hostedEscalation && outcome.pages.some((page) => page.escalation)
      ? await escalateOcrPages(outcome, input.hostedReader, input.documentId, input.signal)
      : null;
    console.log(
      `[ocr] document=${input.documentId} stage=${input.stage} mode=${outcome.mode} engine=${outcome.engine} pages=${outcome.pages.length} ` +
        `charged=${chargedPages.length} wallMs=${outcome.wallMs} cpuMs=${outcome.cpuMs} peakRssKb=${outcome.peakRssKb} truncated=${outcome.truncatedFrames}`,
    );
    const pages: OcrDocumentPage[] = [];
    for (const page of outcome.pages) {
      // The rendition was validated by header and exact size (engine.ts); its bytes are carried as-is.
      const rendition = page.rendition ? { bytes: await readFile(page.rendition.imagePath), width: page.rendition.width, height: page.rendition.height } : undefined;
      if (rendition && input.rendition && rendition.bytes.length > input.rendition.maxBytes) throw new Error("OCR rendition grew past its cap");
      const firstRead = !page.recogniser.startsWith("page-reader:") && !page.recogniser.startsWith("escalated:");
      pages.push({ pageNumber: page.pageNumber, text: page.text, reader: page.recogniser, ...(rendition ? { rendition } : {}),
        ...(firstRead && typeof page.meanConfidence === "number" ? { confidence: page.meanConfidence } : {}),
        ...(page.escalationHeld ? { escalationHeld: page.escalationHeld } : {}),
        ...(page.sourceWidth && page.sourceHeight ? { sourceWidth: page.sourceWidth, sourceHeight: page.sourceHeight } : {}),
        ...(page.rulings ? { rulings: page.rulings } : {}) });
    }
    // A page reader or hosted escalation read may hold model HTML tables: read in the parser VM (one job per document) and rebuilt.
    // Decided from the pages themselves, so pages a reader replaced before a later error in its path are still rebuilt.
    if (escalation || pages.some((page) => page.reader.startsWith("page-reader:"))) await rebuildPageTables(pages, input);
    return {
      mode: outcome.mode,
      pages,
      chargedPages,
      truncatedFrames: outcome.truncatedFrames,
      unreadPages: outcome.unreadPages,
      escalation,
      ...(pageReader ? { pageReader } : {}),
    };
  } finally {
    await outcome?.dispose();
  }
}

/**
 * The long edge to render an image again at when its PNG is over the reader's byte cap, or null when it fits or cannot be
 * made to fit readably. PNG size varies with detail, so scale by the observed byte ratio with 10% edge headroom.
 */
async function smallerRenderEdge(image: NonNullable<OcrPageRead["image"]>, provider: PageImageReaderProvider, env: NodeJS.ProcessEnv): Promise<number | null> {
  const { maxBytes, maxLongEdgePx } = pageReaderImageBounds(provider);
  const edge = Math.max(image.width, image.height);
  const file = await lstat(image.imagePath).catch(() => null);
  if (!file?.isFile() || file.size <= maxBytes) return null;
  const target = Math.floor(Math.min(maxLongEdgePx, edge * Math.sqrt(maxBytes / file.size) * 0.9));
  // Avoid discarding small print on dense images just to meet a byte limit.
  return target < 1200 || target >= edge || target >= ocrMaxLongEdge(env) ? null : target;
}

interface ReaderFirstResult {
  /** The image with the reader's accepted text, already charged; null sends the image to the recogniser. */
  outcome: OcrReadOutcome | null;
  /** The reader was asked (or could not take the image) and is not asked again in this attempt. */
  readerTried: boolean;
  pageReader: PageReaderSummary | null;
}

/**
 * Read a single-frame image with the page reader before any recognition: the VM only decodes and bounds it. A render holds no
 * text, so it is never published, charged or checkpointed: the image leaves here with the reader's accepted text, or takes the
 * recogniser's ordinary path, which re-reads the stored file. Every failure but an abort or a teardown means "not read here",
 * a failed render included: the recogniser's own read then decides whether the VM is down or the input is bad.
 */
async function readImageReaderFirst(input: OcrDocumentInput, env: NodeJS.ProcessEnv, readerPng: { maxLongEdge: number; maxBytes: number } | null): Promise<ReaderFirstResult> {
  const { documentId, state, signal } = input;
  const startedAt = Date.now();
  const render = async (renderEnv: NodeJS.ProcessEnv, rendition: boolean): Promise<OcrReadOutcome | null> => {
    signal?.throwIfAborted();
    try {
      const outcome = await readWithOcr(input.runner, {
        // One frame shows whether the image has more; those take the recogniser's path, which counts and funds every frame.
        ...(readerPng ? { readerPng } : {}),
        renderOnly: true, maxFrames: 1, source: input.source, kind: "image", keepFrames: "all", escalation: false,
        ...(input.languageSetting ? { languageSetting: input.languageSetting } : {}),
        ...(rendition && input.rendition ? { rendition: input.rendition } : {}),
        ...(signal ? { signal } : {}), env: renderEnv,
      });
      recordOcrCompute(state.usageLedger, documentId, outcome, { stage: input.stage, kind: "image", renderOnly: true }, []);
      return outcome;
    } catch (error) {
      rethrowIfTeardown(error);
      if (signal?.aborted) throw error;
      console.warn(`[ocr] reader-first render failed document=${documentId}: ${formatLogError(error)}`);
      return null;
    }
  };
  const missed = (reason: string, readerTried = false, pageReader: PageReaderSummary | null = null): ReaderFirstResult => {
    console.log(`[ocr] reader-first document=${documentId} result=fallback reason=${reason} ms=${Date.now() - startedAt}`);
    return { outcome: null, readerTried, pageReader };
  };
  let kept: OcrReadOutcome | null = null;
  let smaller: OcrReadOutcome | null = null;
  try {
    const rendered = kept = await render(env, true);
    if (!rendered) return missed("render-failed");
    const page = rendered.pages[0];
    if (rendered.truncatedFrames || rendered.pages.length !== 1 || page?.pageNumber !== 1) return missed("multiple-frames");
    // A blank frame has no image: the recogniser's path publishes and charges it as it always did.
    if (!page.image) return missed("no-image");
    const provider = autoImageReaderFor(state.run, env);
    if (!provider) return missed("no-reader");
    // A provider can route to hosts that ignore the fitting hint. Check the returned pixels.
    const target = await smallerRenderEdge(page.image, provider, env);
    if (target !== null) {
      smaller = await render({ ...env, DOCSLURP_OCR_MAX_LONG_EDGE: String(target) }, false);
      const fitted = smaller?.pages[0];
      if (!smaller || smaller.pages.length !== 1 || !fitted?.image || fitted.sourceWidth !== page.sourceWidth || fitted.sourceHeight !== page.sourceHeight) {
        return missed("resize-failed", true);
      }
    }
    // The reader charges the page it reads, so the frame is funded first.
    await input.beforeCharging?.(1);
    const sent = smaller ?? rendered;
    const runReader = () => readOcrPagesWithConfiguredReader(sent, { autoImage: true, state, documentId, ...(signal ? { signal } : {}) }, env);
    let pageReader = await runReader();
    signal?.throwIfAborted();
    const read = sent.pages[0]!;
    // One transient retry before falling back to the flat CPU recogniser: a single remote reader hiccup
    // otherwise degrades complex images to flat OCR. Retry only an explicit allowlist of transient reasons
    // (never `job-refused`, `refused`, `oversized`, `invalid`, or empty/declined reads); policy, funding,
    // spend-check, OCR refusal, teardown and abort errors throw above and propagate fail-closed.
    const transientReasons = new Set(["timeout", "vm-lost", "job-failed", "invalid-response", "missing", "capacity"]);
    if (pageReader && pageReader.replaced === 0 && pageReader.attempted > 0) {
      const transientFailure = Object.entries(pageReader.failed).some(([reason, count]) => count > 0 && transientReasons.has(reason));
      if (transientFailure && !signal?.aborted) {
        console.warn(`[ocr] reader-first retrying transient failure document=${documentId} failed=${JSON.stringify(pageReader.failed)}`);
        const retry = await runReader();
        signal?.throwIfAborted();
        if (retry && (retry.attempted > 0 || retry.replaced > 0)) pageReader = retry;
      }
    }
    if (pageReader?.replaced !== 1 || !read.recogniser.startsWith("page-reader:")) {
      // Only a local refusal can leave a different, fitted recognition PNG worth offering.
      const refusedLocally = sandboxedOcrProvider()?.readerPng && readerPng && pageReader?.attempted === 0 && pageReader.skipped["image-refused"];
      return missed("not-read", !refusedLocally, pageReader);
    }
    // The full-size render keeps its dimensions, rulings and rendition; only the text comes from the smaller one.
    page.text = read.text;
    page.recogniser = read.recogniser;
    await checkShortImageRead(input, page, env);
    console.log(`[ocr] reader-first document=${documentId} result=read resized=${target ?? 0} ms=${Date.now() - startedAt}`);
    kept = null;
    return { outcome: rendered, readerTried: true, pageReader };
  } finally {
    await smaller?.dispose();
    await kept?.dispose();
  }
}

/**
 * Undo a reader's near-empty read of a page the recogniser had already read: its text goes back, by the rule of
 * short-reads.ts. Images are read without the stricter word comparison, which refuses good tables and formulas.
 */
function restoreDroppedPages(outcome: OcrReadOutcome, recognised: readonly OcrPageRead[], summary: PageReaderSummary | null, documentId: string): PageReaderSummary | null {
  const { short } = splitShortReads<OcrDocumentPage>(outcome.pages.map((page) => ({ pageNumber: page.pageNumber, text: page.text, reader: page.recogniser })));
  let restored = 0;
  for (const original of recognised) {
    const read = short.get(original.pageNumber);
    if (!read || original.recogniser.startsWith("page-reader:")) continue;
    const [kept] = settleShortReads(new Map([[original.pageNumber, read]]), [{ pageNumber: original.pageNumber, text: original.text,
      reader: original.recogniser, confidence: original.meanConfidence }], `[ocr] image document=${documentId}`);
    const page = outcome.pages.find((candidate) => candidate.pageNumber === original.pageNumber);
    if (!page || kept === read) continue;
    page.text = original.text;
    page.recogniser = original.recogniser;
    page.escalation = original.escalation;
    restored += 1;
  }
  return summary && restored ? { ...summary, replaced: Math.max(0, summary.replaced - restored), empty: summary.empty + restored } : summary;
}

/**
 * A short first read of an image is a nearly empty image or one the reader dropped: the recogniser reads it too, and the
 * fuller read stands, as for a scanned PDF page (short-reads.ts). The page is already charged once, so this adds compute
 * only. The check is optional: when the recogniser cannot run, the reader's text stands.
 */
async function checkShortImageRead(input: OcrDocumentInput, page: OcrPageRead, env: NodeJS.ProcessEnv): Promise<void> {
  const { short } = splitShortReads<OcrDocumentPage>([{ pageNumber: page.pageNumber, text: page.text, reader: page.recogniser }]);
  if (!short.size) return;
  const { documentId, signal } = input;
  let second: OcrReadOutcome | null = null;
  try {
    second = await readWithOcr(input.runner, {
      source: input.source, kind: "image", maxFrames: 1, escalation: false,
      ...(input.languageSetting ? { languageSetting: input.languageSetting } : {}),
      ...(signal ? { signal } : {}), env,
    });
    recordOcrCompute(input.state.usageLedger, documentId, second, { stage: input.stage, kind: "image" }, []);
    const recognised = second.pages.find((read) => read.pageNumber === page.pageNumber);
    if (!recognised) return;
    const [kept] = settleShortReads(short, [{ pageNumber: page.pageNumber, text: recognised.text, reader: recognised.recogniser,
      confidence: recognised.meanConfidence }], `[ocr] image document=${documentId}`);
    if (kept?.reader !== recognised.recogniser) return;
    page.text = recognised.text;
    page.recogniser = recognised.recogniser;
    page.meanConfidence = recognised.meanConfidence;
  } catch (error) {
    rethrowIfTeardown(error);
    if (signal?.aborted) throw error;
    console.warn(`[ocr] short-read-check-skipped document=${documentId} pages=${page.pageNumber} reason=${formatLogError(error)}`);
  } finally {
    await second?.dispose();
  }
}

/**
 * One smaller render of a single uploaded image whose VM PNG was too large to send. The normal reader checks still apply.
 * Only a successful model read replaces text. Keep the original OCR, dimensions, rulings and rendition otherwise.
 */
async function retryOversizedImage(
  input: OcrDocumentInput,
  original: OcrReadOutcome,
  env: NodeJS.ProcessEnv,
  checkpoint: Awaited<ReturnType<typeof baseOcrCheckpoint>> | null,
): Promise<PageReaderSummary | null> {
  const first = original.pages[0];
  if (input.kind !== "image" || input.pages || original.mode !== "vm" || original.pages.length !== 1 ||
      first?.pageNumber !== 1 || !first.image || !first.sourceWidth || !first.sourceHeight) return null;
  const provider = autoImageReaderFor(input.state.run, env);
  if (!provider) return null;
  const target = await smallerRenderEdge(first.image, provider, env);
  if (target === null) return null;
  const edge = Math.max(first.image.width, first.image.height);

  const { documentId, state, signal } = input;
  signal?.throwIfAborted();
  const run = state.run;
  if (pageReaderWarmPolicy(provider, env) && (!run?.orgId || !pageReaderReadyNow(provider, { orgId: run.orgId, runId: run.id }, "[ocr]"))) return null;
  const renderOnly = imageRenderFirstEnabled(env);
  let smaller: OcrReadOutcome;
  try {
    smaller = await readWithOcr(input.runner, {
      ...(renderOnly ? { renderOnly: true as const } : {}), source: input.source, kind: "image", maxFrames: 1, keepFrames: "all", escalation: false,
      ...(input.languageSetting ? { languageSetting: input.languageSetting } : {}),
      ...(signal ? { signal } : {}), env: { ...env, DOCSLURP_OCR_MAX_LONG_EDGE: String(target) },
    });
  } catch (error) {
    rethrowIfTeardown(error);
    if (signal?.aborted) throw error;
    console.warn(`[ocr] reader resize failed document=${documentId}; keeping original OCR`, formatLogError(error));
    return null;
  }
  try {
    recordOcrCompute(state.usageLedger, documentId, smaller, { stage: input.stage, kind: input.kind, renderOnly }, []);
    const page = smaller.pages[0];
    if (smaller.mode !== "vm" || smaller.truncatedFrames || smaller.pages.length !== 1 || page?.pageNumber !== 1 ||
        !page.image || page.sourceWidth !== first.sourceWidth || page.sourceHeight !== first.sourceHeight) return null;
    // A publication retry replays the original recogniser result with the smaller VM PNG. It never runs
    // OCR again, even when this attempt could not fit the frame. No model response enters this checkpoint.
    try {
      await checkpoint?.save({ ...original, pages: [{ ...first, image: page.image }] });
    } catch (error) {
      rethrowIfTeardown(error);
      signal?.throwIfAborted();
      // The first checkpoint is durable. Do not make a reader call we cannot replay.
      console.warn(`[ocr] resized checkpoint unavailable document=${documentId}, keeping original OCR`, formatLogError(error));
      return null;
    }
    const result = await readOcrPagesWithConfiguredReader(smaller, {
      autoImage: true, state, documentId, ...(signal ? { signal } : {}),
    }, env);
    if (result?.replaced === 1) {
      first.text = page.text;
      first.recogniser = page.recogniser;
      first.escalation = null;
    }
    console.log(`[ocr] reader resize document=${documentId} edge=${edge} target=${target} replaced=${result?.replaced ?? 0}`);
    return result;
  } finally {
    await smaller.dispose();
  }
}

/** Hosted mode: the stored image, as uploaded, read by the hosted model. Anything needing host decoding is refused. */
async function hostedDocument(input: OcrDocumentInput): Promise<OcrDocumentResult> {
  const mimeType = (input.mimeType ?? "").toLowerCase();
  if (input.kind !== "image" || !HOSTED_OCR_MIME_TYPES.has(mimeType)) {
    console.error(`[ocr] hosted-refused document=${input.documentId} kind=${input.kind} mime=${mimeType || "unknown"}: hosted OCR sends stored PNG, JPEG or WebP only; nothing is rendered on the host`);
    throw new OcrRefusedError("DOCSLURP_OCR_MODE=hosted reads stored PNG, JPEG or WebP images only; this page would need host rendering", "hosted-format");
  }
  const size = (await lstat(input.source)).size;
  if (size > HOSTED_OCR_MAX_BYTES) throw new OcrRefusedError(`hosted OCR refuses images over ${HOSTED_OCR_MAX_BYTES} bytes`, "hosted-size");
  if (!input.hostedReader) throw new OcrRefusedError("DOCSLURP_OCR_MODE=hosted has no hosted reader here", "hosted-unavailable");
  try {
    const read = await input.hostedReader.read({ documentId: input.documentId, pageNumber: 1, imagePath: input.source, mimeType }, "hosted-ocr", input.signal);
    const pages = [{ pageNumber: 1, text: read.text, reader: `hosted:${read.model}` }];
    await rebuildPageTables(pages, input);
    return { mode: "hosted", pages, chargedPages: [1], truncatedFrames: false, unreadPages: [], escalation: null };
  } catch (error) {
    if (error instanceof HostedOcrSkipped) throw new OcrRefusedError(`hosted OCR refused: ${error.message}`, `hosted-${error.reason}`);
    throw error;
  }
}

/** Model HTML tables in the document's page texts, rebuilt from the parser VM's typed reading (in place). */
async function rebuildPageTables(pages: Array<{ text: string }>, input: OcrDocumentInput): Promise<void> {
  const { texts, stats } = await sanitizeVisionPageTables(pages.map((page) => page.text), input.runner, { documentId: input.documentId, ...(input.signal ? { signal: input.signal } : {}) });
  pages.forEach((page, index) => { page.text = texts[index]!; });
  if (stats.pages) console.log(`[vision-tables] document=${input.documentId} pages=${stats.pages} tables=${stats.tables} escapedPages=${stats.escapedPages} rawRegions=${stats.rawRegions}${stats.rawRegions ? ` rawReasons=${JSON.stringify(stats.rawReasons)}` : ""} vmCalls=${stats.vmCalls} vmMs=${stats.vmMs}`);
}
