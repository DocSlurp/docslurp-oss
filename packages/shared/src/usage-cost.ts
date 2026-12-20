import { isUnitChargeEvent, UNIT_CHARGE_PROVIDER } from "./billing.js";

/**
 * What one usage event cost the operator, as every internal cost report reads it. Customer credits are a different
 * figure: `cost_cents` on a price-card unit event (provider `docslurp`) is what the customer paid, never a cost.
 *
 * - A price-card unit charge, or any other `docslurp` event, costs 0: it is revenue or an internal marker.
 * - A model call (LLM, vision, embedding, hosted reader) costs `metadata.providerCostCents`: the provider-reported
 *   charge where one arrived, else the token × list-price estimate the recorder made. Failed and retried attempts are
 *   their own events and count the same way.
 * - Compute (worker slot, parser and OCR VMs, GPU hosts) costs `metadata.providerCostCents`, falling back to
 *   `metadata.effectiveCostCents` for rows written before the persisted metadata carried it. An event that only
 *   attributes cost another event already carries (`costRollup: "included"` on a `local-compute` event) costs 0, so
 *   nothing is counted twice.
 *
 * The app's SQL reports implement the same rule over `usage_events`; keep the two in step.
 */
export type UsageCostClass = "model" | "compute" | "credit";

export interface UsageCostEvent {
  provider: string;
  metric?: string | null;
  unit?: string | null;
  costCents?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  metadata?: Record<string, unknown> | null;
}

/** Usage metrics that measure machine time rather than a model call. */
export const COMPUTE_USAGE_METRICS: ReadonlySet<string> = new Set([
  "worker-stage",
  "worker-page",
  "sandbox_compute",
  "parser-process",
  "chart-export-vm",
  "ocr-compute",
  "media-capacity",
  "render-page",
]);

/** Providers whose events always measure machine time. */
const COMPUTE_PROVIDERS: ReadonlySet<string> = new Set(["local-compute", "modal"]);

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function usageCostClass(event: UsageCostEvent): UsageCostClass {
  if (event.provider === UNIT_CHARGE_PROVIDER || isUnitChargeEvent(event)) return "credit";
  if (COMPUTE_PROVIDERS.has(event.provider) || COMPUTE_USAGE_METRICS.has(event.metric ?? "") || event.unit === "cent") return "compute";
  return "model";
}

/** The operator's cost of one event in cents (see the module comment); 0 for credits and for rolled-up attributions. */
export function usageProviderCostCents(event: UsageCostEvent): number {
  if (usageCostClass(event) === "credit") return 0;
  const metadata = event.metadata ?? {};
  if (event.provider === "local-compute" && metadata.costRollup === "included") return 0;
  const recorded = finiteNonNegative(metadata.providerCostCents);
  if (recorded !== undefined) return recorded;
  const effective = finiteNonNegative(metadata.effectiveCostCents);
  if (effective !== undefined) return effective;
  // A row written before costs moved to metadata (and a model receipt not yet repriced by priceAiUsageEvent) holds its
  // provider cost in costCents. Hosts' SQL twins apply this same order, so reports and counters agree on legacy rows.
  return Math.max(0, Number(event.costCents) || 0);
}

/**
 * Stage a usage event's cost belongs to: the stage it was recorded in (`metadata.stage`, stamped by the worker ledger),
 * else the stage that issues its metric, else `unattributed`. Bounded: suitable as a metric label.
 */
export function usageCostStage(event: Pick<UsageCostEvent, "metric" | "metadata">): string {
  const stage = event.metadata?.stage ?? event.metadata?.strategyStage;
  if (typeof stage === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(stage)) return stage;
  return USAGE_METRIC_STAGES[event.metric ?? ""] ?? "unattributed";
}

/** Stage of usage metrics recorded without one (rows written before the ledger stamped stages, and API-side calls). */
export const USAGE_METRIC_STAGES: Readonly<Record<string, string>> = Object.freeze({
  "page-analysis": "vision-extract",
  "page-analysis-attempt": "vision-extract",
  "chart-export": "vision-extract",
  "vision-page-reader": "vision-extract",
  "math-page-reader": "vision-extract",
  "ocr-escalation": "extract-markdown",
  "hosted-ocr": "extract-markdown",
  "ocr-page-reader": "extract-markdown",
  "page-ocr": "extract-markdown",
  "pdf-ocr": "extract-markdown",
  "ocr-native-pdf": "extract-markdown",
  "page-critique": "extract-markdown",
  "document-map-ocr": "document-map",
  "document-map-siphon": "document-map",
  "page-route-decision": "route-pages",
  "page-route-decision-canary": "route-pages",
  "embedding-tokens": "embed",
  "page-image-embedding": "page-embed",
  "summary-generation": "document-summary",
  "summary-embedding": "document-summary",
  "structured-extract": "structured-extract",
  "proposition-generation": "proposition-index",
  "proposition-embedding-tokens": "proposition-index",
  "graphrag-extract": "graph-enrich",
  "community-summary": "graph-enrich",
  "media-transcription": "media",
  "media-diarization": "media",
  "media-vision": "media",
  "media-capacity": "media",
  "project-chat-tools": "chat",
  "web-search": "chat",
  "rerank-tokens": "search",
  "embed-query": "search",
});
