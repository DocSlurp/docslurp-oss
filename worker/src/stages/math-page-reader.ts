/*
 * Math page reader: the pages evidence routing reads only because their math encodings say a read recovers formulas the
 * text layer lost (classify-route.ts encodingReadDecision, signal ENCODING_MATH_READ_SIGNAL: raster strips, glyph outlines,
 * Type 3 bitmap fonts, unmapped math glyphs, or dense formulas the text layer flattened) go to a dedicated reader a plugin
 * registers as `mathPageImageReader` (extractors/plugins.ts), before the run's hosted vision route
 * (DOCSLURP_MATH_PAGE_READER; docs/extraction/ocr.md, "Math page reader").
 *
 * - Off unless the operator sets DOCSLURP_MATH_PAGE_READER. `warm` sends jobs only to a reader that is already serving
 *   (requireReady: math pages alone never start or wait for a VM, nor count toward a warm start's demand; few pages a
 *   document cannot repay a cold start), and planning holds math pages back from fan-out only while it reports ready;
 *   `on` leaves starts to the reader's own rules. Either way the worker refuses to start without a registered, ready
 *   math reader (page-reader-mode.ts); the general page reader is never used in its place.
 * - DOCSLURP_MATH_PAGE_READER_ORG_IDS scopes it to the named organizations (an evaluation organization while the reader is
 *   measured). Unset: every organization.
 * - The same run conditions as the vision page reader (vision-page-reader.ts hostedRouteReaderRefusal): a `standard`
 *   privacy project, a ladder that allows vision, no cost cap, an organization scope, plain page transcription, a hosted configured vision route, and
 *   a provider-region policy that admits the reader's declared host and operator countries.
 * - Only the legacy whole-document read uses it, on PDF pages with page triage that are not ink-checked, figure, or
 *   table-reader pages. Routed (page router) pages and fanned-out page tasks keep their hosted route.
 * - Each page is admitted first against the document's durable `encoding-read` distinct-page budget (the vision attempt
 *   ledger, encodingReadPageCap), the budget its hosted read draws on: reads by either route never pass the cap together,
 *   across activity retries, worker restarts and re-routed facts (vision-extract admitMathReaderPages).
 * - Jobs go through readPageImagesWithProvider: the run's tenant scope, the readers' per-document page budget and the
 *   organization's daily reader cost cap (one fleet-wide ledger), validation, provider usage at 0 credits and one Rich page
 *   charge per page, as a hosted read of the page would charge. A page the reader does not return goes to the hosted route
 *   as it would without the reader, under its `encoding-read` budget.
 */
import type { VisionConfig } from "@docslurp/shared";

import { mathPageImageReaderProvider, type PageImageReaderProvider } from "../extractors/plugins.js";
import { mathPageReaderMode, mathPageReaderOrgIds } from "../ocr/page-reader-mode.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { ENCODING_MATH_READ_SIGNAL } from "./classify-route.js";
import { hostedRouteReaderRefusal, type VisionPageReaderRefusal } from "./vision-page-reader.js";

export { MATH_PAGE_READER_METRIC } from "../ocr/page-reader-mode.js";

export type MathPageReaderRefusal = VisionPageReaderRefusal | "org-not-selected";

/** Whether math reader jobs may only use an already serving reader (`DOCSLURP_MATH_PAGE_READER=warm`). Never throws. */
export function mathPageReaderWarmOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return mathPageReaderMode(env) === "warm";
  } catch {
    return true;
  }
}

/** Whether page triage authorized this page's read for its math encodings (the math reader's pages). */
export function isMathEncodingRead(page: { ocrDecision?: { authorized?: boolean; signals: readonly string[] } | null }): boolean {
  return page.ocrDecision?.authorized !== false && (page.ocrDecision?.signals ?? []).includes(ENCODING_MATH_READ_SIGNAL);
}

/**
 * The math reader for this run, or why its math pages keep the hosted route. Never throws: a configuration the startup
 * check would refuse reads as off.
 */
export function mathPageReaderDecision(
  state: Pick<WorkflowState, "run">,
  vision: VisionConfig,
  env: NodeJS.ProcessEnv = process.env,
): { provider: PageImageReaderProvider } | { refused: MathPageReaderRefusal } {
  let orgs: ReadonlySet<string> | null;
  try {
    if (mathPageReaderMode(env) === "off") return { refused: "off" };
    orgs = mathPageReaderOrgIds(env);
  } catch {
    return { refused: "off" };
  }
  const provider = mathPageImageReaderProvider();
  if (!provider) return { refused: "no-provider" };
  const refused = hostedRouteReaderRefusal(state, vision, provider);
  if (refused) return { refused };
  if (orgs && !orgs.has(String(state.run.orgId).toLowerCase())) return { refused: "org-not-selected" };
  return { provider };
}

export function mathPageReaderFor(state: Pick<WorkflowState, "run">, vision: VisionConfig, env: NodeJS.ProcessEnv = process.env): PageImageReaderProvider | null {
  const decision = mathPageReaderDecision(state, vision, env);
  return "provider" in decision ? decision.provider : null;
}
