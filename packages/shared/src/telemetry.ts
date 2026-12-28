import { isCredentialField, diagnosticJson, exceptionDetails, safeErrorText } from "./error-details.js";
import { observabilityRuntimeKey } from "./telemetry-state.js";
import { isCancellation } from "./cancellation.js";
import { operationErrorAttributes, operationErrorSummary, spanSafeErrorAttributes } from "./operation-error.js";
import { usageCostClass, usageCostStage, usageProviderCostCents, type UsageCostEvent } from "./usage-cost.js";
import { logs as logsApi } from "@opentelemetry/api-logs";
// Server-only runtime. One provider owns context; exporters never own app lifecycle.
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import { context, createContextKey, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Exception, type Histogram } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator, type ExportResult } from "@opentelemetry/core";
import { resourceFromAttributes, defaultResource } from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, type ReadableSpan, type SpanExporter, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { LoggerProvider, BatchLogRecordProcessor, type LogRecordProcessor } from "@opentelemetry/sdk-logs";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { LangfuseSpanProcessor, isDefaultExportSpan } from "@langfuse/otel";
import { setLangfuseTracerProvider } from "@langfuse/tracing";

export interface ObservabilityOptions {
  serviceName?: string;
  spanProcessors?: SpanProcessor[];
  logRecordProcessors?: LogRecordProcessor[];
  nativeAiTelemetry?: boolean;
}

type Runtime = {
  traces: NodeTracerProvider;
  otlpLogs?: boolean;
  metrics?: MeterProvider;
  operationDuration?: Histogram;
  httpDuration?: Histogram;
  dependencyDuration?: Histogram;
  logs?: LoggerProvider;
  shutdown?: Promise<void>;
  signalsInstalled?: boolean;
  nativeAiTelemetry?: boolean;
};
// Astro reloads modules during development. Reuse the process-owned SDK.
const runtimeKey = observabilityRuntimeKey;
const processState = globalThis as typeof globalThis & { [runtimeKey]?: Runtime };
const getRuntime = () => processState[runtimeKey];
let initializationFailed = false;
let warnedMissingOtlp = false;
export const mapsObservationAiUsage = () => !getRuntime()?.nativeAiTelemetry;
function bestEffort(run: () => void): void { try { run(); } catch { /* Telemetry never changes application outcomes. */ } }
const timeoutMillis = 5000;
/**
 * Scopes whose plain spans (database, storage, HTTP and background work) go to the OTLP trace backend only. Langfuse is
 * for model calls; these spans outnumber them by orders of magnitude and only fill its storage.
 */
const SIGNOZ_ONLY_SCOPES = new Set(["docslurp.dependencies", "docslurp.background", "docslurp.http"]);

/** Langfuse receives model-call spans: the SDK's defaults, our own model and chat scopes, and any span with model attributes. */
export function langfuseExportsSpan(span: { instrumentationScope: { name: string }; attributes: Attributes }): boolean {
  if (isDefaultExportSpan(span as Parameters<typeof isDefaultExportSpan>[0])) return true;
  const scope = span.instrumentationScope.name;
  if (!scope.startsWith("docslurp.")) return false;
  if (!SIGNOZ_ONLY_SCOPES.has(scope)) return true;
  // Model calls and their usage receipts (provider cost). Not any `langfuse.` key: the processor stamps
  // `langfuse.environment` (and release) on every span before this filter runs.
  return Object.keys(span.attributes).some((key) => key.startsWith("gen_ai.") || key.startsWith("langfuse.observation.") || key.startsWith("docslurp.usage."));
}
const correlationKeys = new Set(["requestId", "runId", "documentId", "projectId", "orgId", "stageName", "scope"]);

function numberSetting(value: string | undefined, fallback: number, min: number, max: number): number {
  const result = value?.trim() ? Number(value) : fallback;
  if (!Number.isFinite(result) || result < min || result > max) throw new Error("Invalid telemetry numeric setting");
  return result;
}

// Escaped control characters can use six bytes for each of the 16,000 diagnostic characters.
const MAX_EXCEPTION_JSON = 120_000;

/** Preserve integration/correlation attributes; strip credentials and explicit content payloads. */
function safeAttributes(attributes: Attributes): Attributes {
  return Object.fromEntries(Object.entries(attributes).filter(([key, value]) =>
    value !== undefined && !isCredentialField(key) && !/(authorization|cookie|password|secret|api[._-]?key|access[._-]?token|refresh[._-]?token)/i.test(key)
      && !/^(langfuse\.observation\.(input|output)|gen_ai\.(input|output)\.messages|ai\.(prompt|response\.text))$/.test(key),
  ).map(([key, value]) => {
    if (typeof value !== "string") return [key, value];
    if (key === "exception.details" || (key === "error" && value.startsWith("{"))) {
      if (value.length > MAX_EXCEPTION_JSON) return [key, '{"truncated":true}'];
      try { return [key, diagnosticJson(JSON.parse(value), MAX_EXCEPTION_JSON)]; }
      catch { return [key, '{"unreadable":true}']; }
    }
    return [key, safeErrorText(value, 16000)];
  }));
}

/** Postgres repeats offending input in messages (`invalid input syntax for type uuid: "…"`): keep the message, drop the literals. */
function withoutQuotedLiterals(text: string): string {
  return text.replace(/"[^"\n]*"/g, '"?"').replace(/'[^'\n]*'/g, "'?'");
}

