/*
 * Page reader configuration (page-reader.ts): the operator flag, the per-document page budget and the startup check.
 * Kept apart from the reader so the OCR mode check (mode.ts) can run it without importing the pipeline.
 */
import { pageHoldsAnyTable } from "../lib/table-region.js";
import { ocrPageHasWords, effectiveLadder, isPrivateModelUri, PRIVATE_MODEL_PROVIDER, privacyModeAllowsHosted, resolveProviderTarget, ROUTE_TIERS, type PipelineFeatures, type RouteTier, selectOcrRoute, selectVisionTranscriptionRoute, switchDisabled } from "@docslurp/shared";

import { autoScanPageImageReaderProvider, mathPageImageReaderProvider, pageImageReaderProvider, visionPageImageReaderProvider, type PageImageReaderProvider } from "../extractors/plugins.js";
import type { OcrMode } from "./mode.js";
import { pageReaderWarmMinPages } from "./page-reader-warm.js";

export const OCR_PAGE_READER_MODES = ["off", "escalation", "all"] as const;
export type OcrPageReaderMode = (typeof OCR_PAGE_READER_MODES)[number];

export const OCR_PAGE_READER_METRIC = "ocr-page-reader";

/** Separate opt-ins for rendered PDF pages and the OCR boundary's image frames. */
export function autoScanPageReaderEnabled(env: NodeJS.ProcessEnv = process.env, kind: "pdf" | "image" = "pdf"): boolean {
  const key = kind === "pdf" ? "DOCSLURP_AUTO_SCAN_PAGE_READER" : "DOCSLURP_AUTO_IMAGE_PAGE_READER";
  const value = env[key]?.trim().toLowerCase();
  if (!value || value === "off") return false;
  if (value !== "on") throw new Error(`${key} must be on or off`);
  return !switchDisabled(env, "page-reader") && !switchDisabled(env, "ocr");
}

/**
 * `DOCSLURP_AUTO_IMAGE_RENDER_FIRST=on`: an uploaded image the Auto image reader can take now is only rendered in the OCR VM and
 * sent to it, and is recognised only when the reader does not read it (read-document.ts). Off by default.
 */
export function autoImageRenderFirst(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.DOCSLURP_AUTO_IMAGE_RENDER_FIRST?.trim().toLowerCase();
  if (!value || value === "off") return false;
  if (value !== "on") throw new Error("DOCSLURP_AUTO_IMAGE_RENDER_FIRST must be on or off");
  return true;
}

