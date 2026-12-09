import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { automaticCallMarginDecision, visionAutomaticRoute } from "../automatic-call-margin.js";
import { poolHostRegion, poolMemberAutomaticRoute, poolMemberCeilings, resolveCapabilityPools, type LlmPoolMember } from "../capability-pools.js";
import { visionModelTokenPricing, visionInputUsdPerMillion } from "../embedding.js";
import { setEndpointPricesForTests } from "../endpoint-prices.js";
import { cappedVisionAutomaticRoute } from "../ocr-escalation-routes.js";
import { DISTINCT_TEST_PRICING, installTestPricing } from "../pricing-testing.js";
import { resetPricingProviderForTests } from "../pricing-provider.js";
import { isProviderAllowedByRegion, PROVIDER_REGIONS } from "../provider-regions.js";
import { hostMatchesEndpoint } from "../provider-pools.js";
import { GLM_53_FLASH_HOST_SET, routedVisionHosts, VISION_HOST_SETS, visionBandCeiling, visionHostSet, visionPrimaryCeiling } from "../vision-host-sets.js";

afterEach(() => {
  resetPricingProviderForTests();
  setEndpointPricesForTests(null);
});

/** OpenRouter's endpoint listing retained when the host sets were last widened (Pareto Inference and Particle AI promoted). */
const listing = JSON.parse(readFileSync(new URL("../../../../docs/evals/vision-route-prices-2026-12-09.json", import.meta.url), "utf8")) as {
  endpoints: Record<string, { tag: string; quantization: string; pricing: { prompt: string; completion: string; image?: string } }[]>;
  providers: Record<string, { headquarters: string | null; datacenters: string[] | null }>;
};
const perM = (value: string | undefined) => Number(value ?? 0) * 1e6;

