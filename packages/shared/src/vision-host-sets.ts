/**
 * Host sets of the vision models DocSlurp sends pages to on its own (the default vision read, the vision fallback
 * ladder, the OCR second read): one per model, the single source for its OpenRouter host allowlist (the worker's
 * vision profile `only`, the catalog's pinned route, the capability pool members) and the two per-request price
 * ceilings its reads are sent under.
 *
 * - `hosts`: every endpoint of the model with a stated US or EU region (capability-pools.ts `poolHostRegion`; the
 *   endpoint tag, or the provider's own statement recorded with its source and checked date) whose list price is at or
 *   under `wide`, and that is not China-owned (provider-regions.ts). A host is sent pages only once it is measured on
 *   the page-OCR development split (`quality`). A host with no measurement is a candidate: listed here for review,
 *   never sent a page, promoted by adding its measurement. Quality is judged per host, never from the weight precision
 *   alone: one host's serving stack can drop the image or invent text where another serving the same weights does not.
 * - `best`: the best-priced band, a narrower retry ceiling for a pool step the gate refuses at the wide band: set at the price of
 *   the dearest listed host whose page costs at most twice the cheapest stated-region host's (a page image plus prompt
 *   in, a page of Markdown out), re-checked with the listing. OpenRouter routes only to hosts at or under it, so a
 *   host that lowers its price joins the band and one that raises it leaves without a code change; when none is under
 *   it, the request is refused unbilled and the next step is tried.
 * - `wide`: the model's list price (the dearest host allowed), the `max_price` of the default read, the OCR second read
 *   and the same-model fallback step: every measured host is reachable, OpenRouter serves the cheapest and fails over
 *   to the others (owner 2026-12-09), and the gate prices the call at the cheapest (automatic-call-margin.ts `failover`).
 *
 * Neither ceiling allows a per-image fee: these models bill the image as prompt tokens. Prices are OpenRouter's public
 * endpoint listing (`checked`), USD per million tokens. Some regional endpoints are served but missing from the public and
 * authenticated listings (GPT-6 Luna's): such a host is kept only with a one-page probe served by its own endpoint id
 * and its price from the probe's receipt (`checked`); the model-price watch alerts when a rostered host is neither listed
 * nor recently probed.
 *
 * Live routing (owner 2026-12-09: prices on OpenRouter move, so allow as many hosts as possible and let live prices
 * rank them). A set with `live` is sent to every endpoint of OpenRouter's current listing, service tiers included,
 * except China-based providers, providers of unknown headquarters and `denied` hosts (each with its reason and date),
 * priced within `wide`, in our own order by price at the page shape (`liveVisionHostRoute`). OpenRouter's
 * `sort: "price"` does not document whether it orders by the input price, the output price or a blend, and page reads
 * are input-heavy, so the request sends that order as `provider.order` with `provider.only` and `allow_fallbacks`.
 * Hosts that passed the quality gate (`hosts` and `measured`) come first; a listed endpoint not yet measured is tried
 * only after all of them. `hosts` stays the configured allowlist: capability pools, the catalog route and the route
 * used before any listing is read.
 */
import { endpointPriceAt, lastEndpointPriceListing, type EndpointPrice, type EndpointPriceListing } from "./endpoint-prices.js";
import type { OcrEscalationPriceCeiling } from "./ocr-escalation-routes.js";
import { baseProviderSlug, isProviderAllowedByRegion, providerRegion } from "./provider-regions.js";

export interface VisionHostEntry {
  /** OpenRouter endpoint tag (`wafer/us`) or provider slug (`friendli`, every endpoint of a provider with a stated region). */
  readonly host: string;
  /** Composite on the page-OCR development split, with the eval run; null for a candidate, which is never sent a page. */
  readonly quality: { readonly value: number; readonly evalRef: string } | null;
  /**
   * The exact endpoint tags that were measured (`coreweave/nvfp4`), when `host` is a provider slug. Live routing counts
   * only these as measured: a provider's new variant (a `spot` or `flex` endpoint) is a different serving stack until it
   * is measured. Absent: `host` itself is the exact tag.
   */
  readonly endpoints?: readonly string[];
}

export interface VisionPriceBand {
  readonly inputUsdPerMTok: number;
  readonly outputUsdPerMTok: number;
}