const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS`: the organizations the Auto scan reader serves, comma-separated ids (an
 * evaluation organization while the reader is measured). Unset or empty: every organization. Throws on a malformed id.
 */
export function autoScanPageReaderOrgIds(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> | null {
  const raw = env.DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS?.trim();
  if (!raw) return null;
  const ids = raw.split(",").map((id) => id.trim().toLowerCase());
  const bad = ids.find((id) => !ORG_ID.test(id));
  if (bad !== undefined) throw new Error(`DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS must be comma-separated organization ids; got ${JSON.stringify(bad)}`);
  return new Set(ids);
}

/**
 * `DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES`: the warm-start threshold (page-reader-warm.ts) for the Auto scan route
 * only, an integer from 1 to 1000000, or null when unset (the reader's own threshold applies). It may be set only with
 * `DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS`, so a lowered threshold never starts readers for every organization's small
 * runs: an evaluation's batches are far below the production break-even and would otherwise never reach the reader.
 */
export function autoScanPageReaderWarmMinPages(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
    throw new Error(`DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES must be an integer from 1 to 1000000; got ${JSON.stringify(raw)}`);
  }
  if (!autoScanPageReaderOrgIds(env)) {
    throw new Error("DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES needs DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS");
  }
  return parsed;
}

export const AUTO_SCAN_PAGE_READER_TABLE_MODES = ["ocr", "reader"] as const;
export type AutoScanPageReaderTableMode = (typeof AUTO_SCAN_PAGE_READER_TABLE_MODES)[number];

/**
 * `DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES`: which read an Auto scan page keeps when the reader read it as a table.
 * - `ocr` (the default, also when unset): the reader's read is set aside and the page goes to VM OCR, as with the reader
 *   off, so its OCR table evidence gives it the hosted table read (lib/table-region.ts scanTableRegion).
 * - `reader`: the reader's table stands and the page gets no table read.
 */
export function autoScanPageReaderTableMode(env: NodeJS.ProcessEnv = process.env): AutoScanPageReaderTableMode {
  const value = env.DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES?.trim().toLowerCase();
  if (!value) return "ocr";
  if (!(AUTO_SCAN_PAGE_READER_TABLE_MODES as readonly string[]).includes(value)) {
    throw new Error(`DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES must be ocr or reader; got ${JSON.stringify(value)}`);
  }
  return value as AutoScanPageReaderTableMode;
}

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

/**
 * Whether the run carries a cost cap as far as the Auto readers are concerned: every `maxCostCents` but unset (null,
 * undefined) and 0. A value that is not a positive finite number (NaN, a string, a negative) counts as a cap the worker
 * cannot read, so the readers treat the run as capped and the clamp (checkpoints.ts costCapPagesRemaining) funds no page.
 */
export function runCarriesCostCap(pipeline: { maxCostCents?: unknown } | null | undefined): boolean {
  const cap = pipeline?.maxCostCents;
  return cap !== null && cap !== undefined && cap !== 0;
}

const AUTO_READER_COST_CAPPED_RUNS = "DOCSLURP_AUTO_READER_COST_CAPPED_RUNS";

/**
 * `DOCSLURP_AUTO_READER_COST_CAPPED_RUNS`: whether the Auto readers (scan pages, uploaded images, OCR-layer rescans and
 * queued equations) serve a run that carries a cost cap (`maxCostCents`). `on` (the default, also when unset): they do.
 * Each page they read bills the same flat page charge the recogniser's read of it bills, once per run and page, and the
 * reader sends no more pages than the cap's remaining spend pays for (page-reader.ts). `off`: a capped run keeps the
 * recogniser alone, as before this setting existed.
 *
 * Any other value is refused when the worker starts (assertAutoReaderCostCappedRunsConfiguration, from mode.ts assertOcrConfiguration).
 * Read mid-run it never throws: an unknown value answers `off`, the closed side, so it cannot fail a customer document.
 */
export function autoReaderServesCostCappedRuns(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[AUTO_READER_COST_CAPPED_RUNS]?.trim().toLowerCase();
  return !value || value === "on";
}

/** Startup check of `DOCSLURP_AUTO_READER_COST_CAPPED_RUNS`: throws unless it is unset, `on` or `off`. */
export function assertAutoReaderCostCappedRunsConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  const value = env[AUTO_READER_COST_CAPPED_RUNS]?.trim().toLowerCase();
  if (value && value !== "on" && value !== "off") {
    throw new Error(`${AUTO_READER_COST_CAPPED_RUNS} must be on or off; got ${JSON.stringify(value)}`);
  }
}

export function autoScanReaderAllows(pipeline: PipelineFeatures, orgId: string | null | undefined, env: NodeJS.ProcessEnv = process.env, kind: "pdf" | "image" = "pdf"): boolean {
  if (!autoScanPageReaderEnabled(env, kind)) return false;
  const orgs = autoScanPageReaderOrgIds(env);
  if (orgs && !(orgId && orgs.has(orgId.toLowerCase()))) return false;
  return ocrPageReaderMode(env) === "all"
    && pipeline.quality === "auto" && effectiveLadder(pipeline).maxRung === "ocr"
    && privacyModeAllowsHosted(pipeline.privacyMode ?? "standard")
    && (!runCarriesCostCap(pipeline) || autoReaderServesCostCappedRuns(env));
}
/** Most pages one document may send to the reader unless `DOCSLURP_OCR_PAGE_READER_MAX_PAGES` says otherwise. */
export const DEFAULT_OCR_PAGE_READER_MAX_PAGES = 2000;
export const OCR_PAGE_READER_MAX_PAGES_LIMIT = 20_000;

/**
 * `DOCSLURP_OCR_PAGE_READER`: `off` (default, also unset), `escalation` or `all`, or a tier word (`fastest`, `balanced`,
 * `smart`) resolved by the reviewed OCR route options (@docslurp/shared selectOcrRoute) against the registered reader and
 * its measured eval composite. Throws on anything else.
 */
export function ocrPageReaderMode(env: NodeJS.ProcessEnv = process.env): OcrPageReaderMode {
  const raw = env.DOCSLURP_OCR_PAGE_READER?.trim().toLowerCase();
  if (!raw) return "off";
  const valid = (ROUTE_TIERS as readonly string[]).includes(raw) || (OCR_PAGE_READER_MODES as readonly string[]).includes(raw);
  if (!valid) {
    throw new Error(`DOCSLURP_OCR_PAGE_READER must be one of ${[...OCR_PAGE_READER_MODES, ...ROUTE_TIERS].join(", ")}; got ${JSON.stringify(raw)}`);
  }
  // DOCSLURP_DISABLE: `page-reader` (or `ai`) turns the reader off; `ocr` leaves it no OCR page images to read.
  if (switchDisabled(env, "page-reader") || switchDisabled(env, "ocr")) return "off";
  if ((ROUTE_TIERS as readonly string[]).includes(raw)) return ocrPageReaderRoute(raw as RouteTier, env).pageReader;
  return raw as OcrPageReaderMode;
}

/** The OCR route a tier word selects for this deployment: the registered reader (and its score) and hosted escalation. */
export function ocrPageReaderRoute(tier: RouteTier, env: NodeJS.ProcessEnv = process.env) {
  const provider = pageImageReaderProvider();
  // DOCSLURP_OCR_ESCALATION, read as hosted-reader.ts ocrEscalationEnabled does (not imported: this module stays free of the pipeline).
  const escalation = ["on", "1", "true"].includes(env.DOCSLURP_OCR_ESCALATION?.trim().toLowerCase() ?? "") && !switchDisabled(env, "ai-escalation");
  return selectOcrRoute(tier, {
    pageReader: provider ? { evalScore: provider.evalScore ?? null } : null,
    hostedEscalation: escalation,
    hostedEscalationModel: env.DOCSLURP_OCR_ESCALATION_MODEL ?? null,
  });
}

/** `DOCSLURP_OCR_PAGE_READER_MAX_PAGES`: the per-document page budget, 0..20000 (default 2000). Throws on anything else. */
export function ocrPageReaderMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOCSLURP_OCR_PAGE_READER_MAX_PAGES?.trim();
  if (!raw) return DEFAULT_OCR_PAGE_READER_MAX_PAGES;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed > OCR_PAGE_READER_MAX_PAGES_LIMIT) {
    throw new Error(`DOCSLURP_OCR_PAGE_READER_MAX_PAGES must be an integer from 0 to ${OCR_PAGE_READER_MAX_PAGES_LIMIT}; got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/** Default daily cap on one organization's reader provider cost, in cents (`DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS`). */
