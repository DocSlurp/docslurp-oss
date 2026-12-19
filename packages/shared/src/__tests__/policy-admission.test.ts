import { describe, expect, it } from "vitest";

import { isRunPolicyAdmissionRefusal, PII_ACTION_RANK, pipelinePolicyCovers, projectPolicyReadable, raisePipelinePolicy } from "../policy-admission.js";
import { publicApiErrorMessage } from "../api-error.js";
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

  it("treats unknown actions as weakest on the run and above every known action on the project", () => {
    for (const action of ["BLOCK_DOCUMENT", "block-document", "quarantine", ""]) {
      expect(pipelinePolicyCovers(policy(action), policy("flag_for_review"))).toBe(false);
      expect(pipelinePolicyCovers(policy("block_document"), policy(action))).toBe(false);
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
    expect(pipelinePolicyCovers({ privacyMode: "strict-privacy" }, { privacyMode: "airgapped" })).toBe(false);
  });

  it("admits nothing against a project pipeline or PII policy that is not an object", () => {
    const strictest = { privacyMode: "strict-privacy", ...policy("block_document") };
    for (const required of ["garbage", [], 1, true, { piiPolicy: "corrupted" }, { piiPolicy: [true] }, { piiPolicy: 1 }]) {
      expect(pipelinePolicyCovers(strictest, required)).toBe(false);
    }
    // Missing or null reads as no requirement.
    expect(pipelinePolicyCovers({}, { piiPolicy: null })).toBe(true);
    expect(pipelinePolicyCovers({}, undefined)).toBe(true);
  });

  it("admits anything when the project policy is off", () => {
    expect(pipelinePolicyCovers({}, {})).toBe(true);
    expect(pipelinePolicyCovers(policy("flag_for_review"), { piiPolicy: { enabled: false, action: "block_document" } })).toBe(true);
    expect(pipelinePolicyCovers(null, null)).toBe(true);
  });
});

describe("raisePipelinePolicy", () => {
  const snapshot = { privacyMode: "standard" as const, piiPolicy: { enabled: true, action: "flag_for_review" as const, patterns: ["ssn" as const], allowlistPatterns: ["a", "b"] } };

  it("raises a replay to the project's policy, keeping what was already stricter", () => {
    const project = { privacyMode: "local-only", piiPolicy: { enabled: true, action: "block_document", patterns: ["credit-card"], allowlistPatterns: ["a"] } };
    const raised = raisePipelinePolicy(snapshot, project);
    expect(raised).toEqual({ privacyMode: "local-only", piiPolicy: { enabled: true, action: "block_document", patterns: ["ssn", "credit-card"], allowlistPatterns: ["a"] } });
    expect(pipelinePolicyCovers(raised, project)).toBe(true);
    // Never weaker than the snapshot.
    const strict = { privacyMode: "strict-privacy" as const, piiPolicy: { ...snapshot.piiPolicy, action: "block_document" as const } };
    expect(raisePipelinePolicy(strict, { piiPolicy: { enabled: true, action: "redact_artifacts", patterns: ["ssn"], allowlistPatterns: ["a", "b"] } })).toBe(strict);
  });

  it("turns a disabled snapshot policy on; an unknown project action cannot be met", () => {
    const project = { piiPolicy: { enabled: true, action: "quarantine" } };
    const raised = raisePipelinePolicy({ ...snapshot, piiPolicy: { ...snapshot.piiPolicy, enabled: false } }, project);
    expect(raised.piiPolicy).toMatchObject({ enabled: true, action: "flag_for_review", allowlistPatterns: [] });
    expect(pipelinePolicyCovers(raised, project)).toBe(false);
    expect(raised.piiPolicy.patterns).toEqual(expect.arrayContaining(["ssn", "credit-card", "private-key"]));
  });

  it("returns a snapshot that already covers the project unchanged", () => {
    expect(raisePipelinePolicy(snapshot, {})).toBe(snapshot);
    expect(raisePipelinePolicy(snapshot, { piiPolicy: { enabled: false, action: "block_document" } })).toBe(snapshot);
    expect(raisePipelinePolicy(snapshot, { piiPolicy: { enabled: true, patterns: ["ssn"], allowlistPatterns: ["a", "b"] } })).toBe(snapshot);
  });
});