export interface VisionHostSet {
  /** Bare OpenRouter model id. */
  readonly model: string;
  readonly hosts: readonly VisionHostEntry[];
  readonly best: VisionPriceBand;
  readonly wide: VisionPriceBand;
  /** YYYY-MM-DD of the endpoint listing the hosts and bands were checked against. */
  readonly checked: string;
  /**
   * Listed endpoints (provider slug or endpoint tag) that a provider-level region statement would admit but that are left
   * out of `hosts` (the configured pools and the catalog route), with why. Live routing may still use one that is not
   * `denied`.
   */
  readonly excluded?: Readonly<Record<string, string>>;
  /**
   * Live routing (`liveVisionHostRoute`): the hosts are derived from OpenRouter's current endpoint listing instead of
   * `hosts` alone. Off: requests go to `hosts` only.
   */
  readonly live?: boolean;
  /**
   * Hosts that passed the quality gate but state no single US or EU processing region (owner 2026-12-09: allowed), so
   * they cannot be capability-pool hosts (capability-pools.ts `poolHostRegion`). Live routing treats them as measured.
   */
  readonly measured?: readonly VisionHostEntry[];
  /** Hosts (provider slug or endpoint tag) live routing never sends a page to, with why and the date it was decided. */
  readonly denied?: Readonly<Record<string, VisionHostDenial>>;
}

export interface VisionHostDenial {
  readonly reason: string;
  /** YYYY-MM-DD. */
  readonly date: string;
}

const CANDIDATES_RUN = "tier-benchmark-v1/page-ocr/development/dev-page-ocr-20261117-pool-candidates";
const GLM_CANDIDATES_RUN = "tier-benchmark-v1/page-ocr/development/dev-page-ocr-20261203-glm-candidates";
const US_HOSTS_RUN = "tier-benchmark-v1/page-ocr/development/dev-page-ocr-20261204-luna-us-pareto-particle";

/**
 * The 2026-12-09 GLM host sweep: every endpoint of the model in that day's listing that is not China-owned and is priced
 * at or under the wide band, each pinned alone (`provider.only` = its tag, no fallbacks), production page prompt and
 * request shape, two repeats on 40 hash-sampled OmniDocBench pages against a same-run Pareto Inference control. Values
 * from this run are the fidelity v5 page composite on that set (the control read 0.790; a second control lane 0.791),
 * not the tier benchmark's scale. Gate: paired composite within 1 point of the control, each component within 3, every
 * page served.
 */
const HOST_SWEEP_RUN = "host-ab-v1/glm-5.3-flash/omnidocbench-40/2026-12-09-sweep";

/** Same harness, set and gate as HOST_SWEEP_RUN, for Fireworks' spot endpoints listed later that evening (control 0.778). */
const SPOT_SWEEP_RUN = "host-ab-v1/glm-5.3-flash/omnidocbench-40/2026-12-09-spot";

/**
 * GLM 5.3 Flash. Low-precision hosts were measured equal to fp8 ones (fp4 and nvfp4 matched fp8 across 15 endpoints,
 * 2026-10-21), so any precision is accepted, host by host.
 * Listing 2026-12-09 (40 endpoints): Pareto Inference $0.0585/$0.235 (nvfp4), Fireworks flex $0.075/$0.25 (a `flex`
 * service-tier endpoint: only a request naming its tier slug reaches it), CoreWeave $0.12/$0.38 (nvfp4), Inceptron
 * $0.15/$0.50 (fp8, EU), DeepInfra $0.15/$0.50 (fp4), Friendli $0.15/$0.50 (its one endpoint is tagged `friendli/zdr`;
 * the `friendli` slug matches it), Fireworks $0.15/$0.50. Particle AI now lists $0.11/$0.60, above the wide band's
 * completion price, so it is no longer a host. Endpoints with a stated region above the wide band (Sail Research us,
 * Together us, Fireworks us) are not listed; a provider slug's dearer endpoints are excluded by the ceiling.
 *
 * Earlier measurements (tier benchmark, two repeats against a same-run control, composite within 0.01, each tolerant
 * component within 0.03, 67/67 pages): Friendli (2026-11-17), CoreWeave, Inceptron and DeepInfra (2026-12-03), Pareto
 * Inference (2026-12-04). All four re-measured hosts passed the 2026-12-09 sweep (paired composite CoreWeave -0.8,
 * Inceptron +0.4, DeepInfra -0.3, Friendli -0.8). Fireworks standard and flex passed it too (-0.8 and -1.0, every page
 * served). A pool holds one entry per provider, so Fireworks is routed through its cheaper flex tier. Its region is
 * Fireworks' own statement for the service (capability-pools.ts POOL_PROVIDER_REGIONS).
 *
 * Wafer us is no longer routed (2026-12-09). It undercut Pareto Inference's listed price, so `sort: "price"` moved most
 * reads to it, and release regression checks of whole-page and table reads dropped with that move (same model and
 * prompt). Re-measured against a same-run Pareto Inference control, production page prompt, two repeats on 40
 * hash-sampled OmniDocBench pages: composite 0.763 against 0.790 (paired -2.7 points, 95% CI -4.4 to -1.2; 15 pages
 * worse, 3 better), and it refused 2 of the 40 images with HTTP 400 on every attempt.
 *
 * Measured and passing but stating no single US or EU processing region, so routed live but not pool hosts (`measured`,
 * allowed by the owner 2026-12-09): KT (Korea), River (Finland and Iceland), Doubleword (worldwide), Together, Modal and
 * NEAR AI. Measured and failing: `denied`.
 */