describe("vision host sets", () => {
  it("lists only hosts with a stated US or EU region that are not China-owned, every one of them (candidates too)", () => {
    for (const set of VISION_HOST_SETS) {
      for (const { host } of set.hosts) {
        expect(poolHostRegion(host), `${set.model} ${host}`).not.toBeNull();
        expect(["US", "EU"]).toContain(poolHostRegion(host)!.region);
        expect(PROVIDER_REGIONS[host.split("/")[0]!]?.region, `${set.model} ${host}`).not.toBe("cn");
        // An organization that turns China-based providers off keeps the same allowlist (none is dropped as unknown).
        expect(isProviderAllowedByRegion(host, false), `${set.model} ${host}`).toBe(true);
      }
      expect(new Set(set.hosts.map((entry) => entry.host)).size).toBe(set.hosts.length);
    }
  });

  it("routes only measured hosts; a candidate is listed but never sent a page", () => {
    expect(routedVisionHosts(GLM_53_FLASH_HOST_SET)).toEqual(["pareto-inference", "fireworks/flex", "coreweave", "friendli", "inceptron", "deepinfra"]);
    const candidates = GLM_53_FLASH_HOST_SET.hosts.filter((entry) => entry.quality === null).map((entry) => entry.host);
    for (const host of candidates) expect(routedVisionHosts(GLM_53_FLASH_HOST_SET)).not.toContain(host);
    for (const set of VISION_HOST_SETS) {
      for (const entry of set.hosts) if (entry.quality) expect(entry.quality.evalRef).toMatch(/^(tier-benchmark-v1|host-ab-v1)\//);
    }
  });

  it("is the one host list of each model: catalog route, pool members and ceilings", () => {
    for (const set of VISION_HOST_SETS) {
      const pricing = visionModelTokenPricing(`llm://openrouter/${set.model}`)!;
      expect(pricing.providers).toEqual(routedVisionHosts(set));
      // The catalog price is the wide band: max_price and the guard weight hold on every routed host.
      expect(visionInputUsdPerMillion(pricing)).toBeCloseTo(set.wide.inputUsdPerMTok, 10);
      expect(pricing.outputUsdPerMillion).toBeCloseTo(set.wide.outputUsdPerMTok, 10);
      expect(set.best.inputUsdPerMTok).toBeLessThanOrEqual(set.wide.inputUsdPerMTok);
      expect(set.best.outputUsdPerMTok).toBeLessThanOrEqual(set.wide.outputUsdPerMTok);
      for (const band of ["best", "wide"] as const) expect(visionBandCeiling(set, band)).toMatchObject({ imageUsd: 0, hosts: routedVisionHosts(set) });
    }
    expect(visionHostSet("llm://openrouter/z-ai/glm-5.3-flash")).toBe(GLM_53_FLASH_HOST_SET);
    expect(visionPrimaryCeiling("some/model")).toBeNull();
  });

  it("matches the retained listing: every host is listed, at or under the wide band, and some measured host is in the best band", () => {
    for (const set of VISION_HOST_SETS.filter((entry) => entry.model === "z-ai/glm-5.3-flash")) {
      const endpoints = listing.endpoints[set.model]!;
      for (const { host } of set.hosts) {
        const served = endpoints.filter((endpoint) => hostMatchesEndpoint(host, endpoint.tag));
        expect(served.length, host).toBeGreaterThan(0);
        // A provider slug may list dearer endpoints: max_price excludes them, but its cheapest is within the wide band.
        const cheapest = Math.min(...served.map((endpoint) => perM(endpoint.pricing.prompt)));
        expect(cheapest, host).toBeLessThanOrEqual(set.wide.inputUsdPerMTok + 1e-9);
        for (const endpoint of served) expect(perM(endpoint.pricing.image), host).toBe(0);
      }
      const inBest = endpoints.filter((endpoint) => routedVisionHosts(set).some((host) => hostMatchesEndpoint(host, endpoint.tag))
        && perM(endpoint.pricing.prompt) <= set.best.inputUsdPerMTok && perM(endpoint.pricing.completion) <= set.best.outputUsdPerMTok);
      expect(inBest.map((endpoint) => endpoint.tag)).toContain("pareto-inference/nvfp4");
    }
  });

  it("leaves out no listed endpoint that meets the requirements within the wide band", () => {
    // Every standard endpoint (not a service tier) with a stated US or EU region, not China-owned, priced within the
    // model's list price must be in its host set, measured or as a candidate: a new or cheaper host fails this test.
    const TIER = /\/(flex|spot|priority|fast)$/;
    for (const set of VISION_HOST_SETS) {
      const endpoints = listing.endpoints[set.model] ?? [];
      const missing = endpoints.filter((endpoint) => !TIER.test(endpoint.tag)
        && poolHostRegion(endpoint.tag) !== null && PROVIDER_REGIONS[endpoint.tag.split("/")[0]!]?.region !== "cn"
        && perM(endpoint.pricing.prompt) <= set.wide.inputUsdPerMTok + 1e-9 && perM(endpoint.pricing.completion) <= set.wide.outputUsdPerMTok + 1e-9
        && !set.hosts.some((entry) => hostMatchesEndpoint(entry.host, endpoint.tag))
        && !Object.keys(set.excluded ?? {}).some((excluded) => hostMatchesEndpoint(excluded, endpoint.tag)));
      expect(missing.map((endpoint) => endpoint.tag), set.model).toEqual([]);
    }
  });

  it("records an OpenRouter-metadata region only when every listed datacenter is in the US, or every one in the EU", () => {
    const EU = new Set(["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"]);
    for (const set of VISION_HOST_SETS) {
      for (const { host } of set.hosts) {
        const evidence = poolHostRegion(host);
        if (evidence?.evidence !== "openrouter-metadata" || evidence.checked !== set.checked) continue;
        const centers = listing.providers[host.split("/")[0]!]?.datacenters ?? [];
        expect(centers.length, host).toBeGreaterThan(0);
        const region = centers.every((country) => country === "US") ? "US" : centers.every((country) => EU.has(country)) ? "EU" : null;
        expect(region, host).toBe(evidence.region);
      }
    }
  });

  it("sends the default read over every measured host and prices it at the first-choice host", () => {
    const glm = GLM_53_FLASH_HOST_SET;
    // The 2026-12-09 listing of the routed hosts, plus listed endpoints that are not routed.
    setEndpointPricesForTests({ [glm.model]: { endpoints: [
      { endpoint: "wafer/us", inputUsdPerMTok: 0.042, outputUsdPerMTok: 0.184 },
      { endpoint: "pareto-inference/nvfp4", inputUsdPerMTok: 0.0585, outputUsdPerMTok: 0.235 },
      { endpoint: "fireworks/flex", inputUsdPerMTok: 0.075, outputUsdPerMTok: 0.25 },
      { endpoint: "fireworks", inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 },
      { endpoint: "friendli/zdr", inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 },
      { endpoint: "inference-net/us", inputUsdPerMTok: 0.108, outputUsdPerMTok: 0.35 },
      { endpoint: "coreweave/nvfp4", inputUsdPerMTok: 0.12, outputUsdPerMTok: 0.38 },
      { endpoint: "inceptron/fp8", inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 },
      { endpoint: "deepinfra/fp4", inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 },
    ] } });
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 0.002 });
    const uri = `llm://openrouter/${glm.model}`;
    const ceiling = visionPrimaryCeiling(uri)!;
    // Every measured host is reachable: max_price is the model's list price, so OpenRouter can fail over.
    expect(ceiling).toMatchObject(glm.wide);
    expect([...ceiling.hosts]).toEqual(routedVisionHosts(glm));
    expect(ceiling.hosts.length).toBeGreaterThan(1);
    const route = cappedVisionAutomaticRoute(uri, ceiling);
    expect(route.failover).toBe("price-sorted");
    // Priced at the host OpenRouter's price sort serves first (Pareto Inference; Wafer us is listed but not routed).
    const first = automaticCallMarginDecision("page-transcription", route, { env: {} });
    expect(first).toMatchObject({ allowed: true, priceSource: "listing-first-choice", price: { inputUsdPerMTok: 0.0585, outputUsdPerMTok: 0.235 } });
    // A route without failover is still priced at its dearest reachable host.
    const whole = automaticCallMarginDecision("page-transcription", visionAutomaticRoute(uri), { env: {} });
    expect(whole).toMatchObject({ allowed: false, price: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.5 } });
    // Without a fresh listing it is priced at its cap (the list price), with no per-image fee: never under-priced.
    setEndpointPricesForTests(null);
    const capped = automaticCallMarginDecision("page-transcription", route, { env: {} });
    expect(capped).toMatchObject({ priceSource: "cap", price: glm.wide });
  });

  it("keeps an unlisted host only with a served probe at or under the wide band, and never routes an excluded one", () => {
    const probes = (listing as unknown as { probes: Record<string, { tag: string; served: string | null; inputUsdPerMTok?: number; outputUsdPerMTok?: number }[]> }).probes;
    for (const set of VISION_HOST_SETS) {
      const endpoints = listing.endpoints[set.model] ?? [];
      for (const host of routedVisionHosts(set)) {
        if (endpoints.some((endpoint) => hostMatchesEndpoint(host, endpoint.tag))) continue;
        const probe = probes[set.model]?.find((entry) => entry.tag === host);
        expect(probe?.served, `${set.model} ${host} is neither listed nor probed`).toBeTruthy();
        expect(probe!.inputUsdPerMTok! * 1.25, host).toBeLessThanOrEqual(set.wide.inputUsdPerMTok + 1e-9);
        expect(probe!.outputUsdPerMTok!, host).toBeLessThanOrEqual(set.wide.outputUsdPerMTok + 1e-9);
      }
      // A service-tier host (`fireworks/flex`) is its own endpoint, so it may be routed while its provider's standard
      // endpoint is excluded.
      for (const excluded of Object.keys(set.excluded ?? {})) {
        expect(routedVisionHosts(set).some((host) => host === excluded
          || (!/\/(flex|spot|priority|fast)$/.test(host) && (hostMatchesEndpoint(excluded, host) || hostMatchesEndpoint(host, excluded)))), excluded).toBe(false);
      }
    }
  });

  it("sends a fallback step under the widest ceiling the gate admits, then the best band", () => {
    const glm = resolveCapabilityPools({ env: {} }).vision.find((member) => member.engine === "glm-5.3-flash") as LlmPoolMember;
    const [wide, best] = poolMemberCeilings(glm);
    expect(wide).toMatchObject(GLM_53_FLASH_HOST_SET.wide);
    expect(best).toMatchObject(GLM_53_FLASH_HOST_SET.best);
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 0.0012 });
    const decide = (ceiling: typeof wide) => automaticCallMarginDecision("page-transcription", poolMemberAutomaticRoute(glm, ceiling!), { role: "fallback", env: {} });
    expect(decide(wide).allowed).toBe(false);
    expect(decide(best).allowed).toBe(true);
    // An escalation member keeps its one route.
    const ocr = resolveCapabilityPools({ env: {} }).ocr[0] as LlmPoolMember;
    expect(poolMemberCeilings(ocr)).toHaveLength(1);
  });
});
