import { hasSharedLogProvider } from "./telemetry-state.js";
import { isCancellation } from "./cancellation.js";

export { isCancellation };
// Server-only: exceptions belong in telemetry, never in response payloads.
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";

import { exceptionDetails, redactExceptionText } from "./error-details.js";
export { exceptionDetails, redactExceptionText } from "./error-details.js";

let workerLoggerProvider: LoggerProvider | undefined;
/** API uses its existing OTLP provider; standalone workers initialise their own. */
export function initializeWorkerErrorReporting(): void {
  if (hasSharedLogProvider() || workerLoggerProvider || process.env.NODE_ENV === "test") return;
  const token = process.env.PUBLIC_POSTHOG_PROJECT_TOKEN?.trim();
  const endpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim() || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  // PostHog log ingestion is opt-in: it needs both the project token and an explicit POSTHOG_HOST.
  // There is no default host, so a fresh or self-hosted install never reports to a DocSlurp-owned endpoint.
  const posthogHost = process.env.POSTHOG_HOST?.trim();
  if (!endpoint && !(token && posthogHost)) return;
  try {
    workerLoggerProvider = new LoggerProvider({
      resource: resourceFromAttributes({ "service.name": "docslurp-worker" }),
      processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter(endpoint ? {} : {
        url: new URL("/i/v1/logs", posthogHost).toString(), headers: { Authorization: `Bearer ${token}` },
      }) })],
    });
    process.once("beforeExit", () => { void workerLoggerProvider?.shutdown().catch(() => {}); });
  } catch (error) { console.warn("[telemetry] exception exporter unavailable", JSON.stringify(exceptionDetails(error))); }
}

export async function flushErrorReporting(): Promise<void> {
  try { await workerLoggerProvider?.forceFlush(); } catch { /* best effort */ }
}

/** `signal` is the caller's request signal: an error that is its abort reason is a cancel, not a failure. */
export function reportException(error: unknown, attributes: Record<string, string | number | boolean> = {}, signal?: AbortSignal): void {
  const details = exceptionDetails(error);
  const safeAttributes = Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, typeof value === "string" ? redactExceptionText(value) : value]));
  if (isCancellation(error, signal)) return reportCancellation(safeAttributes);
  try { console.error("[public-error]", JSON.stringify({ ...safeAttributes, exception: details })); } catch { /* best effort */ }
  try {
    const span = trace.getActiveSpan();
    span?.recordException({ name: String(details.type ?? "Error"), message: String(details.message ?? details.code ?? details.type ?? "Unknown failure"), stack: String(details.stacktrace ?? "") });
    span?.setStatus({ code: SpanStatusCode.ERROR });
    const logger = hasSharedLogProvider() ? logs.getLogger("docslurp.errors")
      : workerLoggerProvider?.getLogger("docslurp.errors") ?? logs.getLogger("docslurp.errors");
    logger.emit({ severityNumber: 17, severityText: "ERROR", body: "public_operation_failed", attributes: {
      ...safeAttributes,
      ...(details.code !== undefined ? { "docslurp.error.code": String(details.code) } : {}),
      "exception.type": String(details.type ?? "Error"),
      "exception.message": String(details.message ?? details.code ?? details.type ?? "Unknown failure"),
      "exception.stacktrace": String(details.stacktrace ?? ""),
      "exception.causes": JSON.stringify(details.cause ?? null),
      "exception.details": JSON.stringify(details),
    } });
  } catch { /* telemetry must never replace the original failure */ }
}

/** The caller cancelled: an INFO outcome with its own span attribute, never an ERROR status or exception. */
function reportCancellation(attributes: Record<string, string | number | boolean>): void {
  try { console.info("[public-info] operation cancelled by caller", attributes); } catch { /* best effort */ }
  try {
    trace.getActiveSpan()?.setAttribute("docslurp.outcome", "cancelled");
    const logger = hasSharedLogProvider() ? logs.getLogger("docslurp.errors")
      : workerLoggerProvider?.getLogger("docslurp.errors") ?? logs.getLogger("docslurp.errors");
    logger.emit({ severityNumber: 9, severityText: "INFO", body: "public_operation_cancelled", attributes: { ...attributes, "docslurp.outcome": "cancelled" } });
  } catch { /* telemetry must never replace the original outcome */ }
}

/**
 * A product event worth reading in SigNoz (logs), not an error. Attributes are
 * redacted like exception text; nested values are JSON-encoded.
 */
export function emitEventLog(body: string, attributes: Record<string, unknown> = {}): void {
  const safe: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "number" || typeof value === "boolean") safe[key] = value;
    else safe[key] = redactExceptionText(typeof value === "string" ? value : JSON.stringify(value instanceof Error ? exceptionDetails(value) : value));
  }
  try { console.info(`[event] ${body}`, safe); } catch { /* best effort */ }
  try {
    const logger = hasSharedLogProvider() ? logs.getLogger("docslurp.events")
      : workerLoggerProvider?.getLogger("docslurp.events") ?? logs.getLogger("docslurp.events");
    logger.emit({ severityNumber: 9, severityText: "INFO", body, attributes: safe });
  } catch { /* telemetry must never break the caller */ }
}
