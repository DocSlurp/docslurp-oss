import { afterEach, describe, expect, it } from "vitest";

import { automaticCallMarginDecision } from "../automatic-call-margin.js";
import { builtinLlmPoolMembers, poolMemberAutomaticRoute, poolMemberCeilings, type LlmPoolMember } from "../capability-pools.js";
import { visionImageTokens } from "../embedding.js";
import { OCR_ESCALATION_ROUTES } from "../ocr-escalation-routes.js";
import { openAiResidency, setActiveOpenAiResidency } from "../openai-residency.js";
import { DISTINCT_TEST_PRICING, installTestPricing } from "../pricing-testing.js";
import { resetPricingProviderForTests } from "../pricing-provider.js";

afterEach(() => {
  resetPricingProviderForTests();
  setActiveOpenAiResidency(null);
});

/**
 * The table page reader (worker lib/table-page-reader.ts) reads a Smartest table page with GPT-6 Luna, gated as an
 * automatic `page-transcription` pick at the page's value (worker tools/vision-runtime.ts). Its planned input must use
 * OpenAI's documented patch cap: without it a US Letter page at 200 dpi was planned at 9,166 image tokens and every table
 * read was refused in production (2026-12-06), so the default model read the page instead.
 */
describe("table page reader: GPT-6 Luna is planned within OpenAI's patch maximum at the margin gate", () => {
  const residency = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" })!;
  const members = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES, residency);
  const luna = (id: string) => members.find((member) => member.id === id) as LlmPoolMember;

  it("counts a Letter page at OpenAI's 1,536-patch maximum, on both Luna routes", () => {
    for (const model of ["openai/gpt-6-luna", "llm://openai/gpt-6-luna"]) {
      // 54 x 69 = 3,726 patches before OpenAI scales the page down to 1,536.
      expect(visionImageTokens(model, { widthPx: 1_700, heightPx: 2_200 })).toBe(Math.ceil(1_536 * 2.46));
      // A page already within the cap is counted as sent.
      expect(visionImageTokens(model, { widthPx: 640, heightPx: 640 })).toBe(Math.ceil(400 * 2.46));
    }
  });

  for (const id of ["vision.llm.gpt-6-luna+openai.us", "vision.llm.gpt-6-luna.us"]) {
    it(`admits the read on ${id} above the minimum margin, and refuses it below`, () => {
      setActiveOpenAiResidency(residency);
      const member = luna(id);
      expect(member).toBeDefined();
      const route = poolMemberAutomaticRoute(member, poolMemberCeilings(member)[0] ?? null);
      const now = Date.parse("2026-12-06T12:00:00Z");
      installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 1 });
      const decision = automaticCallMarginDecision("page-transcription", route, { env: {}, now });
      expect(decision.inputTokens).toBeLessThanOrEqual(Math.ceil(1_536 * 2.46) + 600);
      expect(decision.allowed, JSON.stringify(decision)).toBe(true);
      // Admitted just above the minimum margin over its worst cost.
      installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => decision.worstCostUsd! * decision.minMargin * 1.01 });
      expect(automaticCallMarginDecision("page-transcription", route, { env: {}, now }).allowed).toBe(true);
      // The gate still binds: a page worth less than its worst cost by the margin is refused.
      installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => decision.worstCostUsd! * 1.2 });
      expect(automaticCallMarginDecision("page-transcription", route, { env: {}, now }).allowed).toBe(false);
    });
  }
});