export const GLM_53_FLASH_HOST_SET: VisionHostSet = Object.freeze({
  model: "z-ai/glm-5.3-flash",
  hosts: Object.freeze([
    { host: "pareto-inference", quality: { value: 0.932, evalRef: US_HOSTS_RUN }, endpoints: ["pareto-inference/nvfp4"] },
    { host: "fireworks/flex", quality: { value: 0.781, evalRef: HOST_SWEEP_RUN } },
    { host: "coreweave", quality: { value: 0.931, evalRef: GLM_CANDIDATES_RUN }, endpoints: ["coreweave/nvfp4"] },
    { host: "friendli", quality: { value: 0.932, evalRef: CANDIDATES_RUN }, endpoints: ["friendli/zdr"] },
    { host: "inceptron", quality: { value: 0.932, evalRef: GLM_CANDIDATES_RUN }, endpoints: ["inceptron/fp8"] },
    { host: "deepinfra", quality: { value: 0.935, evalRef: GLM_CANDIDATES_RUN }, endpoints: ["deepinfra/fp4"] },
  ].map((entry) => Object.freeze(entry))),
  // The dearest host whose page (about 5,700 tokens in, 1,250 out) costs at most twice Pareto Inference's: CoreWeave.
  best: Object.freeze({ inputUsdPerMTok: 0.12, outputUsdPerMTok: 0.38 }),
  wide: Object.freeze({ inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 }),
  checked: "2026-12-09",
  excluded: Object.freeze({
    fireworks: "its standard endpoint ($0.15/$0.50) passed the 2026-12-09 sweep (-0.8), but a pool holds one entry per provider and its flex tier, which is listed, is cheaper; live routing uses both",
  }),
  live: true,
  measured: Object.freeze([
    { host: "fireworks", quality: { value: 0.782, evalRef: HOST_SWEEP_RUN } },
    { host: "fireworks/spot", quality: { value: 0.785, evalRef: SPOT_SWEEP_RUN } },
    { host: "near-ai", quality: { value: 0.79, evalRef: HOST_SWEEP_RUN }, endpoints: ["near-ai/fp8"] },
    { host: "river", quality: { value: 0.787, evalRef: HOST_SWEEP_RUN } },
    { host: "kt", quality: { value: 0.783, evalRef: HOST_SWEEP_RUN } },
    { host: "modal", quality: { value: 0.786, evalRef: HOST_SWEEP_RUN }, endpoints: ["modal/fp4"] },
    { host: "together", quality: { value: 0.785, evalRef: HOST_SWEEP_RUN } },
    { host: "doubleword", quality: { value: 0.781, evalRef: HOST_SWEEP_RUN }, endpoints: ["doubleword/fp4"] },
    // Passed on 2026-12-04; listed above the wide band's completion price on 2026-12-09, so it is routed only if it
    // comes back under it.
    { host: "particle-ai", quality: { value: 0.932, evalRef: US_HOSTS_RUN }, endpoints: ["particle-ai/nvfp4"] },
  ].map((entry) => Object.freeze(entry))),
  denied: Object.freeze({
    wafer: { date: "2026-12-09", reason: "wafer/us -2.7 against a same-run Pareto Inference control with HTTP 400s on 2 of 40 page images; wafer/nvfp4 -6.4 with HTTP 400s on images above about 10 megapixels" },
    "inference-net": { date: "2026-12-09", reason: "inference-net/us -1.2 (95% CI -2.5 to -0.1) and inference-net/fp4 -1.9, outside the 1-point gate" },
    venice: { date: "2026-12-09", reason: "HTTP 400 on every page image above about 4 megapixels (10 of 40 pages); -0.9 on the pages it served. Re-measure under the image bound before routing" },
    baseten: { date: "2026-12-09", reason: "HTTP 400 on every page image above about 4 megapixels (10 of 40 pages); -0.6 on the pages it served. Re-measure under the image bound before routing" },
    crusoe: { date: "2026-12-09", reason: "-1.7 (95% CI -3.4 to -0.4), outside the 1-point gate" },
    digitalocean: { date: "2026-12-09", reason: "-2.1 (95% CI -3.5 to -0.7), outside the 1-point gate" },
    makora: { date: "2026-12-09", reason: "-1.1 (95% CI -2.3 to -0.1), outside the 1-point gate" },
    modelrun: { date: "2026-12-09", reason: "-1.4 (95% CI -2.6 to -0.4), outside the 1-point gate" },
    nebius: { date: "2026-12-09", reason: "-1.2, outside the 1-point gate" },
    cohere: { date: "2026-12-09", reason: "-2.8 with answers cut off at the length limit" },
    mistral: { date: "2026-12-09", reason: "-2.3 with failed reads; table reads -8.7 (95% CI -15.5 to -3.1)" },
    parasail: { date: "2026-12-09", reason: "table reads -5.0 (95% CI -9.8 to -1.0)" },
    darkbloom: { date: "2026-12-09", reason: "-17 with failed reads; p50 46 s" },
    relace: { date: "2026-12-09", reason: "serves the model text-only: the page image is not read" },
    "fireworks/us": { date: "2026-12-04", reason: "failed the page-OCR gate (66/67 pages)" },
    "fireworks/spot/flex": { date: "2026-12-09", reason: "served 7 of 80 page reads and 11 of 64 table reads in 40 minutes (shared-pool 429s, p50 130 s); table reads -16.5 against the control" },
  }),
});