function isPostgresError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    && /^[A-Z0-9]{5}$/.test((error as { code: string }).code) && "severity" in error);
}

/** Records an error on a span: type, message and stack (scrubbed on export too). */
function recordSpanError(span: { recordException(exception: Exception): void; setStatus(status: { code: SpanStatusCode; message?: string }): void } | undefined, error: unknown): void {
  if (!span) return;
  // Scrubbed here as well as on export, so no processor ever sees a credential;
  // Postgres errors also lose quoted literals, which can be user input.
  const literal = isPostgresError(error) ? withoutQuotedLiterals : (text: string) => text;
  const message = safeErrorText(literal(error instanceof Error ? error.message : String(error)), 4000);
  const exception: Exception = { name: error instanceof Error ? error.name : "Error", message,
    ...(error instanceof Error && error.stack ? { stack: safeErrorText(literal(error.stack), 8000) } : {}) };
  span.recordException(exception);
  span.setStatus({ code: SpanStatusCode.ERROR, message: message.slice(0, 1000) });
}

/** True while traces are being recorded, so callers can skip work only spans need (call-site capture). */
export function isTracingActive(): boolean {
  const runtime = getRuntime();
  return Boolean(runtime && !runtime.shutdown);
}

class PrivateTraceExporter implements SpanExporter {
  constructor(private readonly exporter: SpanExporter) {}
  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    this.exporter.export(spans.map(span => ({
      ...span,
      name: span.name, kind: span.kind, resource: span.resource,
      instrumentationScope: span.instrumentationScope, parentSpanContext: span.parentSpanContext,
      startTime: span.startTime, endTime: span.endTime, duration: span.duration,
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount, droppedLinksCount: span.droppedLinksCount,
      attributes: safeAttributes(span.attributes),
      // Messages and stacks are kept (scrubbed and capped): without them a failed
      // span cannot be traced back to its cause when servicing a user.
      status: { code: span.status.code, ...(span.status.message ? { message: safeErrorText(span.status.message, 1000) } : {}) },
      events: span.events.filter(event => event.name === "exception").map(event => ({
        ...event, attributes: {
          "exception.type": event.attributes?.["exception.type"] ?? "Error",
          ...(event.attributes?.["exception.message"] ? { "exception.message": safeErrorText(event.attributes["exception.message"], 4000) } : {}),
          ...(event.attributes?.["exception.stacktrace"] ? { "exception.stacktrace": safeErrorText(event.attributes["exception.stacktrace"], 8000) } : {}),
        },
      })),
      links: span.links.map(link => ({ ...link, attributes: safeAttributes(link.attributes ?? {}) })),
      spanContext: () => span.spanContext(),
    })), done);
  }
  shutdown(): Promise<void> { return this.exporter.shutdown(); }
  forceFlush(): Promise<void> { return this.exporter.forceFlush?.() ?? Promise.resolve(); }
}

