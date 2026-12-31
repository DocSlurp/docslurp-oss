/*
 * Page reader: an optional second read of OCR'd pages by an extractor plugin's `pageImageReader` provider, in its own
 * isolated VM, before the hosted escalation reader (docs/extraction/ocr.md, "Page reader").
 *
 * - Off unless the operator sets DOCSLURP_OCR_PAGE_READER (`escalation`: the pages escalation would read; `all`: every
 *   page the boundary read). With the flag on, the worker refuses to start without a ready provider or outside the `vm` and
 *   `local` OCR modes.
 * - The reader only sees PNGs the OCR boundary wrote. The host re-checks each by signature and size (never decoding pixels)
 *   and sends paths under an explicit tenant scope (organization and run); a run without an organization is never sent.
 * - Every answer is untrusted: a malformed job response is rejected whole and its pages keep the recogniser's text.
 * - A failed or refused job never fails a page or a document, and never moves the read to the worker host or a weaker
 *   boundary: its pages keep the recogniser's text and stay hosted escalation candidates.
 * - Provider cost is recorded on the usage ledger (`ocr-page-reader`, 0 credits); the page itself is one OCR page,
 *   charged once per run like the recogniser read of it.
 */
import { formatLogError } from "@docslurp/shared/error-details";
import { setTimeout as delay } from "node:timers/promises";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { ladderForbidsVision, pageCredits, poolMemberForBackend, priceAiUsageEvent, speedBoostMultiplier } from "@docslurp/shared";

import {
  autoScanPageImageReaderProvider,
  PAGE_IMAGE_READ_FAILURES,
  pageImageReaderProvider,
  pageReaderCostComplete,
  pageReaderGaveWayBeforeCompute,
  pageReaderJobFailureOf,
  pageReaderUsageOf,
  type PageImageReadFailure,
  type PageImageReadJob,
  type PageImageReadResult,
  type PageImageReaderProvider,
} from "../extractors/plugins.js";
import type { UsageEvent } from "../models.js";
import { modelImageTarget } from "../lib/raster-fit.js";
import { collapseRunawayRepeats } from "../lib/runaway-repeats.js";
import { costCapPagesRemaining, isCostCapExceeded, reserveCostCapCents } from "../pipeline/checkpoints.js";
import { RunPolicyError } from "../lib/document-failure.js";
import { SpendCheckUnavailableError } from "../db/spend-check.js";
import { UnfundedPagesError } from "../pipeline/page-basis.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { OCR_PAGE_READ_METRICS } from "../pipeline/usage-ledger.js";
import { rethrowIfTeardown } from "../sandbox/teardown-breaker.js";
import type { OcrPageRead, OcrReadOutcome } from "./engine.js";
import { OcrRefusedError } from "./mode.js";
import { processPageReaderOrgBudget, type PageReaderOrgBudget } from "./page-reader-budget.js";
import { logPageReaderWarmSummary, pageReaderReadyNow, pageReaderWarmGate, pageReaderWarmPolicy, recordPageReaderWarmRouting, releasePageReaderWarmReservation } from "./page-reader-warm.js";
import { visionPageReaderRegionAllowed } from "../stages/vision-page-reader.js";
import { autoScanPageReaderTableMode, autoScanPageReaderWarmMinPages, autoScanReadSetAside, autoScanReaderAllows, ocrPageReaderMaxPages, ocrPageReaderMode, ocrPageReaderOrgDailyMaxCostCents, OCR_PAGE_READER_METRIC, pageReaderAllowedForPrivacy, runCarriesCostCap, type OcrPageReaderMode } from "./page-reader-mode.js";

export * from "./page-reader-mode.js";

export interface PageReaderSummary {
  /** The reader's mode for this route (`escalation` / `all` for OCR, `all` for vision transcription). */
  mode: string;
  provider: string;
  /** The ocr capability pool member of `provider` (capability-pools.ts poolMemberId), when registered. */
  poolMemberId?: string;
  /** Pages sent to the provider. */
  attempted: number;
  /** Pages whose text the reader replaced. */
  replaced: number;
  /** Pages the reader answered with no text (the recogniser's read stands). */
  empty: number;
  /** Pages the reader declined before reading them (a table found by its pre-read check; `declineTables` jobs only). */
  declined?: number;
  /** Pages sent but not read, by reason (provider failures, `job-failed`, `job-refused`, `invalid-response`, `missing`). */
  failed: Record<string, number>;
  /**
   * Candidate pages never sent, by reason (`no-scope`, `budget`, `cost-cap`, `org-daily-cost-cap`, `budget-ledger-unavailable`,
   * `image-refused`, `reader-capacity`: the reader gave way at its capacity earlier for this document in this run).
   */
  skipped: Record<string, number>;
  jobs: number;
  /** Failed jobs whose daily reader budget reservation was released (a give-way before any compute ran). */
  released?: number;
  inputTokens: number;
  outputTokens: number;
}

export interface PageReaderContext {
  state: Pick<WorkflowState, "usageLedger"> & {
    run?: Pick<WorkflowState["run"], "id" | "orgId" | "projectId" | "spentCents" | "pipeline">;
    /** The fleet-wide org daily ledger (page-reader-budget.ts): null refuses every job; absent (store-less runs) counts in this process. */
    pageReaderBudget?: PageReaderOrgBudget | null;
  };
  documentId: string;
  mode: string;
  maxPages: number;
  /** Provider cost (cents) one organization's reader jobs may commit per UTC day (DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS). */
  orgDailyMaxCostCents?: number;
  signal?: AbortSignal;
}

/** No page reports more tokens than this; a larger count is not a real read (a provider bug or a hostile VM). */
export const MAX_PAGE_READER_TOKENS_PER_PAGE = 100_000;
/** Longest edge and pixel count a page PNG may report when the host has no exact size to expect (a rendered page). */
export const PAGE_READER_MAX_EDGE_PX = 10_000;
export const PAGE_READER_MAX_PIXELS = 40_000_000;

/**
 * The bounds a reader's PNG must meet: the provider's own byte cap and edge, each clamped to the global model image caps
 * (modelImageTarget: DOCSLURP_VISION_IMAGE_MAX_BYTES and DOCSLURP_VISION_RASTER_MAX_LONG_EDGE). Renders for a reader are
 * requested at this edge, so the VM writes a bounded PNG; a PNG still over either bound is refused and keeps its fallback.
 */
export function pageReaderImageBounds(provider: Pick<PageImageReaderProvider, "maxImageBytes" | "maxLongEdgePx">, env: NodeJS.ProcessEnv = process.env): { maxBytes: number; maxLongEdgePx: number } {
  const target = modelImageTarget(provider.maxLongEdgePx, env);
  return { maxBytes: Math.min(provider.maxImageBytes, target.maxBytes), maxLongEdgePx: target.targetLongEdgePx };
}