/**
 * GPT-6 Luna on its US hosts. List price $0.10/$0.50 (untagged and `global` endpoints, which state no region); the
 * regional US endpoints bill $0.11/$0.55. Input is priced at the prompt-cache write rate the route bills on every request
 * ($0.1375; `max_price` still sends the $0.11 prompt rate, the lower of the two). Neither US endpoint is in the public
 * or authenticated listing (2026-12-04); each served one-page probes from its own endpoint id at the US price, and both
 * were measured on 2026-12-04 with the production prompt (Bedrock us-east-1 0.935 and 0.922, the second losing only an
 * equivalent matrix notation; Azure us 0.929 and 0.932; 67/67 pages each). OpenAI's own endpoint states no region
 * (a project without data residency is processed globally), so it is not a host here; a worker that attests OpenAI
 * data residency (openai-residency.ts) instead reads the vision pool's Luna step on OpenAI's regional API, a separate
 * pool member (capability-pools.ts directOpenAiLunaMember), not a host of this set.
 */
export const GPT_6_LUNA_HOST_SET: VisionHostSet = Object.freeze({
  model: "openai/gpt-6-luna",
  hosts: Object.freeze([
    { host: "amazon-bedrock/us-east-1", quality: { value: 0.929, evalRef: US_HOSTS_RUN } },
    { host: "azure/us", quality: { value: 0.931, evalRef: US_HOSTS_RUN } },
  ].map((entry) => Object.freeze(entry))),
  best: Object.freeze({ inputUsdPerMTok: 0.1375, outputUsdPerMTok: 0.55 }),
  wide: Object.freeze({ inputUsdPerMTok: 0.1375, outputUsdPerMTok: 0.55 }),
  checked: "2026-12-04",
});

export const VISION_HOST_SETS: readonly VisionHostSet[] = Object.freeze([GLM_53_FLASH_HOST_SET, GPT_6_LUNA_HOST_SET]);

/** The hosts a set sends pages to: its measured hosts, in order. Candidates are never sent a page. */
export function routedVisionHosts(set: VisionHostSet): string[] {
  return set.hosts.filter((entry) => entry.quality !== null).map((entry) => entry.host);
}

