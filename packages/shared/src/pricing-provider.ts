/*
 * Pricing provider: the one seam through which DocSlurp turns measured work into credits and internal cost.
 *
 * Core measures work (pages read, model output tokens, media seconds, stored bytes, searches, chat answers) and owns the
 * usage ledger, spend checks, attribution, budgets and AI-usage logging. How that work is priced is the provider's:
 * per-unit prices, which work is charged, plan limits, quotes and internal cost rates.
 *
 * Core ships an open default (`OPEN_PRICING`, pricing-open.ts): a flat, transparent per-page rule a self-hosted
 * deployment can live with. A deployment replaces it with a provider module named in DOCSLURP_PRICING_PLUGIN
 * (`@docslurp/shared/pricing-loader`). Fail closed: under DOCSLURP_SERVICE_PROFILE=service nothing here falls back to
 * the open default; `pricing()` throws until a non-default provider is installed.
 *
 * Contract: docs/billing/pricing-provider.md.
 */
import type { CostEstimate } from "./jobs.js";
import { OPEN_PRICING } from "./pricing-open.js";
import type { PipelineProfileId } from "./billing.js";
import type { SearchMode } from "./project.js";
import { serviceProfileActive } from "./deployment-profile.js";

/**
 * What a search is priced on: the mode it ran in, whether LLM query strategies ran, whether the hosted reranker ranked
 * its candidates, and the measured provider cost (cents) of metered calls a provider may pass through (every hosted
 * reranker call, a fallback's included). `providerCostCents` covers the whole charge, not each of its `searches`.
 */
export type SearchPriceOptions = { llmStrategies?: boolean; mode?: SearchMode; hostedRerank?: boolean; providerCostCents?: number };

export const PRICING_PROVIDER_API_VERSION = 1;

/**
 * How one page is charged, cheapest first: `fast` (its text layer is used), `ocr` (an OCR engine transcribed it: the OCR
 * route's recogniser, page reader or hosted OCR model) and `rich` (a vision model interpreted it). A provider's prices must
 * keep that order for any page count: fast <= ocr <= rich (`assertPricingProvider` checks it at install).
 */
export type PageMode = "fast" | "ocr" | "rich";
/** The page classes in price order, cheapest first. */
export const PAGE_MODES: readonly PageMode[] = ["fast", "ocr", "rich"];
/** Chat answer price tiers; the provider maps models to them. */
export type ChatAnswerTier = "standard" | "advanced" | "premium";
export const CHAT_ANSWER_TIERS: readonly ChatAnswerTier[] = ["standard", "advanced", "premium"];
/** Optional per-document features, charged once per document when their stage runs. */
export const DOCUMENT_FEATURES = ["documentSummary", "structuredFields", "knowledgeGraph", "propositions"] as const;
export type DocumentFeature = (typeof DOCUMENT_FEATURES)[number];
/**
 * One charge for chart & diagram export: `visuals` model-sourced visuals (deterministic sources are never passed here),
 * each needing `callsPerVisual` generator calls for the requested `formats` (chart-export-estimate.ts).
 */
export type VisualExportChargeInput = {
  visuals: number;
  callsPerVisual: number;
  formats: readonly import("./chart-export.js").ChartExportFormat[];
};
export type PageClass = "text" | "complex" | "scanned";
export type PageMix = Record<PageClass, number>;

export type IngestEstimateInput = {
  pages: number;
  /** Fractions of pages per class; normalized, so any positive weights work. */
  mix: Partial<PageMix>;
  profile?: PipelineProfileId;
  /** Org concurrent worker ceiling (default: the provider's funded worker slots). */
  workerSlots?: number;
  /** Number of files in the batch. */
  documents?: number;
  audioMinutes?: number;
  videoMinutes?: number;
  /** Optional per-document features to price; off unless set. */
  features?: Partial<Record<DocumentFeature, boolean>>;
  /** Pages, beyond `pages`, that no model reads in any quality (Word, slide and sheet files). */
  fastOnlyPages?: number;
};

