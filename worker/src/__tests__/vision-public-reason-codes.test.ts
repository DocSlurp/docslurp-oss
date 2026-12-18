import { AutomaticCallRefusedError, ModelCallRefusedError, ProviderRegionRefusedError, publicDiagnostics, TenantModelEndpointRefusedError, type AutomaticCallDecision } from "@docslurp/shared";
import { describe, expect, it } from "vitest";
import { ProviderRetryableError, ProviderRoutingExclusionError } from "../lib/provider-retry.js";
import { UnpricedVisionRouteError } from "../lib/vision-pricing.js";
import { VisionImageTooLargeError } from "../lib/vision-image-guard.js";
import { failOpenVisionSkips, preferExecutorOutcome, publicVisionFailedPages, publicVisionReconciliationDecisions } from "../stages/vision-extract.js";
import { VisionLadderExhaustedError, visionRefusalCause, VisionRouteRegionError } from "../tools/vision-runtime.js";

const decision = { kind: "vision", reason: "margin" } as unknown as AutomaticCallDecision;

describe("visionRefusalCause", () => {
  it.each([
    ["region", new VisionRouteRegionError("no US or EU host for provider-x")],
    ["region", new ProviderRegionRefusedError("no allowed host")],
    ["admission-refused", new AutomaticCallRefusedError("vision", decision)],
    ["admission-refused", new UnpricedVisionRouteError("vendor/model")],
    ["limit", new VisionImageTooLargeError("too many pixels")],
    ["admission-refused", new ModelCallRefusedError("vision", "prohibited model")],
    ["admission-refused", new TenantModelEndpointRefusedError("tenant-base-url-not-allowed")],
    ["routing", new ProviderRoutingExclusionError(404, "no endpoints")],
    ["routing", new VisionLadderExhaustedError(["a", "b"], new Error("boom"))],
  ] as const)("classifies %s", (cause, error) => {
    expect(visionRefusalCause(error)).toBe(cause);
  });

  it("prefers the specific refusal inside an exhausted ladder", () => {
    expect(visionRefusalCause(new VisionLadderExhaustedError(["a"], new VisionRouteRegionError("x")))).toBe("region");
    expect(visionRefusalCause(new VisionLadderExhaustedError(["a"], new AutomaticCallRefusedError("vision", decision)))).toBe("admission-refused");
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
      { pageNumber: 1, outcome: "model-refused", cause: "admission-refused", fallbackText: true },
      { pageNumber: 2, outcome: "model-refused", fallbackText: false },
      { pageNumber: 3, outcome: "org-share-limit", fallbackText: true },
      { pageNumber: 4, outcome: "failed", fallbackText: false },
    ], new Set([4]));
    expect(failed).toEqual([
      { pageNumber: 1, reason: "model-refused", reasonCode: "admission-refused", fallbackText: true },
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
    expect(shown).toContain('"reason":"admission-refused"');
  });
});

describe("a read that fails open as a whole", () => {
  it("gives every selected page the outcome and public code of its one error", () => {
    const skips = failOpenVisionSkips(new VisionLadderExhaustedError(["a"], new VisionRouteRegionError("x")), [2, 5], new Set([5]));
    expect(skips).toEqual([
      { pageNumber: 2, outcome: "model-refused", fallbackText: false, cause: "region" },
      { pageNumber: 5, outcome: "model-refused", fallbackText: true, cause: "region" },
    ]);
    expect(publicVisionFailedPages(skips, new Set()).map((page) => page.reasonCode)).toEqual(["region", "region"]);
    expect(failOpenVisionSkips(new Error("sk-secret"), [1])).toEqual([{ pageNumber: 1, outcome: "failed", fallbackText: false }]);
  });
});

describe("a routed page with several failed executor calls", () => {
  const generic = { pageNumber: 3, outcome: "failed" as const, fallbackText: true };
  it("keeps a specific refusal cause when a later region fails generically", () => {
    const routing = { ...generic, cause: "routing" as const };
    expect(preferExecutorOutcome(routing, generic)).toBe(routing);
    const region = { ...generic, outcome: "model-refused" as const, cause: "region" as const };
    expect(preferExecutorOutcome(region, generic)).toBe(region);
  });
  it("keeps a guard stop or rejection over a generic failure, and lets a specific cause replace a generic one", () => {
    const rejected = { ...generic, outcome: "rejected" as const };
    expect(preferExecutorOutcome(rejected, generic)).toBe(rejected);
    const region = { ...generic, cause: "region" as const };
    expect(preferExecutorOutcome(generic, region)).toBe(region);
    expect(preferExecutorOutcome(undefined, generic)).toBe(generic);
  });
});