/** The host set of `model` (a bare OpenRouter id or its `llm://openrouter/` URI), or null. */
export function visionHostSet(model: string): VisionHostSet | null {
  const bare = model.trim().replace(/^llm:\/\/openrouter\//i, "").split(/[?#]/, 1)[0]!.toLowerCase();
  return VISION_HOST_SETS.find((set) => set.model === bare) ?? null;
}

/** A band of `set` as a per-request price ceiling over its routed hosts, with no per-image fee. */
export function visionBandCeiling(set: VisionHostSet, band: "best" | "wide"): OcrEscalationPriceCeiling {
  return Object.freeze({ ...set[band], imageUsd: 0, hosts: Object.freeze(routedVisionHosts(set)) });
}

/**
 * The ceiling the default read of `model` is sent under, or null for a model with no host set: its wide band, every
 * measured host, so OpenRouter can fail over from the cheapest host to the others (owner 2026-12-09: many hosts, never
 * one). The gate prices it at the first-choice host (automatic-call-margin.ts `failover`).
 */
export function visionPrimaryCeiling(model: string): OcrEscalationPriceCeiling | null {
  const set = visionHostSet(model);
  return set ? visionBandCeiling(set, "wide") : null;
}

/**
 * The token shape a page read is ranked at: a page image and prompt in, a page of Markdown out. Page reads are
 * input-heavy, and OpenRouter does not document which price `sort: "price"` orders by, so hosts are ordered here.
 */
export const VISION_PAGE_SHAPE = Object.freeze({ input: 2_500, output: 1_000 });

/** USD per million page-shaped reads at `endpoint`'s price at `at` (its time-of-day override, if one applies). */
export function visionPageShapeWeight(endpoint: EndpointPrice, at: Date): number {
  const price = endpointPriceAt(endpoint, at, VISION_PAGE_SHAPE.input);
  return price.inputUsdPerMTok * VISION_PAGE_SHAPE.input + price.outputUsdPerMTok * VISION_PAGE_SHAPE.output
    + (endpoint.requestUsd ?? 0) * 1e6 + (endpoint.imageUsd ?? 0) * 1e6;
}

/** Operator switch: `off` sends every host set to its configured hosts with `sort: "price"`, as before live routing. */
export const VISION_LIVE_HOSTS_ENV = "DOCSLURP_VISION_LIVE_HOSTS";

/** Whether `model` routes live: its host set has `live` and the operator has not turned live routing off. */
export function visionLiveHostsEnabled(model: string, env: Record<string, string | undefined> = typeof process !== "undefined" && process?.env ? process.env : {}): boolean {
  return Boolean(visionHostSet(model)?.live) && env[VISION_LIVE_HOSTS_ENV]?.trim().toLowerCase() !== "off";
}

/** The hosts a request is sent to and the order OpenRouter tries them in. */
export interface LiveVisionHostRoute {
  /** `provider.order`: measured hosts cheapest first at the page shape, then unmeasured hosts, cheapest first. */
  readonly order: readonly string[];
  /** `provider.only`: the same hosts, so a fallback never leaves them. */
  readonly only: readonly string[];
  /** The measured hosts in `order` (speed boost ranks only these). */
  readonly measured: readonly string[];
  /** Listed hosts not yet measured: tried only after every measured host. */
  readonly unmeasured: readonly string[];
  /** `listing`: derived from the last complete endpoint listing; `configured`: no listing yet, the set's measured hosts. */
  readonly source: "listing" | "configured";
}

function measuredEntries(set: VisionHostSet): VisionHostEntry[] {
  return [...set.hosts, ...(set.measured ?? [])].filter((entry) => entry.quality !== null);
}

/**
 * Whether live routing may send `set`'s pages to `endpoint` at all: not China-headquartered or China-serving
 * (provider-regions.ts, each row sourced from the provider's own documents), and not denied. A provider missing from
 * that table is unknown: allowed, but never measured, so it only ever follows the measured hosts as a fallback. The
 * request's China policy still applies afterwards and, with China-based providers off, drops unknown providers too.
 */
export function liveVisionHostAllowed(set: VisionHostSet, endpoint: string): boolean {
  const tag = endpoint.trim().toLowerCase();
  if (providerRegion(baseProviderSlug(tag)) === "cn") return false;
  // A denied slug or tag also covers the variants under it (`fireworks/us` denies `fireworks/us/spot`).
  return !Object.keys(set.denied ?? {}).some((denied) => tag === denied || tag.startsWith(`${denied}/`));
}

/**
 * Whether `endpoint` itself passed `set`'s quality gate: its exact tag was measured (`VisionHostEntry.endpoints`) and its
 * provider has a known non-China region. An unknown provider is fallback-only even if a tag of its was measured.
 */
export function liveVisionHostMeasured(set: VisionHostSet, endpoint: string): boolean {
  const tag = endpoint.trim().toLowerCase();
  if (!isProviderAllowedByRegion(baseProviderSlug(tag), false)) return false;
  return measuredEntries(set).some((entry) => (entry.endpoints ?? [entry.host]).includes(tag));
}

/** Before any listing: a live set's measured endpoints (exact tags), else the configured hosts. */
function configuredRoute(set: VisionHostSet): LiveVisionHostRoute {
  const hosts = set.live
    ? [...new Set(measuredEntries(set).flatMap((entry) => entry.endpoints ?? [entry.host]))].filter((host) => liveVisionHostAllowed(set, host))
    : routedVisionHosts(set);
  return Object.freeze({ order: Object.freeze([...hosts]), only: Object.freeze([...hosts]), measured: Object.freeze([...hosts]), unmeasured: Object.freeze([]), source: "configured" as const });
}

/**
 * Where a page read of `model` goes, or null for a model with no host set. A set without `live` keeps its configured
 * hosts. A live set ranks every endpoint of OpenRouter's last complete listing (`lastEndpointPriceListing`, re-read
 * every few minutes; the last good one is kept when a read fails), service tiers included, that is:
 *
 * - allowed (`liveVisionHostAllowed`: not China-based or of unknown headquarters, not denied, nor a variant of a denied
 *   host);
 * - priced, with listed prompt and completion rates at or under the wide band (the `max_price` the read is sent
 *   under; a dearer host could not serve it anyway);
 *
 * by price at the page shape (`VISION_PAGE_SHAPE`). Measured endpoints (their exact tag) come first; one not yet
 * measured, a provider's new variant included, goes after every measured one, so a new cheap host that reads badly never
 * wins a page on price: it serves only when every measured host failed or refused, and is promoted by adding its
 * measurement. With no listing read yet, or a listing with no measured host left, the measured endpoints are used in
 * their configured order: never a single host, never none.
 */
export function liveVisionHostRoute(model: string, options: { now?: number; listing?: EndpointPriceListing | null } = {}): LiveVisionHostRoute | null {
  const set = visionHostSet(model);
  if (!set) return null;
  if (!set.live) return configuredRoute(set);
  const now = options.now ?? Date.now();
  const listing = options.listing !== undefined ? options.listing : lastEndpointPriceListing(set.model, now);
  if (!listing) return configuredRoute(set);
  const at = new Date(now);
  const ranked = listing.endpoints
    .filter((endpoint) => endpoint.priced && liveVisionHostAllowed(set, endpoint.endpoint)
      && (endpoint.listedPromptUsdPerMTok ?? endpoint.inputUsdPerMTok) <= set.wide.inputUsdPerMTok + 1e-12
      && (endpoint.listedCompletionUsdPerMTok ?? endpoint.outputUsdPerMTok) <= set.wide.outputUsdPerMTok + 1e-12)
    .map((endpoint) => ({ tag: endpoint.endpoint, measured: liveVisionHostMeasured(set, endpoint.endpoint), weight: visionPageShapeWeight(endpoint, at) }))
    .sort((a, b) => a.weight - b.weight || a.tag.localeCompare(b.tag));
  const measured = [...new Set(ranked.filter((entry) => entry.measured).map((entry) => entry.tag))];
  const unmeasured = [...new Set(ranked.filter((entry) => !entry.measured).map((entry) => entry.tag))];
  if (measured.length === 0) return configuredRoute(set);
  reportUnmeasured(set.model, unmeasured);
  const order = [...measured, ...unmeasured];
  return Object.freeze({ order: Object.freeze(order), only: Object.freeze([...order]), measured: Object.freeze(measured), unmeasured: Object.freeze(unmeasured), source: "listing" as const });
}

const reportedUnmeasured = new Set<string>();

/** Log each listed host that is routed as a fallback before it is measured, once per process. */
function reportUnmeasured(model: string, hosts: readonly string[]): void {
  for (const host of hosts) {
    const key = `${model} ${host}`;
    if (reportedUnmeasured.has(key) || reportedUnmeasured.size > 1_000) continue;
    reportedUnmeasured.add(key);
    console.info(`[vision-hosts] unmeasured_host model=${model} host=${host} routed=fallback-only`);
  }
}