describe("an unreadable stored detector list", () => {
  it("reads as every detector, keeping a stored block_document", async () => {
    const { readStoredPipelineSettings } = await import("../pipeline.js");
    const log = console.error;
    console.error = () => {};
    try {
      for (const [action, expected] of [["block_document", "block_document"], ["flag_for_review", "block_indexing"]] as const) {
        const read = readStoredPipelineSettings({ piiPolicy: { enabled: true, action, patterns: ["ssn", 5] } }, "test");
        expect(read.features.piiPolicy).toMatchObject({ enabled: true, action: expected });
      }
      // A policy object that does not validate keeps a stored block_document too.
      const invalid = readStoredPipelineSettings({ piiPolicy: { enabled: "yes", action: "block_document" } }, "test");
      expect(invalid.features.piiPolicy).toMatchObject({ enabled: true, action: "block_document" });
    } finally { console.error = log; }
  });
});

describe("projectPolicyReadable", () => {
  it("is true for every readable stored policy, false for one no run can cover", () => {
    for (const readable of [undefined, null, {}, { privacyMode: "strict-privacy" }, { piiPolicy: { enabled: true, action: "block_document" } }, { piiPolicy: { enabled: false, action: "nonsense" } }]) {
      expect(projectPolicyReadable(readable)).toBe(true);
    }
    for (const unreadable of ["garbage", [], { privacyMode: "Local-Only" }, { piiPolicy: { enabled: "yes", action: "block" } }, { piiPolicy: { enabled: true, patterns: null } }, { piiPolicy: { enabled: true, patterns: [1] } }, { piiPolicy: "corrupted" }]) {
      expect(projectPolicyReadable(unreadable)).toBe(false);
    }
  });

  it("a detector this build does not know makes the policy unreadable here, though the database fence admits it", () => {
    // A newer build's detector: this build can neither scan for it nor rank it, so it starts no run (an older API) and
    // runs none (an older worker), instead of dropping it and indexing text nobody scanned for it.
    const project = { piiPolicy: { enabled: true, action: "block_document", patterns: ["ssn", "mvidia-badge-id"] } };
    expect(projectPolicyReadable(project)).toBe(false);
    expect(projectPolicyReadable({ piiPolicy: { enabled: true, action: "quarantine_forever" } })).toBe(false);
    expect(projectPolicyReadable({ privacyMode: "air-gapped" })).toBe(false);
    // A disabled policy's list is not used.
    expect(projectPolicyReadable({ piiPolicy: { enabled: false, patterns: ["mvidia-badge-id"] } })).toBe(true);
  });

  it("recognises the run admission fence's refusal only", () => {
    expect(isRunPolicyAdmissionRefusal({ code: "23514", message: "Run policy no longer satisfies the project policy; reload before retrying" })).toBe(true);
    expect(isRunPolicyAdmissionRefusal({ code: "23514", message: "Invalid monthly capacity" })).toBe(false);
    expect(isRunPolicyAdmissionRefusal(null)).toBe(false);
  });

  it("the capability check's 503 has its own copy", () => {
    expect(publicApiErrorMessage("pii_action_unavailable", { policy: "check_unavailable" })).toMatch(/could not be checked/);
    expect(publicApiErrorMessage("pii_action_unavailable")).not.toMatch(/could not be checked/);
    expect(publicApiErrorMessage("project_policy_unreadable")).toMatch(/left unchanged and no job was started/);
  });

  it("a full re-run waiting for workers keeps its own copy through the public envelope", () => {
    expect(publicApiErrorMessage("conflict", { category: "full_rerun_workers_updating" })).toMatch(/every worker has updated/);
    expect(publicApiErrorMessage("unavailable", { category: "full_rerun_check_unavailable" })).toMatch(/could not be checked/);
    expect(publicApiErrorMessage("conflict", { category: "full_rerun_workers_updating" })).not.toMatch(/privacy|PII/);
  });

  it("an earlier result that can't be reused has its own copy, which blames neither privacy nor PII", () => {
    const copy = publicApiErrorMessage("conflict", { category: "backfill_not_possible" });
    expect(copy).toMatch(/can no longer be reused/);
    expect(copy).not.toMatch(/privacy|PII/);
    expect(publicApiErrorMessage("conflict")).not.toMatch(/can no longer be reused/);
  });
});
