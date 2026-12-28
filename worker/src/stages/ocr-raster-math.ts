import { effectiveLadder } from "@docslurp/shared";
import { autoScanPageImageReaderProvider, mathPageImageReaderProvider } from "../extractors/plugins.js";
import { tokenF1 } from "../lib/table-region.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { resolveOcrMode } from "../ocr/mode.js";
import { autoScanReaderAllows, autoScanPageReaderOrgIds, mathPageReaderMode, mathPageReaderOrgIds, ocrPageReaderMode } from "../ocr/page-reader-mode.js";
import { pageReaderReadyNow } from "../ocr/page-reader-warm.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { readEncodingFactsRouting } from "../routing/flags.js";
import { isPageTranscription } from "../tools/vision-runtime.js";
import { visionPageReaderRegionAllowed } from "./vision-page-reader.js";

/** Only the explicit queued policy can use ordinary Auto scan admission, including a paid start. */
export function queuedMathReader(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DOCSLURP_OCR_RASTER_MATH === "queued";
}

/** Never select a Vision-only provider or substitute hosted transcription. */
export function rasterMathReader(state: WorkflowState, env: NodeJS.ProcessEnv = process.env) {
  if (!queuedMathReader(env) && env.DOCSLURP_OCR_RASTER_MATH !== "on") return null;
  const { pipeline, orgId, id: runId } = state.run;
  const ladder = effectiveLadder(pipeline);
  if (!orgId?.trim() || !runId || pipeline.quality !== "auto" || ladder.maxRung !== "ocr" ||
      ladder.aboveFast !== undefined || ladder.aboveOcr !== undefined || pipeline.privacyMode !== "standard" ||
      !pipeline.visionFallback || pipeline.maxCostCents || state.usageLedger.optionPageClass() !== "ocr" ||
      !isPageTranscription(pipeline) || !vmOnlyParsing(env) || resolveOcrMode(env) !== "vm" || !readEncodingFactsRouting(env)) return null;
  if (ocrPageReaderMode(env) !== "all" || mathPageReaderMode(env) === "off") return null;
  for (const scope of [autoScanPageReaderOrgIds(env), mathPageReaderOrgIds(env)]) {
    if (scope && !scope.has(orgId.toLowerCase())) return null;
  }
  const provider = mathPageImageReaderProvider();
  if (!provider || provider !== autoScanPageImageReaderProvider() || !visionPageReaderRegionAllowed(provider)) return null;
  if (queuedMathReader(env)) return autoScanReaderAllows(pipeline, orgId, env) ? provider : null;
  return pageReaderReadyNow(provider, { orgId, runId }, "[ocr] raster-math") === true ? provider : null;
}

// Keep the native blocks, including their numbers and table cells. Only append explicit formulas from a
// corroborating transcription. Bound each span and reject currency pairs, links, HTML and page breaks.
export function recoveredFormulas(native: string | undefined, read: string): { text: string; agreement: number } | null {
  if (!native || native.length > 64_000 || read.length > 64_000 || read.includes("\f")) return null;
  const spans = /\$\$([^$]{1,2048})\$\$|\\\[([\s\S]{1,2048}?)\\\]|\\\(([^\n]{1,2048}?)\\\)|\$([^$\n]{1,512})\$/gu;
  const found = new Set<string>();
  const prose = read.replace(spans, (span, display, bracket, paren, inline) => {
    const body: string = (display ?? bracket ?? paren ?? inline).trim();
    if (found.size < 64 && /[=^_]|\\[a-zA-Z]+/u.test(body) && !/[<>$`]|\]\(|\n\s*\n|\\(?:href|url|includegraphics|html\w*|class|style|require)\b|:\/\//iu.test(body)
        && !native.includes(span)) found.add(span);
    return " ";
  });
  const agreement = found.size ? tokenF1(native, prose) : 0;
  return agreement >= 0.6 ? { text: [...found].join("\n\n"), agreement } : null;
}
