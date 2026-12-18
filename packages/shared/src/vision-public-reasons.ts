/**
 * Stable public reason codes for vision page reads (issue: silent vision failures). The worker records them beside its
 * internal reasons in the vision-extract stage stats (`failedPages[].reasonCode`, `reconciliationDecisions[].reasonCode`);
 * publicDiagnostics lets only these words through and shows them in place of the withheld `reason`. Raw provider and
 * policy text stays in worker logs and telemetry.
 */

/** Why a page selected for a vision read has no vision output. */
export const VISION_PAGE_PUBLIC_REASONS = [
  /** The call policy does not admit the vision model for this request. */
  "admission-refused",
  /** The price check refused the call (no known price, or the price is above what the page's option pays for). */
  "margin",
  /** No host for the model processes pages in an allowed region. */
  "region",
  /** No host could take the request (every route excluded or the fallback ladder ran out). */
  "routing",
  /** A page, attempt, share or spending budget stopped the read. */
  "limit",
  /** The model answered, and its output failed validation. */
  "rejected",
  /** The page was not read on purpose: blank or unconfirmed render, decoration, or outside the read plan. */
  "not-selected",
  /** Anything else, such as a timeout or a provider outage. */
  "failed",
] as const;
export type VisionPagePublicReason = (typeof VISION_PAGE_PUBLIC_REASONS)[number];

/** A refusal cause the worker classifies from the error chain; any other value counts as no cause. */
export type VisionRefusalCause = Extract<VisionPagePublicReason, "admission-refused" | "margin" | "region" | "routing">;
const REFUSAL_CAUSES: ReadonlySet<string> = new Set<VisionRefusalCause>(["admission-refused", "margin", "region", "routing"]);

const LIMIT_OUTCOMES: ReadonlySet<string> = new Set([
  "cost-cap", "page-attempt-limit", "org-attempt-limit", "org-share-limit", "unscoped-run", "no-attempt-ledger",
  "route-overrun", "overrun-unreconciled", "document-page-limit", "document-attempt-limit",
]);
const NOT_SELECTED_OUTCOMES: ReadonlySet<string> = new Set(["caption-decoration", "blank-render", "unverified-render", "ladder-capped"]);

/** The public reason of one failed page from its internal outcome (VisionPageOutcome) and refusal cause. */
export function visionPagePublicReason(outcome: string, cause?: string | null): VisionPagePublicReason {
  if (cause && REFUSAL_CAUSES.has(cause) && (outcome === "model-refused" || outcome === "failed")) return cause as VisionRefusalCause;
  if (outcome === "rejected" || outcome === "rejection-breaker") return "rejected";
  if (LIMIT_OUTCOMES.has(outcome)) return "limit";
  if (NOT_SELECTED_OUTCOMES.has(outcome)) return "not-selected";
  return "failed";
}

/** Why a vision (or OCR fallback) page replacement was kept or dropped when merged into the document. */
export const VISION_RECONCILIATION_PUBLIC_REASONS = [
  "accepted",
  /** The page kept its first-pass OCR text because vision gave nothing usable. */
  "ocr-fallback",
  "low-confidence",
  "empty-output",
  "unchanged",
  "disagrees-with-ocr",
  "invalid-page",
  /** Any other rejection. */
  "rejected",
] as const;
export type VisionReconciliationPublicReason = (typeof VISION_RECONCILIATION_PUBLIC_REASONS)[number];

const RECONCILIATION_REJECTIONS: Readonly<Record<string, VisionReconciliationPublicReason>> = {
  "confidence-below-threshold": "low-confidence",
  "empty-specialist-output": "empty-output",
  "no-usable-vision-text": "empty-output",
  "unchanged-specialist-output": "unchanged",
  "disagrees-with-scan-ocr": "disagrees-with-ocr",
  "invalid-page-number": "invalid-page",
  "page-out-of-range": "invalid-page",
};

/** The public reason of one reconciliation decision from its outcome and internal reason. */
export function visionReconciliationPublicReason(outcome: string, reason: string): VisionReconciliationPublicReason {
  if (outcome === "accepted") return reason === "first-pass-scan-ocr-fallback" ? "ocr-fallback" : "accepted";
  return Object.hasOwn(RECONCILIATION_REJECTIONS, reason) ? RECONCILIATION_REJECTIONS[reason]! : "rejected";
}

const PUBLIC_REASON_CODES: ReadonlySet<string> = new Set<string>([...VISION_PAGE_PUBLIC_REASONS, ...VISION_RECONCILIATION_PUBLIC_REASONS]);

/** True when `value` is one of the closed public reason codes above. */
export function isPublicReasonCode(value: unknown): value is VisionPagePublicReason | VisionReconciliationPublicReason {
  return typeof value === "string" && PUBLIC_REASON_CODES.has(value);
}
