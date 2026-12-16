import { defaultPipelineFeatures, defaultVisionConfig } from "@docslurp/shared";
import { describe, expect, it } from "vitest";
import { scanVisionModel, SMARTEST_SCAN_VISION_MODEL_ENV } from "./scan-vision-model.js";
import { visionPageRouteRegionProblem } from "./capability-pools.js";

const pipeline = { ...defaultPipelineFeatures, ladder: { maxRung: "intelligent" as const } };
const enabled = { [SMARTEST_SCAN_VISION_MODEL_ENV]: "gemini-3.1-flash-lite" };

describe("scanVisionModel", () => {
  it("selects the region-bounded model with the original default as a guarded fallback", () => {
    const selected = scanVisionModel(defaultVisionConfig, pipeline, true, enabled);
    expect(selected.modelUri).toBe("llm://openrouter/google/gemini-3.1-flash-lite");
    expect(selected.prompt).toBe("page-table-grid");
    expect(selected.remoteFallbackModelUri).toBe(defaultVisionConfig.modelUri);
    expect(visionPageRouteRegionProblem(selected.modelUri)).toBeNull();
  });

  it("keeps the configured model when rollout, scan evidence or hosted policy does not allow it", () => {
    const vision = defaultVisionConfig;
    expect(scanVisionModel(vision, pipeline, true, {})).toBe(vision);
    expect(scanVisionModel(vision, pipeline, true, { [SMARTEST_SCAN_VISION_MODEL_ENV]: "unknown" })).toBe(vision);
    expect(scanVisionModel(vision, pipeline, false, enabled)).toBe(vision);
    expect(scanVisionModel(vision, { ...pipeline, visionModelFromProfile: undefined }, true, enabled)).toBe(vision);
    expect(scanVisionModel(vision, { ...pipeline, privacyMode: "strict-privacy" }, true, enabled)).toBe(vision);
    expect(scanVisionModel(vision, defaultPipelineFeatures, true, enabled)).toBe(vision);
    const capped = { ...pipeline, ladder: { ...pipeline.ladder, maxEscalationShare: { aboveFast: 0.5 } } };
    expect(scanVisionModel(vision, capped, true, enabled)).toBe(vision);
  });
});
