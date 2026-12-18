import { AutomaticCallRefusedError, ModelCallRefusedError, publicDiagnostics, TenantModelEndpointRefusedError, type AutomaticCallDecision } from "@docslurp/shared";
import { describe, expect, it } from "vitest";
import { ProviderRetryableError, ProviderRoutingExclusionError } from "../lib/provider-retry.js";
import { UnpricedVisionRouteError } from "../lib/vision-pricing.js";
import { publicVisionFailedPages, publicVisionReconciliationDecisions } from "../stages/vision-extract.js";
import { VisionLadderExhaustedError, visionRefusalCause, VisionRouteRegionError } from "../tools/vision-runtime.js";

const decision = { kind: "vision", reason: "margin" } as unknown as AutomaticCallDecision;

describe("visionRefusalCause", () => {
  it.each([
    ["region", new VisionRouteRegionError("no US or EU host for provider-x")],
    ["margin", new AutomaticCallRefusedError("vision", decision)],
    ["margin", new UnpricedVisionRouteError("vendor/model")],
    ["admission-refused", new ModelCallRefusedError("vision", "prohibited model")],
    ["admission-refused", new TenantModelEndpointRefusedError("tenant-base-url-not-allowed")],
    ["routing", new ProviderRoutingExclusionError(404, "no endpoints")],
    ["routing", new VisionLadderExhaustedError(["a", "b"], new Error("boom"))],
  ] as const)("classifies %s", (cause, error) => {
    expect(visionRefusalCause(error)).toBe(cause);
  });

  it("prefers the specific refusal inside an exhausted ladder", () => {
    expect(visionRefusalCause(new VisionLadderExhaustedError(["a"], new VisionRouteRegionError("x")))).toBe("region");
    expect(visionRefusalCause(new VisionLadderExhaustedError(["a"], new AutomaticCallRefusedError("vision", decision)))).toBe("margin");
  });

  it("gives no cause for outages and unknown errors", () => {
    expect(visionRefusalCause(new ProviderRetryableError("timed out", "provider-x", null, null, 3))).toBeUndefined();
    expect(visionRefusalCause(new Error("sk-secret upstream body"))).toBeUndefined();
    expect(visionRefusalCause(null)).toBeUndefined();
  });
});

describe("vision-extract receipt rows", () => {
  it("record a stable public code beside each internal reason, and the public view shows only the code", () => {
    const failed = publicVisionFailedPages([
      { pageNumber: 1, outcome: "model-refused", cause: "margin", fallbackText: true },
      { pageNumber: 2, outcome: "model-refused", fallbackText: false },
      { pageNumber: 3, outcome: "org-share-limit", fallbackText: true },
      { pageNumber: 4, outcome: "failed", fallbackText: false },
    ], new Set([4]));
    expect(failed).toEqual([
      { pageNumber: 1, reason: "model-refused", reasonCode: "margin", fallbackText: true },
      { pageNumber: 2, reason: "model-refused", reasonCode: "failed", fallbackText: false },
      { pageNumber: 3, reason: "org-share-limit", reasonCode: "limit", fallbackText: true },
      { pageNumber: 4, reason: "failed", reasonCode: "failed", fallbackText: true },
    ]);
    const decisions = publicVisionReconciliationDecisions([
      { pageNumber: 1, outcome: "accepted", reason: "vision:scan,table" },
      { pageNumber: 2, outcome: "rejected", reason: "disagrees-with-scan-ocr" },
    ]);
    expect(decisions).toEqual([
      { pageNumber: 1, outcome: "accepted", reason: "vision:scan,table", reasonCode: "accepted" },
      { pageNumber: 2, outcome: "rejected", reason: "disagrees-with-scan-ocr", reasonCode: "disagrees-with-ocr" },
    ]);
    const shown = JSON.stringify(publicDiagnostics({ failedPages: failed, reconciliationDecisions: decisions }));
    expect(shown).not.toContain("Diagnostic details withheld.");
    expect(shown).not.toContain("vision:scan");
    expect(shown).not.toContain("org-share-limit");
    expect(shown).toContain('"reason":"margin"');
  });
});
