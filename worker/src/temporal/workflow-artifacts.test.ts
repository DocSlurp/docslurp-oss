import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { boundWorkflowArtifacts, isDocumentArtifactKey, WORKFLOW_ARTIFACTS_MAX_BYTES } from "./workflow-artifacts.js";

/** The artifacts of a run after `stages` per-document stages: the shape that terminated a 1,000-file workflow. */
function runArtifacts(documents: number, stages: number): Record<string, string> {
  const artifacts: Record<string, string> = { "run:vision-routing-version": "v3", "run:page-billing-rules": "2026-11-30" };
  for (let d = 0; d < documents; d++) {
    const id = randomUUID();
    for (let s = 0; s < stages; s++) artifacts[`${id}:stage-${s}`] = `s3://bucket/org/${id}/stage-${s}/${id}.json`;
  }
  return artifacts;
}

describe("boundWorkflowArtifacts", () => {
  it("passes a small run's map through unchanged (same object, no copy)", () => {
    const artifacts = runArtifacts(10, 4);
    expect(boundWorkflowArtifacts(artifacts)).toBe(artifacts);
  });

  it("keeps a 1,000-document, 8-stage run under Temporal's 2 MB payload limit with its run-scoped keys", () => {
    const artifacts = runArtifacts(1_000, 8);
    expect(JSON.stringify(artifacts).length).toBeGreaterThan(1_000_000);
    const bounded = boundWorkflowArtifacts(artifacts);
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(WORKFLOW_ARTIFACTS_MAX_BYTES);
    expect(bounded).toEqual({ "run:vision-routing-version": "v3", "run:page-billing-rules": "2026-11-30" });
  });

  it("stays bounded at the many-files scale target (10,000 files)", () => {
    const bounded = boundWorkflowArtifacts(runArtifacts(10_000, 2));
    expect(Object.keys(bounded)).toHaveLength(2);
  });

  it("classifies only `<uuid>:<name>` keys as per-document", () => {
    expect(isDocumentArtifactKey(`${randomUUID()}:format-detect`)).toBe(true);
    expect(isDocumentArtifactKey("run:vision-routing-version")).toBe(false);
    expect(isDocumentArtifactKey("summary-tree")).toBe(false);
    expect(isDocumentArtifactKey("not-a-uuid:x")).toBe(false);
  });

  it("treats a missing map as empty", () => {
    expect(boundWorkflowArtifacts(undefined)).toEqual({});
  });
});