export const DEFAULT_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS = 2000;
export const OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS_LIMIT = 10_000_000;

/**
 * `DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS`: provider cost one organization's reader jobs may commit per UTC day,
 * across every worker, before further pages keep the recogniser read (page-reader-budget.ts), 0..10000000 (default 2000;
 * 0 sends nothing). The run cost cap counts only billable credits, and reader usage bills 0 credits, so this is the
 * reader's own spend bound.
 */
export function ocrPageReaderOrgDailyMaxCostCents(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS?.trim();
  if (!raw) return DEFAULT_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed > OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS_LIMIT) {
    throw new Error(`DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS must be an integer from 0 to ${OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS_LIMIT}; got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/** Which frames the OCR boundary should keep as PNG for the reader (engine.ts OcrReadInput.keepFrames). */
export function ocrPageReaderKeepFrames(mode: OcrPageReaderMode): "candidates" | "all" | undefined {
  return mode === "all" ? "all" : mode === "escalation" ? "candidates" : undefined;
}

/**
 * `DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE`: `on` (default) or `off`. On, a later pass of a run reuses each Auto scan page's
 * reader outcome from an earlier pass (page-read-reuse.ts) instead of reading the page again.
 */
export function autoScanPageReadReuseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE?.trim().toLowerCase() || "on";
  if (raw !== "on" && raw !== "off") throw new Error("DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE must be on or off");
  return raw === "on";
}

/**
 * Startup check, run with the OCR mode check. Throws (the worker does not start) when the reader is on but cannot run as
 * configured: an unknown mode or page budget, no provider, a provider that is not ready, or an OCR mode with no boundary
 * PNGs to read (`hosted`, `off`).
 */
export function assertOcrPageReaderConfiguration(env: NodeJS.ProcessEnv, ocrMode: OcrMode): OcrPageReaderMode {
  const mode = ocrPageReaderMode(env);
  const pdfReader = autoScanPageReaderEnabled(env);
  const imageReader = autoScanPageReaderEnabled(env, "image");
  if ((pdfReader || imageReader) && (ocrMode !== "vm" || mode !== "all")) {
    throw new Error(`${pdfReader ? "DOCSLURP_AUTO_SCAN_PAGE_READER" : "DOCSLURP_AUTO_IMAGE_PAGE_READER"} needs VM OCR and DOCSLURP_OCR_PAGE_READER=all`);
  }
  autoScanPageReaderOrgIds(env); // malformed scoping stops the worker even with the reader off
  autoScanPageReaderWarmMinPages(env);
  autoScanPageReaderTableMode(env);
  autoScanPageReadReuseEnabled(env);
  autoImageRenderFirst(env); // malformed stops the worker; without the image reader (or a capable VM provider) it does nothing
  const maxPages = ocrPageReaderMaxPages(env);
  const orgDailyMaxCostCents = ocrPageReaderOrgDailyMaxCostCents(env);
  pageReaderWarmMinPages(null, env); // an invalid value stops the worker even with the reader off
  if (mode === "off") return mode;
  if (ocrMode !== "vm" && ocrMode !== "local") {
    throw new Error(`DOCSLURP_OCR_PAGE_READER=${mode} reads the OCR boundary's page images and needs DOCSLURP_OCR_MODE=vm or local (got ${ocrMode}); refusing to start`);
  }
  const provider = pageImageReaderProvider();
  if (!provider) {
    throw new Error(`DOCSLURP_OCR_PAGE_READER=${mode} needs a page image reader plugin (pageImageReader in DOCSLURP_EXTRACTOR_PLUGINS); refusing to start rather than read pages anywhere else`);
  }
  provider.assertConfigured();
  // The Auto scan route may use a dedicated reader (autoScanPageImageReader); it must be as ready as the page reader.
  const autoScan = autoScanPageImageReaderProvider() ?? provider;
  if (autoScan !== provider) autoScan.assertConfigured();
  if ((pdfReader || imageReader) && typeof autoScan.estimateJobCostCents !== "function") {
    throw new Error(`${pdfReader ? "DOCSLURP_AUTO_SCAN_PAGE_READER" : "DOCSLURP_AUTO_IMAGE_PAGE_READER"} needs a page reader that estimates job cost`);
  }
  const warmMinPages = pageReaderWarmMinPages(provider, env);
  const raw = env.DOCSLURP_OCR_PAGE_READER?.trim().toLowerCase() ?? "";
  const tier = (ROUTE_TIERS as readonly string[]).includes(raw) ? ` tier=${raw} option=${ocrPageReaderRoute(raw as RouteTier, env).optionId}` : "";
  const autoScanId = autoScan !== provider ? ` autoScanProvider=${autoScan.id}` : "";
  console.log(`[ocr] page-reader mode=${mode}${tier} provider=${provider.id}${autoScanId} maxPages=${maxPages} orgDailyMaxCostCents=${orgDailyMaxCostCents} warmMinPages=${warmMinPages ?? "off"}`);
  return mode;
}

