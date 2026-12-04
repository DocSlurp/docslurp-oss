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

  it("swaps the OpenRouter Luna vision member for the direct one, in the same place, with deployment evidence", () => {
    const residency = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" });
    const plain = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES).map((member) => member.id);
    const attested = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES, residency).map((member) => member.id);
    expect(plain).toContain("vision.llm.gpt-6-luna.us");
    expect(attested).toEqual(plain.map((id) => (id === "vision.llm.gpt-6-luna.us" ? "vision.llm.gpt-6-luna+openai.us" : id)));
    const pools = resolveCapabilityPools({ env: { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" } });
    expect(pools.vision.map((member) => member.id)).toContain("vision.llm.gpt-6-luna+openai.us");
    expect(capabilityPoolRegionProblems(pools)).toEqual([]);
    expect(() => resolveCapabilityPools({ env: { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://api.openai.com/v1" } })).toThrow(/OPENAI_DATA_RESIDENCY/);
  });

  it("refuses a hostless LLM member whose region is not a deployment attestation", () => {
    const residency = openAiResidency({ OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1" })!;
    const direct = builtinLlmPoolMembers(OCR_ESCALATION_ROUTES, residency).find((member) => member.id === "vision.llm.gpt-6-luna+openai.us")!;
    const forged = { ...direct, regions: [{ ...direct.regions[0]!, evidence: "provider-docs" as const }] };
    const pools = resolveCapabilityPools({ llm: [forged], env: {} });
    expect(capabilityPoolRegionProblems(pools).join(" ")).toMatch(/no hosts and no deployment attestation/);
  });
});
