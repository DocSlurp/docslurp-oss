import { defaultVisionConfig, effectiveLadder, ladderSkipsOcr, privacyModeAllowsHosted, type PipelineFeatures, type VisionConfig } from "@docslurp/shared";

export const FULL_PAGE_SCAN_SIGNAL = "full-page-raster-scan";
export const SMARTEST_SCAN_VISION_MODEL_ENV = "DOCSLURP_SMARTEST_SCAN_VISION_MODEL";
export const GEMINI_SCAN_MODEL = "llm://openrouter/google/gemini-3.1-flash-lite";

/** Choose a model for an already-authorized whole-page read. There is no extra read or budget here. */
export function scanVisionModel(
  vision: VisionConfig,
  pipeline: Pick<PipelineFeatures, "quality" | "ladder" | "visionModelFromProfile" | "privacyMode" | "outputSchema">,
  candidate: boolean,
  env: NodeJS.ProcessEnv = process.env,
): VisionConfig {
  if (!candidate || env[SMARTEST_SCAN_VISION_MODEL_ENV] !== "gemini-3.1-flash-lite" ||
      !ladderSkipsOcr(pipeline) || effectiveLadder(pipeline).active || !pipeline.visionModelFromProfile ||
      !privacyModeAllowsHosted(pipeline.privacyMode) || vision.modelUri !== defaultVisionConfig.modelUri ||
      vision.prompt !== defaultVisionConfig.prompt || vision.remoteFallbackModelUri || pipeline.outputSchema) {
    return vision;
  }
  // The existing profile restricts Gemini to Vertex US/EU, and the runtime admits both routes through the same guard.
  return { ...vision, modelUri: GEMINI_SCAN_MODEL, prompt: "page-table-grid", remoteFallbackModelUri: vision.modelUri };
}