/*
 * Vision page reader (DOCSLURP_VISION_PAGE_READER): vision-extract's plain page transcription read by the same registered
 * page image reader (vision-page-reader.ts). Shares the reader's per-document page budget and organization daily cost cap.
 */
export const VISION_PAGE_READER_MODES = ["off", "all"] as const;
export type VisionPageReaderMode = (typeof VISION_PAGE_READER_MODES)[number];
export const VISION_PAGE_READER_METRIC = "vision-page-reader";

/**
 * `DOCSLURP_VISION_PAGE_READER`: `off` (default, also unset) or `all`, or a tier word (`fastest`, `balanced`, `smart`)
 * resolved by @docslurp/shared selectVisionTranscriptionRoute against the registered reader's measured eval composite.
 * Throws on anything else.
 */
export function visionPageReaderMode(env: NodeJS.ProcessEnv = process.env): VisionPageReaderMode {
  const raw = env.DOCSLURP_VISION_PAGE_READER?.trim().toLowerCase();
  if (!raw) return "off";
  const valid = (ROUTE_TIERS as readonly string[]).includes(raw) || (VISION_PAGE_READER_MODES as readonly string[]).includes(raw);
  if (!valid) {
    throw new Error(`DOCSLURP_VISION_PAGE_READER must be one of ${[...VISION_PAGE_READER_MODES, ...ROUTE_TIERS].join(", ")}; got ${JSON.stringify(raw)}`);
  }
  // DOCSLURP_DISABLE=page-reader (or `ai`) turns the reader off in its vision-transcription mode too.
  if (switchDisabled(env, "page-reader")) return "off";
  if ((ROUTE_TIERS as readonly string[]).includes(raw)) return visionPageReaderRoute(raw as RouteTier).pageReader ? "all" : "off";
  return raw as VisionPageReaderMode;
}

