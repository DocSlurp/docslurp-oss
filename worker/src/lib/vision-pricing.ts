import {
  assertNoAutomaticSelectionDenied,
  DEEPINFRA_VISION_BASE_URL,
  DEFAULT_OPENROUTER_VISION_MODEL,
  isLoopbackModelBaseUrl,
  normalizedModelBaseUrl,
  OPENROUTER_BASE_URL,
  isProhibitedPremiumModelId,
  PRIVATE_MODEL_PROVIDER,
  VISION_MAX_OUTPUT_USD_PER_MILLION,
  visionImageTokens,
  visionInputUsdPerMillion,
  readVisionModelUriOverride,
  resolveVisionRoute,
  visionListPriceCents,
  visionModelCatalog,
  visionModelRefusal,
  visionModelTokenPricing,
  type VisionTokenPricing,
} from "@docslurp/shared";

import type { Config } from "../config.js";
import { disputed } from "../media/accounting.js";
import { visionMaxOutputTokens } from "../tools/vision-runtime.js";

/** Where `resolveChatCompletionsUrl` (tools/vision-runtime.ts) sends a route that has no base URL. */
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * Who bills a vision route, decided from the request's effective destination (an OpenAI-compatible route with
 * no base URL goes to the configured OpenAI base URL, `effectiveVisionBaseUrl`):
 *
 * - `local`: in-process (`local-cli`); `loopback`: a server on a loopback host; `private`: an operator-registry
 *   route, priced by the registry. None of these is billed per token by a provider.
 * - `openai`: the configured OpenAI base URL; `openrouter`: an `openrouter.ai` URL; `deepinfra`: exactly DeepInfra's
 *   official OpenAI-compatible endpoint (`DEEPINFRA_VISION_BASE_URL`, https only). All three bill per token.
 * - `unknown-hosted`: any other remote destination. It is billed by someone we cannot price or cap, so it is
 *   refused before anything is sent, and recorded as billed if a request ever reached it.
 */
export type VisionRouteBilling = "local" | "loopback" | "private" | "openai" | "openrouter" | "deepinfra" | "unknown-hosted";

export function visionRouteBilling(
  route: { runtime: string; baseUrl: string | null; provider?: string },
  cfg: Pick<Config, "openAiBaseUrl">,
): VisionRouteBilling {
  if (route.runtime === "local-cli") return "local";
  if (route.provider === PRIVATE_MODEL_PROVIDER) return "private";
  const destination = effectiveVisionBaseUrl(route.baseUrl, cfg);
  if (isLoopbackModelBaseUrl(destination)) return "loopback";
  if (isOpenRouterBaseUrl(destination)) return "openrouter";
  if (isDeepInfraVisionBaseUrl(destination)) return "deepinfra";
  if (sameBaseUrl(destination, configuredOpenAiBaseUrl(cfg))) return "openai";
  return "unknown-hosted";
}

/** `OPENAI_BASE_URL`, else api.openai.com. */
export function configuredOpenAiBaseUrl(cfg: Pick<Config, "openAiBaseUrl">): string {
  return cfg.openAiBaseUrl?.trim() || DEFAULT_OPENAI_BASE_URL;
}

/**
 * The base URL an OpenAI-compatible vision request is sent to: its own, else the configured OpenAI base URL. The
 * runtime sends to exactly this URL, so the billing decision and the key always follow the real destination.
 */
export function effectiveVisionBaseUrl(baseUrl: string | null, cfg: Pick<Config, "openAiBaseUrl">): string {
  return baseUrl?.trim() || configuredOpenAiBaseUrl(cfg);
}

/**
 * The route a vision call was actually served on: the primary or the fallback, at its effective destination
 * (`baseUrl` null only for the in-process runtime). Every result, billed failure and rejection carries it, and its
 * usage is priced and labelled from it, never from the project's configured primary route.
 */
