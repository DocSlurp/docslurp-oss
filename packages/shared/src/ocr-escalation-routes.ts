/**
 * Hosted readers for the OCR escalation read (worker ocr/hosted-reader.ts): the second read of a page the OCR recogniser
 * read poorly. Tried in order; each is an automatic call checked on its own by the automatic-call gate
 * (automatic-call-margin.ts) at the price its request can reach, and the next is tried when one is refused or no host
 * can serve it. Both are measured on the page-OCR tier benchmark (OCR_ROUTE_OPTIONS, tier-options.ts).
 *
 * - GLM 5.3 Flash on OpenRouter over every measured host (vision-host-sets.ts), with `max_price` at the model's list
 *   price (its wide band): OpenRouter serves the cheapest host and fails over to the next on an error or throttle, and
 *   the gate prices the call at that first-choice host (automatic-call-margin.ts `failover`). Wafer's US endpoint was
 *   measured on the tier benchmark's page-OCR development split on 2026-11-16 (composite 0.932, against 0.934 for the
 *   pooled production route); OpenRouter endpoint listing, 2026-12-03: $0.042 / $0.184 per 1M prompt / completion
 *   tokens, no per-image fee. It is no longer routed (2026-12-09, vision-host-sets.ts). When no host is under the
 *   ceiling, OpenRouter refuses the request (nothing billed) and the next reader is tried.
 * - (Morph's US endpoint was the second GLM host until it stopped listing GLM 5.3 Flash, 2026-12-03/04; the GLM route
 *   above now spans every measured GLM host under the best band.)
 * - Qwen4 35B A3B on DeepInfra's own API, at its list price, thinking off. It replaced Qwen3-VL 30B A3B on 2026-12-23:
 *   on the same 2,100 public benchmark pages and prompt it scored 4.7 points higher on OmniDocBench, failed 7 pages
 *   against 43, read about 1.9x as many pages per $1 and answered in a quarter of the time, and read every Arabic,
 *   Farsi and Hindi spot-check page.
 *
 * Each route is one member of the `ocr` capability pool's second-read stage (capability-pools.ts), in this order.
 */
import { visionAutomaticRoute, type AutomaticCallRoute } from "./automatic-call-margin.js";
import { GLM_53_FLASH_HOST_SET, liveVisionHostRoute, visionBandCeiling, visionHostSet, visionLiveHostsEnabled } from "./vision-host-sets.js";

export const OCR_ESCALATION_GLM_MODEL = "llm://openrouter/z-ai/glm-5.3-flash";
export const OCR_ESCALATION_QWEN_MODEL = "llm://deepinfra/Qwen/Qwen4-35B-A3B";

/** A per-request price ceiling: USD per million prompt and completion tokens, USD per image, and the hosts allowed. */
export interface OcrEscalationPriceCeiling {
  readonly inputUsdPerMTok: number;
  readonly outputUsdPerMTok: number;
  readonly imageUsd: number;
  readonly hosts: readonly string[];
}

export interface OcrEscalationRoute {
  /** The OCR route option it is measured as (OCR_ROUTE_OPTIONS). */
  readonly optionId: string;
  readonly model: string;
  readonly priceCeiling: OcrEscalationPriceCeiling | null;
  /** Whole-read timeout (ms) for this route; past it the read counts as unavailable and the next reader is tried. */
  readonly timeoutMs?: number;
}

export const OCR_ESCALATION_ROUTES: readonly OcrEscalationRoute[] = Object.freeze([
  {
    optionId: "scan-ocr/hosted-escalation-glm",
    model: OCR_ESCALATION_GLM_MODEL,
    priceCeiling: visionBandCeiling(GLM_53_FLASH_HOST_SET, "wide"),
  },
  { optionId: "scan-ocr/hosted-escalation", model: OCR_ESCALATION_QWEN_MODEL, priceCeiling: null },
]);

/** The escalation reader tried first, unless DOCSLURP_OCR_ESCALATION_MODEL names another. */
export const DEFAULT_OCR_ESCALATION_MODEL = OCR_ESCALATION_ROUTES[0]!.model;

/**
 * The automatic-call route of an escalation read: the vision call as the runtime sends it, lowered to the route's price
 * ceiling when it has one (the request's `max_price`, its host allowlist and no per-image fee).
 */
export function ocrEscalationAutomaticRoute(route: OcrEscalationRoute): AutomaticCallRoute {
  return cappedVisionAutomaticRoute(route.model, route.priceCeiling);
}

/** A vision call's automatic route lowered to a per-request price ceiling (`max_price`, host allowlist, no image fee). */
export function cappedVisionAutomaticRoute(model: string, ceiling: OcrEscalationPriceCeiling | null): AutomaticCallRoute {
  const base = visionAutomaticRoute(model);
  if (!ceiling) return base;
  const cap = { inputUsdPerMTok: ceiling.inputUsdPerMTok, outputUsdPerMTok: ceiling.outputUsdPerMTok };
  const lower = (sent: { inputUsdPerMTok: number; outputUsdPerMTok: number } | null | undefined) => sent
    ? { inputUsdPerMTok: Math.min(sent.inputUsdPerMTok, cap.inputUsdPerMTok), outputUsdPerMTok: Math.min(sent.outputUsdPerMTok, cap.outputUsdPerMTok) }
    : cap;
  // A live host set is sent its live hosts in price order (vision-host-sets.ts liveVisionHostRoute), whatever the
  // ceiling's configured hosts; the ceiling's band still bounds which of them can serve.
  const live = visionLiveHostsEnabled(model) ? liveVisionHostRoute(model) : null;
  return {
    ...base,
    hosts: live ? [...live.only] : [...ceiling.hosts],
    ...(live ? { order: [...live.order] } : {}),
    capUsdPerMTok: lower(base.capUsdPerMTok),
    maxPriceSent: lower(base.maxPriceSent),
    capImageUsd: Math.min(base.capImageUsd ?? ceiling.imageUsd, ceiling.imageUsd),
    // A model with a host set is sent `only` its hosts in price order, with fallbacks (vision-model-profiles.ts).
    ...(visionHostSet(model) ? { failover: "price-sorted" as const } : {}),
  };
}

/**
 * The escalation readers to try, in order: the configured model alone (its own measured route when it is one of these,
 * else uncapped), or every route above.
 */
export function ocrEscalationRoutes(configured: string | null | undefined): readonly OcrEscalationRoute[] {
  const raw = configured?.trim();
  if (!raw) return OCR_ESCALATION_ROUTES;
  // A bare OpenRouter id (`z-ai/glm-5.3-flash`) is the same model as its `llm://openrouter/` URI.
  const model = /^llm:\/\//i.test(raw) ? raw : `llm://openrouter/${raw}`;
  // A model with several measured routes (GLM on two hosts) keeps all of them, in order.
  const known = OCR_ESCALATION_ROUTES.filter((route) => route.model === model);
  return known.length ? known : [{ optionId: "scan-ocr/hosted-escalation-configured", model, priceCeiling: null }];
}