export type IngestEstimate = {
  pages: number;
  profile: PipelineProfileId;
  workers: number;
  effectiveParallelism: number;
  workerSeconds: number;
  wallSeconds: number;
  pagesPerMinute: number;
  minutesPer100Pages: number;
  fastPages: number;
  /** Pages an OCR engine reads (scanned and image pages under `auto`). */
  ocrPages: number;
  richPages: number;
  /** Rich pages counted for audio and video minutes. */
  mediaRichPages: number;
  credits: {
    totalCredits: number;
    breakdown: { fast: number; ocr: number; rich: number; media: number; features: number };
  };
  /** Credits per enabled optional feature, across all documents. */
  featureCredits: Partial<Record<DocumentFeature, number>>;
  pagesPerDollar: number;
  creditsPer1000Pages: number;
  storage: { bytes: number; objectBytes: number; indexBytes: number; monthlyCredits: number };
};

/** What one quality mode costs, as the provider presents it. */
export type QualityModePricing = {
  /** Credits per 1,000 pages; min === max for a flat price. */
  creditsPer1kPages: { min: number; max: number };
  /** What the price depends on, for a tooltip or footnote. */
  priceNote: string;
};

/** Customer plan limits and payment options. */
export type PricingPlans = {
  /** Self-serve credit packs, in cents. */
  creditPacksCents: readonly number[];
  /** One-time starter grant per user, in credits. */
  starterCredits: number;
  /** Org-wide concurrent worker ceiling: before and after the org's first paid grant. */
  workerSlots: { starter: number; funded: number };
  /** Monthly price of a dedicated deployment, when sold. */
  privateDedicatedMonthlyUsd: number | null;
};

/** Quote request types, defined in upload-quote.ts and file-profile.ts; repeated here as the provider sees them. */
export type ProviderQuoteArgs = {
  files: readonly import("./upload-quote.js").QuoteFile[];
  profile: import("./upload-quote.js").EstimateProfile;
  speedBoost?: boolean;
};
export type ProviderQuote = { estimate: CostEstimate; media: import("./media-upload-estimate.js").UploadMediaEstimate | null };

/** Internal cost rates for local compute, in cents. Any omitted rate keeps the deployment's configured value. */
export type ComputeRateOverrides = Partial<{
  cpuCentsPerSecond: number;
  memoryCentsPerGbSecond: number;
  gpuCentsPerSecond: number;
  storageCentsPerGbMonth: number;
}>;

/**
 * Model calls the system makes on its own choice (a fallback, an escalation, a failover, a chart generator, a tier pool):
 * each is margin-checked before it is made (automatic-call-margin.ts).
 */
export const AUTOMATIC_CALL_KINDS = ["page-transcription", "chart-read", "chat-answer"] as const;
export type AutomaticCallKind = (typeof AUTOMATIC_CALL_KINDS)[number];
/** One automatic call as the margin gate plans it: the kind, the model and its planning token shape. */
export type AutomaticCallValueInput = {
  kind: AutomaticCallKind;
  model: string;
  /**
   * Why the system makes the call: `fallback` (a second try of a read the primary may already have billed),
   * `escalation` (a better read of a page already charged), `failover` (a second try of a chat answer), `pick` (the
   * system's choice of model for a first call). A provider states the value the call adds: a retry of an already
   * charged unit may add none (0).
   */
  role: "fallback" | "escalation" | "failover" | "pick";
  inputTokens: number;
  outputTokens: number;
  /**
   * `fallback` only: whether the primary's attempt of this read may have been billed (a rejected or cut-off answer, a
   * route overrun). False when the primary was refused before acceptance (no host under its routing constraints, a
   * throttle, an unavailable route): the fallback then serves the page's only billed read. Absent: unknown, treat as
   * billed.
   */
  primaryBilled?: boolean;
  /**
   * `fallback` only: whether the caller bills the page this read serves (a vision page read). False for reads whose
   * value is not a page charge (critique, chart export, document-map OCR, materialize). Absent: unknown, treat as false.
   */
  billsPage?: boolean;
  /**
   * The option class the page this call reads bills at, under flat per-option pricing (billing.ts optionPageClass): a
   * page bills its option's list price whatever reads it, so the call's billed value is at most that page price. Absent:
   * the caller states no option class (a table or region read, an escalation, a pool admission, a run on per-read
   * rules), and the provider values the call as before.
   */
  pageClass?: PageMode;
  /**
   * Expected-use hook only. The worker verified a whole-page PDF table render at most 1,200 px on the long edge and
   * selected the corresponding compact prompt for this read; the `-image-` profiles are the same reads of an uploaded
   * image that a VM fits to that edge before it is sent (the fit runs only after the read is admitted).
   */
  readProfile?: "compact-table-region-1200" | "compact-scan-tables-1200" | "compact-table-region-image-1200" | "compact-scan-tables-image-1200";
};