/** The vision transcription route a tier word selects for this deployment's registered reader. */
export function visionPageReaderRoute(tier: RouteTier) {
  // Keep the deployment's measured tier decision when evaluating a vision override.
  const provider = pageImageReaderProvider() ?? visionPageImageReaderProvider();
  return selectVisionTranscriptionRoute(tier, { pageReader: provider ? { evalScore: provider.evalScore ?? null } : null });
}

/**
 * Startup check, run with the OCR mode check. Throws (the worker does not start) when the vision page reader is on but
 * cannot run: an unknown value, no registered reader, or a reader that is not ready. A tier word that resolves to the
 * hosted route is logged and starts.
 */
export function assertVisionPageReaderConfiguration(env: NodeJS.ProcessEnv): VisionPageReaderMode {
  const raw = env.DOCSLURP_VISION_PAGE_READER?.trim().toLowerCase() ?? "";
  const mode = visionPageReaderMode(env);
  const tier = (ROUTE_TIERS as readonly string[]).includes(raw) ? ` tier=${raw} option=${visionPageReaderRoute(raw as RouteTier).optionId}` : "";
  if (mode === "off") {
    if (tier) console.log(`[vision-extract] page-reader mode=off${tier}`);
    return mode;
  }
  const provider = visionPageImageReaderProvider() ?? pageImageReaderProvider();
  if (!provider) {
    throw new Error(`DOCSLURP_VISION_PAGE_READER=${raw} needs a page image reader plugin (pageImageReader in DOCSLURP_EXTRACTOR_PLUGINS); refusing to start rather than read pages anywhere else`);
  }
  provider.assertConfigured();
  // Vision transcription sends many jobs at once (documents and batches in parallel): each must reserve its cost against
  // the organization's daily cap, or concurrent jobs could all be admitted under it.
  if (typeof provider.estimateJobCostCents !== "function") {
    throw new Error(`DOCSLURP_VISION_PAGE_READER=${raw} needs a reader that estimates its job cost (estimateJobCostCents); refusing to start`);
  }
  console.log(
    `[vision-extract] page-reader mode=${mode}${tier} provider=${provider.id} maxPages=${ocrPageReaderMaxPages(env)} ` +
      `orgDailyMaxCostCents=${ocrPageReaderOrgDailyMaxCostCents(env)} maxLongEdgePx=${provider.maxLongEdgePx ?? "default"} ` +
      `warmMinPages=${pageReaderWarmMinPages(provider, env) ?? "off"}`,
  );
  return mode;
}



/*
 * Math page reader (DOCSLURP_MATH_PAGE_READER): the pages evidence routing reads only because their math encodings say a
 * read recovers formulas the text layer lost (stages/math-page-reader.ts) go to a dedicated, explicitly registered reader
 * (`mathPageImageReader`) before the run's hosted vision route. Shares the readers' per-document page budget and
 * organization daily cost cap; a page it does not return goes hosted as without it.
 */
export const MATH_PAGE_READER_MODES = ["off", "warm", "on"] as const;
export type MathPageReaderMode = (typeof MATH_PAGE_READER_MODES)[number];
export const MATH_PAGE_READER_METRIC = "math-page-reader";

/**
 * `DOCSLURP_MATH_PAGE_READER`: `off` (default, also unset); `warm`, jobs marked `requireReady` so the reader never starts
 * or waits for a VM for math pages alone (they use one other routes keep ready, else the hosted route); or `on`, the
 * reader's own start rules apply. Queued Auto PDF math uses its separately enabled scan route for startup.
 * Throws on anything else.
 */
