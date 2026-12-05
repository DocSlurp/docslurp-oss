/*
 * Flat per-option page pricing (owner decision 2026-12-05): every page of a run bills at its processing option's list
 * class, whatever read it. Text bills `fast`, Auto `ocr`, Smartest (and visual indexing) `rich` (shared billing.ts
 * optionPageClass). Reads still record what read a page (the charge's metric, `readBy`), and every charge keeps its
 * per-page id, so idempotency and the database settlement (migration 0185) are unchanged: only the price is the option's.
 *
 * Rollout safety: a worker from before this rule prices a page by its reader (and a Rich read by its output tokens). So a
 * run is priced by option only when, at its first start, every live worker advertised `billing.option-page-class` and the
 * operator has it on (DOCSLURP_OPTION_PAGE_PRICING, default on). The class is pinned on the run
 * (`run:page-billing-option-class`) so every activity, shard and page task prices alike, and a run started earlier keeps
 * per-read pricing until it ends: no run is priced under both rules.
 */
import { deferredProfilesEnabled, optionPageClass, optionPagePricingEnabled, PAGE_MODES, type PageMode, type PipelineFeatures } from "@docslurp/shared";

/** Run artifact slot holding the run's option class (`fast`, `ocr`, `rich`), or "0" for per-read pricing. */
export const OPTION_PAGE_CLASS_SLOT = "run:page-billing-option-class";

/** Slots whose presence means the run was started (and may have been billed) by an earlier release. */
const EARLIER_RULE_SLOTS = ["run:page-billing-rules", "run:page-billing-ocr"] as const;

type ArtifactReader = { read(key: string): string | undefined | null };
type ArtifactLedger = ArtifactReader & { record(key: string, value: string): void };

/** DOCSLURP_OPTION_PAGE_PRICING: `off` (or `0`, `false`) keeps new runs on per-read pricing. Default on (shared billing.ts). */
export function optionPagePricingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return optionPagePricingEnabled(env);
}

/**
 * Pin the run's option class unless it has a decision. Only a run's first start can choose option pricing: a run with an
 * earlier billing pin, a completion report or a completed document was started under per-read pricing and keeps it. Then
 * only when the operator has it on and every live worker advertises the capability; a fleet check that fails reads as no.
 * Call before any other billing pin is written.
 */
export async function pinRunOptionPageClass(
  state: { artifactLedger: ArtifactLedger; run: { pipeline: PipelineFeatures; stats?: Record<string, unknown> | null } },
  fleetSupports: () => Promise<boolean>,
  options: { completedDocuments: boolean; env?: NodeJS.ProcessEnv },
): Promise<PageMode | null> {
  const stored = state.artifactLedger.read(OPTION_PAGE_CLASS_SLOT);
  if (stored !== undefined && stored !== null) return parseOptionPageClass(stored);
  let reason: "on" | "started-earlier" | "deferred-indexing" | "operator-off" | "fleet-not-ready" | "fleet-check-failed" = "on";
  if (EARLIER_RULE_SLOTS.some((slot) => state.artifactLedger.read(slot)) || state.run.stats?.pageCharges || options.completedDocuments) {
    reason = "started-earlier";
  } else if (deferredProfilesEnabled() && (state.run.pipeline.indexingMode ?? "full") !== "full") {
    // Pages materialized on demand bill through their own decision (db/page-base-fee.ts billLockedMaterializedPages), which
    // prices by reader; such a run keeps per-read pricing rather than mixing both rules.
    reason = "deferred-indexing";
  } else if (!optionPagePricingConfigured(options.env ?? process.env)) reason = "operator-off";
  else {
    const supported = await fleetSupports().then((value) => value, () => null);
    if (supported === null) reason = "fleet-check-failed";
    else if (!supported) reason = "fleet-not-ready";
  }
  const pageClass = reason === "on" ? optionPageClass(state.run.pipeline) : null;
  state.artifactLedger.record(OPTION_PAGE_CLASS_SLOT, pageClass ?? "0");
  if (pageClass) console.log(`[option-pricing] run pinned to option pricing class=${pageClass}`);
  else console.warn(`[option-pricing] run pinned to per-read pricing reason=${reason}`);
  return pageClass;
}

/** The run's option class, or null when it bills per read (pinned "0", no pin, or a value this build does not know). */
export function runOptionPageClass(ledger: ArtifactReader): PageMode | null {
  return parseOptionPageClass(ledger.read(OPTION_PAGE_CLASS_SLOT));
}

function parseOptionPageClass(value: string | undefined | null): PageMode | null {
  if (!value || value === "0") return null;
  if ((PAGE_MODES as readonly string[]).includes(value)) return value as PageMode;
  // Unknown values never price a page below its reader: per-read pricing, loudly.
  console.error(`[option-pricing] unknown option class pin value=${String(value).slice(0, 16)}: per-read pricing`);
  return null;
}

/**
 * The option class the automatic-call margin gate values a vision page read at (AutomaticCallValueInput.pageClass), or null
 * to value it as before. Owner decision 2026-12-05: first reads and Smartest reads are valued at the option's list price
 * (Text `fast`, Smartest `rich`); Auto's vision reads (table and region re-reads, escalations of OCR pages) keep their
 * Rich-based value, so they still run under flat pricing. Their cost against the Auto list price is accepted margin,
 * bounded by the region and escalation caps, and visible per run (`[option-pricing] run-margin`). Table page reads never
 * pass a class (vision-runtime.ts).
 */
export function marginPageClass(pageClass: PageMode | null | undefined): PageMode | null {
  return pageClass === "fast" || pageClass === "rich" ? pageClass : null;
}