/**
 * The expected size of one automatic call and the ratio it must reach on it (PricingProvider.automaticCallExpectedUse).
 * `additionalCostUsd`: the expected cost, in USD, of work the call needs besides the model request (preparing its image),
 * added to the call's expected cost before the ratio is taken. Absent: none.
 */
export type AutomaticCallExpectedUse = { inputTokens: number; outputTokens: number; minMargin: number; additionalCostUsd?: number };

/** Price ceilings for a chart & diagram export generator, USD per million tokens. */
export type ChartGeneratorPriceCeiling = { inputUsdPerMTok: number; outputUsdPerMTok: number };

export interface PricingProvider {
  apiVersion: typeof PRICING_PROVIDER_API_VERSION;
  /** Stable id for logs and receipts. `open` is reserved for the open default. */
  id: string;
  /** Stamped on every billable unit event and pinned on runs, so a receipt says which rules charged it. */
  version: string;
  plans: PricingPlans;
  /**
   * The dense-page allowance (an integer, 1 or more) for PDF pages (an uploaded image bills one page a frame): a page whose text counts as this many
   * pages or fewer bills its text as 1, above it its full text volume; its area always bills in full
   * (billedPagePageEquivalents: max(text above the allowance else 1, area)). Office, EPUB, HTML and text files have none.
   * Billing (recordPageEquivalents' `allowance`) and quotes both apply it. Core's default is
   * DEFAULT_PAGE_EQUIVALENT_ALLOWANCE.
   */
  pageEquivalentAllowance: number;