export function mathPageReaderMode(env: NodeJS.ProcessEnv = process.env): MathPageReaderMode {
  const raw = env.DOCSLURP_MATH_PAGE_READER?.trim().toLowerCase();
  if (!raw || raw === "off") return "off";
  if (raw !== "on" && raw !== "warm") throw new Error(`DOCSLURP_MATH_PAGE_READER must be off, warm or on; got ${JSON.stringify(raw)}`);
  // DOCSLURP_DISABLE=page-reader (or `ai`) turns every page reader route off, this one included.
  return switchDisabled(env, "page-reader") ? "off" : raw;
}

/**
 * `DOCSLURP_MATH_PAGE_READER_ORG_IDS`: the organizations the math reader serves, comma-separated ids (an evaluation
 * organization while the reader is measured). Unset or empty: every organization. Throws on a malformed id.
 */
export function mathPageReaderOrgIds(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> | null {
  const raw = env.DOCSLURP_MATH_PAGE_READER_ORG_IDS?.trim();
  if (!raw) return null;
  const ids = raw.split(",").map((id) => id.trim().toLowerCase());
  const bad = ids.find((id) => !ORG_ID.test(id));
  if (bad !== undefined) throw new Error(`DOCSLURP_MATH_PAGE_READER_ORG_IDS must be comma-separated organization ids; got ${JSON.stringify(bad)}`);
  return new Set(ids);
}

/**
 * Startup check, run with the OCR mode check. Throws (the worker does not start) when the math page reader is on but
 * cannot run: an unknown value, a malformed organization scope, no registered math reader (the general page reader is
 * never used in its place), a reader that is not ready, or one that cannot estimate its job cost.
 */
export function assertMathPageReaderConfiguration(env: NodeJS.ProcessEnv): MathPageReaderMode {
  const mode = mathPageReaderMode(env);
  const orgs = mathPageReaderOrgIds(env); // malformed scoping stops the worker even with the reader off
  if (mode === "off") return mode;
  const provider = mathPageImageReaderProvider();
  if (!provider) {
    throw new Error(`DOCSLURP_MATH_PAGE_READER=${mode} needs a math page image reader plugin (mathPageImageReader in DOCSLURP_EXTRACTOR_PLUGINS); refusing to start rather than read pages anywhere else`);
  }
  provider.assertConfigured();
  if (typeof provider.estimateJobCostCents !== "function") {
    throw new Error(`DOCSLURP_MATH_PAGE_READER=${mode} needs a reader that estimates its job cost (estimateJobCostCents); refusing to start`);
  }
  console.log(
    `[vision-extract] math-page-reader mode=${mode} provider=${provider.id} orgs=${orgs ? orgs.size : "all"} maxPages=${ocrPageReaderMaxPages(env)} ` +
      `orgDailyMaxCostCents=${ocrPageReaderOrgDailyMaxCostCents(env)} maxLongEdgePx=${provider.maxLongEdgePx ?? "default"} ` +
      `warmMinPages=${pageReaderWarmMinPages(provider, env) ?? "off"}`,
  );
  return mode;
}

/**
 * Whether the page image reader may read this project's pages under its privacy mode (design Q14). `standard` (or
 * unset): yes. `local-only` / `strict-privacy`: only when the provider declares an operator-registered private route
 * (`privateRoute`) that resolves as `private` under the same registration test `privacy.ts` applies to `llm://private`
 * routes. Anything else (no declaration, an unregistered or mismatched route, an unknown mode) is refused: fail closed.
 */
export function pageReaderAllowedForPrivacy(
  provider: Pick<PageImageReaderProvider, "privateRoute">,
  privacyMode: string | null | undefined,
): boolean {
  if (privacyModeAllowsHosted(privacyMode ?? "standard")) return true;
  const route = provider.privateRoute;
  if (!route || typeof route.modelUri !== "string" || !isPrivateModelUri(route.modelUri)) return false;
  try {
    return resolveProviderTarget({
      provider: PRIVATE_MODEL_PROVIDER,
      target: "private",
      modelUri: route.modelUri,
      capability: route.capability,
      ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}),
    }) === "private";
  } catch {
    return false;
  }
}
