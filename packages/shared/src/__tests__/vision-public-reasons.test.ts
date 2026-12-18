import { describe, expect, it } from "vitest";
import { publicDiagnostics } from "../public-errors.js";
import {
  VISION_PAGE_PUBLIC_REASONS,
  VISION_RECONCILIATION_PUBLIC_REASONS,
  visionPagePublicReason,
  visionReconciliationPublicReason,
} from "../vision-public-reasons.js";

describe("vision page public reasons", () => {
  it.each([
    ["model-refused", "admission-refused", "admission-refused"],
    ["model-refused", "margin", "margin"],
    ["model-refused", "region", "region"],
    ["model-refused", "routing", "routing"],
    ["failed", "routing", "routing"],
    ["model-refused", undefined, "failed"],
    ["failed", undefined, "failed"],
    ["rejected", undefined, "rejected"],
    ["rejection-breaker", undefined, "rejected"],
    ["cost-cap", undefined, "limit"],
    ["org-share-limit", undefined, "limit"],
    ["route-overrun", undefined, "limit"],
    ["document-page-limit", undefined, "limit"],
    ["unscoped-run", undefined, "limit"],
    ["blank-render", undefined, "not-selected"],
    ["ladder-capped", undefined, "not-selected"],
    ["something-new", undefined, "failed"],
  ] as const)("maps outcome %s with cause %s to %s", (outcome, cause, expected) => {
    expect(visionPagePublicReason(outcome, cause)).toBe(expected);
  });

  it("never echoes an unknown cause", () => {
    expect(visionPagePublicReason("model-refused", "upstream said: sk-secret")).toBe("failed");
  });

  it("only returns members of the closed vocabulary", () => {
    for (const outcome of ["model-refused", "failed", "rejected", "cost-cap", "blank-render", "x"]) {
      expect(VISION_PAGE_PUBLIC_REASONS).toContain(visionPagePublicReason(outcome));
    }
  });
});

describe("vision reconciliation public reasons", () => {
  it.each([
    ["accepted", "vision:scan,table", "accepted"],
    ["accepted", "missing-page-triage-evidence", "accepted"],
    ["accepted", "first-pass-scan-ocr-fallback", "ocr-fallback"],
    ["rejected", "confidence-below-threshold", "low-confidence"],
    ["rejected", "empty-specialist-output", "empty-output"],
    ["rejected", "no-usable-vision-text", "empty-output"],
    ["rejected", "unchanged-specialist-output", "unchanged"],
    ["rejected", "disagrees-with-scan-ocr", "disagrees-with-ocr"],
    ["rejected", "page-out-of-range", "invalid-page"],
    ["rejected", "invalid-page-number", "invalid-page"],
    ["rejected", "provider said something private", "rejected"],
  ] as const)("maps %s/%s to %s", (outcome, reason, expected) => {
    expect(visionReconciliationPublicReason(outcome, reason)).toBe(expected);
    expect(VISION_RECONCILIATION_PUBLIC_REASONS).toContain(expected);
  });
});

describe("publicDiagnostics with vision reason codes", () => {
  it("shows the stable code in place of the withheld reason and keeps reasonCode", () => {
    const stats = {
      failedPages: [
        { pageNumber: 1, reason: "model-refused", reasonCode: "margin", fallbackText: true },
        { pageNumber: 2, reason: "failed", fallbackText: false },
      ],
      reconciliationDecisions: [
        { pageNumber: 3, outcome: "accepted", reason: "vision:scan,table", reasonCode: "accepted" },
        { pageNumber: 4, outcome: "rejected", reason: "confidence-below-threshold", reasonCode: "low-confidence" },
      ],
    };
    expect(publicDiagnostics(stats)).toEqual({
      failedPages: [
        { pageNumber: 1, reason: "margin", reasonCode: "margin", fallbackText: true },
        // Older rows carry no code: still withheld.
        { pageNumber: 2, reason: "Diagnostic details withheld.", fallbackText: false },
      ],
      reconciliationDecisions: [
        { pageNumber: 3, outcome: "accepted", reason: "accepted", reasonCode: "accepted" },
        { pageNumber: 4, outcome: "rejected", reason: "low-confidence", reasonCode: "low-confidence" },
      ],
    });
  });

  it("withholds a reasonCode outside the closed vocabulary", () => {
    expect(publicDiagnostics({ failedPages: [{ reason: "x", reasonCode: "postgres://user:secret@db" }] })).toEqual({
      failedPages: [{ reason: "Diagnostic details withheld.", reasonCode: "Diagnostic details withheld." }],
    });
  });

  it("does not let an allowlisted word through other reason fields", () => {
    expect(publicDiagnostics({ fallbackReason: "routing", reason: "margin" })).toEqual({
      fallbackReason: "Diagnostic details withheld.", reason: "Diagnostic details withheld.",
    });
  });
});