export interface VisionServedRoute {
  runtime: string;
  baseUrl: string | null;
  /** Usage-ledger provider label (`openai`, `openrouter`, `deepinfra`, `private`, `vision-runtime`). */
  provider: string;
  /** Usage-ledger model id (the registry's usage model for private routes). */
  model: string;
  billing: VisionRouteBilling;
}

/** Usage-ledger provider label for a route's billing. */
export function visionLedgerProvider(billing: VisionRouteBilling): string {
  if (billing === "openai") return "openai";
  if (billing === "openrouter") return "openrouter";
  if (billing === "deepinfra") return "deepinfra";
  if (billing === "private") return PRIVATE_MODEL_PROVIDER;
  return "vision-runtime";
}

const servedRoutes = new WeakMap<object, VisionServedRoute>();

/** Marks `error` as raised on `route` (the innermost route wins: a later attach is ignored). */
export function attachVisionServedRoute(error: unknown, route: VisionServedRoute): void {
  if (error && typeof error === "object" && !servedRoutes.has(error)) servedRoutes.set(error, route);
}

/** The route the failed vision call behind `error` (possibly wrapped as a `cause`) was sent on, or null. */
export function findVisionServedRoute(error: unknown): VisionServedRoute | null {
  for (let cur: unknown = error, depth = 0; cur && depth < 8; depth += 1) {
    if (typeof cur === "object" && servedRoutes.has(cur)) return servedRoutes.get(cur)!;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

/** Token counts of vision usage. */
export interface VisionTokenCounts {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Provider cost of vision usage served on `route`. `costCents` is only ever a charge someone reported (the
 * provider's `usage.cost`, an operator registry's price), never an estimate, and covers `chargedTokens` (all the
 * tokens when unset). The tokens no charge covers are priced on the route that served them: 0 on an unbilled route
 * (local, loopback, private), else the model's catalog list price, else the configured per-1k rates.
 */
export function priceVisionServedUsage(
  route: Pick<VisionServedRoute, "billing" | "model">,
  cfg: Pick<Config, "costPer1kInputTokens" | "costPer1kOutputTokens">,
  usage: VisionTokenCounts & { costCents?: number; chargedTokens?: VisionTokenCounts },
): number {
  if (usage.costCents === undefined) return priceVisionRouteTokens(route, cfg, usage);
  const covered = usage.chargedTokens ?? usage;
  const rest = {
    inputTokens: Math.max(0, usage.inputTokens - covered.inputTokens),
    outputTokens: Math.max(0, usage.outputTokens - covered.outputTokens),
  };
  return usage.costCents + (rest.inputTokens + rest.outputTokens > 0 ? priceVisionRouteTokens(route, cfg, rest) : 0);
}

function priceVisionRouteTokens(
  route: Pick<VisionServedRoute, "billing" | "model">,
  cfg: Pick<Config, "costPer1kInputTokens" | "costPer1kOutputTokens">,
  usage: VisionTokenCounts,
): number {
  if (!isBilledVisionRoute(route.billing)) return 0;
  return visionListPriceCents(route.model, usage) ??
    (usage.inputTokens / 1000) * cfg.costPer1kInputTokens + (usage.outputTokens / 1000) * cfg.costPer1kOutputTokens;
}

/**
 * True only for OpenRouter's own base URL (`OPENROUTER_BASE_URL`), compared exactly as the key resolver compares it
 * (`platformKeyForDestination`: scheme, host, port and path, no user info, query or fragment), so a destination is
 * billed as OpenRouter only where it would carry the OpenRouter key.
 */
export function isOpenRouterBaseUrl(baseUrl: string | null): boolean {
  return Boolean(baseUrl) && sameBaseUrl(baseUrl!, OPENROUTER_BASE_URL);
}

/**
 * True only for DeepInfra's official OpenAI-compatible endpoint (`DEEPINFRA_VISION_BASE_URL`): https, host
 * `api.deepinfra.com`, the `/v1/openai` path, no credentials, port or query. A look-alike host or any other path is not.
 */
export function isDeepInfraVisionBaseUrl(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    if (url.username || url.password || url.hash) return false;
    return sameBaseUrl(baseUrl, DEEPINFRA_VISION_BASE_URL);
  } catch {
    return false;
  }
}

/** A provider-reported charge read from a response's `usage` (the shape `readProviderCharge` returns). */
export type VisionProviderCharge = { costCents?: number; metadata?: Record<string, unknown> };

/**
 * DeepInfra's charge for one response on `model`: its OpenAI-compatible endpoint reports `usage.estimated_cost`
 * (USD for that request at its own price), not OpenRouter's `usage.cost`, which is ignored on this route. Following
 * the media path's rule (media/accounting.ts), the figure is the charge when it is within the dispute tolerance of the
 * same tokens at the catalog list price; a disputed figure, a missing one or a model without a list price yields no
 * charge, so the tokens are priced at list on the served route (`priceVisionServedUsage`) and the guard still
 * compares that list price with the admitted weight.
 */
export function readDeepInfraVisionCharge(model: string, usage: unknown): VisionProviderCharge {
  if (!usage || typeof usage !== "object") return {};
  const raw = usage as Record<string, unknown>;
  const reported = raw.estimated_cost;
  if (typeof reported !== "number" || !Number.isFinite(reported) || reported < 0) return {};
  const tokens = {
    inputTokens: typeof raw.prompt_tokens === "number" && raw.prompt_tokens >= 0 ? raw.prompt_tokens : 0,
    outputTokens: typeof raw.completion_tokens === "number" && raw.completion_tokens >= 0 ? raw.completion_tokens : 0,
  };
  const listCents = visionListPriceCents(model, tokens);
  if (listCents === null) return {};
  if (disputed(reported * 100, listCents)) {
    console.warn(
      `[vision-weight] disputed provider charge model=${model} provider=deepinfra reported_usd=${reported} ` +
        `list_cents=${listCents.toFixed(4)} input_tokens=${tokens.inputTokens} output_tokens=${tokens.outputTokens}; recording list price`,
    );
    return {};
  }
  return { costCents: reported * 100, metadata: { costSource: "provider", providerCostUsd: reported, reportedField: "estimated_cost", providerUsage: raw } };
}

/** True when two base URLs name the same endpoint (case-insensitive origin, trailing slashes ignored). */
export function sameBaseUrl(a: string, b: string): boolean {
  // The key resolver's comparison (shared normalizedModelBaseUrl): user info, a query or a fragment never match.
  const left = normalizedModelBaseUrl(a);
  return left !== null && left === normalizedModelBaseUrl(b);
}

export function isBilledVisionRoute(billing: VisionRouteBilling): boolean {
  return billing === "openai" || billing === "openrouter" || billing === "deepinfra" || billing === "unknown-hosted";
}

/**
 * Image tokens on a model with no catalog bound (local, loopback and private routes, which no provider bills
 * per token): about one per 700 pixels, at least a typical page's 2,200. Billed routes use the model's catalog
 * bound (`visionImageTokens`) and are refused without one.
 */
const IMAGE_TOKENS_PER_PIXEL = 1 / 700;
const MIN_IMAGE_TOKENS = 2_200;
/**
 * Rendered rasters are bounded to 16 MP (lib/raster-bounds.ts): the bound when the size is unknown. A known size is priced
 * as it is, never clamped down to this: an image sent larger (an upload fitted to its edge reports its own size) costs its
 * pixels.
 */
const MAX_RASTER_PIXELS = 16_000_000;
/** Chat template plus the fixed system message (under 200 UTF-8 bytes). */
const PROMPT_OVERHEAD_TOKENS = 200;
/**
 * Largest prompt a vision request may carry, in UTF-8 bytes. Built-in templates are under 1 KB and
 * schema labels are capped at `SCHEMA_LABEL_TOTAL_BYTES` (tools/vision-runtime.ts), so a longer
 * prompt is refused before admission rather than priced.
 */
export const VISION_MAX_PROMPT_BYTES = 16_384;

/**
 * Upper bound on a prompt's tokens: its UTF-8 bytes. Every BPE token covers at least one byte, so no
 * tokenizer can split a prompt into more tokens than it has bytes (CJK text is 3 bytes per character
 * and often one token per character; characters/3 would undercount it).
 */
export function visionPromptTokenBound(prompt: string): number {
  return Buffer.byteLength(prompt, "utf8");
}

type ImageSize = { widthPx: number | null; heightPx: number | null } | null;

/** Upper bound on one image's tokens on `model`: its catalog bound, else the generic per-pixel estimate. */
export function visionImageTokenBound(image: ImageSize, model?: string): number {
  const cataloged = model ? visionImageTokens(model, image) : null;
  if (cataloged !== null) return cataloged;
  const pixels = image?.widthPx && image.heightPx ? image.widthPx * image.heightPx : MAX_RASTER_PIXELS;
  return Math.max(MIN_IMAGE_TOKENS, Math.ceil(pixels * IMAGE_TOKENS_PER_PIXEL));
}

/** Upper bound on one vision request's input tokens on `model`: the prompt plus the image at its size. */
export function visionInputTokenBound(image: ImageSize, prompt = "", model?: string): number {
  return visionImageTokenBound(image, model) + visionPromptTokenBound(prompt) + PROMPT_OVERHEAD_TOKENS;
}

/**
 * The worker's configured default hosted vision model: `DOCSLURP_VISION_MODEL_URI` (an operator's explicit choice),
 * else the built-in default, which is never a model that is never selected automatically.
 */
export function configuredVisionModel(env: Record<string, string | undefined> = process.env): string {
  const override = readVisionModelUriOverride(env, () => undefined);
  if (override) return resolveVisionRoute({ target: "hosted", modelUri: override } as never).model;
  assertNoAutomaticSelectionDenied("built-in vision default", [DEFAULT_OPENROUTER_VISION_MODEL]);
  return DEFAULT_OPENROUTER_VISION_MODEL;
}

/**
 * List price, in cents, of the worst single vision request on `model`: the largest raster (and its per-image
 * fee cap) plus the prompt allowance as input and the model's full output cap. Null when the catalog has no
 * price for it.
 */
export function worstCaseVisionRequestCents(model: string): number | null {
  // The image counted twice: as prompt tokens, and as OpenRouter's per-image fee cap (`VisionMaxPrice.imageUsd`).
  // The fee cap is priced at the base input rate (as `visionRequestPricing` sends it); prompt tokens at the rate the
  // route bills (`visionInputUsdPerMillion`, the cache-write rate where one applies).
  const pricing = visionModelTokenPricing(model);
  const tokenCents = visionListPriceCents(model, { inputTokens: visionInputTokenBound(null, "", model), outputTokens: visionMaxOutputTokens(model) });
  if (!pricing || tokenCents === null) return null;
  const imageFeeTokens = visionImageTokens(model, null) ?? 0;
  return tokenCents + (imageFeeTokens * pricing.inputUsdPerMillion) / 1e4;
}

/**
 * The most expensive worst-case request across every admitted priced catalog vision model, and of an uncataloged
 * (private or loopback) model weighed at the catalog-dominating prices: the default org-bound weight covers either.
 */
export function maxCatalogWorstCaseVisionRequestCents(): number {
  let max = 0;
  for (const spec of visionModelCatalog) {
    if (visionModelRefusal(spec.id)) continue;
    max = Math.max(max, worstCaseVisionRequestCents(spec.id) ?? 0);
  }
  const uncataloged = "uncataloged/vision-model";
  return Math.max(max, centsAt(maxCatalogVisionTokenPricing(), visionInputTokenBound(null, "", uncataloged), visionMaxOutputTokens(uncataloged)));
}

/**
 * Weight of a local (in-process, `local-cli`) request against the org bound: no provider bills it, so it
 * only bounds our compute, at 2,000 requests per day under the default $40 bound.
 */
export const LOCAL_VISION_REQUEST_WEIGHT_CENTS = 2;

/** USD per million input (prompt and image) and output tokens. */
export type VisionTokenPrice = Pick<VisionTokenPricing, "inputUsdPerMillion" | "outputUsdPerMillion" | "promptCacheWriteUsdPerMillion">;

/**
 * OpenRouter `provider.max_price` for one request: the token prices the weight uses plus caps on the separate
 * fees OpenRouter can bill outside them. `imageUsd` (USD per image) is the request image's catalog token bound
 * (the largest raster's when its size is unknown) times the model's input price; the weight adds it once, so an upstream that bills images as a
 * per-image fee instead of (or on top of) prompt tokens stays inside the weight. Not 0: that would exclude
 * providers that list a per-image price for images they meter as tokens. `requestUsd` is 0: no catalog model
 * charges per request.
 */
export type VisionMaxPrice = VisionTokenPrice & { imageUsd: number; requestUsd: number };

/** Per-million prices that dominate every priced catalog vision model (input and output separately). */
export function maxCatalogVisionTokenPricing(): VisionTokenPrice {
  let inputUsdPerMillion = 0;
  let outputUsdPerMillion = 0;
  for (const spec of visionModelCatalog) {
    // A refused model is never sent or weighed.
    if (visionModelRefusal(spec.id)) continue;
    const pricing = visionModelTokenPricing(spec.id);
    if (!pricing) continue;
    inputUsdPerMillion = Math.max(inputUsdPerMillion, visionInputUsdPerMillion(pricing));
    outputUsdPerMillion = Math.max(outputUsdPerMillion, pricing.outputUsdPerMillion);
  }
  return { inputUsdPerMillion, outputUsdPerMillion };
}

/** A billed route we cannot price or cap: refused before admission, so nothing is sent or counted. */
export class UnpricedVisionRouteError extends Error {
  constructor(readonly model: string, reason = "has no list price or image-token bound in the vision catalog") {
    super(`vision model ${model} ${reason} on a billed route; refusing to send`);
    this.name = "UnpricedVisionRouteError";
  }
}

export interface VisionRequestPricing {
  /** What this request can cost us at most, in cents, against the vision guard's org bound. */
  weightCents: number;
  /** Sent on OpenRouter as `provider.max_price`, so no upstream can bill above the weight; null elsewhere. */
  maxPrice: VisionMaxPrice | null;
}

/**
 * Price one vision request for the guard's org bound, from its input bound (prompt bytes plus the image at
 * its size on this model, `visionInputTokenBound`) and the model's enforced output cap. Hosted vision is
 * limited to the priced catalog:
 *
 * - a billed route (OpenAI, OpenRouter, DeepInfra) needs a catalog model with a token price and an image-token bound,
 *   under the output-price limit and not a Pro/Ultra tier; anything else is refused (fail closed, nothing
 *   sent), on OpenRouter as on OpenAI. An unknown hosted destination is always refused;
 * - on OpenRouter the weight adds the per-image fee cap, and `maxPrice` carries the caps; OpenAI and DeepInfra
 *   bill images only as prompt tokens and take no `max_price`, so their weight is the token price alone;
 * - a local runtime weighs `LOCAL_VISION_REQUEST_WEIGHT_CENTS`;
 * - a loopback or private route (not billed per token by a provider) weighs its catalog price when it has
 *   one, else the catalog-dominating prices, never less than the configured default model.
 */
export function visionRequestPricing(route: {
  model: string;
  runtime: string;
  /** `visionRouteBilling` of the route's effective destination. */
  billing: VisionRouteBilling;
  /** `visionInputTokenBound(image, prompt, model)`. */
  inputTokens: number;
  /** `visionImageTokenBound(image, model)` of the request's image; unset: the largest raster's. */
  imageTokens?: number;
  /** Most output tokens the request can produce: `visionOutputCap(...).bound`, the cap it sends. Unset: the model's cap. */
  outputTokens?: number;
}): VisionRequestPricing {
  const outputTokens = route.outputTokens ?? visionMaxOutputTokens(route.model);
  const priced = visionModelTokenPricing(route.model);
  if (isBilledVisionRoute(route.billing)) {
    if (route.billing === "unknown-hosted") throw new UnpricedVisionRouteError(route.model, "goes to a destination that is not OpenAI, OpenRouter or DeepInfra");
    if (isProhibitedPremiumModelId(route.model)) throw new UnpricedVisionRouteError(route.model, "is a Pro/Ultra tier");
    const refusal = visionModelRefusal(route.model);
    if (refusal) throw new UnpricedVisionRouteError(route.model, `is not admitted: ${refusal}`);
    const maxImageTokens = visionImageTokens(route.model, null);
    if (!priced || !(priced.inputUsdPerMillion > 0 || priced.outputUsdPerMillion > 0) || maxImageTokens === null) {
      throw new UnpricedVisionRouteError(route.model);
    }
    if (priced.outputUsdPerMillion >= VISION_MAX_OUTPUT_USD_PER_MILLION) {
      throw new UnpricedVisionRouteError(route.model, `costs $${priced.outputUsdPerMillion}/M output tokens, at or above the $${VISION_MAX_OUTPUT_USD_PER_MILLION}/M limit`);
    }
    const tokenCents = centsAt(priced, route.inputTokens, outputTokens);
    if (route.billing !== "openrouter") return { weightCents: tokenCents, maxPrice: null };
    const imageUsd = ((route.imageTokens ?? maxImageTokens) * priced.inputUsdPerMillion) / 1e6;
    return {
      weightCents: tokenCents + imageUsd * 100,
      maxPrice: { inputUsdPerMillion: priced.inputUsdPerMillion, outputUsdPerMillion: priced.outputUsdPerMillion, imageUsd, requestUsd: 0 },
    };
  }
  if (priced && (priced.inputUsdPerMillion > 0 || priced.outputUsdPerMillion > 0)) {
    return { weightCents: centsAt(priced, route.inputTokens, outputTokens), maxPrice: null };
  }
  if (route.runtime === "local-cli") return { weightCents: LOCAL_VISION_REQUEST_WEIGHT_CENTS, maxPrice: null };
  const ceiling = maxCatalogVisionTokenPricing();
  const weightCents = Math.max(centsAt(ceiling, route.inputTokens, outputTokens), worstCaseVisionRequestCents(configuredVisionModel()) ?? 0);
  return { weightCents, maxPrice: null };
}

function centsAt(pricing: VisionTokenPrice, inputTokens: number, outputTokens: number): number {
  // Input at the cache-write rate where the route bills one on every request (visionInputUsdPerMillion).
  return (inputTokens * visionInputUsdPerMillion(pricing) + outputTokens * pricing.outputUsdPerMillion) / 1e4;
}

/**
 * Worst-case weight of a request on `model` at the largest raster and no prompt (catalog-wide checks), on an
 * unbilled route: a local runtime weighs `LOCAL_VISION_REQUEST_WEIGHT_CENTS`; a catalog model its list price;
 * any other model the catalog-dominating prices.
 */
export function visionRequestWeightCents(model: string, runtime: string): number {
  return visionRequestPricing({ model, runtime, billing: runtime === "local-cli" ? "local" : "private", inputTokens: visionInputTokenBound(null, "", model) }).weightCents;
}
