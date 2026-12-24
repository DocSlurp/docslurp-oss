import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTOMATIC_CALL_PLANNING_TOKENS,
  AutomaticCallRefusedError,
  DEFAULT_AUTOMATIC_MIN_MARGIN,
  MODEL_PRICE_SCHEDULES,
  OPEN_PRICING,
  assertAutomaticModelCallAllowed,
  automaticCallMarginDecision,
  automaticMinMargin,
  automaticFallbackMinMargin,
  DEFAULT_AUTOMATIC_FALLBACK_MIN_MARGIN,
  automaticPriceMaxAgeMs,
  defineTierOptions,
  ensureEndpointPrices,
  installTestPricing,
  parseEndpointListing,
  parseEndpointPrices,
  reportAutomaticCallOutcome,
  resetPricingProviderForTests,
  schedulePriceAt,
  selectTierRoute,
  setEndpointPricesForTests,
  visionAutomaticRoute,
  type AutomaticCallKind,
  type EndpointObservation,
} from "../index.js";

// Synthetic test values, not any deployment's prices.
const VALUES: Record<AutomaticCallKind, number> = { "page-transcription": 0.003, "chart-read": 0.003, "chat-answer": 0.012 };
const MODEL = "deepseek/deepseek-v4.1-flash-1017";
// Monday 2026-11-16: 02:00 UTC is DeepSeek peak, 12:00 UTC off-peak; Saturday 2026-11-14 02:00 UTC is off-peak.
const PEAK = new Date("2026-11-16T02:00:00Z");
const OFF_PEAK = new Date("2026-11-16T12:00:00Z");
const WEEKEND = new Date("2026-11-14T02:00:00Z");
const NOW = PEAK.getTime();

const SCHEDULE_OVERRIDES = [
  { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 100, utc_end: 400, prompt: "0.0000003", completion: "0.0000012" },
  { utc_days: ["monday", "tuesday", "wednesday", "thursday", "friday"], utc_start: 600, utc_end: 1000, prompt: "0.0000003", completion: "0.0000012" },
];

function listing(endpoints: Array<{ endpoint: string; input: number; output: number; overrides?: unknown[] }>, fetchedAt = NOW) {
  const parsed = parseEndpointPrices({ data: { endpoints: endpoints.map((entry) => ({
    tag: entry.endpoint,
    pricing: { prompt: String(entry.input / 1e6), completion: String(entry.output / 1e6), ...(entry.overrides ? { overrides: entry.overrides } : {}) },
  })) } });
  setEndpointPricesForTests({ [MODEL]: { fetchedAt, endpoints: parsed } });
}

const decide = (kind: AutomaticCallKind, route: Parameters<typeof automaticCallMarginDecision>[1], at: Date, env: Record<string, string> = {}) =>
  automaticCallMarginDecision(kind, route, { at, now: NOW, env });

