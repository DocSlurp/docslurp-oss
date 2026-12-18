import { describe, expect, it } from "vitest";

import { PII_ACTION_RANK, pipelinePolicyCovers } from "../policy-admission.js";
import { piiPolicyActionSchema } from "../pii.js";

const policy = (action: string, extra: Record<string, unknown> = {}) => ({ piiPolicy: { enabled: true, action, ...extra } });

describe("pipelinePolicyCovers", () => {
  it("ranks every PII action the schema accepts", () => {
    expect(Object.keys(PII_ACTION_RANK).sort()).toEqual([...piiPolicyActionSchema.options].sort());
  });

  it("refuses a block_document project any weaker action, and admits block_document", () => {
    const required = policy("block_document");
    for (const action of ["flag_for_review", "redact_artifacts", "block_indexing"]) {
      expect(pipelinePolicyCovers(policy(action), required)).toBe(false);
    }
    expect(pipelinePolicyCovers(policy("block_document"), required)).toBe(true);
    expect(pipelinePolicyCovers({ piiPolicy: { enabled: false, action: "block_document" } }, required)).toBe(false);
    expect(pipelinePolicyCovers({}, required)).toBe(false);
  });

  it("treats unknown actions as weakest on the run and strictest on the project", () => {
    for (const action of ["BLOCK_DOCUMENT", "block-document", "quarantine", ""]) {
      expect(pipelinePolicyCovers(policy(action), policy("flag_for_review"))).toBe(false);
      expect(pipelinePolicyCovers(policy("block_indexing"), policy(action))).toBe(false);
      expect(pipelinePolicyCovers(policy("block_document"), policy(action))).toBe(true);
    }
    // A missing action is the schema default.
    expect(pipelinePolicyCovers({ piiPolicy: { enabled: true } }, policy("flag_for_review"))).toBe(true);
    expect(pipelinePolicyCovers({ piiPolicy: { enabled: true } }, policy("redact_artifacts"))).toBe(false);
  });

  it("refuses widened allowlists, dropped patterns and weaker privacy", () => {
    const required = { privacyMode: "local-only", ...policy("block_indexing", { patterns: ["ssn"], allowlistPatterns: ["ok"] }) };
    expect(pipelinePolicyCovers(required, required)).toBe(true);
    expect(pipelinePolicyCovers({ ...required, privacyMode: "standard" }, required)).toBe(false);
    expect(pipelinePolicyCovers({ ...required, privacyMode: "Local-Only" }, required)).toBe(false);
    expect(pipelinePolicyCovers({ ...required, ...policy("block_indexing", { patterns: [], allowlistPatterns: ["ok"] }) }, required)).toBe(false);
    expect(pipelinePolicyCovers({ ...required, ...policy("block_indexing", { patterns: ["ssn"], allowlistPatterns: ["ok", "more"] }) }, required)).toBe(false);
    expect(pipelinePolicyCovers({ ...required, ...policy("block_indexing", { patterns: ["ssn"], allowlistPatterns: null }) }, required)).toBe(false);
    expect(pipelinePolicyCovers({ privacyMode: "standard" }, { privacyMode: "unknown-mode" })).toBe(false);
  });

  it("admits anything when the project policy is off", () => {
    expect(pipelinePolicyCovers({}, {})).toBe(true);
    expect(pipelinePolicyCovers(policy("flag_for_review"), { piiPolicy: { enabled: false, action: "block_document" } })).toBe(true);
    expect(pipelinePolicyCovers(null, null)).toBe(true);
  });
});
