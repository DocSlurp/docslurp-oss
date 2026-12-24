import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { automaticCallMarginDecision, visionAutomaticRoute } from "../automatic-call-margin.js";
import { poolHostRegion, poolMemberAutomaticRoute, poolMemberCeilings, resolveCapabilityPools, type LlmPoolMember } from "../capability-pools.js";
import { visionModelTokenPricing, visionInputUsdPerMillion } from "../embedding.js";
import { ENDPOINT_PRICES_REFRESH_MS, lastEndpointPriceListing, parseEndpointListing, refreshEndpointPrices, setEndpointPricesForTests } from "../endpoint-prices.js";
import { cappedVisionAutomaticRoute } from "../ocr-escalation-routes.js";
import { DISTINCT_TEST_PRICING, installTestPricing } from "../pricing-testing.js";
import { resetPricingProviderForTests } from "../pricing-provider.js";
import { baseProviderSlug, isProviderAllowedByRegion, PROVIDER_REGIONS } from "../provider-regions.js";
import { hostMatchesEndpoint } from "../provider-pools.js";
import { GLM_53_FLASH_HOST_SET, GPT_6_LUNA_HOST_SET, liveVisionHostAllowed, liveVisionHostMeasured, liveVisionHostRoute, routedVisionHosts, VISION_HOST_SETS, VISION_PAGE_SHAPE, visionBandCeiling, visionHostSet, visionLiveHostsEnabled, visionPrimaryCeiling } from "../vision-host-sets.js";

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
        && !Object.keys(set.excluded ?? {}).some((excluded) => hostMatchesEndpoint(excluded, endpoint.tag))
        && !Object.keys(set.denied ?? {}).some((denied) => hostMatchesEndpoint(denied, endpoint.tag)));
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
    // An operator floor: the default fallback margin (0) admits any priced step.
    const FLOOR = { DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN: "0.8" };
    const glm = resolveCapabilityPools({ env: {} }).vision.find((member) => member.engine === "glm-5.3-flash") as LlmPoolMember;
    const [wide, best] = poolMemberCeilings(glm);
    expect(wide).toMatchObject(GLM_53_FLASH_HOST_SET.wide);
    expect(best).toMatchObject(GLM_53_FLASH_HOST_SET.best);
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 0.0012 });
    const decide = (ceiling: typeof wide) => automaticCallMarginDecision("page-transcription", poolMemberAutomaticRoute(glm, ceiling!), { role: "fallback", env: FLOOR });
    expect(decide(wide).allowed).toBe(false);
    expect(decide(best).allowed).toBe(true);
    // An escalation member keeps its one route.
    const ocr = resolveCapabilityPools({ env: {} }).ocr[0] as LlmPoolMember;
    expect(poolMemberCeilings(ocr)).toHaveLength(1);
  });
});

