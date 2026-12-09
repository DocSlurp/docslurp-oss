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
 */
import type { OcrEscalationPriceCeiling } from "./ocr-escalation-routes.js";

export interface VisionHostEntry {
  /** OpenRouter endpoint tag (`wafer/us`) or provider slug (`friendli`, every endpoint of a provider with a stated region). */
  readonly host: string;
  /** Composite on the page-OCR development split, with the eval run; null for a candidate, which is never sent a page. */
  readonly quality: { readonly value: number; readonly evalRef: string } | null;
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
   * out, with why. Never routed.
   */
  readonly excluded?: Readonly<Record<string, string>>;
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
 * Measured and passing but not hosts, for lack of a stated US or EU processing region: KT (Korea), River (Finland and
 * Iceland), Doubleword (worldwide), Together (US-only processing is its separate `us` endpoint, above the wide band),
 * Modal and NEAR AI (no statement). Measured and failing, besides `excluded`: Crusoe -1.7, DigitalOcean -2.1, Makora
 * -1.1, ModelRun -1.4, Nebius -1.2, InferenceNet fp4 -1.9, Cohere -2.8 with length failures, Mistral -2.3 with failed
 * reads, Parasail (table reads -5.0), Wafer nvfp4 -6.4 with HTTP 400s, Baseten (HTTP 400 above about 4 megapixels),
 * Darkbloom (slow, failed reads). Relace serves the model text-only.
 */
export const GLM_53_FLASH_HOST_SET: VisionHostSet = Object.freeze({
  model: "z-ai/glm-5.3-flash",
  hosts: Object.freeze([
    { host: "pareto-inference", quality: { value: 0.932, evalRef: US_HOSTS_RUN } },
    { host: "fireworks/flex", quality: { value: 0.781, evalRef: HOST_SWEEP_RUN } },
    { host: "coreweave", quality: { value: 0.931, evalRef: GLM_CANDIDATES_RUN } },
    { host: "friendli", quality: { value: 0.932, evalRef: CANDIDATES_RUN } },
    { host: "inceptron", quality: { value: 0.932, evalRef: GLM_CANDIDATES_RUN } },
    { host: "deepinfra", quality: { value: 0.935, evalRef: GLM_CANDIDATES_RUN } },
  ].map((entry) => Object.freeze(entry))),
  // The dearest host whose page (about 5,700 tokens in, 1,250 out) costs at most twice Pareto Inference's: CoreWeave.
  best: Object.freeze({ inputUsdPerMTok: 0.12, outputUsdPerMTok: 0.38 }),
  wide: Object.freeze({ inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 }),
  checked: "2026-12-09",
  excluded: Object.freeze({
    fireworks: "its standard endpoint ($0.15/$0.50) passed the 2026-12-09 sweep (-0.8), but a pool holds one entry per provider and its flex tier, which is listed, is cheaper; its `us` endpoint is above the wide band",
    "wafer/us": "measured 0.932 on 2026-11-16, but on 2026-12-09 it fell 2.7 points below a same-run Pareto Inference control and refused 2 of 40 page images (HTTP 400); re-measure before routing it again",
    "inference-net/us": "2026-12-09 sweep: paired composite -1.2 (95% CI -2.5 to -0.1) against the same-run Pareto Inference control, outside the 1-point gate",
    venice: "2026-12-09 sweep: HTTP 400 on every page image above about 4 megapixels (10 of 40 pages); -0.9 on the pages it served",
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