/** Markdown from the boundary without NUL and other C0 control characters (tab, newline and carriage return stay). */
export function stripControlCharacters(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/**
 * Pages of each document the reader has been sent in this worker, per run state (the per-document budget across the
 * document's OCR batches and vision reads). Keyed by the run's usage ledger, so it lives exactly as long as the activity's state.
 */
const pagesSent = new WeakMap<object, Map<string, number>>();

/**
 * Documents whose reader job failed with `capacity` in this run state, per provider: their remaining pages go to the
 * caller's fallback without another job, so one document cannot set off a give-way per page batch. Keyed like pagesSent.
 */
const capacityStopped = new WeakMap<object, Set<string>>();

function capacityKey(provider: PageImageReaderProvider, documentId: string): string {
  return `${provider.id}\u0000${documentId}`;
}

function readerCapacityStopped(ledger: object, provider: PageImageReaderProvider, documentId: string): boolean {
  return capacityStopped.get(ledger)?.has(capacityKey(provider, documentId)) === true;
}

/**
 * Backstop on the provider's no-compute assertion: at most this many give-way releases per organization per UTC day in one
 * worker process. Past it, a give-way settles at its reservation again, so a plugin that wrongly asserts no compute cannot
 * keep failed-job spend outside the daily cap.
 */
export const PAGE_READER_MAX_RELEASES_PER_ORG_DAY = 200;
const releasesByOrgDay = new Map<string, number>();

/** Take one of the organization's releases for today; false when the backstop is spent. */
function takeRelease(orgId: string, now = new Date()): boolean {
  const day = now.toISOString().slice(0, 10);
  for (const key of releasesByOrgDay.keys()) if (!key.startsWith(`${day}\u0000`)) releasesByOrgDay.delete(key);
  const key = `${day}\u0000${orgId}`;
  const used = releasesByOrgDay.get(key) ?? 0;
  if (used >= PAGE_READER_MAX_RELEASES_PER_ORG_DAY) return false;
  releasesByOrgDay.set(key, used + 1);
  return true;
}

/** Tests only: forget the per-organization release counts. */
export function resetPageReaderReleasesForTest(): void {
  releasesByOrgDay.clear();
}

function stopReaderForCapacity(ledger: object, provider: PageImageReaderProvider, documentId: string): void {
  let stopped = capacityStopped.get(ledger);
  if (!stopped) capacityStopped.set(ledger, (stopped = new Set()));
  stopped.add(capacityKey(provider, documentId));
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  if (by > 0) map[key] = (map[key] ?? 0) + by;
}

/** A PNG's signature and IHDR size, within `maxBytes`, read without decoding pixels. Null when it is not that PNG. */
export async function checkedPng(file: string, maxBytes: number): Promise<{ width: number; height: number } | null> {
  const { bytes, png } = await inspectReaderPng(file);
  return bytes !== undefined && bytes <= maxBytes ? png : null;
}

async function inspectReaderPng(file: string) {
  const info = await lstat(file).catch(() => null);
  const bytes = info?.isFile() ? info.size : undefined;
  return { bytes, png: bytes !== undefined && bytes >= 33 ? await readReaderHeader(file) : null };
}

async function readReaderHeader(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return null;
  try {
    const head = Buffer.alloc(24);
    const { bytesRead } = await handle.read(head, 0, 24, 0);
    if (bytesRead < 24) return null;
    if (!head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return null;
    if (head.readUInt32BE(8) !== 13 || head.toString("latin1", 12, 16) !== "IHDR") return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Validate one job's response against the keys sent. Throws (the whole job is rejected) on anything malformed: not an
 * array, an unknown or repeated key, a status or failure reason outside the contract, Markdown that is not a string or is
 * over the provider's byte cap, or token counts that are not non-negative integers.
 */
export function validatePageReadResults(raw: unknown, keys: ReadonlySet<string>, maxMarkdownBytes: number, options: { declineTables?: boolean } = {}): Map<string, PageImageReadResult> {
  if (!Array.isArray(raw)) throw new Error("results is not an array");
  if (raw.length > keys.size) throw new Error(`results has ${raw.length} entries for ${keys.size} pages`);
  const out = new Map<string, PageImageReadResult>();
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object") throw new Error(`result ${index} is not an object`);
    const record = item as Record<string, unknown>;
    const key = record.key;
    if (typeof key !== "string" || !keys.has(key)) throw new Error(`result ${index} has an unknown key`);
    if (out.has(key)) throw new Error(`result ${index} repeats a key`);
    if (record.status === "read") {
      if (typeof record.markdown !== "string") throw new Error(`result ${index} markdown is not a string`);
      if (Buffer.byteLength(record.markdown, "utf8") > maxMarkdownBytes) throw new Error(`result ${index} markdown exceeds ${maxMarkdownBytes} bytes`);
      for (const field of ["inputTokens", "outputTokens"] as const) {
        if (record[field] !== undefined && !isCount(record[field])) throw new Error(`result ${index} ${field} is not a non-negative integer`);
        if ((record[field] as number | undefined ?? 0) > MAX_PAGE_READER_TOKENS_PER_PAGE) throw new Error(`result ${index} ${field} is over ${MAX_PAGE_READER_TOKENS_PER_PAGE}`);
      }
      out.set(key, {
        key, status: "read", markdown: record.markdown,
        ...(record.inputTokens !== undefined ? { inputTokens: record.inputTokens as number } : {}),
        ...(record.outputTokens !== undefined ? { outputTokens: record.outputTokens as number } : {}),
      });
    } else if (record.status === "failed") {
      if (typeof record.reason !== "string" || !(PAGE_IMAGE_READ_FAILURES as readonly string[]).includes(record.reason)) {
        throw new Error(`result ${index} has an unknown failure reason`);
      }
      out.set(key, { key, status: "failed", reason: record.reason as PageImageReadFailure });
    } else if (record.status === "declined") {
      // Only a job that offered it (declineTables) may be answered this way, and only for a table.
      if (!options.declineTables || record.reason !== "table") throw new Error(`result ${index} declines a page the job did not offer`);
      out.set(key, { key, status: "declined", reason: "table" });
    } else {
      throw new Error(`result ${index} has an unknown status`);
    }
  }
  return out;
}

const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/**
 * Record the provider's usage events at provider cost, 0 credits: the metric, model and scope are the host's, never the
 * provider's (a provider can never record a billable unit charge or another tenant's scope). Returns the tokens recorded.
 */
function recordProviderUsage(
  events: unknown,
  provider: PageImageReaderProvider,
  ctx: PageReaderContext,
  metric: string,
  details: { pages: number; outcome: "completed" | "failed" },
): { inputTokens: number; outputTokens: number; costCents: number } {
  const totals = { inputTokens: 0, outputTokens: 0, costCents: 0 };
  if (!Array.isArray(events)) return totals;
  const run = ctx.state.run!;
  // Bounded by the pages the job carried: a provider cannot inflate token telemetry or the ledger past that.
  const tokenCap = details.pages * MAX_PAGE_READER_TOKENS_PER_PAGE;
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const event = raw as Partial<UsageEvent>;
    const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
    const inputTokens = Math.min(tokenCap, Math.floor(number(event.inputTokens)));
    const outputTokens = Math.min(tokenCap, Math.floor(number(event.outputTokens)));
    const costCents = number(event.costCents);
    totals.costCents += costCents;
    totals.inputTokens += inputTokens;
    totals.outputTokens += outputTokens;
    const priced = priceAiUsageEvent({
      provider: typeof event.provider === "string" && SAFE_LABEL.test(event.provider) ? event.provider : `page-reader:${provider.id}`,
      model: provider.model,
      metric,
      amount: number(event.amount) || details.pages,
      unit: typeof event.unit === "string" && SAFE_LABEL.test(event.unit) ? event.unit : "page",
      costCents,
      inputTokens,
      outputTokens,
      metadata: {
        orgId: run.orgId,
        runId: run.id,
        ...(run.projectId ? { projectId: run.projectId } : {}),
        documentId: ctx.documentId,
        purpose: metric,
        reader: provider.id,
        // The ocr capability pool member this reader serves (capability-pools.ts poolMemberId), for per-page records.
        ...(poolMemberForBackend("ocr", provider.id) ? { poolMemberId: poolMemberForBackend("ocr", provider.id)!.id } : {}),
        pages: details.pages,
        outcome: details.outcome,
        costSource: event.metadata?.costSource === "estimate" ? "estimate" : "provider",
        ...(event.metadata?.costSource === "estimate" && number(event.metadata.startupCostCents) > 0
          ? { startupCostCents: Math.min(costCents, number(event.metadata.startupCostCents)) } : {}),
      },
    });
    ctx.state.usageLedger.enqueue({ ...priced, id: randomUUID() });
  }
  return totals;
}

/** The reason a job's rejection carries: explicit refusal, standalone abort, typed provider failure, or generic failure. */
function jobFailureReason(error: unknown): string {
  if ((error as { ocrRefused?: unknown } | null)?.ocrRefused === true) return "job-refused";
  if (error instanceof Error && error.name === "AbortError") return "aborted";
  return pageReaderJobFailureOf(error) ?? "job-failed";
}

function release(sent: Map<string, number>, documentId: string, pages: number): void {
  sent.set(documentId, Math.max(0, (sent.get(documentId) ?? 0) - pages));
}

/** Pages of `documentId` the reader may still be sent in this run state (the per-document budget, `maxPages`). */
export function pageReaderPagesRemaining(ledger: object, documentId: string, maxPages: number): number {
  return Math.max(0, maxPages - (pagesSent.get(ledger)?.get(documentId) ?? 0));
}

/** Skip reasons after which no further job of this document (or organization) can be sent now. */
export const PAGE_READER_STOP_REASONS = ["no-scope", "privacy", "budget", "cost-cap", "org-daily-cost-cap", "budget-ledger-unavailable", "no-cost-estimate", "reader-capacity"] as const;

/** One page image the host sends to the reader. */
export interface PageImageInput {
  pageNumber: number;
  imagePath: string;
  /** The exact size the host expects the PNG to report (the OCR boundary's frame). */
  expect?: { width: number; height: number };
}

/** What a reader route (OCR or vision transcription) asks of the shared job loop. */
export interface PageImageReadUse {
  /** Usage event metric, `purpose`, page `readBy` and `[ai-usage]` metric. */
  metric: string;
  /** Log line prefix, e.g. `[ocr] page-reader`. */
  logTag: string;
  /** Refuse a job (skip `no-cost-estimate`) unless the provider estimates a positive, finite cost to reserve. */
  requireCostEstimate?: boolean;
  /** Longest edge a PNG without `expect` may report (default PAGE_READER_MAX_EDGE_PX). */
  maxLongEdgePx?: number;
  /** Send jobs marked `requireReady` (warm start, page-reader-warm.ts): the provider never boots or waits for a reader for them. */
  requireReady?: boolean;
  /** Gate OCR jobs on the run's warm reader after validating their images and reserving the document's pages. */
  ocrWarmMinPages?: number;
  /** Permit one alternate ready host for pages the first host never received. */
  retryUnsentOnAnotherHost?: boolean;
  /** Reject output that does not transcribe usable text before counting or charging it as a read. */
  acceptsText?(text: string, page: PageImageInput): boolean;
  /**
   * Offer the reader to decline pages its pre-read check finds hold a table (PageImageReadJob.declineTables). Declined pages
   * are not read or charged, and keep the caller's fallback; `onDeclined` hears of each.
   */
  declineTables?: boolean;
  onDeclined?(page: PageImageInput): void;
  /** Called for each page that failed due to a provider/job/response error (not clean deferrals or empty reads). */
  onFailed?(page: PageImageInput, reason: string): void;
  /** Called for each page the reader returned non-empty, validated text for, before its page charge. */
  onRead(page: PageImageInput, read: { text: string; inputTokens: number; outputTokens: number }): void;
}

/**
 * The next page charge a read on this route adds to the run's spend, in cents: the charge the usage ledger buffers for it
 * (usage-ledger.ts chargeOcrPage / chargeRichPage), the page class price times the run's speed boost multiplier. The cost
 * cap clamp divides by this and the reservation holds it, so both follow what the ledger bills; page-reader.test.ts
 * compares it with the ledger's own charge on plain and boosted runs. A ledger whose boost cannot be read prices NaN,
 * which funds no page.
 */
export function readerPageChargeCents(ledger: PageReaderContext["state"]["usageLedger"], metric: string): number {
  const option = ledger.optionPageClass?.();
  const base = pageCredits(option ?? (OCR_PAGE_READ_METRICS.has(metric) && ledger.ocrPageClass?.() !== false ? "ocr" : "rich"), 1);
  const boost: unknown = ledger.speedBoost;
  if (typeof boost !== "boolean") return Number.NaN;
  return base * speedBoostMultiplier(boost);
}

/**
 * Pages of this route a run can still be sent under its cost cap right now: Infinity without a cap, else the cap's
 * remaining spend, less what this process holds for reader pages in flight, at the route's next page charge
 * (checkpoints.ts costCapPagesRemaining). Callers use it to skip work (a warm start, renders, an admission) for pages the
 * clamp in readPageImagesWithProvider would not send; that clamp and its hold remain what binds.
 */
export function pageReaderCostCapPagesRemaining(state: PageReaderContext["state"], metric: string): number {
  if (!runCarriesCostCap(state.run?.pipeline)) return Number.POSITIVE_INFINITY;
  return costCapPagesRemaining(state as WorkflowState, readerPageChargeCents(state.usageLedger, metric));
}

/**
 * Send `pages` to `provider` in jobs of at most `maxPagesPerJob`, all under the run's explicit tenant scope (organization
 * and run): never a job without an organization, never pages of another run. Each PNG is re-checked by signature, byte
 * size and header size (never decoded); the per-document page budget, the run cost cap and the organization's daily reader
 * spend admit each job. Every answer is validated whole; a page with text is handed to `use.onRead` and charged as an OCR
 * or Rich page according to the route. Pages not handed to `onRead` were not read, and the caller keeps its own fallback for them.
 */
export async function readPageImagesWithProvider(
  pages: readonly PageImageInput[],
  provider: PageImageReaderProvider,
  ctx: PageReaderContext,
  use: PageImageReadUse,
): Promise<PageReaderSummary> {
  const summary: PageReaderSummary = {
    mode: ctx.mode, provider: provider.id, ...(poolMemberForBackend("ocr", provider.id) ? { poolMemberId: poolMemberForBackend("ocr", provider.id)!.id } : {}), attempted: 0, replaced: 0, empty: 0, failed: {}, skipped: {}, jobs: 0, inputTokens: 0, outputTokens: 0,
  };
  if (!pages.length) return summary;
  const run = ctx.state.run;
  // Never a call without an explicit tenant scope: the provider binds its VM to this organization.
  if (!run?.id || typeof run.orgId !== "string" || !run.orgId) {
    bump(summary.skipped, "no-scope", pages.length);
    console.error(`${use.logTag} skipped document=${ctx.documentId} pages=${pages.length}: the run has no organization scope`);
    return logSummary(summary, ctx, use);
  }
  // Q14: under local-only / strict-privacy only an operator-registered private reader may read the pages; the recogniser's
  // text (or the caller's own fallback) stands otherwise. A run whose pipeline is unknown is treated as restricted.
  if (!readerAllowedForRun(provider, run)) {
    bump(summary.skipped, "privacy", pages.length);
    console.warn(`${use.logTag} skipped document=${ctx.documentId} pages=${pages.length}: the project's privacy mode admits only a registered private reader`);
    return logSummary(summary, ctx, use);
  }
  // The reader gave way at its capacity for this document earlier in the run: its pages go to the fallback, no new job.
  if (readerCapacityStopped(ctx.state.usageLedger, provider, ctx.documentId)) {
    bump(summary.skipped, "reader-capacity", pages.length);
    console.log(`${use.logTag} skipped document=${ctx.documentId} pages=${pages.length}: the reader gave way at its capacity earlier in this run`);
    return logSummary(summary, ctx, use);
  }
  const scope = { orgId: run.orgId, runId: run.id };
  let sent = pagesSent.get(ctx.state.usageLedger);
  if (!sent) pagesSent.set(ctx.state.usageLedger, (sent = new Map()));

  // The provider's caps clamped to the global model image caps (pageReaderImageBounds): no PNG over either is ever sent.
  const bounds = pageReaderImageBounds(provider);
  const maxEdge = Math.min(use.maxLongEdgePx ?? PAGE_READER_MAX_EDGE_PX, bounds.maxLongEdgePx);
  const ready: PageImageInput[] = [];
  for (const page of pages) {
    // Re-checked here against those caps: still a PNG, of the size the host expects, within the edge, never decoded.
    const { png, bytes } = await inspectReaderPng(page.imagePath);
    const reason = bytes === undefined ? "unavailable"
      : !png || !png.width || !png.height ? "invalid-png"
      : page.expect && (png.width !== page.expect.width || png.height !== page.expect.height) ? "dimension-mismatch"
      : png.width * png.height > PAGE_READER_MAX_PIXELS ? "pixels"
      : Math.max(png.width, png.height) > maxEdge ? "edge"
      : bytes > bounds.maxBytes ? "bytes" : null;
    if (reason) {
      bump(summary.skipped, "image-refused");
      console.warn(`${use.logTag} image refused document=${ctx.documentId} page=${page.pageNumber} reason=${reason} ` +
        `bytes=${bytes ?? "unknown"} width=${png?.width ?? "unknown"} height=${png?.height ?? "unknown"} ` +
        `maxBytes=${bounds.maxBytes} maxEdge=${maxEdge} maxPixels=${PAGE_READER_MAX_PIXELS}`);
      continue;
    }
    ready.push(page);
  }
  const allowed = pageReaderPagesRemaining(ctx.state.usageLedger, ctx.documentId, ctx.maxPages);
  if (ready.length > allowed) {
    bump(summary.skipped, "budget", ready.length - allowed);
    console.warn(`${use.logTag} budget spent document=${ctx.documentId} max=${ctx.maxPages}: ${ready.length - allowed} pages are not sent`);
    ready.length = allowed;
  }
  // A cost-capped run sends no more pages than its remaining spend pays for at this route's next page charge, less the
  // pages other batches of this run hold in flight in this process (a page the run already charged still counts one:
  // the bound errs toward fewer reads, never past the cap).
  const capped = runCarriesCostCap(run.pipeline);
  const pageChargeCents = capped ? readerPageChargeCents(ctx.state.usageLedger, use.metric) : 0;
  const funded = capped ? costCapPagesRemaining(ctx.state as WorkflowState, pageChargeCents) : Number.POSITIVE_INFINITY;
  if (ready.length > funded) {
    bump(summary.skipped, "cost-cap", ready.length - funded);
    console.warn(`${use.logTag} cost cap document=${ctx.documentId}: ${ready.length - funded} of ${ready.length} pages are not sent`);
    ready.length = funded;
  }
  if (!ready.length) return logSummary(summary, ctx, use);
  // Reserve before awaiting the warm gate so concurrent calls cannot pass the document budget together.
  sent.set(ctx.documentId, (sent.get(ctx.documentId) ?? 0) + ready.length);
  // Likewise the cap: these pages' charges are held, with no await since the clamp, until each page settles. A page
  // that is read has its charge in the ledger's pending spend by then; one that failed or was never sent gives its hold
  // back. The `finally` below returns whatever is still held however this call ends.
  const releaseCapHold = capped ? reserveCostCapCents(ctx.state.usageLedger, ready.length * pageChargeCents) : null;
  try {

    // Only pages this document can actually send may contribute to a paid start. A cold reader leaves the
    // recogniser's text in place and uses none of the reserved document pages.
    const requireReady = use.requireReady || use.ocrWarmMinPages !== undefined;
    if (use.ocrWarmMinPages !== undefined) {
      const gate = await pageReaderWarmGate(provider, {
        state: ctx.state, logTag: use.logTag, minPages: use.ocrWarmMinPages,
        orgDailyMaxCostCents: ctx.orgDailyMaxCostCents ?? ocrPageReaderOrgDailyMaxCostCents(),
      }, ready.length);
      if (gate !== "ready") {
        release(sent, ctx.documentId, ready.length);
        bump(summary.skipped, gate === "warming" ? "reader-warming" : gate === "below-threshold" ? "reader-below-threshold" : "reader-unavailable", ready.length);
        recordPageReaderWarmRouting(provider, scope, gate === "warming" ? "hostedWhileWarming" : gate === "below-threshold" ? "hostedBelowThreshold" : "hostedUnavailable", ready.length);
        logPageReaderWarmSummary(provider, scope, "ocr", ctx.documentId, use.logTag);
        return logSummary(summary, ctx, use);
      }
    }

    for (let start = 0; start < ready.length; start += provider.maxPagesPerJob) {
      ctx.signal?.throwIfAborted();
      const chunk = ready.slice(start, start + provider.maxPagesPerJob);
      if (readerCapacityStopped(ctx.state.usageLedger, provider, ctx.documentId)) {
        bump(summary.skipped, "reader-capacity", ready.length - start);
        console.warn(`${use.logTag} stopped document=${ctx.documentId}: the reader gave way at its capacity; ${ready.length - start} pages keep their fallback`);
        release(sent, ctx.documentId, ready.length - start);
        break;
      }
      if (isCostCapExceeded(ctx.state as WorkflowState)) {
        bump(summary.skipped, "cost-cap", ready.length - start);
        console.warn(`${use.logTag} stopped document=${ctx.documentId}: run cost cap reached`);
        release(sent, ctx.documentId, ready.length - start);
        break;
      }
      // The organization's daily reader spend, fleet-wide: admitted atomically with this job's reservation, or not sent.
      let admission;
      try {
        admission = await admitJob(provider, ctx, run.orgId, chunk.length, use, requireReady === true);
      } catch (error) {
        release(sent, ctx.documentId, ready.length - start);
        throw error;
      }
      if ("skip" in admission) {
        bump(summary.skipped, admission.skip, ready.length - start);
        // Never sent: the pages go back to the document's budget (a later batch may send them once the cap allows).
        release(sent, ctx.documentId, ready.length - start);
        break;
      }
      const { ticket, reservedCents } = admission;
      let jobCostCents = 0;
      // A job that throws may have run a VM it could not report (a lease that failed while booting, an abort): it keeps at
      // least its reservation (unless the provider asserts otherwise, below), so cancelling jobs never releases spend the ledger did not see.
      let jobFailed = true;
      // Set only when the provider asserted the job gave way before any compute ran and it carried no cost: the ticket is
      // released (settled at 0) instead. Anything unclear keeps the charge above.
      let gaveWayBeforeCompute = false;
      // Set only when the provider asserted the failed job's usage is everything it is charged: it settles at that.
      let costComplete = false;
      try {
        const byKey = new Map<string, PageImageInput>();
        const job: PageImageReadJob = { scope: { ...scope }, pages: [], ...(requireReady ? { requireReady: true } : {}),
          ...(use.retryUnsentOnAnotherHost ? { retryUnsentOnAnotherHost: true } : {}), ...(use.declineTables ? { declineTables: true } : {}) };
        for (const page of chunk) {
          const key = randomUUID();
          byKey.set(key, page);
          job.pages.push({ key, imagePath: page.imagePath });
        }
        summary.attempted += chunk.length;
        summary.jobs += 1;
        let response: { results: PageImageReadResult[]; usage: UsageEvent[] };
        try {
          response = await provider.read(job, ctx.signal);
        } catch (error) {
          const tokens = recordProviderUsage(pageReaderUsageOf(error), provider, ctx, use.metric, { pages: chunk.length, outcome: "failed" });
          jobCostCents += tokens.costCents;
          costComplete = pageReaderCostComplete(error);
          logAiUsage(provider, tokens, summary, use.metric);
          rethrowIfTeardown(error);
          if (ctx.signal?.aborted || error instanceof SpendCheckUnavailableError || error instanceof UnfundedPagesError
              || error instanceof RunPolicyError || error instanceof OcrRefusedError) throw error;
          const reason = jobFailureReason(error);
          const capacity = reason === "capacity";
          // A warm-start (requireReady) miss is a momentary race for a ready VM: it never stops the document, and a give-way
          // there runs nothing, so it is released below. Any other capacity failure sends the rest of the document to its fallback.
          if (capacity && !requireReady) stopReaderForCapacity(ctx.state.usageLedger, provider, ctx.documentId);
          gaveWayBeforeCompute = capacity && pageReaderGaveWayBeforeCompute(error) && tokens.costCents === 0;
          bump(summary.failed, reason, chunk.length);
          for (const page of chunk) use.onFailed?.(page, reason);
          console.warn(`${use.logTag} job failed document=${ctx.documentId} pages=${chunk.map((page) => page.pageNumber).join(",")} reason=${reason}: ${formatLogError(error)}`);
          continue;
        }
        const usage = (response as { usage?: unknown } | null)?.usage;
        let results: Map<string, PageImageReadResult>;
        try {
          results = validatePageReadResults((response as { results?: unknown } | null)?.results, new Set(byKey.keys()), provider.maxMarkdownBytes,
            { declineTables: use.declineTables === true });
        } catch (error) {
          const tokens = recordProviderUsage(usage, provider, ctx, use.metric, { pages: chunk.length, outcome: "failed" });
          jobCostCents += tokens.costCents;
          logAiUsage(provider, tokens, summary, use.metric);
          bump(summary.failed, "invalid-response", chunk.length);
          for (const page of chunk) use.onFailed?.(page, "invalid-response");
          // Raw details go to telemetry only; the pages keep the caller's fallback.
          console.error(`${use.logTag} response rejected document=${ctx.documentId} provider=${provider.id}: ${formatLogError(error)}`);
          continue;
        }
        let tokens = recordProviderUsage(usage, provider, ctx, use.metric, { pages: chunk.length, outcome: "completed" });
        jobCostCents += tokens.costCents;
        jobFailed = false;
        if (!tokens.inputTokens && !tokens.outputTokens) {
          for (const result of results.values()) {
            if (result.status !== "read") continue;
            tokens = { ...tokens, inputTokens: tokens.inputTokens + (result.inputTokens ?? 0), outputTokens: tokens.outputTokens + (result.outputTokens ?? 0) };
          }
        }
        logAiUsage(provider, tokens, summary, use.metric);
        for (const [key, page] of byKey) {
          const result = results.get(key);
          if (!result) { bump(summary.failed, "missing"); use.onFailed?.(page, "missing"); continue; }
          if (result.status === "failed") { bump(summary.failed, result.reason); use.onFailed?.(page, result.reason); continue; }
          if (result.status === "declined") {
            summary.declined = (summary.declined ?? 0) + 1;
            use.onDeclined?.(page);
            continue;
          }
          const { text, removedChars } = collapseRunawayRepeats(stripControlCharacters(result.markdown).trim());
          if (removedChars) console.warn(`${use.logTag} runaway repeat cut document=${ctx.documentId} page=${page.pageNumber} removed_chars=${removedChars}`);
          if (!text || use.acceptsText?.(text, page) === false) { summary.empty += 1; continue; }
          use.onRead(page, { text, inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0 });
          // The OCR route's reader bills one OCR page, once per run: the recogniser's read of the page usually charged it
          // already (the ledger dedups); a page nothing else read is charged now that it has text. The vision page reader
          // (vision-extract) interprets the page: one Rich page, once per run.
          const charge = { documentId: ctx.documentId, pageNumber: page.pageNumber, readBy: use.metric, model: provider.model };
          if (OCR_PAGE_READ_METRICS.has(use.metric)) ctx.state.usageLedger.chargeOcrPage(charge);
          else ctx.state.usageLedger.chargeRichPage(charge);
          summary.replaced += 1;
        }
      } finally {
        // This job's pages have settled (each read page was charged above): their hold on the cost cap goes back first.
        releaseCapHold?.(chunk.length * pageChargeCents);
        if (jobFailed && gaveWayBeforeCompute && (await releaseUnusedJob(ctx, ticket, run.orgId, reservedCents, use))) {
          summary.released = (summary.released ?? 0) + 1;
          // Nothing was read: the pages go back to the document's page budget too.
          release(sent, ctx.documentId, chunk.length);
        } else {
          await settleJob(ctx, ticket, jobFailed && !costComplete ? Math.max(reservedCents, jobCostCents) : jobCostCents, use);
        }
      }
    }
    if (use.ocrWarmMinPages !== undefined) {
      // A job the reader answered recorded its boot, so the start-up reservation goes back.
      if (summary.replaced + summary.empty + (summary.declined ?? 0) > 0) await releasePageReaderWarmReservation(provider, scope);
      recordPageReaderWarmRouting(provider, scope, "reader", summary.replaced);
      recordPageReaderWarmRouting(provider, scope, "hostedUnavailable", ready.length - summary.replaced);
      logPageReaderWarmSummary(provider, scope, "ocr", ctx.documentId, use.logTag);
    }
    return logSummary(summary, ctx, use);
  } finally {
    releaseCapHold?.();
  }
}

type OcrReadOptions = { compareRecognisedWords?: boolean } & Pick<PageImageReadUse, "ocrWarmMinPages" | "requireReady" | "requireCostEstimate" | "acceptsText" | "declineTables">;
const OCR_READ_USE = { metric: OCR_PAGE_READER_METRIC, logTag: "[ocr] page-reader" } as const;

/** A recogniser read of at least this many words at this mean confidence is evidence of what the page holds. */
export const READER_GUARD_MIN_WORDS = 50;
export const READER_GUARD_MIN_CONFIDENCE = 0.9;
/**
 * A reader text holding less than this share of those words dropped part of the page. Measured 2026-12-21 on 67 public
 * benchmark images a page reader read: the four that held 22%, 72%, 85% and 85% all scored below the recogniser's read,
 * and every other read held at least 90%.
 */
export const READER_MIN_RECOGNISED_WORD_SHARE = 0.88;
/** The comparison reads at most this much of either text: a longer one is compared by its head. */
const READER_GUARD_MAX_CHARS = 200_000;
/** Scripts written without spaces between words: a run is one "word" per line, so they are compared by character. */
const GUARD_UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const GUARD_UNSPACED_RUNS = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+)/u;

function guardWords(text: string): string[] {
  // `[^<>]` keeps the tag scan linear on text full of unclosed `<`. A word hyphenated across a line end is one word.
  const plain = text.slice(0, READER_GUARD_MAX_CHARS).replace(/<[^<>]*>/g, " ").replace(/(\p{L})-\n\s*(?=\p{L})/gu, "$1").normalize("NFKC").toLowerCase();
  const out: string[] = [];
  for (const word of plain.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (!GUARD_UNSPACED.test(word)) { out.push(word); continue; }
    for (const part of word.split(GUARD_UNSPACED_RUNS)) {
      if (!part) continue;
      if (GUARD_UNSPACED.test(part)) out.push(...part);
      else out.push(part);
    }
  }
  return out;
}

/**
 * False when the reader's text lost a large share of the words a confident recogniser read on the same frame. Words count
 * with their multiplicity and in any order, so a reader that reorders, reformats, rewraps or adds text is never refused here.
 */
export function readerKeepsRecognisedWords(page: Pick<OcrPageRead, "text" | "meanConfidence">, read: string): boolean {
  if ((page.meanConfidence ?? 0) < READER_GUARD_MIN_CONFIDENCE) return true;
  const recognised = guardWords(page.text);
  if (recognised.length < READER_GUARD_MIN_WORDS) return true;
  const left = new Map<string, number>();
  for (const word of guardWords(read)) left.set(word, (left.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of recognised) {
    const count = left.get(word) ?? 0;
    if (count > 0) { shared += 1; left.set(word, count - 1); }
  }
  return shared / recognised.length >= READER_MIN_RECOGNISED_WORD_SHARE;
}

/**
 * Read the outcome's candidate pages (each OCR'd page with a kept boundary PNG) with `provider`, replacing a page's text
 * (in `outcome.pages`) when the reader returned accepted Markdown. Replaced pages leave hosted escalation candidacy; every other
 * page is left as the recogniser read it.
 */
export async function readPagesWithProvider(outcome: OcrReadOutcome, provider: PageImageReaderProvider, ctx: PageReaderContext, options: OcrReadOptions = {}): Promise<PageReaderSummary> {
  const byInput = new Map<PageImageInput, OcrPageRead>();
  const inputs: PageImageInput[] = [];
  for (const page of outcome.pages) {
    if (!page.image) continue;
    const input: PageImageInput = { pageNumber: page.pageNumber, imagePath: page.image.imagePath, expect: { width: page.image.width, height: page.image.height } };
    byInput.set(input, page);
    inputs.push(input);
  }
  return await readPageImagesWithProvider(inputs, provider, ctx, {
    ...OCR_READ_USE,
    ...options,
    // A page keeps the recogniser's text when the reader dropped a large share of it (counted with the empty reads).
    acceptsText: (text, input) => {
      if (options.acceptsText?.(text, input) === false) return false;
      if (options.compareRecognisedWords === false || readerKeepsRecognisedWords(byInput.get(input)!, text)) return true;
      console.log(`${OCR_READ_USE.logTag} document=${ctx.documentId} page=${input.pageNumber} kept=recogniser reason=reader-dropped-words`);
      return false;
    },
    onRead(input, read) {
      const page = byInput.get(input)!;
      page.text = read.text;
      page.recogniser = `page-reader:${provider.id}`;
      // Read by the reader: the hosted escalation reader does not read it again.
      page.escalation = null;
    },
  });
}

/**
 * Admit one job against its organization's daily reader spend. Returns its ticket, or the skip reason: `org-daily-cost-cap`
 * when the day's committed cost plus this job's reservation would pass the cap, `budget-ledger-unavailable` when the ledger
 * cannot answer (fail closed: no answer, no job).
 */
async function admitJob(provider: PageImageReaderProvider, ctx: PageReaderContext, orgId: string, pages: number, use: Pick<PageImageReadUse, "logTag" | "metric" | "requireCostEstimate">, requireReady: boolean): Promise<{ ticket: string; reservedCents: number } | { skip: "reader-capacity" | "reader-unavailable" | "cost-cap" | "org-daily-cost-cap" | "budget-ledger-unavailable" | "no-cost-estimate" }> {
  const budget = ctx.state.pageReaderBudget === undefined ? processPageReaderOrgBudget : ctx.state.pageReaderBudget;
  if (!budget) {
    console.error(`${use.logTag} stopped document=${ctx.documentId}: no organization spend ledger`);
    return { skip: "budget-ledger-unavailable" };
  }
  const capCents = ctx.orgDailyMaxCostCents ?? ocrPageReaderOrgDailyMaxCostCents();
  // Outstanding reservations can settle lower. Wait outside the transaction and
  // obtain a fresh estimate and atomic authorization on every attempt.
  const canWait = use.metric === OCR_PAGE_READER_METRIC && use.requireCostEstimate;
  const until = performance.now() + 120_000;
  const stopped = () => {
    if (readerCapacityStopped(ctx.state.usageLedger, provider, ctx.documentId)) return "reader-capacity";
    if (isCostCapExceeded(ctx.state as WorkflowState)) return "cost-cap";
    if (requireReady && canWait && ctx.state.run && pageReaderReadyNow(provider, { orgId, runId: ctx.state.run.id }, use.logTag) === false) return "reader-unavailable";
    return null;
  };
  try {
    for (let backoff = 500; ; backoff = Math.min(8000, backoff * 2)) {
      ctx.signal?.throwIfAborted();
      const stop = stopped();
      if (stop) return { skip: stop };
      let reserveCents = 0;
      try {
        const estimate = provider.estimateJobCostCents?.(pages, { requireReady });
        reserveCents = typeof estimate === "number" && Number.isFinite(estimate) && estimate > 0 ? estimate : 0;
      } catch (error) {
        console.warn(`${use.logTag} cost estimate failed provider=${provider.id}: ${formatLogError(error)}`);
      }
      // A reader whose route must reserve (vision) never sends a job it cannot bound: no estimate, 0 or NaN refuses.
      // Below the ledger's 0.0001-cent resolution a reservation is stored as 0: that is no estimate either.
      if (use.requireCostEstimate && !(reserveCents >= 0.0001)) {
        console.error(`${use.logTag} stopped document=${ctx.documentId}: provider=${provider.id} gave no positive cost estimate to reserve`);
        return { skip: "no-cost-estimate" };
      }
      const admission = await budget.admit({ orgId, reserveCents, capCents });
      if (admission.admitted) {
        const reason = stopped();
        if (!ctx.signal?.aborted && !reason) return { ticket: admission.ticket, reservedCents: reserveCents };
        // No dispatch occurred. A refused or failed release leaves the reservation intact.
        await budget.releaseUnused(admission.ticket, orgId);
        ctx.signal?.throwIfAborted();
        return { skip: reason ?? "reader-unavailable" };
      }
      const wait = Math.ceil(backoff * (0.5 + Math.random() / 2));
      if (canWait && budget.recordedCents && performance.now() + wait <= until) {
        const recorded = await budget.recordedCents(orgId);
        if (recorded < capCents && recorded + reserveCents <= capCents) {
          await delay(wait, undefined, { signal: ctx.signal });
          continue;
        }
      }
      console.warn(
        `${use.logTag} stopped document=${ctx.documentId}: organization reader cost today ${admission.committedCents.toFixed(2)} cents ` +
          `plus this job's ${reserveCents.toFixed(2)} reaches the daily cap ${capCents}`,
      );
      return { skip: "org-daily-cost-cap" };
    }
  } catch (error) {
    ctx.signal?.throwIfAborted();
    console.error(`${use.logTag} stopped document=${ctx.documentId}: organization spend ledger failed: ${formatLogError(error)}`);
    return { skip: "budget-ledger-unavailable" };
  }
}

/** Settle a job's ticket with the cost it recorded. A failure leaves the reservation standing for the day (fail closed). */
async function settleJob(ctx: PageReaderContext, ticket: string, costCents: number, use: Pick<PageImageReadUse, "logTag">): Promise<void> {
  const budget = ctx.state.pageReaderBudget === undefined ? processPageReaderOrgBudget : ctx.state.pageReaderBudget;
  try {
    await budget?.settle(ticket, costCents);
  } catch (error) {
    console.error(`${use.logTag} spend settle failed document=${ctx.documentId}; the reservation stands: ${formatLogError(error)}`);
  }
}

/**
 * Release the ticket of a job its provider gave way before any compute ran (settled at 0, scoped to the run's organization).
 * False when the ledger refuses (not this organization's, already settled, carries cost) or fails: the caller then settles
 * at no less than the reservation (fail closed).
 */
async function releaseUnusedJob(ctx: PageReaderContext, ticket: string, orgId: string, reservedCents: number, use: Pick<PageImageReadUse, "logTag">): Promise<boolean> {
  const budget = ctx.state.pageReaderBudget === undefined ? processPageReaderOrgBudget : ctx.state.pageReaderBudget;
  if (!budget) return false;
  if (!takeRelease(orgId)) {
    console.error(`${use.logTag} reservation release refused document=${ctx.documentId} org=${orgId}: ${PAGE_READER_MAX_RELEASES_PER_ORG_DAY} give-way releases today; settling at the reservation`);
    return false;
  }
  try {
    const released = (await budget.releaseUnused(ticket, orgId)) === true;
    if (released) console.log(`${use.logTag} reservation released document=${ctx.documentId} org=${orgId} reserved_cents=${reservedCents.toFixed(4)}: the reader gave way before any compute ran`);
    else console.warn(`${use.logTag} reservation release refused document=${ctx.documentId}; settling at the reservation`);
    return released;
  } catch (error) {
    console.error(`${use.logTag} reservation release failed document=${ctx.documentId}; settling at the reservation: ${formatLogError(error)}`);
    return false;
  }
}

function logAiUsage(provider: PageImageReaderProvider, tokens: { inputTokens: number; outputTokens: number }, summary: PageReaderSummary, metric: string): void {
  summary.inputTokens += tokens.inputTokens;
  summary.outputTokens += tokens.outputTokens;
  console.log(`[ai-usage] ${metric} model=${provider.model} input_tokens=${tokens.inputTokens} output_tokens=${tokens.outputTokens}`);
}

function logSummary(summary: PageReaderSummary, ctx: PageReaderContext, use: Pick<PageImageReadUse, "logTag">): PageReaderSummary {
  console.log(
    `${use.logTag} document=${ctx.documentId} mode=${summary.mode} provider=${summary.provider} jobs=${summary.jobs} attempted=${summary.attempted} ` +
      `replaced=${summary.replaced} empty=${summary.empty} declined=${summary.declined ?? 0} released=${summary.released ?? 0} failed=${JSON.stringify(summary.failed)} skipped=${JSON.stringify(summary.skipped)}`,
  );
  return summary;
}

/** The reader may read this run's pages under its privacy mode; an unknown pipeline counts as restricted (fail closed). */
function readerAllowedForRun(provider: PageImageReaderProvider, run: PageReaderContext["state"]["run"]): boolean {
  const pipeline = run?.pipeline as { privacyMode?: string | null } | undefined;
  return pageReaderAllowedForPrivacy(provider, pipeline ? (pipeline.privacyMode ?? "standard") : "unknown");
}

/** Auto uses its scan reader only on explicitly enabled VM image uploads. Never retain frames for an ineligible run. */
export function autoImageReaderFor(run: PageReaderContext["state"]["run"], env: NodeJS.ProcessEnv): PageImageReaderProvider | null {
  if (!run?.id || !run.orgId || !run.pipeline || !autoScanReaderAllows(run.pipeline, run.orgId, env, "image")) return null;
  const provider = autoScanPageImageReaderProvider();
  return provider && visionPageReaderRegionAllowed(provider) && readerAllowedForRun(provider, run) ? provider : null;
}

/**
 * Whether the Auto image reader can take one page of this document now, for planning only (admission stays the authority): it
 * is serving or gives no readiness signal, and the document's, run's and organization's reader budgets have room. Never
 * starts or waits for a reader.
 */
export async function autoImageReaderCanServe(ctx: Pick<PageReaderContext, "state" | "documentId">, env: NodeJS.ProcessEnv): Promise<boolean> {
  const run = ctx.state.run;
  const provider = autoImageReaderFor(run, env);
  if (!provider || !run?.orgId) return false;
  const ledger = ctx.state.usageLedger;
  if (readerCapacityStopped(ledger, provider, ctx.documentId) || pageReaderPagesRemaining(ledger, ctx.documentId, ocrPageReaderMaxPages(env)) < 1
    || isCostCapExceeded(ctx.state as WorkflowState)) return false;
  if (pageReaderReadyNow(provider, { orgId: run.orgId, runId: run.id }, "[ocr]") === false) return false;
  return await pageReaderOrgHasHeadroom(ctx.state, run.orgId, ocrPageReaderOrgDailyMaxCostCents(env), !pageReaderWarmPolicy(provider, env));
}

/** Run the configured reader over an OCR outcome, when DOCSLURP_OCR_PAGE_READER is on; null when off. */
export async function readOcrPagesWithConfiguredReader(
  outcome: OcrReadOutcome,
  ctx: Omit<PageReaderContext, "mode" | "maxPages"> & { autoImage?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<PageReaderSummary | null> {
  // A capped run never takes the general reader or hosted escalation. Its one opt-in is the Auto image route.
  const capped = ctx.state.run?.pipeline && ladderForbidsVision(ctx.state.run.pipeline);
  const autoImage = capped && ctx.autoImage && outcome.mode === "vm" ? autoImageReaderFor(ctx.state.run, env) : null;
  if (capped && !autoImage) return null;
  const mode = ocrPageReaderMode(env);
  if (mode === "off") return null;
  const provider = autoImage ?? pageImageReaderProvider();
  if (!provider) {
    // Startup refuses this configuration; a worker that got here anyway keeps the recogniser's reads (never another reader).
    console.error(`[ocr] page-reader mode=${mode} has no provider; document=${ctx.documentId} keeps the recogniser read`);
    return null;
  }
  // Checked before any warm gate, so a restricted project never starts a reader VM (Q14).
  if (!readerAllowedForRun(provider, ctx.state.run)) {
    console.warn(`[ocr] page-reader skipped document=${ctx.documentId}: the project's privacy mode admits only a registered private reader`);
    return null;
  }
  try {
    const readerCtx = { ...ctx, mode, maxPages: ocrPageReaderMaxPages(env), orgDailyMaxCostCents: ocrPageReaderOrgDailyMaxCostCents(env) };
    const warm = pageReaderWarmPolicy(provider, env);
    if (autoImage && (!ctx.state.run?.orgId || !pageReaderPagesRemaining(ctx.state.usageLedger, ctx.documentId, readerCtx.maxPages)
      || !(await pageReaderOrgHasHeadroom(ctx.state, ctx.state.run.orgId, readerCtx.orgDailyMaxCostCents, !warm)))) {
      console.warn(`[ocr] auto-image reader budget unavailable document=${ctx.documentId}, keeping OCR`);
      return null;
    }
    const tables = autoImage ? autoScanPageReaderTableMode(env) : undefined;
    const options = tables ? {
      // Match render-first acceptance for Auto images. Token overlap with plain OCR can reject complete tables and formulas.
      compareRecognisedWords: false,
      requireCostEstimate: true,
      ...(tables === "ocr" ? { declineTables: true } : {}),
      acceptsText: (text: string) => autoScanReadSetAside(text, tables) === null,
    } : {};
    if (!warm) return await readPagesWithProvider(outcome, provider, readerCtx, options);
    const threshold = autoImage ? autoScanPageReaderWarmMinPages(env) ?? warm.minPages : warm.minPages;
    return await readPagesWithProvider(outcome, provider, readerCtx, { ...options, ocrWarmMinPages: threshold });
  } catch (error) {
    // The reader never fails a page or document on recoverable errors: anything non-policy it throws is telemetry, and
    // the pages keep the recogniser's text. Aborts, teardown, funding, spend-check, policy and OCR refusals propagate.
    rethrowIfTeardown(error);
    if (ctx.signal?.aborted || error instanceof SpendCheckUnavailableError || error instanceof UnfundedPagesError
        || error instanceof RunPolicyError || error instanceof OcrRefusedError) throw error;
    console.error(`[ocr] page-reader error document=${ctx.documentId}; pages keep their reads: ${formatLogError(error)}`);
    return null;
  }
}

/**
 * Whether the organization can still admit a reader job today (DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS), for
 * planning only: routes that wait for reservations can plan against recorded spend. Ledger errors fail closed.
 * Admission (admitJob) stays the authority; this only decides whether pages are held back for the reader.
 */
export async function pageReaderOrgHasHeadroom(state: PageReaderContext["state"], orgId: string, capCents: number, allowPending = false): Promise<boolean> {
  const budget = state.pageReaderBudget === undefined ? processPageReaderOrgBudget : state.pageReaderBudget;
  if (!budget || capCents <= 0) return false;
  try {
    return (allowPending && budget.recordedCents ? await budget.recordedCents(orgId) : await budget.committedCents(orgId)) < capCents;
  } catch {
    return false;
  }
}