function exporterOptions(signal: "traces" | "metrics" | "logs") {
  const prefix = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}`;
  const override = process.env[`${prefix}_ENDPOINT`]?.trim();
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!override && !base) return undefined;
  const url = new URL(override ?? `${base!.replace(/\/$/, "")}/v1/${signal}`);
  if (url.username || url.password || url.search || url.hash) throw new Error("Telemetry URL must not contain credentials or query strings");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    throw new Error("Remote telemetry requires HTTPS");
  const protocol = process.env[`${prefix}_PROTOCOL`] ?? process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
  if (protocol && protocol !== "http/protobuf") throw new Error("Only OTLP HTTP/protobuf is supported");
  const headers: Record<string, string> = {};
  for (const pair of (process.env[`${prefix}_HEADERS`] ?? process.env.OTEL_EXPORTER_OTLP_HEADERS ?? "").split(",")) {
    if (!pair.trim()) continue;
    const index = pair.indexOf("=");
    if (index <= 0) throw new Error("Invalid OTLP headers");
    headers[pair.slice(0, index).trim()] = decodeURIComponent(pair.slice(index + 1).trim());
  }
  return { url: url.toString(), headers, timeoutMillis };
}

export function initializeObservability(options: ObservabilityOptions = {}): boolean {
  if (process.env.OTEL_SDK_DISABLED === "true" ||
    (process.env.NODE_ENV === "test" && process.env.OTEL_ENABLED !== "true" && process.env.LANGFUSE_ENABLED !== "true")) return false;
  if (getRuntime()) return true;
  if (initializationFailed) return false;
  try {
    const enabled = process.env.OTEL_ENABLED !== "false";
    const tracesOptions = enabled ? exporterOptions("traces") : undefined;
    const metricsOptions = enabled ? exporterOptions("metrics") : undefined;
    const logsOptions = enabled ? exporterOptions("logs") : undefined;
    const ratio = numberSetting(process.env.OTEL_TRACES_SAMPLER_ARG, 1, 0, 1);
    const interval = numberSetting(process.env.OTEL_METRIC_EXPORT_INTERVAL, 30000, 5000, 3600000);
    const sampler = process.env.OTEL_TRACES_SAMPLER;
    if (sampler && sampler !== "parentbased_traceidratio" && sampler !== "parentbased_always_on") throw new Error("Unsupported traces sampler");
    const processors = [...(options.spanProcessors ?? [])];
    const logProcessors = [...(options.logRecordProcessors ?? [])];
    const langfuse = process.env.LANGFUSE_ENABLED !== "false" && process.env.LANGFUSE_PUBLIC_KEY?.trim() && process.env.LANGFUSE_SECRET_KEY?.trim() && process.env.LANGFUSE_BASE_URL?.trim();
    if (langfuse) processors.push(new LangfuseSpanProcessor({
      publicKey: process.env.LANGFUSE_PUBLIC_KEY!.trim(), secretKey: process.env.LANGFUSE_SECRET_KEY!.trim(),
      baseUrl: process.env.LANGFUSE_BASE_URL!.trim(), timeout: 5, flushAt: 32, flushInterval: 2,
      shouldExportSpan: ({ otelSpan }) => langfuseExportsSpan(otelSpan),
      mediaUploadEnabled: false, additionalHeaders: { "x-langfuse-ingestion-version": "4" },
      environment: process.env.LANGFUSE_TRACING_ENVIRONMENT ?? process.env.NODE_ENV ?? "development",
    }));

    if (tracesOptions) processors.push(new BatchSpanProcessor(new PrivateTraceExporter(new OTLPTraceExporter(tracesOptions)), {
      maxQueueSize: 1024, maxExportBatchSize: 64, scheduledDelayMillis: 2000, exportTimeoutMillis: timeoutMillis,
    }));
    if (logsOptions) logProcessors.push(new BatchLogRecordProcessor({
      exporter: new OTLPLogExporter(logsOptions), maxQueueSize: 1024, maxExportBatchSize: 64,
      scheduledDelayMillis: 2000, exportTimeoutMillis: timeoutMillis,
    }));
    // Name the destinations so a Langfuse-only process cannot pass for SigNoz export.
    const destinations = [...(langfuse ? ["langfuse"] : []), ...(tracesOptions ? ["otlp-traces"] : []),
      ...(metricsOptions ? ["otlp-metrics"] : []), ...(logsOptions ? ["otlp-logs"] : [])];
    // Once: with no destination at all, every HTTP span re-enters this function.
    if (enabled && !tracesOptions && !metricsOptions && !logsOptions && process.env.NODE_ENV === "production" && !warnedMissingOtlp) {
      warnedMissingOtlp = true;
      console.warn("[observability] OTLP export not configured (OTEL_EXPORTER_OTLP_ENDPOINT unset); SigNoz receives no telemetry from this process");
    }
    if (!processors.length && !logProcessors.length && !metricsOptions) return false;
    const environment = process.env.OTEL_DEPLOYMENT_ENVIRONMENT ?? process.env.NODE_ENV ?? "development";
    const resource = defaultResource().merge(resourceFromAttributes({
      "service.name": process.env.OTEL_SERVICE_NAME?.trim() || options.serviceName || "docslurp-tools",
      "service.version": process.env.APP_VERSION ?? process.env.GIT_SHA ?? (process.env.NODE_ENV === "production" ? "unknown" : "development"),
      "service.instance.id": process.env.FLY_MACHINE_ID ?? `${hostname()}:${process.pid}`,
      "deployment.environment.name": environment,
      // SigNoz's Services environment filter still reads the pre-1.27 semconv key.
      "deployment.environment": environment,
      "telemetry.sdk.language": "nodejs",
    }));

    const traces = new NodeTracerProvider({ resource, spanProcessors: processors,
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(sampler === "parentbased_always_on" ? 1 : ratio) }),
      forceFlushTimeoutMillis: timeoutMillis,
    });
    const metrics = metricsOptions ? new MeterProvider({ resource,
      readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(metricsOptions),
        exportIntervalMillis: interval, exportTimeoutMillis: timeoutMillis,
      })], views: [{ instrumentName: "*", aggregationCardinalityLimit: 1000 }],
    }) : undefined;
    const logs = logProcessors.length ? new LoggerProvider({ resource, processors: logProcessors }) : undefined;
    if (logs) logsApi.setGlobalLoggerProvider(logs);
    // Baggage is extracted so allowlisted eval.* keys can label spans (evalBaggageAttributes); nothing injects it outbound.
    traces.register({ contextManager: new AsyncLocalStorageContextManager(),
      propagator: new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }) });
    setLangfuseTracerProvider(traces);
    processState[runtimeKey] = { traces, metrics, logs, otlpLogs: Boolean(logsOptions), nativeAiTelemetry: options.nativeAiTelemetry,
      operationDuration: metrics?.getMeter("docslurp.operations").createHistogram("docslurp.operation.duration", { unit: "s" }),
      dependencyDuration: metrics?.getMeter("docslurp.dependencies").createHistogram("docslurp.dependency.duration", { unit: "s" }),
      httpDuration: metrics?.getMeter("docslurp.http").createHistogram("http.server.request.duration", { unit: "s" }),
    };
    if (metrics) registerRuntimeMetrics(metrics);
    process.once("beforeExit", () => { void shutdownObservability(); });
    console.info(`[observability] enabled destinations=${destinations.join(",") || "none"}`);
    return true;
  } catch (error) {
    initializationFailed = true;
    console.warn("[observability] initialization failed; application continues without telemetry", JSON.stringify(exceptionDetails(error)));
    return false;
  }
}

function registerRuntimeMetrics(provider: MeterProvider): void {
  const meter = provider.getMeter("docslurp.runtime");
  meter.createObservableGauge("process.memory.usage", { unit: "By" }).addCallback(result => {
    const memory = process.memoryUsage();
    for (const [type, value] of Object.entries({ resident_set: memory.rss, heap_used: memory.heapUsed, external: memory.external }))
      result.observe(value, { "memory.type": type });
  });
  meter.createObservableCounter("process.cpu.time", { unit: "s" }).addCallback(result => {
    const cpu = process.cpuUsage();
    result.observe(cpu.user / 1e6, { "cpu.mode": "user" });
    result.observe(cpu.system / 1e6, { "cpu.mode": "system" });
  });
  meter.createObservableGauge("process.uptime", { unit: "s" }).addCallback(result => result.observe(process.uptime()));
}

export async function flushObservability(): Promise<void> {
  const runtime = getRuntime();
  if (!runtime || runtime.shutdown) return;
  await Promise.allSettled([() => runtime.traces.forceFlush(), () => runtime.metrics?.forceFlush({ timeoutMillis }), () => runtime.logs?.forceFlush({ timeoutMillis })].map(run => Promise.resolve().then(run)));
}

export async function shutdownObservability(): Promise<void> {
  const runtime = getRuntime();
  if (!runtime) return;
  runtime.shutdown ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([() => runtime.traces.shutdown(), () => runtime.metrics?.shutdown(), () => runtime.logs?.shutdown()].map(run => Promise.resolve().then(run))),
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMillis); }),
    ]);
    if (timer) clearTimeout(timer);
  })();
  await runtime.shutdown;
}

/** API processes only. Temporal owns activity drain and calls shutdown afterwards. */
export function installObservabilitySignalHandlers(): void {
  const runtime = getRuntime();
  if (!runtime || runtime.signalsInstalled) return;
  runtime.signalsInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    void shutdownObservability().finally(() => process.kill(process.pid, signal));
  });
}

/** True when application logs reach an OTLP collector (SigNoz), so stdout copies would duplicate them. */
export const exportsOtlpLogs = () => Boolean(getRuntime()?.otlpLogs && !getRuntime()?.shutdown);

/**
 * `eventName` is the stable, queryable identifier; `body` is the human-readable
 * line shown in log lists. Without an `eventName`, `body` doubles as both.
 */
export function emitTelemetryLog(args: { severityText: "info" | "warn" | "error"; body: string; eventName?: string; attributes?: Attributes }): void {
  const runtime = getRuntime();
  if (!runtime || runtime.shutdown) return;
  bestEffort(() => runtime.logs?.getLogger("docslurp.application").emit({
    severityNumber: args.severityText === "error" ? 17 : args.severityText === "warn" ? 13 : 9,
    severityText: args.severityText.toUpperCase(), body: args.body.slice(0, 4000),
    ...(args.eventName ? { eventName: args.eventName } : {}),
    // Mirrored as an attribute: SigNoz filters on attributes, not the LogRecord event_name field.
    attributes: safeAttributes({ ...(args.attributes ?? {}), ...(args.eventName ? { "event.name": args.eventName } : {}) }),
    context: context.active(),
  }));
}

/** Tag the span active in this context (for example the per-document worker span) so SigNoz can filter on it. */
export function setActiveSpanAttributes(attributes: Attributes): void {
  const active = trace.getSpan(context.active());
  if (!active) return;
  bestEffort(() => active.setAttributes(safeAttributes(attributes)));
}

/** `error` is the failure of an "error" outcome; its type, status and (when safe) message go to telemetry. */
export function observationTelemetry(name: string, type: string, durationSeconds: number, outcome: "ok" | "error" | "cancelled", metadata: Record<string, unknown>, error?: unknown): void {
  const failed = outcome === "error";
  const runtime = getRuntime();
  if (!runtime || runtime.shutdown) return;
  const attributes = { "docslurp.operation.name": name.slice(0, 200), "docslurp.operation.type": type, "error.type": failed ? "Error" : "none", "docslurp.outcome": outcome };
  bestEffort(() => runtime.operationDuration?.record(durationSeconds, attributes));
  const correlations = Object.fromEntries(Object.entries(metadata).filter(([key, value]) => correlationKeys.has(key) && typeof value === "string").map(([key, value]) => [`docslurp.${key}`, value as string]));
  const media = Object.fromEntries(Object.entries(metadata).filter(([key, value]) =>
    ["provider", "model", "mediaJobId", "leaseId", "resourceId", "providerRequestId", "costState"].includes(key) && typeof value === "string")
    .map(([key, value]) => [`docslurp.media.${key}`, value as string]));
  const active = trace.getSpan(context.active());
  // Retrieval run by the chat search agent links back to its conversation.
  const chat = typeof metadata.chatSessionId === "string" ? { "docslurp.chat.session_id": metadata.chatSessionId } : {};
  for (const [key, value] of Object.entries({ ...correlations, ...media, ...chat })) bestEffort(() => active?.setAttribute(key, value));
  let errorAttributes: ReturnType<typeof operationErrorAttributes> | undefined;
  if (failed && error !== undefined) {
    try { errorAttributes = operationErrorAttributes(error); }
    catch { errorAttributes = { "exception.type": "Error" }; }
  }
  if (errorAttributes) bestEffort(() => active?.setAttributes(spanSafeErrorAttributes(errorAttributes)));
  // Rich diagnostics belong to the configured OTLP log sink only. Spans and
  // analytics processors retain the existing restricted operation attributes.
  const details = failed && runtime.otlpLogs ? exceptionDetails(error) : undefined;
  if (outcome !== "ok" || name.startsWith("worker.stage.")) emitTelemetryLog({
    eventName: "docslurp.operation.completed", severityText: failed ? "error" : "info",
    body: `${name.slice(0, 200)} ${failed ? "failed" : outcome === "cancelled" ? "cancelled" : "completed"} in ${Math.round(durationSeconds * 1000)}ms`
      + (errorAttributes ? ` ${operationErrorSummary(errorAttributes)}` : ""),
    attributes: { ...attributes, ...correlations, ...errorAttributes, ...(failed ? { ...media, ...chat } : {}),
      ...(details ? {
        "exception.message": String(details.message ?? errorAttributes?.["exception.message"] ?? ""),
        "exception.stacktrace": String(details.stacktrace ?? ""),
        "exception.details": JSON.stringify(details),
        ...(details.code !== undefined && !errorAttributes?.["docslurp.error.code"] ? { "docslurp.error.code": String(details.code) } : {}),
      } : {}), duration_ms: Math.round(durationSeconds * 1000) },
  });
}

export function recordHttpTelemetry(method: string, route: string, status: number, durationSeconds: number): void {
  const runtime = getRuntime();
  if (!runtime || runtime.shutdown) return;
  const attributes = { "http.request.method": method, "http.route": route, "http.response.status_code": status };
  bestEffort(() => runtime.httpDuration?.record(durationSeconds, attributes));
}

/**
 * The context an HTTP server span starts in. Trusted: the inbound trace.
 * Untrusted: the inbound baggage without its span (a new root), plus a link
 * to the inbound span when it is valid.
 */
export function httpSpanParent(headers: Record<string, string>, trusted: boolean): { parent: ReturnType<typeof propagation.extract>; links: Array<{ context: NonNullable<ReturnType<typeof trace.getSpanContext>> }> } {
  const extracted = propagation.extract(ROOT_CONTEXT, headers);
  if (trusted) return { parent: extracted, links: [] };
  const inbound = trace.getSpanContext(extracted);
  return { parent: trace.deleteSpan(extracted), links: inbound && trace.isSpanContextValid(inbound) ? [{ context: inbound }] : [] };
}

export async function withHttpSpan<T>(options: {
  method: string;
  route: string;
  headers: Record<string, string>;
  status: () => number;
  /** Read when the request ends, once auth has resolved who made it: request, user, org, key and route ids. */
  attributes?: () => Attributes;
  /** An error the framework turned into a response (Hono onError), so the span still records it. */
  error?: () => unknown;
  /**
   * Join the caller's trace (and adopt its sampled flag). Off for untrusted
   * callers: the request starts a new root span, sampled by our own sampler,
   * that links to the inbound span. Baggage is kept either way.
   */
  trustInboundParent?: boolean;
}, run: () => Promise<T>): Promise<T> {
  if (!initializeObservability({ serviceName: "docslurp-api" })) return run();
  let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  let invoked = false;
  try {
    const { parent, links } = httpSpanParent(options.headers, options.trustInboundParent !== false);
    await getRuntime()!.traces.getTracer("docslurp.http").startActiveSpan(`${options.method} ${options.route}`, {
      kind: SpanKind.SERVER, attributes: { "http.request.method": options.method, "http.route": options.route }, links,
    }, parent, async span => {
      const started = performance.now();
      invoked = true;
      try { outcome = { ok: true, value: await run() }; }
      catch (error) { outcome = { ok: false, error }; }
      finally {
        bestEffort(() => {
          const status = outcome?.ok === false ? 500 : options.status();
          span.setAttribute("http.response.status_code", status);
          const handled = outcome?.ok === false ? outcome.error : options.error?.();
          if (handled && status >= 500) recordSpanError(span, handled);
          else if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
          if (status >= 500) span.setAttribute("error.type", "Error");
          recordHttpTelemetry(options.method, options.route, status, (performance.now() - started) / 1000);
        });
        // Separate, so a failing attributes hook never costs the span its status or metrics.
        if (options.attributes) bestEffort(() => span.setAttributes(safeAttributes(options.attributes!())));
        bestEffort(() => span.end());
      }
    });
  } catch (error) {
    if (!invoked) return run();
    if (!outcome) throw error;
  }
  if (!outcome) throw new Error("HTTP callback did not complete");
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * One pass of a background loop (timer tick or LISTEN drain) as its own root
 * span, so its dependency spans share one named trace instead of each starting
 * an anonymous one, and never attach to the request that created the timer.
 */
export async function withBackgroundSpan<T>(task: string, run: () => Promise<T>): Promise<T> {
  let span: ReturnType<ReturnType<NodeTracerProvider["getTracer"]>["startSpan"]> | undefined;
  try {
    span = getRuntime()?.traces.getTracer("docslurp.background").startSpan(task, {
      kind: SpanKind.INTERNAL, root: true, attributes: { "docslurp.background.task": task },
    }, ROOT_CONTEXT);
  } catch { /* Best effort. */ }
  if (!span) return run();
  const active = span;
  try {
    return await context.with(trace.setSpan(ROOT_CONTEXT, active), run);
  } catch (error) {
    bestEffort(() => {
      active.setStatus({ code: SpanStatusCode.ERROR });
      active.setAttribute("error.type", error instanceof Error ? error.name : "Error");
    });
    throw error;
  } finally {
    bestEffort(() => active.end());
  }
}

/** IDs stay on logs/spans; media metric labels are bounded provider/model categories. */
export function recordMediaTelemetry(args: { provider: string; model: string; operation: string; outcome: string;
  durationSeconds: number; audioSeconds?: number; costUsd?: number; costSource?: string; candidateFrames?: number; selectedFrames?: number; inputTokens?: number; outputTokens?: number }): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.media");
  if (!meter) return;
  const labels = { provider: args.provider, model: args.model, operation: args.operation, outcome: args.outcome };
  bestEffort(() => {
    meter.createCounter("docslurp.media.requests").add(1, labels);
    meter.createHistogram("docslurp.media.duration", { unit: "s" }).record(args.durationSeconds, labels);
    for (const [name, value] of Object.entries({ candidates: args.candidateFrames, frames: args.selectedFrames, input_tokens: args.inputTokens, output_tokens: args.outputTokens })) {
      if (value !== undefined) meter.createCounter(`docslurp.media.${name}`).add(value, labels);
    }
    if (args.audioSeconds !== undefined) meter.createCounter("docslurp.media.audio", { unit: "s" }).add(args.audioSeconds, labels);
    if (args.costUsd !== undefined) meter.createCounter("docslurp.media.cost", { unit: "USD" }).add(args.costUsd,
      { ...labels, costSource: args.costSource ?? "estimate" });
  });
}

/**
 * One retry of a model call (`withObservedAiRetries`): `docslurp.ai.call_retries{provider, operation, status}`, status
 * the failed attempt's HTTP status or `network`. Bounded labels only.
 */
export function recordAiCallRetryTelemetry(args: { provider: string; operation: string; status: number | null }): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.ai");
  if (!meter) return;
  bestEffort(() => meter.createCounter("docslurp.ai.call_retries", { unit: "{retry}" }).add(1,
    { provider: args.provider, operation: args.operation, status: args.status === null ? "network" : String(args.status) }));
}

/** A model call that was retried, once it ends: `docslurp.ai.retried_calls{provider, operation, outcome}` (`succeeded`, `failed`). */
export function recordAiRetriedCallTelemetry(args: { provider: string; operation: string; outcome: "succeeded" | "failed" }): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.ai");
  if (!meter) return;
  bestEffort(() => meter.createCounter("docslurp.ai.retried_calls", { unit: "{call}" }).add(1, { provider: args.provider, operation: args.operation, outcome: args.outcome }));
}

/**
 * Chat answer failover, by outcome: `docslurp.chat.answer_failover{outcome}`. `attempted` (the first model failed before
 * any text), `refused` (no failover model kept the margin), `unavailable` (none configured), `succeeded`, `exhausted`.
 */
export function recordChatAnswerFailoverTelemetry(outcome: "attempted" | "refused" | "unavailable" | "succeeded" | "exhausted"): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.chat");
  if (!meter) return;
  bestEffort(() => meter.createCounter("docslurp.chat.answer_failover", { unit: "{failover}" }).add(1, { outcome }));
}

/** Add an event to the active span (no-op without one). Attributes are made span-safe like every other attribute. */
export function addActiveSpanEvent(name: string, attributes: Attributes): void {
  const active = trace.getSpan(context.active());
  if (!active) return;
  bestEffort(() => active.addEvent(name, safeAttributes(attributes)));
}

/**
 * Provider usage the worker could not record on a run's usage ledger (no stage context to hold it), so it never reaches
 * `usage_events`: a counter and its provider cost, for the loss alert. Labels are bounded provider/model/metric categories.
 */
export function recordUnrecordedUsageTelemetry(args: { provider: string; model: string; metric: string; costCents: number; reason: string }): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.usage");
  if (!meter) return;
  const labels = { provider: args.provider, model: args.model, metric: args.metric, reason: args.reason };
  bestEffort(() => {
    meter.createCounter("docslurp.usage.unrecorded").add(1, labels);
    if (args.costCents > 0) meter.createCounter("docslurp.usage.unrecorded_cost", { unit: "cents" }).add(args.costCents, labels);
  });
}

/**
 * Provider cost of usage events once they are persisted, as a counter in cents: `docslurp.usage.provider_cost`, plus
 * `docslurp.usage.events` for their count. Labels are bounded categories: `provider`, `metric`, `stage`
 * (usageCostStage), `cost_class` (`model` or `compute`) and `cost_source` (`provider` for a provider-reported charge,
 * else `estimate`). Credits (price-card unit charges) are not counted here; settled credits against cost are the
 * `docslurp.billing.*` counters. Call it after the write commits so retried checkpoints are not counted twice.
 */
export function recordUsageCostTelemetry(events: readonly UsageCostEvent[]): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.usage");
  if (!meter || events.length === 0) return;
  bestEffort(() => {
    const cost = meter.createCounter("docslurp.usage.provider_cost", { unit: "cents" });
    const count = meter.createCounter("docslurp.usage.events");
    for (const event of events) {
      const costClass = usageCostClass(event);
      if (costClass === "credit") continue;
      const source = event.metadata?.costSource;
      const labels = {
        provider: boundedLabel(event.provider),
        metric: boundedLabel(event.metric ?? "unknown"),
        stage: usageCostStage(event),
        cost_class: costClass,
        cost_source: source === "provider" ? "provider" : "estimate",
      };
      count.add(1, labels);
      const cents = usageProviderCostCents(event);
      if (cents > 0) cost.add(cents, labels);
    }
  });
}

/** A label value from a provider or metric name: lowercase identifier characters only, at most 64 of them. */
function boundedLabel(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_.:/-]/g, "_").slice(0, 64);
  return cleaned || "unknown";
}

/**
 * Figure resume, audit and GC signals (docs/extraction/doppler-figures.md): emitted on the OTel meter directly, so they
 * reach SigNoz from background timers that have no per-document perf context. `kind: "gauge"` records the current value
 * (backlog, oldest age); counters add. Labels are bounded categories (outcome, reason), never ids.
 */
export function recordFigureTelemetry(name: string, value: number, labels: Record<string, string> = {}, kind: "counter" | "gauge" = "counter", unit?: string): void {
  if (!/^[a-z0-9_.]{1,64}$/.test(name) || !Number.isFinite(value)) return;
  const meter = getRuntime()?.metrics?.getMeter("docslurp.figures");
  if (!meter) return;
  bestEffort(() => {
    const options = unit ? { unit } : undefined;
    if (kind === "gauge") meter.createGauge(`docslurp.figures.${name}`, options).record(value, labels);
    else meter.createCounter(`docslurp.figures.${name}`, options).add(value, labels);
  });
}

/** Seconds: sub-second first-page times through multi-hour big-document runs. The SDK default starts at 5 s. */
const PIPELINE_DURATION_BUCKETS = [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 14400];
const PIPELINE_RATE_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

/**
 * Product pipeline signals (run milestones, outcomes, page routing): emitted on the OTel meter directly, as
 * `docslurp.<name>`. `duration` records seconds and `rate` a per-minute throughput, both as histograms; `counter` adds.
 * Labels are bounded categories (milestone, stage, outcome, reason, page-count bucket), never ids.
 */
export function recordPipelineTelemetry(name: string, value: number, labels: Record<string, string> = {},
  kind: "counter" | "duration" | "rate" = "counter"): void {
  if (!/^[a-z0-9_.]{1,64}$/.test(name) || !Number.isFinite(value) || value < 0) return;
  const meter = getRuntime()?.metrics?.getMeter("docslurp.pipeline");
  if (!meter) return;
  // Bounded categories only: a value that is not a short plain token (an id, a file name, free text) becomes "other".
  for (const key of Object.keys(labels)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$/.test(labels[key]!)) labels = { ...labels, [key]: "other" };
  }
  bestEffort(() => {
    if (kind === "counter") meter.createCounter(`docslurp.${name}`).add(value, labels);
    else meter.createHistogram(`docslurp.${name}`, kind === "duration"
      ? { unit: "s", advice: { explicitBucketBoundaries: PIPELINE_DURATION_BUCKETS } }
      : { unit: "{page}/min", advice: { explicitBucketBoundaries: PIPELINE_RATE_BUCKETS } }).record(value, labels);
  });
}

/** Page-count bucket for metric labels: bounded, and wide enough to tell a one-pager from a 10,000-page upload. */
export function pageCountBucket(pages: number): string {
  if (!Number.isFinite(pages) || pages < 1) return "unknown";
  if (pages === 1) return "1";
  if (pages <= 10) return "2-10";
  if (pages <= 100) return "11-100";
  if (pages <= 1000) return "101-1000";
  return "1001+";
}

const dependencyScopeKey = createContextKey("docslurp.dependency.scope");
export function withDependencyScope<T>(scope: Record<string, unknown>, run: () => T): T {
  return context.with(context.active().setValue(dependencyScopeKey, scope), run);
}

/**
 * Dependency timing span. Metrics stay low-cardinality (type, operation,
 * provider, phase); spans carry what support needs: correlation ids from the
 * dependency scope plus whatever the caller adds (parameterized SQL, call site).
 * Never keys, request bodies or parameter values.
 */
export function startDependencySpan(name: string, attributes: Attributes) {
  const started = performance.now();
  const scope = context.active().getValue(dependencyScopeKey) as Record<string, unknown> | undefined;
  const correlation = Object.fromEntries(Object.entries(scope ?? {}).filter(([key, value]) =>
    ["requestId", "runId", "documentId", "projectId", "orgId", "sessionId", "stageName"].includes(key) && typeof value === "string")
    .map(([key, value]) => [`docslurp.${key}`, value as string]));
  attributes = { ...correlation, ...attributes };
  const runtime = getRuntime();
  let span: ReturnType<ReturnType<NodeTracerProvider["getTracer"]>["startSpan"]> | undefined;
  try { span = runtime?.traces.getTracer("docslurp.dependencies").startSpan(name, { kind: SpanKind.CLIENT, attributes: safeAttributes(attributes) }); } catch { /* Best effort. */ }
  const parent = context.active();
  const active = span ? trace.setSpan(parent, span) : parent;
  let ended = false;
  return {
    run<T>(callback: () => T): T { return context.with(active, callback); },
    set(values: Attributes): void { bestEffort(() => span?.setAttributes(safeAttributes(values))); },
    end(error?: unknown): void {
      if (ended) return;
      ended = true;
      bestEffort(() => {
        const errorType = error instanceof Error ? error.name : error ? "Error" : undefined;
        if (errorType) { recordSpanError(span, error); span?.setAttribute("error.type", errorType); }
        // IDs, server names and model names belong on spans, never metric labels.
        const labels = Object.fromEntries(Object.entries(attributes).filter(([key]) =>
          ["docslurp.dependency.type", "docslurp.dependency.operation", "docslurp.dependency.provider", "docslurp.dependency.phase"].includes(key)));
        runtime?.dependencyDuration?.record((performance.now() - started) / 1000, { ...labels, "error.type": errorType ?? "none" });
      });
      bestEffort(() => span?.end());
    },
  };
}

export async function withDependencySpan<T>(name: string, attributes: Attributes, run: () => Promise<T>): Promise<T> {
  const span = startDependencySpan(name, attributes);
  try { return await span.run(run); }
  catch (error) { span.end(error); throw error; }
  finally { span.end(); }
}

/** A span the caller ends explicitly; every method is a no-op when tracing is off. */
export interface TelemetrySpan {
  run<T>(callback: () => T): T;
  set(values: Attributes): void;
  end(error?: unknown): void;
}

/**
 * Application span on a `docslurp.*` tracer (GenAI agent, model step and tool
 * spans). The parent is `options.parent` when given, else the active context.
 * Attributes must be ids, counts and enums, never prompt, answer or document
 * text; the OTLP exporter still strips credentials and content keys.
 */
export function startTelemetrySpan(tracerName: string, name: string, attributes: Attributes,
  options: { parent?: TelemetrySpan; kind?: "internal" | "client" } = {}): TelemetrySpan {
  const runtime = getRuntime();
  let span: ReturnType<ReturnType<NodeTracerProvider["getTracer"]>["startSpan"]> | undefined;
  const parent = options.parent ? options.parent.run(() => context.active()) : context.active();
  try {
    if (runtime && !runtime.shutdown) span = runtime.traces.getTracer(tracerName).startSpan(name, {
      kind: options.kind === "client" ? SpanKind.CLIENT : SpanKind.INTERNAL, attributes: safeAttributes(attributes) }, parent);
  } catch { /* Best effort. */ }
  const active = span ? trace.setSpan(parent, span) : parent;
  let ended = false;
  return {
    run<T>(callback: () => T): T { return context.with(active, callback); },
    set(values: Attributes): void { bestEffort(() => span?.setAttributes(safeAttributes(values))); },
    end(error?: unknown): void {
      if (ended) return;
      ended = true;
      // A caller giving up (Stop, disconnect) ends the span with its own outcome, not an ERROR status.
      if (error && isCancellation(error)) bestEffort(() => span?.setAttribute("docslurp.outcome", "cancelled"));
      else if (error) bestEffort(() => {
        recordSpanError(span, error);
        span?.setAttribute("error.type", error instanceof Error ? error.name : String(error).slice(0, 64));
      });
      bestEffort(() => span?.end());
    },
  };
}

/** Low-cardinality chat agent metrics: model ids, tool names and stop reasons only, never ids. */
export function recordChatAgentTelemetry(args: { model: string; stopReason: string; durationSeconds: number;
  toolCalls: Readonly<Record<string, number>>; firstTextSeconds?: number }): void {
  const meter = getRuntime()?.metrics?.getMeter("docslurp.chat");
  if (!meter) return;
  bestEffort(() => {
    meter.createHistogram("docslurp.chat.agent.duration", { unit: "s" }).record(args.durationSeconds,
      { "gen_ai.request.model": args.model, "docslurp.chat.stop_reason": args.stopReason });
    if (args.firstTextSeconds !== undefined && Number.isFinite(args.firstTextSeconds)) {
      meter.createHistogram("docslurp.chat.agent.first_text", { unit: "s", advice: { explicitBucketBoundaries: [0.25, 0.5, 1, 2, 3, 5, 8, 13, 20, 30, 60] } })
        .record(Math.max(0, args.firstTextSeconds), { "gen_ai.request.model": args.model });
    }
    const counter = meter.createCounter("docslurp.chat.agent.tool_calls");
    for (const [tool, count] of Object.entries(args.toolCalls)) {
      if (count > 0) counter.add(count, { "gen_ai.request.model": args.model, "gen_ai.tool.name": tool });
    }
  });
}

/** Client-supplied W3C baggage keys copied onto agent spans, so eval harnesses can join runs to traces. */
export const EVAL_BAGGAGE_KEYS = ["eval.run_id", "eval.case_id", "eval.model", "eval.arm"] as const;

/** Allowlisted `eval.*` baggage from the active context, each value capped at 128 characters. */
export function evalBaggageAttributes(): Record<string, string> {
  const attributes: Record<string, string> = {};
  bestEffort(() => {
    const baggage = propagation.getBaggage(context.active());
    for (const key of EVAL_BAGGAGE_KEYS) {
      const value = baggage?.getEntry(key)?.value;
      if (typeof value === "string" && value) attributes[key] = value.slice(0, 128);
    }
  });
  return attributes;
}

/** W3C `traceparent` of the active sampled-or-not span, for response headers; null without a valid span. */
export function activeTraceparent(): string | null {
  const span = trace.getSpan(context.active());
  const spanContext = span?.spanContext();
  if (!spanContext || !trace.isSpanContextValid(spanContext)) return null;
  return `00-${spanContext.traceId}-${spanContext.spanId}-${(spanContext.traceFlags & 1).toString(16).padStart(2, "0")}`;
}
