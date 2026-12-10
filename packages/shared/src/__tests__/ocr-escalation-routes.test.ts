import { afterEach, describe, expect, it } from "vitest";

import { automaticCallMarginDecision } from "../automatic-call-margin.js";
import { VISION_GLM_HOSTS } from "../capability-pools.js";
import { OCR_ESCALATION_ROUTES, ocrEscalationAutomaticRoute, ocrEscalationRoutes } from "../ocr-escalation-routes.js";
import { pageUpgradeCredits } from "../billing.js";
import { setEndpointPricesForTests } from "../endpoint-prices.js";
import { policyModelId } from "../model-call-policy.js";
import { DISTINCT_TEST_PRICING, installTestPricing } from "../pricing-testing.js";
import { resetPricingProviderForTests } from "../pricing-provider.js";
import { liveVisionHostRoute } from "../vision-host-sets.js";

afterEach(() => resetPricingProviderForTests());

/** The escalation's billed value under test prices: the page's OCR-to-Rich upgrade, in USD (1 credit = 1 cent). */
function installUpgradeValue() {
  installTestPricing({
    ...DISTINCT_TEST_PRICING,
    automaticCallValueUsd: (call) => (call.role === "escalation" ? pageUpgradeCredits("ocr", "rich") / 100 : null),
  });
}

describe("OCR escalation readers", () => {
  it("tries GLM under its price ceiling on its measured US and EU hosts first, then Qwen; a configured model keeps only its own routes", () => {
    expect(OCR_ESCALATION_ROUTES.map((route) => route.model)).toEqual(["llm://openrouter/z-ai/glm-5.3-flash", "llm://deepinfra/Qwen/Qwen3-VL-30B-A3B-Instruct"]);
    expect(ocrEscalationRoutes("llm://openrouter/z-ai/glm-5.3-flash").map((route) => route.optionId)).toEqual(["scan-ocr/hosted-escalation-glm"]);
    expect(ocrEscalationRoutes(null)).toBe(OCR_ESCALATION_ROUTES);
    expect(ocrEscalationRoutes("llm://deepinfra/Qwen/Qwen3-VL-30B-A3B-Instruct").map((route) => route.optionId)).toEqual(["scan-ocr/hosted-escalation"]);
    expect(ocrEscalationRoutes("llm://openrouter/some/model")).toEqual([{ optionId: "scan-ocr/hosted-escalation-configured", model: "llm://openrouter/some/model", priceCeiling: null }]);
    // The capped reader sends pages only to hosts whose region is stated; a second reader keeps escalation available.
    expect(OCR_ESCALATION_ROUTES[0]!.priceCeiling!.hosts).toEqual([...VISION_GLM_HOSTS]);
    expect(OCR_ESCALATION_ROUTES[1]!.priceCeiling).toBeNull();
    expect(OCR_ESCALATION_ROUTES).toHaveLength(2);
  });

  it("prices the GLM reader at its ceiling: the request's max_price, its hosts and no per-image fee", () => {
    const glm = OCR_ESCALATION_ROUTES[0]!;
    const route = ocrEscalationAutomaticRoute(glm);
    const ceiling = glm.priceCeiling!;
    // GLM routes live: with no listing read, its measured hosts in their configured order (vision-host-sets.ts).
    const live = liveVisionHostRoute(glm.model)!;
    expect(route).toMatchObject({ hosts: [...live.only], order: [...live.order] });
    // Every configured host is among them (by its measured endpoint), and more besides.
    for (const host of ceiling.hosts) expect(live.only.some((tag) => tag === host || tag.startsWith(`${host}/`)), host).toBe(true);
    expect(live.only.length).toBeGreaterThan(ceiling.hosts.length);
    expect(route.capUsdPerMTok).toEqual({ inputUsdPerMTok: ceiling.inputUsdPerMTok, outputUsdPerMTok: ceiling.outputUsdPerMTok });
    expect(route.maxPriceSent).toEqual(route.capUsdPerMTok);
    expect(route.capImageUsd).toBe(0);
    // The uncapped reader keeps the vision route as sent (Qwen on DeepInfra's own API, at its list price).
    expect(ocrEscalationAutomaticRoute(OCR_ESCALATION_ROUTES[1]!)).toMatchObject({ billing: "direct" });
  });

  it("the gate checks the GLM reader at its first-choice host, and at the ceiling without a listing", () => {
    installUpgradeValue();
    const glm = OCR_ESCALATION_ROUTES[0]!;
    const route = ocrEscalationAutomaticRoute(glm);
    const at = { role: "escalation" as const, env: {}, now: Date.parse("2026-11-16T12:00:00Z") };
    // No fresh listing: the request's max_price (the model's list price) bounds every host it can reach.
    const decision = automaticCallMarginDecision("page-transcription", route, at);
    expect(decision).toMatchObject({ priceSource: "cap", price: { inputUsdPerMTok: glm.priceCeiling!.inputUsdPerMTok, outputUsdPerMTok: glm.priceCeiling!.outputUsdPerMTok } });
    const expected = (decision.inputTokens * glm.priceCeiling!.inputUsdPerMTok + decision.outputTokens * glm.priceCeiling!.outputUsdPerMTok) / 1e6;
    expect(decision.worstCostUsd).toBeCloseTo(expected, 12);
    // With a listing, the cheapest routed host is what OpenRouter serves first: the call is priced there.
    setEndpointPricesForTests({ [policyModelId(glm.model)]: { endpoints: liveVisionHostRoute(glm.model)!.only.map((host, index) => (
      { endpoint: host, inputUsdPerMTok: index === 0 ? 0.0375 : 0.15, outputUsdPerMTok: index === 0 ? 0.125 : 0.5 })) } });
    const listed = automaticCallMarginDecision("page-transcription", ocrEscalationAutomaticRoute(glm), { role: "escalation", env: {} });
    expect(listed).toMatchObject({ allowed: true, priceSource: "listing-first-choice", price: { inputUsdPerMTok: 0.0375, outputUsdPerMTok: 0.125 } });
    expect(listed.worstCostUsd!).toBeLessThan(decision.worstCostUsd!);
    setEndpointPricesForTests(null);
  });

  it("refuses a reader whose value does not cover its worst case, each reader on its own", () => {
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 0.0001 });
    for (const route of OCR_ESCALATION_ROUTES) {
      expect(automaticCallMarginDecision("page-transcription", ocrEscalationAutomaticRoute(route), { role: "escalation", env: {} }).allowed).toBe(false);
    }
  });
});
