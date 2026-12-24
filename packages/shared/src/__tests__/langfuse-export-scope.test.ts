import { expect, it } from "vitest";
import { langfuseExportsSpan } from "../telemetry.js";

const span = (scope: string, attributes: Record<string, string> = {}) => ({ instrumentationScope: { name: scope }, attributes });

it("sends model-call spans to Langfuse and keeps plain database, storage, HTTP and background spans in SigNoz only", () => {
  for (const scope of ["docslurp.dependencies", "docslurp.background", "docslurp.http"]) {
    expect(langfuseExportsSpan(span(scope, { "db.system": "postgresql" })), scope).toBe(false);
    // The processor stamps these on every span before the filter runs.
    expect(langfuseExportsSpan(span(scope, { "db.system": "postgresql", "langfuse.environment": "production", "langfuse.release": "r1" })), scope).toBe(false);
    expect(langfuseExportsSpan(span(scope, { "gen_ai.request.model": "synthetic/model" })), scope).toBe(true);
    expect(langfuseExportsSpan(span(scope, { "langfuse.observation.type": "generation" })), scope).toBe(true);
    expect(langfuseExportsSpan(span(scope, { "docslurp.usage.event_id": "usage-1" })), scope).toBe(true);
  }
  expect(langfuseExportsSpan(span("docslurp.chat"))).toBe(true);
  expect(langfuseExportsSpan(span("docslurp.search"))).toBe(true);
  expect(langfuseExportsSpan(span("langfuse-sdk"))).toBe(true);
  expect(langfuseExportsSpan(span("@opentelemetry/instrumentation-pg"))).toBe(false);
});