describe("automatic call margin gate", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    installTestPricing({ automaticCallValueUsd: ({ kind }) => VALUES[kind] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setEndpointPricesForTests(null);
    resetPricingProviderForTests();
    vi.unstubAllEnvs();
  });

  it("records DeepSeek's verified peak schedule (official pricing page, UTC weekdays) and evaluates it by UTC time", () => {
    const schedule = MODEL_PRICE_SCHEDULES.find((entry) => entry.family === "deepseek-v4.1-flash")!;
    expect(schedule).toMatchObject({ host: "deepseek", source: "https://api-docs.deepseek.com/quick_start/pricing" });
    expect(schedulePriceAt(schedule, PEAK)).toEqual({ inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 });
    expect(schedulePriceAt(schedule, new Date("2026-11-16T08:30:00Z"))).toEqual({ inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 });
    expect(schedulePriceAt(schedule, new Date("2026-11-16T04:00:00Z"))).toEqual({ ...schedule.base });
    expect(schedulePriceAt(schedule, OFF_PEAK)).toEqual(schedule.base);
    expect(schedulePriceAt(schedule, WEEKEND)).toEqual(schedule.base);
  });

  it("refuses a chart read on DeepSeek's own endpoint at peak and allows it off-peak and at the weekend", () => {
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6, overrides: SCHEDULE_OVERRIDES }]);
    const route = { model: MODEL, hosts: ["deepseek"] };
    const peak = decide("chart-read", route, PEAK);
    // 3,300 x $0.30 + 1,400 x $1.20 per M = $0.00267 against $0.003: ratio 1.12.
    expect(peak).toMatchObject({ allowed: false, reason: "below the minimum margin", price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 }, priceSource: "listing" });
    expect(peak.worstCostUsd).toBeCloseTo(0.00267, 8);
    expect(decide("chart-read", route, OFF_PEAK)).toMatchObject({ allowed: true, reason: "margin" });
    expect(decide("chart-read", route, WEEKEND)).toMatchObject({ allowed: true, reason: "margin" });
    // A page read clears 1.3x at peak too (1,500 x 0.30 + 800 x 1.20 = $0.00141; ratio 2.1).
    expect(decide("page-transcription", route, PEAK)).toMatchObject({ allowed: true });
  });

  it("applies the verified schedule as a floor when a listing drops the host's time-of-day overrides", () => {
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
    expect(decide("chart-read", { model: MODEL, hosts: ["deepseek"] }, PEAK)).toMatchObject({ allowed: false, price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 } });
  });

  it("prices a multi-host route at the highest price of the hosts it allows, each component separately", () => {
    listing([
      { endpoint: "deepseek", input: 0.15, output: 0.6, overrides: SCHEDULE_OVERRIDES },
      { endpoint: "fireworks", input: 0.3, output: 1.2 },
      { endpoint: "cheap-host", input: 0.4, output: 0.1 },
      { endpoint: "venice/ultrafast", input: 3, output: 12 },
    ]);
    // Off-peak DeepSeek is cheap, but the route may also reach Fireworks: the worst case is Fireworks.
    expect(decide("chart-read", { model: MODEL, hosts: ["deepseek", "fireworks"] }, OFF_PEAK)).toMatchObject({ allowed: false, price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 } });
    // Input from one host, output from another: never under-prices either.
    expect(decide("page-transcription", { model: MODEL, hosts: ["fireworks", "cheap-host"] }, OFF_PEAK).price).toEqual({ inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.2 });
    // Unrestricted: every listed host can be reached, the most expensive included.
    expect(decide("chat-answer", { model: MODEL }, OFF_PEAK)).toMatchObject({ allowed: false, price: { inputUsdPerMTok: 3, outputUsdPerMTok: 12 } });
    // The max_price the request sends excludes hosts listed above it: OpenRouter never routes there.
    const sent = { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 };
    expect(decide("page-transcription", { model: MODEL, capUsdPerMTok: sent, maxPriceSent: sent }, OFF_PEAK))
      .toMatchObject({ allowed: true, price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 } });
  });

  it("fails closed when the price is unknown or stale, unless the request's enforced cap bounds it", () => {
    const route = { model: MODEL, hosts: ["deepseek"] };
    setEndpointPricesForTests(null);
    expect(decide("page-transcription", route, OFF_PEAK)).toMatchObject({ allowed: false, reason: "price unknown: no fresh price listing" });
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }], NOW - 2 * 3_600_000);
    expect(decide("page-transcription", route, OFF_PEAK)).toMatchObject({ allowed: false, reason: "price unknown: no fresh price listing" });
    // A fresher maximum age reads it; a stale listing is never used.
    expect(decide("page-transcription", route, OFF_PEAK, { DOCSLURP_AUTOMATIC_PRICE_MAX_AGE_MINUTES: "180" })).toMatchObject({ allowed: true });
    // An enforced max_price is a valid worst case without a listing.
    const capped = decide("page-transcription", { ...route, capUsdPerMTok: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 } }, OFF_PEAK);
    expect(capped).toMatchObject({ allowed: true, priceSource: "cap" });
    // A host the listing does not show, or an unreadable price, is unknown.
    listing([{ endpoint: "fireworks", input: 0.3, output: 1.2 }]);
    expect(decide("page-transcription", route, OFF_PEAK)).toMatchObject({ allowed: false, reason: "price unknown: an allowed host is not in the price listing" });
    setEndpointPricesForTests({ [MODEL]: { fetchedAt: NOW, endpoints: parseEndpointPrices({ data: { endpoints: [
      { tag: "deepseek", pricing: { prompt: "0.00000015", completion: "0.0000006", overrides: [{ utc_start: 100, utc_end: 400, prompt: "bogus", completion: "1" }] } },
    ] } }) } });
    expect(decide("page-transcription", route, OFF_PEAK)).toMatchObject({ allowed: false, reason: "price unknown: an allowed endpoint has an unreadable price" });
  });

  it("fails closed when an allowed host is missing from the listing, and counts a time-varying host above the cap", () => {
    listing([{ endpoint: "a", input: 0.1, output: 0.1 }, { endpoint: "b-other", input: 5, output: 5 }]);
    expect(decide("page-transcription", { model: MODEL, hosts: ["a", "b"] }, OFF_PEAK)).toMatchObject({ allowed: false, reason: "price unknown: an allowed host is not in the price listing" });
    expect(decide("page-transcription", { model: MODEL, hosts: ["a", "b"], capUsdPerMTok: { inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.2 } }, OFF_PEAK)).toMatchObject({ priceSource: "cap" });
    // A host whose base price is under the cap but whose peak override is above it is still counted at peak.
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6, overrides: SCHEDULE_OVERRIDES }]);
    const capped = decide("chart-read", { model: MODEL, hosts: ["deepseek"], capUsdPerMTok: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 } }, PEAK);
    expect(capped).toMatchObject({ allowed: false, price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 } });
  });

  it("parses listings strictly: unknown fees, malformed overrides or entries make a host unpriced or the listing incomplete", () => {
    const one = (pricing: Record<string, unknown>) => parseEndpointListing({ data: { endpoints: [{ tag: "h", pricing }] } });
    expect(one({ prompt: "0.0000001", completion: "0.0000002", input_cache_write: "0.0000003", internal_reasoning: "0.0000004", image: "0.001", request: "0.002", web_search: "0.01", discount: 0.3 }))
      .toMatchObject({ complete: true, endpoints: [{ priced: true, imageUsd: 0.001, requestUsd: 0.002 }] });
    const full = one({ prompt: "0.0000001", completion: "0.0000002", input_cache_write: "0.0000003", internal_reasoning: "0.0000004" }).endpoints[0]!;
    expect(full.inputUsdPerMTok).toBeCloseTo(0.3, 9);
    expect(full.outputUsdPerMTok).toBeCloseTo(0.4, 9);
    expect(one({ prompt: "0.0000001" }).endpoints[0]!.priced).toBe(false);
    expect(one({ prompt: "0.0000001", completion: "0.0000002", audio: "0.00001" }).endpoints[0]!.priced).toBe(false);
    expect(one({ prompt: "0.0000001", completion: "0.0000002", audio: "0" }).endpoints[0]!.priced).toBe(true);
    for (const override of [
      { utc_days: [1, 2], prompt: "0.0000003", completion: "0.0000012" },
      { utc_days: ["Mon"], prompt: "0.0000003", completion: "0.0000012" },
      { utc_start: 100, timezone: "Asia/Shanghai", prompt: "0.0000003", completion: "0.0000012" },
      { utc_start: 100, prompt: "0.0000003" },
    ]) expect(one({ prompt: "0.0000001", completion: "0.0000002", overrides: [override] }).endpoints[0]!.priced, JSON.stringify(override)).toBe(false);
    expect(parseEndpointListing({ data: { endpoints: [{ tag: "h", pricing: { prompt: "0", completion: "0" } }, { pricing: {} }] } }).complete).toBe(false);
    expect(parseEndpointListing({ data: { endpoints: Array.from({ length: 201 }, (_, i) => ({ tag: `h${i}`, pricing: { prompt: "0", completion: "0" } })) } }).complete).toBe(false);
  });

  it("adds listed per-request and per-image fees, and prices a vision model's own page image tokens", () => {
    setEndpointPricesForTests({ [MODEL]: { fetchedAt: NOW, endpoints: [{ endpoint: "deepseek", inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6, requestUsd: 0.001, imageUsd: 0.0005 }] } });
    const decision = decide("page-transcription", { model: MODEL, hosts: ["deepseek"], images: 1 }, OFF_PEAK);
    expect(decision.worstCostUsd).toBeCloseTo((1_500 * 0.15 + 800 * 0.6) / 1e6 + 0.0015, 10);
    const route = visionAutomaticRoute("llm://openrouter/z-ai/glm-5.3-flash");
    expect(route.minInputTokens!).toBeGreaterThan(AUTOMATIC_CALL_PLANNING_TOKENS["page-transcription"].inputTokens);
    expect(route.images).toBe(1);
  });

  it("compares max_price with the listed prompt and completion rates only, and prices the cap path with fees and schedules", () => {
    // Prompt under the sent max_price but cache write above it: routed, and billed at the write rate.
    setEndpointPricesForTests({ [MODEL]: { fetchedAt: NOW, endpoints: parseEndpointPrices({ data: { endpoints: [
      { tag: "h", pricing: { prompt: "0.0000001", completion: "0.0000005", input_cache_write: "0.000002" } },
    ] } }) } });
    const sent = { inputUsdPerMTok: 0.1, outputUsdPerMTok: 0.5 };
    expect(decide("page-transcription", { model: MODEL, maxPriceSent: sent, capUsdPerMTok: sent }, OFF_PEAK).price).toEqual({ inputUsdPerMTok: 2, outputUsdPerMTok: 0.5 });
    // No listing: the cap, plus the per-image fee max_price allows, raised to DeepSeek's peak schedule.
    setEndpointPricesForTests(null);
    const capped = decide("page-transcription", { model: MODEL, capUsdPerMTok: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 }, capImageUsd: 0.001, images: 1 }, PEAK);
    expect(capped).toMatchObject({ priceSource: "cap", price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 1.2 } });
    expect(capped.worstCostUsd).toBeCloseTo((1_500 * 0.3 + 800 * 1.2) / 1e6 + 0.001, 10);
    // A route pinned away from DeepSeek's own host is not raised to its schedule.
    expect(decide("page-transcription", { model: MODEL, hosts: ["fireworks"], capUsdPerMTok: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 } }, PEAK).price)
      .toEqual({ inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 });
  });

  it("raises the planning shape to a call's own size, never lowers it", () => {
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
    const big = automaticCallMarginDecision("chat-answer", { model: MODEL, hosts: ["deepseek"] }, { at: OFF_PEAK, now: NOW, env: {}, tokens: { inputTokens: 50_000, outputTokens: 2_048 } });
    expect(big).toMatchObject({ inputTokens: 50_000, outputTokens: 2_048 });
    const small = automaticCallMarginDecision("chat-answer", { model: MODEL, hosts: ["deepseek"] }, { at: OFF_PEAK, now: NOW, env: {}, tokens: { inputTokens: 10, outputTokens: 10 } });
    expect(small).toMatchObject(AUTOMATIC_CALL_PLANNING_TOKENS["chat-answer"]);
  });

  it("keeps an expensive endpoint in the listing instead of dropping it", () => {
    const parsed = parseEndpointPrices({ data: { endpoints: [{ tag: "pricey", pricing: { prompt: "0.0001", completion: "0.0002" } }] } });
    expect(parsed[0]).toMatchObject({ endpoint: "pricey", priced: true, inputUsdPerMTok: 100, outputUsdPerMTok: 200 });
  });

  it("accepts any margin on a vision fallback ladder step by default (never above the main margin)", () => {
    expect(DEFAULT_AUTOMATIC_FALLBACK_MIN_MARGIN).toBe(0);
    expect(automaticFallbackMinMargin({})).toBe(0);
    expect(automaticFallbackMinMargin({ DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: "0.6" })).toBe(0.6);
    expect(automaticFallbackMinMargin({ DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: "0" })).toBe(0);
    expect(automaticFallbackMinMargin({ DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: "5" })).toBe(1.3);
    for (const bad of ["-0.4", "-1", "abc", "Infinity", "1000"]) expect(automaticFallbackMinMargin({ DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: bad }), bad).toBe(0);
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6, overrides: SCHEDULE_OVERRIDES }]);
    // Page at peak: ratio 2.1. A pick at a 2.5 bar is refused; the same read as a fallback is held to 0.
    const env = { DOCSLURP_AUTOMATIC_MIN_MARGIN: "2.5" };
    const route = { model: MODEL, hosts: ["deepseek"] };
    expect(decide("page-transcription", route, PEAK, env)).toMatchObject({ allowed: false, minMargin: 2.5 });
    expect(automaticCallMarginDecision("page-transcription", route, { at: PEAK, now: NOW, env, role: "fallback" })).toMatchObject({ allowed: true, minMargin: 0 });
    // Other call kinds keep the main margin as fallbacks.
    expect(automaticCallMarginDecision("chat-answer", route, { at: PEAK, now: NOW, env, role: "fallback" }).minMargin).toBe(2.5);
    // A later reader in an escalation ladder (the OCR second read after its first route) keeps a bounded-loss floor of 0.8.
    expect(automaticCallMarginDecision("page-transcription", route, { at: PEAK, now: NOW, env, role: "escalation", fallbackStep: true })).toMatchObject({ allowed: true, minMargin: 0.8 });
    expect(automaticCallMarginDecision("page-transcription", route, { at: PEAK, now: NOW, env: { ...env, DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: "0.1" }, role: "escalation", fallbackStep: true }).minMargin).toBe(0.8);
    expect(automaticCallMarginDecision("page-transcription", route, { at: PEAK, now: NOW, env, role: "escalation", fallbackStep: false })).toMatchObject({ allowed: false, minMargin: 2.5 });
    expect(automaticCallMarginDecision("chat-answer", route, { at: PEAK, now: NOW, env, fallbackStep: true }).minMargin).toBe(2.5);
  });

  it("reads the minimum margin from DOCSLURP_AUTOMATIC_MIN_MARGIN (default 1.3); an invalid value keeps the default", () => {
    expect(DEFAULT_AUTOMATIC_MIN_MARGIN).toBe(1.3);
    expect(automaticMinMargin({})).toBe(1.3);
    expect(automaticMinMargin({ DOCSLURP_AUTOMATIC_MIN_MARGIN: "2" })).toBe(2);
    for (const bad of ["0.5", "-1", "abc", "Infinity", "1000"]) expect(automaticMinMargin({ DOCSLURP_AUTOMATIC_MIN_MARGIN: bad }), bad).toBe(1.3);
    expect(automaticPriceMaxAgeMs({})).toBe(60 * 60_000);
    expect(automaticPriceMaxAgeMs({ DOCSLURP_AUTOMATIC_PRICE_MAX_AGE_MINUTES: "0" })).toBe(60 * 60_000);
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6, overrides: SCHEDULE_OVERRIDES }]);
    // Page at peak: ratio 2.1. Allowed at 1.3, refused at 2.5.
    expect(decide("page-transcription", { model: MODEL, hosts: ["deepseek"] }, PEAK, { DOCSLURP_AUTOMATIC_MIN_MARGIN: "2.5" })).toMatchObject({ allowed: false, minMargin: 2.5 });
  });

  it("asks the pricing provider for the billed value at the planning shape; the open default bills nothing and checks nothing", () => {
    const seen: unknown[] = [];
    installTestPricing({ automaticCallValueUsd: (call) => { seen.push(call); return VALUES[call.kind]; } });
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
    decide("chart-read", { model: `llm://openrouter/${MODEL}:nitro?reasoning=none`, hosts: ["deepseek"] }, OFF_PEAK);
    expect(seen).toEqual([{ kind: "chart-read", model: MODEL, role: "pick", ...AUTOMATIC_CALL_PLANNING_TOKENS["chart-read"] }]);
    resetPricingProviderForTests();
    expect(OPEN_PRICING.automaticCallValueUsd?.({ kind: "chat-answer", model: MODEL, role: "failover", inputTokens: 1, outputTokens: 1 })).toBeNull();
    setEndpointPricesForTests(null);
    // No value stated: no check, even with no price at all.
    expect(decide("chat-answer", { model: MODEL }, PEAK)).toMatchObject({ allowed: true, reason: "not-billed" });
  });

  it("fails closed where pricing is required and the provider states no value or an invalid one", () => {
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
    const route = { model: MODEL, hosts: ["deepseek"] };
    vi.stubEnv("DOCSLURP_PRICING_REQUIRED", "1");
    // A provider without the hook is refused at install where pricing is required (startup fails, loudly).
    expect(() => installTestPricing({ automaticCallValueUsd: undefined })).toThrow(/automaticCallValueUsd/);
    resetPricingProviderForTests();
    expect(decide("page-transcription", route, OFF_PEAK).allowed).toBe(false);
    // Null (no value stated) is a refusal there, not "not billed".
    installTestPricing({ automaticCallValueUsd: () => null });
    expect(decide("page-transcription", route, OFF_PEAK)).toMatchObject({ allowed: false, reason: "the pricing provider states no value for this automatic call" });
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
      installTestPricing({ automaticCallValueUsd: () => bad });
      expect(decide("page-transcription", route, OFF_PEAK), String(bad)).toMatchObject({ allowed: false, reason: "the pricing provider returned an invalid automatic call value" });
    }
    installTestPricing({ automaticCallValueUsd: () => { throw new Error("boom"); } });
    expect(decide("page-transcription", route, OFF_PEAK).allowed).toBe(false);
  });

  it("does not check operator private routes; prices direct routes at their list price", () => {
    setEndpointPricesForTests(null);
    expect(decide("page-transcription", { model: "llm://private/gpu1/acme/model" }, PEAK)).toMatchObject({ allowed: true, reason: "private-route" });
    expect(decide("page-transcription", { model: "llm://deepinfra/Acme/Model" }, PEAK)).toMatchObject({ allowed: false, reason: "price unknown: no verified list price for a direct route" });
    expect(decide("page-transcription", { model: "llm://deepinfra/Acme/Model", capUsdPerMTok: { inputUsdPerMTok: 0.1, outputUsdPerMTok: 0.4 } }, PEAK))
      .toMatchObject({ allowed: true, priceSource: "list-price" });
  });

  it("builds vision routes from the catalog: the max_price cap and pinned hosts the runtime sends", () => {
    const route = visionAutomaticRoute(`llm://openrouter/${MODEL}`);
    expect(route.billing).toBe("openrouter");
    expect(route.capUsdPerMTok?.outputUsdPerMTok).toBeGreaterThan(0);
    expect(visionAutomaticRoute("llm://private/gpu1/acme/model").billing).toBe("private");
    expect(visionAutomaticRoute("llm://deepinfra/Qwen/Qwen3-VL-30B-A3B-Instruct").billing).toBe("direct");
  });

  it("assertAutomaticModelCallAllowed applies the gate only when the caller names an automatic call kind", () => {
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6, overrides: SCHEDULE_OVERRIDES }]);
    vi.useFakeTimers();
    vi.setSystemTime(PEAK);
    try {
      expect(assertAutomaticModelCallAllowed(MODEL, "explicit")).toBeNull();
      expect(() => assertAutomaticModelCallAllowed(MODEL, "chart", { kind: "chart-read", route: { model: MODEL, hosts: ["deepseek"] } })).toThrow(AutomaticCallRefusedError);
      expect(assertAutomaticModelCallAllowed(MODEL, "chart", { kind: "chart-read", route: { model: MODEL, hosts: ["deepseek"] }, at: OFF_PEAK })).toMatchObject({ allowed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a loss (actual cost above the billed value) at error and an over-estimate at warn", () => {
    listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
    const decision = decide("page-transcription", { model: MODEL, hosts: ["deepseek"] }, OFF_PEAK);
    reportAutomaticCallOutcome(decision, { costUsd: 0.0001 }, "t");
    expect(console.error).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    reportAutomaticCallOutcome(decision, { costUsd: decision.worstCostUsd! * 1.5 }, "t");
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/\[automatic-margin\] overrun .*loss=false/));
    reportAutomaticCallOutcome(decision, { costUsd: 0.004, inputTokens: 9_000, outputTokens: 1_000 }, "t");
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/\[automatic-margin\] overrun .*loss=true/));
  });

  describe("a provider's expected call size (automaticCallExpectedUse)", () => {
    // Synthetic: a page read expected at 1,000 input and 200 output tokens, held to a ratio of 1.2.
    const EXPECTED = { inputTokens: 1_000, outputTokens: 200, minMargin: 1.2 };
    const glm = () => ({ ...visionAutomaticRoute("llm://openrouter/z-ai/glm-5.3-flash"), model: MODEL, hosts: ["deepseek"] });
    const install = (expected: (call: { kind: string; priceSource: string; pageClass?: string }) => unknown, value = 0.003) => {
      resetPricingProviderForTests();
      installTestPricing({ automaticCallValueUsd: () => value, automaticCallExpectedUse: expected as never });
    };

    it("passes a verified table profile only to the Auto expected-use hook and keeps planning when it declines", () => {
      const seen: unknown[] = [];
      install((call) => { seen.push(call); return null; });
      listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
      const options = { at: OFF_PEAK, now: NOW, env: {}, readProfile: "compact-table-region-1200" } as const;
      const decision = automaticCallMarginDecision("page-transcription", glm(), { ...options, pageClass: "ocr" });
      expect(decision.costBasis).toBe("planning");
      expect(seen[0]).toMatchObject({ readProfile: options.readProfile, pageClass: "ocr" });
      automaticCallMarginDecision("page-transcription", glm(), { ...options, pageClass: "rich" });
      expect(seen[1]).not.toHaveProperty("readProfile");
    });

    it("prices a page read at the stated size, not the planning size or the page image, and holds it to the stated ratio", () => {
      const seen: Array<{ priceSource: string; pageClass?: string }> = [];
      install((call) => { seen.push(call); return EXPECTED; });
      listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
      const decision = automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {}, pageClass: "rich" });
      expect(decision).toMatchObject({ allowed: true, costBasis: "expected", minMargin: 1.2, inputTokens: 1_000, outputTokens: 200, priceSource: "listing" });
      expect(decision.worstCostUsd).toBeCloseTo((1_000 * 0.15 + 200 * 0.6) / 1e6, 12);
      expect(seen[0]).toMatchObject({ priceSource: "listing", pageClass: "rich" });
      // The stated ratio decides: a value just under 1.2 x the expected cost is refused.
      install(() => EXPECTED, ((1_000 * 0.15 + 200 * 0.6) / 1e6) * 1.19);
      expect(automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {} })).toMatchObject({ allowed: false, costBasis: "expected", reason: "below the minimum margin" });
      // A vision ladder step keeps the fallback margin (any margin by default), not the stated ratio: even a tenth of the cost is sent.
      install(() => EXPECTED, ((1_000 * 0.15 + 200 * 0.6) / 1e6) * 0.1);
      expect(automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {}, role: "fallback" })).toMatchObject({ allowed: true, costBasis: "expected", minMargin: 0 });
      // An OCR second read keeps the stated ratio.
      expect(automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {}, role: "escalation", fallbackStep: true })).toMatchObject({ allowed: false, minMargin: 1.2 });
      expect(automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: { DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: "0.5" }, role: "fallback" })).toMatchObject({ allowed: false, minMargin: 0.5 });
      // An unknown price still refuses a ladder step.
      setEndpointPricesForTests(null);
      expect(automaticCallMarginDecision("page-transcription", { model: MODEL, hosts: ["deepseek"] }, { at: OFF_PEAK, now: NOW, env: {}, role: "fallback" })).toMatchObject({ allowed: false, reason: expect.stringMatching(/^price unknown/) });
    });

    it("tells the provider when the price is the request's cap, and never asks for other kinds", () => {
      const sources: string[] = [];
      install((call) => { sources.push(`${call.kind}:${call.priceSource}`); return EXPECTED; });
      const capped = { ...glm(), capUsdPerMTok: { inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.8 } };
      const decision = automaticCallMarginDecision("page-transcription", capped, { at: OFF_PEAK, now: NOW, env: {} });
      expect(decision).toMatchObject({ priceSource: "cap", costBasis: "expected" });
      listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
      expect(automaticCallMarginDecision("chart-read", { model: MODEL, hosts: ["deepseek"] }, { at: OFF_PEAK, now: NOW, env: {} }).costBasis).toBe("planning");
      expect(sources).toEqual(["page-transcription:cap"]);
    });

    it("never prices below the call's own known size, and keeps listed per-image fees", () => {
      install(() => EXPECTED);
      setEndpointPricesForTests({ [MODEL]: { fetchedAt: NOW, endpoints: [{ endpoint: "deepseek", inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6, imageUsd: 0.0005 }] } });
      const decision = automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {}, tokens: { outputTokens: 900 } });
      expect(decision).toMatchObject({ inputTokens: 1_000, outputTokens: 900 });
      expect(decision.worstCostUsd).toBeCloseTo((1_000 * 0.15 + 900 * 0.6) / 1e6 + 0.0005, 12);
    });

    it("adds the stated cost of work besides the request (an image read's VM fit) before taking the ratio", () => {
      const seen: unknown[] = [];
      const request = (1_000 * 0.15 + 200 * 0.6) / 1e6;
      // Synthetic: the extra work costs as much as the request itself, so a value that clears 1.2x the request alone fails.
      install((call) => { seen.push(call); return { ...EXPECTED, additionalCostUsd: request }; }, request * 1.5);
      listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
      const decision = automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {}, pageClass: "ocr", readProfile: "compact-scan-tables-image-1200" });
      expect(seen[0]).toMatchObject({ readProfile: "compact-scan-tables-image-1200" });
      expect(decision).toMatchObject({ allowed: false, costBasis: "expected", reason: "below the minimum margin" });
      expect(decision.worstCostUsd).toBeCloseTo(request * 2, 12);
      install(() => ({ ...EXPECTED, additionalCostUsd: request }), request * 2.5);
      expect(automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {} })).toMatchObject({ allowed: true, costBasis: "expected" });
    });

    it("keeps the planning worst case on no answer, an invalid answer, a ratio below break-even or a throw", () => {
      listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
      for (const answer of [null, { ...EXPECTED, minMargin: 0.9 }, { ...EXPECTED, inputTokens: Number.NaN }, { ...EXPECTED, outputTokens: 0 }, { inputTokens: 1 },
        { ...EXPECTED, additionalCostUsd: -1 }, { ...EXPECTED, additionalCostUsd: Number.POSITIVE_INFINITY }]) {
        install(() => answer);
        const decision = automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {} });
        expect(decision.costBasis).toBe("planning");
        expect(decision.minMargin).toBe(DEFAULT_AUTOMATIC_MIN_MARGIN);
        expect(decision.inputTokens).toBe(glm().minInputTokens);
      }
      install(() => { throw new Error("boom"); });
      expect(automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {} }).costBasis).toBe("planning");
    });

    it("reports a loss on an expected-size call but not a read merely above the average", () => {
      install(() => EXPECTED);
      listing([{ endpoint: "deepseek", input: 0.15, output: 0.6 }]);
      const decision = automaticCallMarginDecision("page-transcription", glm(), { at: OFF_PEAK, now: NOW, env: {} });
      reportAutomaticCallOutcome(decision, { costUsd: decision.worstCostUsd! * 2 }, "t");
      expect(console.warn).not.toHaveBeenCalled();
      reportAutomaticCallOutcome(decision, { costUsd: 0.004 }, "t");
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/loss=true/));
    });
  });

  it("never fetches outside a process that started the refresher", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      await ensureEndpointPrices([MODEL], 60_000);
      decide("page-transcription", { model: MODEL }, PEAK);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("route tiers under the margin gate", () => {
  const [option] = defineTierOptions([
    { id: "ocr-ds", capability: "page-ocr", pool: [`llm://openrouter/${MODEL}?_provider=deepseek`], tiers: ["balanced"], evalScore: null, evalRef: null },
  ]);
  const observation = (at: Date): EndpointObservation => ({ model: MODEL, endpoint: "deepseek", observedAt: new Date(at.getTime() - 60_000),
    inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6, uptime30m: 100, status: 0, latencyP50Ms: null });
  const CHART_UNIT = AUTOMATIC_CALL_PLANNING_TOKENS["chart-read"];
  afterEach(() => resetPricingProviderForTests());

  it("prices an observed host at its verified schedule at the request time and skips it under the minimum margin", () => {
    const input = { capability: "page-ocr" as const, tier: "balanced" as const, options: [option!], unitRevenueUsd: 0.003, unit: CHART_UNIT };
    expect(selectTierRoute({ ...input, observations: [observation(PEAK)], now: PEAK }).basis).toBe("none");
    expect(selectTierRoute({ ...input, observations: [observation(OFF_PEAK)], now: OFF_PEAK }).basis).toBe("live");
    expect(selectTierRoute({ ...input, observations: [observation(OFF_PEAK)], now: OFF_PEAK, minMarginRatio: 2.5 }).basis).toBe("none");
  });

  it("takes the billed value from the pricing provider, and never picks on reviewed order alone when a value must be kept", () => {
    installTestPricing({ automaticCallValueUsd: ({ kind }) => VALUES[kind] });
    const input = { capability: "page-ocr" as const, tier: "balanced" as const, options: [option!], unitRevenueUsd: null, unit: AUTOMATIC_CALL_PLANNING_TOKENS["page-transcription"] };
    expect(selectTierRoute({ ...input, observations: [observation(PEAK)], now: PEAK }).basis).toBe("live");
    expect(selectTierRoute({ ...input, observations: [], now: PEAK })).toMatchObject({ basis: "none" });
    resetPricingProviderForTests();
    // Nothing billed (open default): the reviewed first host is still the static pick.
    expect(selectTierRoute({ ...input, observations: [], now: PEAK }).basis).toBe("static");
  });
});