  /** Credits for `pages` pages charged in `mode` (fractional). Must hold fast <= ocr <= rich for the same pages. */
  pageCredits(mode: PageMode, pages: number): number;
  /** Rich pages one model read of a page counts as, given its output tokens (unknown: 1). */
  richPagesForOutputTokens(outputTokens: number | null | undefined): number;
  /**
   * Optional. Rich pages a run or reprocess estimate's high end counts for one vision read of a page: a planning figure for
   * a dense page, not a ceiling (a page whose answer is longer can bill more, `richPagesForOutputTokens`). Absent, or not a
   * finite number of at least 1: 1 (estimatePipelineWork).
   */
  estimateHighRichPagesPerRead?(): number;
  /** Rich pages an audio or video file counts as for its duration. */
  mediaRichPages(kind: "audio" | "video", seconds: number): number;
  /** Monthly storage credits for `bytes` stored. */
  storageCreditsPerMonth(bytes: number): number;
  /** Credits for keeping `bytes` for `months` (30-day months) beyond an extract's free window. */
  extractRetentionCredits(bytes: number, months: number): number;
  /** Searches one search counts as (LLM query strategies and the hosted reranker may count more). */
  searchUnits(opts: SearchPriceOptions): number;
  /** Credits for `searches` searches; `mode` is the search mode that ran (omitted: deep). May add `providerCostCents`. */
  searchCredits(searches: number, opts: SearchPriceOptions): number;
  webSearchCredits(opts: { deep?: boolean; includeContent?: boolean }): number;
  webPageCredits(pages: number): number;
  webMapCredits(urls: number): number;
  /** Answer tier of a chat model id (`provider/model`, bare `model`). */
  chatModelTier(model: string | null | undefined): ChatAnswerTier;
  /** Chat answers one turn of `totalTokens` counts as. */
  chatAnswerUnits(totalTokens: number | null | undefined): number;
  chatAnswerCredits(opts: { model?: string | null; tier?: ChatAnswerTier; totalTokens?: number | null }): number;
  /** Optional price for transcribing chat audio, independent of the answer tier. */
  chatTranscriptionPrice?(): { creditsPerMinute: number; minimumBillableSeconds: number };
  /** Credits for one optional feature over one document of `pages` pages. */
  featureCredits(feature: DocumentFeature, pages: number): number;
  /** Credits for chart & diagram export (per visual a generator model read, exported or not). */
  visualExportCredits(input: VisualExportChargeInput): number;
  /**
   * Credits for the second read of a model-read visual: the one repair of an invalid answer, or the one retry of an
   * answer cut off at its output cap. Charged once per visual at most (a visual's first read plus at most one second read).
   */
  visualExportRetryCredits(): number;
  /**
   * Expected second reads per model-read visual, between 0 and 1, for estimates and quotes: they add this share of
   * `visualExportRetryCredits()` to every model-read visual they price.
   */
  chartExportExpectedRetriesPerRead(): number;
  /**
   * Optional. Credits for one summary-tree unit: one section-summary model call that returned (billing.ts
   * `summaryTreeUnitPrice`). A provider without this method has no price for the unit, and a deployment that bills
   * (`summaryTreeBillingActive`) then builds no summary tree: the unit is never priced from a default.
   */
  summaryTreeCallCredits?(): number;
  /**
   * What one automatic call of this kind, role and planning shape bills the customer, in USD, or null when this
   * deployment does not bill it (no margin check then). Required where pricing is required (pricingRequired): a provider
   * without it is refused at install, and a null answer there refuses the call (fail closed). Core compares it with the call's worst-case provider
   * cost at the highest current price the route can reach (automatic-call-margin.ts).
   */
  automaticCallValueUsd?(call: AutomaticCallValueInput): number | null;
  /**
   * Optional: the tokens a page-transcription call is expected to use (a measured average for its model, with any
   * headroom the provider wants) and the ratio billed value / expected cost it must reach, or null to keep the planning
   * worst case. When stated, core prices these tokens at the same highest current route price instead of the planning
   * tokens and the model's largest image (automatic-call-margin.ts). `priceSource` says how that price was found
   * (`listing`, `cap`, `list-price`) so a provider can hold more headroom on a cap. An invalid answer, a throw, or a
   * ratio below 1 keeps the planning worst case.
   */
  automaticCallExpectedUse?(call: AutomaticCallValueInput & { priceSource: string }): AutomaticCallExpectedUse | null;
  /** Multiplier on unit charges for the opt-in speed boost (1 when off). */
  speedBoostMultiplier(speedBoost: boolean): number;
  /** Share of the completion page charge a run pays, given the stages it executes and reuses. */
  pageChargeShare(plan: { stageOrder: readonly string[]; reusedStages: readonly string[] }): number;
  /** Price of one pricing profile (`fast`, `fastest`, `smartest`, `visual`; billing.ts PIPELINE_PROFILE_IDS). */
  qualityModePricing(mode: PipelineProfileId): QualityModePricing;
  /** Body of the public price list (`GET /v1/billing/prices`), beyond `pricingVersion` and plans. */
  publicPrices(): Record<string, unknown>;
  /** Planning estimate of ingesting pages and media. */
  estimateIngest(input: IngestEstimateInput): IngestEstimate;
  /**
   * Quote an upload. Files may carry a client file profile (`file.profile`, file-profile.ts): untrusted, already validated
   * and clamped, used only to estimate. It never affects what a run is charged.
   */
  quoteUpload(args: ProviderQuoteArgs): ProviderQuote;
  /**
   * The full estimate for files and settings: ingest credits, monthly hosting and usage, neutral lines, ranges, the
   * pricing version and how long it holds (`assembleEstimateQuote` builds the shape). Must answer in milliseconds: it runs
   * on every knob change of an interactive quote.
   */
  quote(args: import("./estimate-quote.js").ProviderEstimateArgs): import("./estimate-quote.js").EstimateQuote;

