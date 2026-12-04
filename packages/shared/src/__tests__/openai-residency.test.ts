import { afterEach, describe, expect, it } from "vitest";

import { builtinLlmPoolMembers, capabilityPoolRegionProblems, resolveCapabilityPools } from "../capability-pools.js";
import { visionModelCatalog, visionModelRefusal, visionModelUriProblem } from "../embedding.js";
import { isAttestedOpenAiBaseUrl, openAiResidency, setActiveOpenAiResidency } from "../openai-residency.js";
import { OCR_ESCALATION_ROUTES } from "../ocr-escalation-routes.js";

afterEach(() => setActiveOpenAiResidency(null));

describe("OpenAI data residency attestation", () => {
  it("is absent when unset, and binds a region to exactly its regional endpoint", () => {
    expect(openAiResidency({})).toBeNull();
    expect(openAiResidency({ OPENAI_DATA_RESIDENCY: " ", OPENAI_BASE_URL: "https://api.openai.com/v1" })).toBeNull();
    expect(openAiResidency({ OPENAI_DATA_RESIDENCY: "US", OPENAI_BASE_URL: "https://us.api.openai.com/v1/" })).toMatchObject({ region: "US", baseUrl: "https://us.api.openai.com/v1" });
    expect(openAiResidency({ OPENAI_DATA_RESIDENCY: "eu", OPENAI_BASE_URL: "https://eu.api.openai.com/v1" })).toMatchObject({ region: "EU", baseUrl: "https://eu.api.openai.com/v1" });
  });

  it.each([
    ["us", "https://api.openai.com/v1"],
    ["us", "https://eu.api.openai.com/v1"],
    ["eu", "https://us.api.openai.com/v1"],
    ["us", "http://us.api.openai.com/v1"],
    ["us", "https://us.api.openai.com/v1#x"],
    ["us", "https://user:pw@us.api.openai.com/v1"],
    ["us", "https://us.api.openai.com.evil.example/v1"],
    ["us", "not a url"],
    ["ap", "https://us.api.openai.com/v1"],
    ["us", "https://US.API.OPENAI.COM/v1"],
    ["us", "https://us.api.openai.com:443/v1"],
    ["us", "https://us.api.openai.com/x/../v1"],
    ["us", "https://us.api.openai.com/v1?x=1"],
  ])("throws for OPENAI_DATA_RESIDENCY=%s with OPENAI_BASE_URL=%s", (region, baseUrl) => {
    expect(() => openAiResidency({ OPENAI_DATA_RESIDENCY: region, OPENAI_BASE_URL: baseUrl })).toThrow(/OPENAI_DATA_RESIDENCY/);
  });

  it("matches only the attested endpoint", () => {
    const residency = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" });
    expect(isAttestedOpenAiBaseUrl("https://us.api.openai.com/v1/", residency)).toBe(true);
    expect(isAttestedOpenAiBaseUrl("https://api.openai.com/v1", residency)).toBe(false);
    expect(isAttestedOpenAiBaseUrl("https://us.api.openai.com/v1", null)).toBe(false);
  });

  it("admits Luna on OpenAI's API only under the attestation; it is never listed for projects", () => {
    const entry = visionModelCatalog.find((spec) => spec.uri === "llm://openai/gpt-6-luna")!;
    expect("refusedReason" in entry).toBe(true);
    expect(visionModelRefusal(entry.uri)).toMatch(/attested OpenAI data residency/);
    expect(visionModelUriProblem(entry.uri)).toMatch(/not admitted/);
    setActiveOpenAiResidency(openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" }));
    expect(visionModelRefusal(entry.uri)).toBeNull();
    expect(visionModelUriProblem(entry.uri)).toBeNull();
    // Another refused OpenAI model stays refused.
    expect(visionModelRefusal("llm://openai/gpt-4.1-mini")).not.toBeNull();
  });

  it("puts the direct Luna member first and keeps OpenRouter Luna right behind it without automatic failover", () => {
    const residency = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" });
    const plain = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES);
    const attested = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES, residency);
    expect(plain.map((member) => member.id)).toContain("vision.llm.gpt-6-luna.us");
    expect(attested.map((member) => member.id)).toEqual(plain.flatMap((member) => (member.id === "vision.llm.gpt-6-luna.us" ? ["vision.llm.gpt-6-luna+openai.us", member.id] : [member.id])));
    expect(attested.find((member) => member.id === "vision.llm.gpt-6-luna.us")?.automaticFailover).toBe(false);
    expect(attested.find((member) => member.id === "vision.llm.gpt-6-luna+openai.us")?.automaticFailover).toBe(true);
    // Pools build the direct member only for the worker's active (verified) residency.
    expect(resolveCapabilityPools({ env: { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" } }).vision.map((member) => member.id))
      .not.toContain("vision.llm.gpt-6-luna+openai.us");
    setActiveOpenAiResidency(residency);
    const pools = resolveCapabilityPools({ env: { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" } });
    expect(pools.vision.map((member) => member.id)).toContain("vision.llm.gpt-6-luna+openai.us");
    expect(capabilityPoolRegionProblems(pools, residency)).toEqual([]);
    expect(() => resolveCapabilityPools({ env: { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://api.openai.com/v1" } })).toThrow(/OPENAI_DATA_RESIDENCY/);
  });

  it("admits the hostless direct member only under the active residency, in its region", () => {
    const us = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" })!;
    const eu = openAiResidency({ OPENAI_DATA_RESIDENCY: "eu", OPENAI_BASE_URL: "https://eu.api.openai.com/v1" })!;
    setActiveOpenAiResidency(us);
    const pools = resolveCapabilityPools({ env: { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" } });
    setActiveOpenAiResidency(null);
    const problem = /gpt-6-luna\+openai\.us: no hosts and no deployment attestation/;
    // The default reads the worker's active residency: none set here.
    expect(capabilityPoolRegionProblems(pools).join(" ")).toMatch(problem);
    expect(capabilityPoolRegionProblems(pools, eu).join(" ")).toMatch(problem);
    expect(capabilityPoolRegionProblems(pools, us)).toEqual([]);
    setActiveOpenAiResidency(us);
    expect(capabilityPoolRegionProblems(pools)).toEqual([]);
  });

  it("refuses a hostless LLM member whose region is not a deployment attestation, or that is not direct Luna", () => {
    const residency = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" })!;
    const direct = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES, residency).find((member) => member.id === "vision.llm.gpt-6-luna+openai.us")!;
    const forged = { ...direct, regions: [{ ...direct.regions[0]!, evidence: "provider-docs" as const }] };
    const other = { ...direct, id: "vision.llm.gpt-4-1-mini+openai.us", model: "llm://openai/gpt-4.1-mini" };
    for (const member of [forged, other]) {
      const pools = resolveCapabilityPools({ llm: [member], env: {} });
      expect(capabilityPoolRegionProblems(pools, residency).join(" ")).toMatch(/no hosts and no deployment attestation/);
    }
  });
});
