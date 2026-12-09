/*
 * Worker startup preflight: the configuration checks the worker runs before it takes work, and nothing else.
 *
 * A deployment runs this on a new worker image, with the production environment and secrets, before it migrates the
 * database: a configuration the new worker would refuse at startup then blocks the release instead of crash-looping the
 * fleet after the schema has moved. Entry point: `node worker/dist/temporal/preflight-main.js` (exit 0 = would start).
 *
 * It must never act: no Temporal connection or polling, no database connection (the database may still be on the
 * previous schema), no migrations, schedulers, maintenance sweeps, webhook or outbox drains, and no writes for any
 * tenant. Checks that need the database (the vision ledger schema) are reported as skipped. This module deliberately
 * imports none of the store, Temporal or scheduler modules; `preflight.test.ts` holds it to that.
 */
import { sandboxedPdfConfigured } from "@docslurp/shared";

import { loadExtractorPlugins } from "../extractors/plugins.js";
import { initializeCapabilityPools } from "../lib/capability-pools.js";
import { verifyOpenAiResidency } from "../lib/openai-residency-probe.js";
import type { CapabilityPools, OpenAiResidency } from "@docslurp/shared";
import { configureWorkerExtractorIdAliases } from "../extractors/registry.js";
import { assertNativePdfEngineAtStartup } from "../native-pdf/loader.js";
import { ocrLanguageSettingFromEnv } from "../ocr/languages.js";
import { assertOcrConfiguration } from "../ocr/mode.js";
import { rasterUploadLongEdge, visionImageMaxBytes, visionPageRenderTarget } from "../lib/raster-fit.js";
import { pinnedOcrModels } from "../ocr/models.js";
import { initializeParserSandbox } from "../sandbox/startup.js";
import { assertServiceProfileRuntime, vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { assertNoUnsafeOverrides } from "../lib/unsafe-overrides.js";
import { assertWorkerOperatorConfig } from "../lib/operator-config.js";

export interface PreflightStepResult {
  step: string;
  status: "passed" | "skipped";
  detail: string;
}

export class WorkerPreflightError extends Error {
  constructor(readonly step: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WorkerPreflightError";
  }
}

export interface WorkerPreflightDeps {
  initializeParserSandbox: typeof initializeParserSandbox;
  loadExtractorPlugins: (env: NodeJS.ProcessEnv) => Promise<readonly unknown[]>;
  configureWorkerExtractorIdAliases: (env: NodeJS.ProcessEnv) => ReadonlyMap<string, string>;
  assertOcrConfiguration: (env: NodeJS.ProcessEnv) => string;
  pinnedOcrModels: (env: NodeJS.ProcessEnv) => ReadonlyMap<string, string>;
  assertNativePdfEngineAtStartup: (env: NodeJS.ProcessEnv) => Promise<unknown>;
  initializeCapabilityPools: (env: NodeJS.ProcessEnv, log: (line: string) => void) => CapabilityPools;
  verifyOpenAiResidency: (env: NodeJS.ProcessEnv) => Promise<OpenAiResidency | null>;
  platform: NodeJS.Platform;
}

const defaultDeps: WorkerPreflightDeps = {
  initializeParserSandbox,
  loadExtractorPlugins: (env) => loadExtractorPlugins(env),
  configureWorkerExtractorIdAliases,
  assertOcrConfiguration,
  pinnedOcrModels,
  assertNativePdfEngineAtStartup,
  initializeCapabilityPools,
  verifyOpenAiResidency: (env) => verifyOpenAiResidency(env),
  platform: process.platform,
};

/** Checks the database would need; preflight never connects, so these are always reported as skipped. */
export const PREFLIGHT_SKIPPED_DATABASE_CHECKS = ["vision ledger schema (migration 0101)"] as const;

/**
 * Run the startup configuration checks in the worker's order. Throws `WorkerPreflightError` naming the first failing
 * step; returns one result per step otherwise.
 */
export async function runWorkerPreflight(env: NodeJS.ProcessEnv = process.env, deps: Partial<WorkerPreflightDeps> = {}): Promise<PreflightStepResult[]> {
  const d = { ...defaultDeps, ...deps };
  const results: PreflightStepResult[] = [];
  const step = async (name: string, run: () => Promise<string> | string) => {
    try {
      results.push({ step: name, status: "passed", detail: await run() });
    } catch (error) {
      throw new WorkerPreflightError(name, error instanceof Error ? error.message : String(error), { cause: error });
    }
  };

  // First: the operator config sets variables every later check reads (DOCSLURP_OPERATOR_CONFIG).
  await step("operator config", () => {
    const state = assertWorkerOperatorConfig(env);
    return state.path ? `path=${state.path} digest=${state.digest}` : "unset (code defaults)";
  });
  await step("runtime environment", () => {
    assertServiceProfileRuntime(env);
    assertNoUnsafeOverrides(env);
    return `NODE_ENV=${env.NODE_ENV?.trim() || "unset"} vmOnlyParsing=${vmOnlyParsing(env)}`;
  });
  await step("parser sandbox", async () => {
    const sandbox = await d.initializeParserSandbox(env, d.platform);
    return `provider=${sandbox.provider.id}`;
  });
  // Plugin load checks each plugin's API version and refuses an unknown DOCSLURP_PDF_EXTRACTOR or a VM selection
  // without a provider.
  await step("extractor plugins", async () => {
    const plugins = await d.loadExtractorPlugins(env);
    return `plugins=${plugins.length} vmPdf=${sandboxedPdfConfigured(env) ? "selected" : "off"}`;
  });
  await step("extractor id aliases", () => `aliases=${d.configureWorkerExtractorIdAliases(env).size}`);
  // Mode, profile, provider presence and the provider's own configuration (for a VM provider: image, protocol, credentials).
  let mode = "";
  await step("ocr configuration", () => {
    mode = d.assertOcrConfiguration(env);
    return `mode=${mode} language=${ocrLanguageSettingFromEnv(env)}`;
  });
  // The model image bounds and the PDF page render target every vision stage reads per document: a typo fails here, not
  // inside each document's stage.
  await step("vision page render", () => {
    const maxBytes = visionImageMaxBytes(env);
    const hardEdge = rasterUploadLongEdge(undefined, env);
    const target = visionPageRenderTarget(undefined, env);
    const render = target ? `target edge=${target.longEdgePx} format=${target.format}${target.format === "jpeg" ? ` quality=${target.jpegQuality}` : ""}` : "legacy";
    return `${render} maxBytes=${maxBytes} maxEdge=${hardEdge}`;
  });
  if (mode === "vm" || mode === "local") {
    await step("ocr model pins", () => {
      const models = d.pinnedOcrModels(env);
      if (models.size === 0) throw new Error("the OCR model manifest pins no models");
      return `models=${models.size}`;
    });
  } else {
    results.push({ step: "ocr model pins", status: "skipped", detail: `mode=${mode} runs no pinned models` });
  }
  // The same pool resolution and region checks worker startup runs (lib/capability-pools.ts): a deploy whose workers
  // would refuse to start fails here first.
  // OpenAI data residency: the key's project geography, probed once as worker startup does. Only a malformed attestation
  // or an empty key fails; an unverified key leaves GPT-6 Luna on OpenRouter, as the worker would.
  await step("openai residency", async () => {
    if (!env.OPENAI_DATA_RESIDENCY?.trim()) return "unset";
    const verified = await d.verifyOpenAiResidency(env);
    return verified ? `verified region=${verified.region}` : "not verified (GPT-6 Luna stays on OpenRouter)";
  });
  await step("capability pools", () => {
    const pools = d.initializeCapabilityPools(env, () => undefined);
    return `text=${pools.text.length} ocr=${pools.ocr.length} vision=${pools.vision.length}`;
  });
  await step("native pdf engine", async () => {
    await d.assertNativePdfEngineAtStartup(env);
    return "ok";
  });
  for (const check of PREFLIGHT_SKIPPED_DATABASE_CHECKS) {
    results.push({ step: check, status: "skipped", detail: "needs the database; preflight never connects" });
  }
  return results;
}