  /** Internal cost (our own cost reports; never a customer charge). */
  internalCost: {
    /**
     * Local compute rate overrides for the named rate card (DOCSLURP_COMPUTE_RATE_CARD), or null to keep defaults. `env`
     * is the environment the deployment profile resolves from (placement, explicit per-rate overrides); it defaults to
     * the process environment. A card that cannot price this placement throws rather than guessing a rate.
     */
    computeRates(rateCard: string | undefined, env?: NodeJS.ProcessEnv): ComputeRateOverrides | null;
    /** Internal list-price reference for allocated resources, in credits; null when none. */
    listCredits(resources: { cpuSeconds?: number; memoryGbSeconds?: number }): number | null;
    /** Provider cost in cents of a remote sandbox run; 0 when unknown. */
    sandboxCostCents(args: { provider: string; cores: number; memoryGib: number; seconds: number }): number;
    /** When the sandbox rates were observed (ISO date), or null. */
    sandboxRatesObservedAt(provider: string): string | null;
    /** Infrastructure cost of one worker slot per hour in USD, for routing cost bounds; null when unknown. */
    workerSlotUsdPerHour(): number | null;
    /**
     * Highest input and output list prices (USD per million tokens) a chart & diagram export generator may have for the
     * worker to call it, or null to let core derive them from `visualExportCredits` (worker
     * chart-export/model-selection.ts).
     */
    chartGeneratorMaxPricesUsdPerMTok(): ChartGeneratorPriceCeiling | null;
  };
}

const REQUIRED_METHODS: ReadonlyArray<keyof PricingProvider> = [
  "pageCredits", "richPagesForOutputTokens", "mediaRichPages", "storageCreditsPerMonth", "extractRetentionCredits",
  "searchUnits", "searchCredits", "webSearchCredits", "webPageCredits", "webMapCredits", "chatModelTier",
  "chatAnswerUnits", "chatAnswerCredits", "featureCredits", "visualExportCredits", "visualExportRetryCredits",
  "chartExportExpectedRetriesPerRead", "speedBoostMultiplier", "pageChargeShare",
  "qualityModePricing", "publicPrices", "estimateIngest", "quoteUpload", "quote",
];

/** Throw unless `value` is a complete provider for this API version. */
export function assertPricingProvider(value: unknown): asserts value is PricingProvider {
  const provider = value as Partial<PricingProvider> | null;
  if (!provider || typeof provider !== "object") throw new Error("pricing provider must be an object");
  if (provider.apiVersion !== PRICING_PROVIDER_API_VERSION) {
    throw new Error(`pricing provider apiVersion ${String(provider.apiVersion)} is not ${PRICING_PROVIDER_API_VERSION}`);
  }
  if (typeof provider.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(provider.id)) throw new Error("pricing provider id must be a short lowercase id");
  if (typeof provider.version !== "string" || !provider.version.trim() || provider.version.length > 64) throw new Error("pricing provider version must be a non-empty string");
  for (const method of REQUIRED_METHODS) {
    if (typeof provider[method] !== "function") throw new Error(`pricing provider ${provider.id} has no ${String(method)}()`);
  }
  if (provider.chatTranscriptionPrice !== undefined && typeof provider.chatTranscriptionPrice !== "function") {
    throw new Error(`pricing provider ${provider.id} has an invalid chatTranscriptionPrice()`);
  }
  const plans = provider.plans;
  if (!Number.isSafeInteger(provider.pageEquivalentAllowance) || provider.pageEquivalentAllowance! < 1 || provider.pageEquivalentAllowance! > 64) {
    throw new Error(`pricing provider ${provider.id} has an invalid pageEquivalentAllowance`);
  }
  if (!plans || !Array.isArray(plans.creditPacksCents) || !(plans.workerSlots?.starter >= 1) || !(plans.workerSlots?.funded >= 1)
    || !(plans.starterCredits >= 0)) {
    throw new Error(`pricing provider ${provider.id} has invalid plans`);
  }
  // Where pricing is required, every automatic call is margin-checked against the provider's value: a provider that
  // cannot state one would silently stop every fallback, escalation and failover. Refused at install (startup).
  if (pricingRequired() && typeof provider.automaticCallValueUsd !== "function") {
    throw new Error(`pricing provider ${provider.id} has no automaticCallValueUsd(), required where pricing is required`);
  }
  assertPageModeOrder(provider as PricingProvider);
  const cost = provider.internalCost;
  if (!cost || typeof cost.computeRates !== "function" || typeof cost.listCredits !== "function"
    || typeof cost.sandboxCostCents !== "function" || typeof cost.sandboxRatesObservedAt !== "function"
    || typeof cost.workerSlotUsdPerHour !== "function" || typeof cost.chartGeneratorMaxPricesUsdPerMTok !== "function") {
    throw new Error(`pricing provider ${provider.id} has an incomplete internalCost`);
  }
}