describe("live vision host routing (owner 2026-12-09: many hosts, ranked by live prices)", () => {
  const GLM = GLM_53_FLASH_HOST_SET.model;
  const NOW = Date.parse("2026-12-09T18:45:00Z");
  /** The 2026-12-09 GLM listing exactly as OpenRouter served it, parsed by the production parser. */
  const snapshot = () => {
    const parsed = parseEndpointListing({ data: { endpoints: listing.endpoints[GLM] } });
    expect(parsed.complete).toBe(true);
    return { model: GLM, fetchedAt: NOW, endpoints: parsed.endpoints };
  };
  const at = (listed: ReturnType<typeof snapshot>) => liveVisionHostRoute(GLM, { now: NOW, listing: listed })!;
  const endpoint = (tag: string, input: number, output: number) => ({ endpoint: tag, inputUsdPerMTok: input, outputUsdPerMTok: output, listedPromptUsdPerMTok: input, listedCompletionUsdPerMTok: output });

  it("routes every allowed endpoint of the live listing, service tiers included, minus China, unknown and denied hosts", () => {
    const route = at(snapshot());
    expect(route.source).toBe("listing");
    expect(route.only).toEqual(route.order);
    // Fireworks' flex tier is reachable only when named; the owner-approved hosts with no single region are routed.
    for (const host of ["fireworks/flex", "fireworks", "pareto-inference/nvfp4", "near-ai/fp8", "river", "kt", "modal/fp4", "together", "doubleword/fp4"]) {
      expect(route.only, host).toContain(host);
    }
    for (const tag of route.only) {
      expect(isProviderAllowedByRegion(tag, false), tag).toBe(true);
      expect(Object.keys(GLM_53_FLASH_HOST_SET.denied!).some((denied) => hostMatchesEndpoint(denied, tag)), tag).toBe(false);
    }
    // China-based (z-ai, siliconflow, baidu) never; every denied host has a reason and a date.
    for (const tag of ["z-ai/fp8", "siliconflow/fp8", "baidu/fp8", "wafer/us", "wafer/nvfp4", "inference-net/us", "venice", "darkbloom/fp4", "relace/fp4"]) {
      expect(route.only, tag).not.toContain(tag);
    }
    for (const [host, denial] of Object.entries(GLM_53_FLASH_HOST_SET.denied!)) {
      expect(denial.reason.length, host).toBeGreaterThan(10);
      expect(denial.date, host).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    // A provider missing from the region table is fallback-only: routed after every measured host, never first, even
    // when it is the cheapest listed endpoint.
    const cheapest = { ...snapshot().endpoints[0]!, endpoint: "brand-new-host", inputUsdPerMTok: 0.001, outputUsdPerMTok: 0.001, listedPromptUsdPerMTok: 0.001, listedCompletionUsdPerMTok: 0.001 };
    const unknown = at({ ...snapshot(), endpoints: [...snapshot().endpoints, cheapest] });
    expect(unknown.only).toContain("brand-new-host");
    expect(unknown.unmeasured).toContain("brand-new-host");
    expect(unknown.measured).not.toContain("brand-new-host");
    expect(unknown.order.indexOf("brand-new-host")).toBeGreaterThanOrEqual(unknown.measured.length);
    expect(liveVisionHostMeasured(GLM_53_FLASH_HOST_SET, "brand-new-host")).toBe(false);
    // China-headquartered or China-serving providers stay out however cheap they are listed.
    const china = at({ ...snapshot(), endpoints: [...snapshot().endpoints, { ...cheapest, endpoint: "z-ai/fp4" }, { ...cheapest, endpoint: "siliconflow" }] });
    expect(china.only).not.toContain("z-ai/fp4");
    expect(china.only).not.toContain("siliconflow");
  });

  it("decides each GLM listing provider on a sourced region row: HQ, serving region, source and check date", () => {
    const providers = new Set(snapshot().endpoints.map((entry) => baseProviderSlug(entry.endpoint)));
    for (const provider of providers) {
      const row = PROVIDER_REGIONS[provider];
      expect(row, provider).toBeDefined();
      expect(row!.source, provider).toMatch(/^https:\/\//);
      expect(row!.checked, provider).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(row!.serving?.length ?? 0, provider).toBeGreaterThan(3);
    }
    expect(PROVIDER_REGIONS.cohere!.headquarters).toBe("CA");
    expect(PROVIDER_REGIONS.kt!.headquarters).toBe("KR");
    expect(PROVIDER_REGIONS.doubleword!.headquarters).toBe("GB");
  });

  it("strips no allowed host through max_price: every allowed endpoint within the wide band is routed, only dearer ones are left out", () => {
    const listed = snapshot();
    const route = at(listed);
    for (const entry of listed.endpoints) {
      if (!liveVisionHostAllowed(GLM_53_FLASH_HOST_SET, entry.endpoint)) continue;
      const within = entry.listedPromptUsdPerMTok! <= GLM_53_FLASH_HOST_SET.wide.inputUsdPerMTok + 1e-12
        && entry.listedCompletionUsdPerMTok! <= GLM_53_FLASH_HOST_SET.wide.outputUsdPerMTok + 1e-12;
      expect(route.only.includes(entry.endpoint), entry.endpoint).toBe(within);
    }
    // 2026-12-09: 6 configured hosts before; 13 after, every one measured (the sweep covered every allowed endpoint).
    expect(routedVisionHosts(GLM_53_FLASH_HOST_SET)).toHaveLength(6);
    expect(route.only).toHaveLength(13);
    expect(route.unmeasured).toEqual([]);
  });

  it("orders hosts by price at the page shape (input-heavy), not by input or output price alone", () => {
    // Page shape 2,500 in / 1,000 out: A 525, B 575, C 600 (USD per million reads). C has the cheapest input, B the
    // cheapest output; A is cheapest per page.
    const route = at({ model: GLM, fetchedAt: NOW, endpoints: [
      { ...endpoint("deepinfra/fp4", 0.04, 0.5), priced: true, overrides: [] },
      { ...endpoint("coreweave/nvfp4", 0.15, 0.2), priced: true, overrides: [] },
      { ...endpoint("pareto-inference/nvfp4", 0.05, 0.4), priced: true, overrides: [] },
    ] });
    expect(VISION_PAGE_SHAPE).toEqual({ input: 2_500, output: 1_000 });
    expect(route.order).toEqual(["pareto-inference/nvfp4", "coreweave/nvfp4", "deepinfra/fp4"]);
  });

  it("never makes an unmeasured host first choice: it is tried only after every measured host, and the gate prices the measured one", () => {
    // A new endpoint at a tenth of the price (darkbloom read -17 on 2026-12-09 while undercutting Pareto Inference).
    setEndpointPricesForTests({ [GLM]: { endpoints: [
      endpoint("groq", 0.005, 0.02), endpoint("pareto-inference/nvfp4", 0.0585, 0.235), endpoint("coreweave/nvfp4", 0.12, 0.38),
    ] } });
    const route = liveVisionHostRoute(GLM)!;
    expect(route.measured).toEqual(["pareto-inference/nvfp4", "coreweave/nvfp4"]);
    expect(route.unmeasured).toEqual(["groq"]);
    expect(route.order).toEqual(["pareto-inference/nvfp4", "coreweave/nvfp4", "groq"]);
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 0.002 });
    const capped = cappedVisionAutomaticRoute(`llm://openrouter/${GLM}`, visionPrimaryCeiling(GLM));
    expect(capped).toMatchObject({ hosts: route.only, order: route.order, failover: "price-sorted" });
    const decision = automaticCallMarginDecision("page-transcription", capped, { env: {} });
    expect(decision).toMatchObject({ priceSource: "listing-first-choice", price: { inputUsdPerMTok: 0.0585, outputUsdPerMTok: 0.235 } });
  });

  it("counts only exact measured endpoints as measured: a provider's new variant waits behind them, a denied host's variant never routes", () => {
    // 2026-12-09 evening: Fireworks listed spot endpoints (spot/flex at $0.0375/$0.125, below every measured host).
    // fireworks/spot passed its sweep and is measured; spot/flex failed it (denied); an unmeasured variant waits.
    const route = at({ model: GLM, fetchedAt: NOW, endpoints: [
      { ...endpoint("fireworks/spot/flex", 0.0375, 0.125), priced: true, overrides: [] },
      { ...endpoint("fireworks/spot", 0.075, 0.25), priced: true, overrides: [] },
      { ...endpoint("fireworks/us/spot", 0.1125, 0.375), priced: true, overrides: [] },
      { ...endpoint("fireworks/new-tier", 0.01, 0.02), priced: true, overrides: [] },
      { ...endpoint("fireworks/flex", 0.075, 0.25), priced: true, overrides: [] },
      { ...endpoint("pareto-inference/nvfp4", 0.0585, 0.235), priced: true, overrides: [] },
    ] });
    expect(route.order).toEqual(["pareto-inference/nvfp4", "fireworks/flex", "fireworks/spot", "fireworks/new-tier"]);
    expect(route.unmeasured).toEqual(["fireworks/new-tier"]);
  });

  it("keeps routing on the last good listing when a refresh fails or the listing ages, and never falls back to a single host", async () => {
    // No listing read yet: every configured measured host, in configured order.
    const configured = liveVisionHostRoute(GLM)!;
    expect(configured.source).toBe("configured");
    expect(configured.only.length).toBeGreaterThan(1);
    // Exact measured endpoints, so a provider's unmeasured variant is not reached through its slug.
    expect(configured.only).toEqual(expect.arrayContaining(["pareto-inference/nvfp4", "fireworks/flex", "coreweave/nvfp4", "friendli/zdr", "inceptron/fp8", "deepinfra/fp4", "near-ai/fp8", "kt"]));
    // A good read, then a failed one: the last good listing keeps routing.
    const good = { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ data: { endpoints: listing.endpoints[GLM] } }) } as unknown as Response;
    let calls = 0;
    const flaky = (async () => { calls += 1; if (calls > 1) throw new Error("listing down"); return good; }) as unknown as typeof fetch;
    expect(await refreshEndpointPrices(GLM, { fetch: flaky, now: () => NOW, force: true })).toBe(true);
    expect(await refreshEndpointPrices(GLM, { fetch: flaky, now: () => NOW + 10 * 60_000, force: true })).toBe(false);
    const later = NOW + 6 * 3_600_000;
    expect(lastEndpointPriceListing(GLM, later)?.fetchedAt).toBe(NOW);
    const stale = liveVisionHostRoute(GLM, { now: later })!;
    expect(stale.source).toBe("listing");
    expect(stale.only.length).toBeGreaterThan(1);
    // A listing with no measured host left (a garbled read) does not narrow the route either.
    const garbled = liveVisionHostRoute(GLM, { now: NOW, listing: { model: GLM, fetchedAt: NOW, endpoints: [{ ...endpoint("groq", 0.01, 0.02), priced: true, overrides: [] }] } })!;
    expect(garbled.source).toBe("configured");
    expect(garbled.only.length).toBeGreaterThan(1);
  });

  it("can be switched off by the operator, restoring the configured hosts", async () => {
    expect(visionLiveHostsEnabled(GLM, {})).toBe(true);
    expect(visionLiveHostsEnabled(GLM, { DOCSLURP_VISION_LIVE_HOSTS: "off" })).toBe(false);
    expect(visionLiveHostsEnabled(GPT_6_LUNA_HOST_SET.model, {})).toBe(false);
    const previous = process.env.DOCSLURP_VISION_LIVE_HOSTS;
    process.env.DOCSLURP_VISION_LIVE_HOSTS = "off";
    try {
      const route = cappedVisionAutomaticRoute(`llm://openrouter/${GLM}`, visionPrimaryCeiling(GLM));
      expect(route.hosts).toEqual(routedVisionHosts(GLM_53_FLASH_HOST_SET));
      expect(route.order).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.DOCSLURP_VISION_LIVE_HOSTS; else process.env.DOCSLURP_VISION_LIVE_HOSTS = previous;
    }
  });

  it("refreshes listings on a short cadence", () => {
    expect(ENDPOINT_PRICES_REFRESH_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  it("keeps GPT-6 Luna on its configured hosts: its measured hosts are unlisted regional endpoints", () => {
    expect(GPT_6_LUNA_HOST_SET.live).toBeFalsy();
    expect(liveVisionHostRoute(GPT_6_LUNA_HOST_SET.model)).toMatchObject({ source: "configured", only: routedVisionHosts(GPT_6_LUNA_HOST_SET) });
  });
});
