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
import { optionPageClass, optionPagePricingEnabled, PAGE_MODES, type PageMode, type PipelineFeatures } from "@docslurp/shared";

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
  let reason: "on" | "started-earlier" | "operator-off" | "fleet-not-ready" | "fleet-check-failed" = "on";
  if (EARLIER_RULE_SLOTS.some((slot) => state.artifactLedger.read(slot)) || state.run.stats?.pageCharges || options.completedDocuments) {
    reason = "started-earlier";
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

/** A stored pin value as a class: `fast`, `ocr` or `rich`, else null (per-read pricing). For code that reads the run row itself. */
export function storedOptionPageClass(value: string | undefined | null): PageMode | null {
  return value && (PAGE_MODES as readonly string[]).includes(value) ? value as PageMode : null;
}

type PinSql = <T extends object[]>(strings: TemplateStringsArray, ...values: never[]) => Promise<T>;
type PinClient = PinSql & { begin<T>(fn: (tx: PinSql) => Promise<T>): Promise<T> };

/**
 * Pin for a run that materializes pages on demand (a query or backfill run: it never passes the run-start pin). One
 * transaction under the run's row lock, so the first writer wins and concurrent ranges of a run price alike:
 * - a run whose page charges carry an option class keeps that class (a pin an older worker's artifact write removed);
 * - a run with other page charges (started under per-read pricing) is pinned per-read;
 * - otherwise the run's option class when the operator has it on and every live worker advertises the capability.
 * A fleet check that fails throws (the activity retries): a transient error never pins a run to per-read pricing.
 * Returns the run's class as stored.
 */
export async function pinMaterializingRunOptionPageClass(
  sql: unknown,
  state: { artifactLedger: ArtifactLedger; run: { id: string; pipeline: PipelineFeatures } },
  fleetSupports: () => Promise<boolean>,
  pageChargeMetrics: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<PageMode | null> {
  const known = state.artifactLedger.read(OPTION_PAGE_CLASS_SLOT);
  if (known !== undefined && known !== null) return parseOptionPageClass(known);
  let wanted: PageMode | null = null;
  let reason = "on";
  if (!optionPagePricingConfigured(env)) reason = "operator-off";
  else if (await fleetSupports()) wanted = optionPageClass(state.run.pipeline);
  else reason = "fleet-not-ready";
  const { pin, wrote } = await (sql as PinClient).begin(async (tx) => {
    const [row] = await tx<{ pin: string | null }[]>`
      select r.artifacts ->> ${OPTION_PAGE_CLASS_SLOT as never}::text as pin from project_runs r where r.id = ${state.run.id as never} for update`;
    if (!row) throw new Error(`run not found: ${state.run.id}`);
    if (row.pin !== null) return { pin: row.pin, wrote: false };
    // Read after the lock, in its own statement, so charges committed while this waited are seen.
    const [charged] = await tx<{ any_charge: boolean; option_class: string | null }[]>`
      select count(*) > 0 as any_charge, max(e.metadata ->> 'optionClass') as option_class
      from usage_attribution e where e.run_id = ${state.run.id as never} and e.stamped_org_id = (select coalesce(r.org_id, (select w.org_id from projects w where w.id = r.project_id)) from project_runs r where r.id = ${state.run.id as never})
        and e.metric = any(${[...pageChargeMetrics] as never}::text[])`;
    const value = charged?.any_charge ? (storedOptionPageClass(charged.option_class) ?? "0") : (wanted ?? "0");
    await tx`update project_runs set artifacts = artifacts || jsonb_build_object(${OPTION_PAGE_CLASS_SLOT as never}::text, ${value as never}::text)
      where id = ${state.run.id as never}`;
    return { pin: value, wrote: true };
  });
  state.artifactLedger.record(OPTION_PAGE_CLASS_SLOT, pin);
  if (wrote && pin !== "0") console.log(`[option-pricing] materializing run pinned class=${pin}`);
  else if (wrote) console.warn(`[option-pricing] materializing run pinned to per-read pricing reason=${reason === "on" ? "started-earlier" : reason}`);
  return parseOptionPageClass(pin);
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
 * to value the read as before (a run on per-read pricing). Every option passes its class, table and region reads included:
 * the page bills its class once, whoever reads it, so a read is worth at most that page. An escalation states its own
 * role and the provider values it by that role.
 */
export function marginPageClass(pageClass: PageMode | null | undefined): PageMode | null {
  return pageClass === "fast" || pageClass === "ocr" || pageClass === "rich" ? pageClass : null;
}