/**
 * Throw unless the provider's page prices are finite, non-negative and ordered fast <= ocr <= rich. Checked at a few page
 * counts: an upgrade from a cheaper class to a dearer one charges the difference, which must never be negative.
 */
function assertPageModeOrder(provider: PricingProvider): void {
  for (const pages of [1, 1_000]) {
    const credits = PAGE_MODES.map((mode) => provider.pageCredits(mode, pages));
    if (credits.some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error(`pricing provider ${provider.id} returned an invalid page price`);
    }
    for (let index = 1; index < credits.length; index += 1) {
      if (credits[index]! < credits[index - 1]!) {
        throw new Error(`pricing provider ${provider.id} prices ${PAGE_MODES[index]} pages below ${PAGE_MODES[index - 1]} pages`);
      }
    }
  }
}

/** The id the open default uses; a deployment provider may not claim it. */
export const OPEN_PRICING_ID = "open";

let installed: PricingProvider | null = null;

/** Whether this process runs the hosted service profile (DOCSLURP_PROFILE or DOCSLURP_SERVICE_PROFILE), where the open default is never allowed. */
export function pricingServiceProfile(env: Record<string, string | undefined> | undefined = processEnv()): boolean {
  return env !== undefined && serviceProfileActive(env);
}

function processEnv(): Record<string, string | undefined> | undefined {
  return typeof process !== "undefined" && process?.env ? process.env : undefined;
}

/**
 * Whether this process must price with a deployment provider: the service profile, or DOCSLURP_PRICING_REQUIRED=1 (set by
 * every deployed process that charges, including ones that do not run the service profile, such as the chat executor).
 */
export function pricingRequired(env: Record<string, string | undefined> | undefined = processEnv()): boolean {
  return pricingServiceProfile(env) || env?.DOCSLURP_PRICING_REQUIRED?.trim() === "1";
}

/**
 * The active provider. Fail closed: when pricing is required (pricingRequired), throws until a deployment provider is
 * installed (startup loads it before serving or polling), so a deployment that bills never prices with the open default,
 * even in a process whose startup forgot to load it.
 */
export function pricing(): PricingProvider {
  if (installed) return installed;
  if (pricingRequired()) {
    throw new Error("pricing is required here (DOCSLURP_SERVICE_PROFILE=service or DOCSLURP_PRICING_REQUIRED=1) but no pricing provider is installed (DOCSLURP_PRICING_PLUGIN); refusing to price with the open default");
  }
  return OPEN_PRICING;
}

/** Whether a deployment provider (not the open default) is installed. */
export function pricingProviderInstalled(): boolean {
  return installed !== null;
}

/** Install a deployment provider. Once per process; a second, different provider is an error. */
export function installPricingProvider(provider: PricingProvider): void {
  assertPricingProvider(provider);
  if (provider.id === OPEN_PRICING_ID) throw new Error("a deployment pricing provider may not use the reserved id `open`");
  if (installed && installed !== provider) throw new Error(`a pricing provider (${installed.id}) is already installed`);
  installed = provider;
}

/** Tests only: drop the installed provider. */
export function resetPricingProviderForTests(): void {
  installed = null;
}
