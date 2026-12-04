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
 * - `best`: the best-priced band, the `max_price` of the default read and of the OCR second read: set at the price of
 *   the dearest listed host whose page costs at most twice the cheapest stated-region host's (a page image plus prompt
 *   in, a page of Markdown out), re-checked with the listing. OpenRouter routes only to hosts at or under it, so a
 *   host that lowers its price joins the band and one that raises it leaves without a code change; when none is under
 *   it, the request is refused unbilled and the next step is tried.
 * - `wide`: the model's list price (the dearest host allowed), the `max_price` of the same-model fallback step, so a
 *   read the best band cannot serve moves to the model's other hosts before another model.
 *
 * Neither ceiling allows a per-image fee: these models bill the image as prompt tokens. Prices are OpenRouter's public
 * endpoint listing (`checked`), USD per million tokens.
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
}

const CANDIDATES_RUN = "tier-benchmark-v1/page-ocr/development/dev-page-ocr-20261117-pool-candidates";
const GLM_WAFER_RUN = "tier-benchmark-v1/page-ocr/development/dev-page-ocr-20261116-glm-wafer";
const GLM_CANDIDATES_RUN = "tier-benchmark-v1/page-ocr/development/dev-page-ocr-20261203-glm-candidates";

/**
 * GLM 5.3 Flash. Low-precision hosts were measured equal to fp8 ones (fp4 and nvfp4 matched fp8 across 15 endpoints,
 * 2026-10-21; Wafer's nvfp4 US endpoint is the best measured second reader), so any precision is accepted, host by host.
 * Listing 2026-12-03: Wafer us $0.042/$0.184 (nvfp4), InferenceNet us $0.108/$0.35 (fp4), Friendli $0.15/$0.50; candidates
 * Pareto Inference $0.0375/$0.125 (nvfp4), Fireworks flex $0.075/$0.25, CoreWeave $0.12/$0.38 (nvfp4), Particle AI
 * $0.12/$0.40 (nvfp4), Inceptron $0.14/$0.50 (fp8, EU), DeepInfra $0.15/$0.50 (fp4), Venice $0.15/$0.50. Endpoints with a
 * stated region above the list price (Sail Research us, Together us, Fireworks us) are not best priced and are not
 * listed; a provider slug's dearer endpoints are excluded by the ceiling.
 *
 * Measured 2026-12-03 (two repeats against a same-run Wafer us control, gate: composite within 0.01, each tolerant
 * component within 0.03, 67/67 pages): CoreWeave, Inceptron, DeepInfra and Venice pass and are routed. Fireworks stays a
 * candidate: only its flex endpoint passed, and the `fireworks` slug also reaches its standard endpoint; its `us`
 * endpoint failed (66/67) and is above the wide band. Pareto Inference and Particle AI are unmeasured (not yet enabled
 * on the routing account).
 */
export const GLM_53_FLASH_HOST_SET: VisionHostSet = Object.freeze({
  model: "z-ai/glm-5.3-flash",
  hosts: Object.freeze([
    { host: "wafer/us", quality: { value: 0.932, evalRef: GLM_WAFER_RUN } },
    { host: "friendli", quality: { value: 0.932, evalRef: CANDIDATES_RUN } },
    { host: "inference-net/us", quality: { value: 0.927, evalRef: CANDIDATES_RUN } },
    { host: "coreweave", quality: { value: 0.931, evalRef: GLM_CANDIDATES_RUN } },
    { host: "inceptron", quality: { value: 0.932, evalRef: GLM_CANDIDATES_RUN } },
    { host: "deepinfra", quality: { value: 0.935, evalRef: GLM_CANDIDATES_RUN } },
    { host: "venice", quality: { value: 0.934, evalRef: GLM_CANDIDATES_RUN } },
    { host: "pareto-inference", quality: null },
    { host: "fireworks", quality: null },
    { host: "particle-ai", quality: null },
  ].map((entry) => Object.freeze(entry))),
  best: Object.freeze({ inputUsdPerMTok: 0.075, outputUsdPerMTok: 0.25 }),
  wide: Object.freeze({ inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 }),
  checked: "2026-12-03",
});

/**
 * GPT-6 Luna on its US hosts. Input is priced at the prompt-cache write rate the route bills on every request ($0.1375;
 * `max_price` still sends the $0.11 prompt rate, the lower of the two). The listing of 2026-12-03 shows no endpoint of
 * this model with a stated US or EU region (only untagged and `global` ones); the two measured hosts stay listed and a
 * request no host can serve is refused unbilled.
 */
export const GPT_6_LUNA_HOST_SET: VisionHostSet = Object.freeze({
  model: "openai/gpt-6-luna",
  hosts: Object.freeze([
    { host: "amazon-bedrock/us-east-1", quality: { value: 0.931, evalRef: CANDIDATES_RUN } },
    { host: "azure/us", quality: { value: 0.935, evalRef: CANDIDATES_RUN } },
  ].map((entry) => Object.freeze(entry))),
  best: Object.freeze({ inputUsdPerMTok: 0.1375, outputUsdPerMTok: 0.55 }),
  wide: Object.freeze({ inputUsdPerMTok: 0.1375, outputUsdPerMTok: 0.55 }),
  checked: "2026-12-03",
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

/** The ceiling the default read of `model` is sent under (its best band), or null for a model with no host set. */
export function visionPrimaryCeiling(model: string): OcrEscalationPriceCeiling | null {
  const set = visionHostSet(model);
  return set ? visionBandCeiling(set, "best") : null;
}
