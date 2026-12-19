import { validateGeoAnnotations } from "./geo.js";
import { z } from "zod";
import { migrateStoredModelSettings } from "./stored-model-settings.js";
import { dropRetiredExtractorIds, normalizeDocumentExtractionAliases } from "./extractor-aliases.js";
import { DEFAULT_QUALITY_MODE, migrateLegacyQualitySettings, qualityModeSchema } from "./quality.js";
import { defaultPipelineLadder, effectiveLadder, pipelineLadderSchema } from "./auto-ladder.js";
import {
  defaultDocumentExtractionConfig,
  documentExtractionConfigSchema,
  sanitizeStoredDocumentExtraction,
} from "./extraction.js";
import {
  defaultEmbeddingConfig,
  defaultVisionConfig,
  embeddingConfigSchema,
  embeddingProfileCatalog,
  visionProfileCatalog,
  retiredVisionProfile,
  type VisionProfileKey,
  inferenceLaneSchema,
  vectorBackendSchema,
  visionConfigSchema,
  embeddingModelCatalogByUri,
  llmModelUriSchema,
  visionModelCatalog,
  visionModelRefusal,
  visionModelUriProblem,
  parseLlmModelUri,
} from "./embedding.js";
import { storedModelEndpointRefusal, isLocalServerModelUri } from "./model-endpoints.js";
import { isProviderCallAllowed } from "./privacy.js";
import { piiPatternTypeSchema, piiPolicyActionSchema, type PiiPatternType } from "./pii.js";
import { decisionFormatSchema, routingObjectiveSchema } from "./page-routing.js";
import {
  indexingModeSchema,
  materializationPolicyOverridesSchema,
} from "./deferred-indexing.js";
import { isPrivateModelUri, parsePrivateModelUri } from "./private-endpoints.js";
import { normalizeHostedModelRef } from "./model-uri.js";
import { chartExportConfigSchema, defaultChartExportConfig, upgradeStoredPipelineChartExport } from "./chart-export.js";
import { convertExtractionConfigInput, ExtractionConfigConflictError, isVisualsLevel, normalizeQualityLevel, qualityLevelOfPipeline, UnsupportedConfigVersionError } from "./extraction-config.js";
import {
  defaultSummaryTreePipelineConfig,
  summaryTreeEnabled,
  summaryTreePipelineConfigSchema,
  summaryTreeVectorProblem,
} from "./summary-tree.js";

/**
 * The text embedded before each chunk:
 * - `structural`: Document, Section and Pages lines (no model call). Every project embeds this unless preambles are off.
 * - `none`: the chunk text alone.
 * - `contextual`: retired 2026-12-01 (it added a model-written Context line per document). Still accepted on input so
 *   older clients are not refused, and resolved as `structural`, as is every stored config that predates `chunkPreamble`
 *   with `contextualChunkPreambles` on.
 */
export const CHUNK_PREAMBLE_MODES = ["contextual", "structural", "none"] as const;
export type ChunkPreambleMode = (typeof CHUNK_PREAMBLE_MODES)[number];
/** The modes the worker embeds with. */
export type EffectiveChunkPreamble = Exclude<ChunkPreambleMode, "contextual">;
export const chunkPreambleSchema = z.enum(CHUNK_PREAMBLE_MODES);

/** The effective preamble mode: `none` only when preambles are turned off, otherwise `structural`. */
export function resolveChunkPreamble(features: { chunkPreamble?: ChunkPreambleMode | null; contextualChunkPreambles?: boolean | null }): EffectiveChunkPreamble {
  if (features.chunkPreamble === "none") return "none";
  if (features.chunkPreamble === "structural" || features.chunkPreamble === "contextual") return "structural";
  return features.contextualChunkPreambles === false ? "none" : "structural";
}

export const organizationRoleSchema = z.enum([
  "owner",
  "admin",
  "member",
  "billing",
]);
export type OrganizationRole = z.infer<typeof organizationRoleSchema>;

export const projectMemberRoleSchema = z.enum(["viewer", "editor", "admin"]);
export type ProjectMemberRole = z.infer<typeof projectMemberRoleSchema>;

export const runStatusSchema = z.enum([
  "queued",
  /** Saved but not admitted (no credits or budget); starts by itself when spend is available. */
  "blocked",
  "processing",
  "completed",
  "failed",
]);
export type RunStatus = z.infer<typeof runStatusSchema>;
export const stageExecutionStatusSchema = z.enum([
  "queued",
  "processing",
  "completed",
  "failed",
]);
export type StageExecutionStatus = z.infer<typeof stageExecutionStatusSchema>;

export const runStageSchema = z.enum([
  "queued",
  "quarantine",
  "format-detect",
  /**
   * The run's first pass (sandboxed PDF batches that make documents searchable
   * early). A public reporting stage only: the worker records it per document as
   * `first-pass:page-count` / `first-pass:figures` (see publicRunStage), and it is
   * never a plan stage, restart point or stage-subset entry.
   */
  "first-pass",
  "to-canonical",
  "format-tooling",
  "normalize",
  "pdf-tooling",
  "split-pages",
  "render-images",
  "classify-route",
  "route-pages",
  "extract-markdown",
  "extract-html",
  "pii-detect",
  "vision-extract",
  "document-summary",
  "structured-extract",
  "embed",
  "graph-enrich",
  "page-index",
  "index",
  "proposition-index",
  "document-map",
  "page-embed",
  /** Section summaries of long documents (summary-tree.ts). After `index`: it never delays a document becoming searchable. */
  "summary-tree",
  "completed",
]);
export type RunStage = z.infer<typeof runStageSchema>;
export type PipelineRunStage = Exclude<RunStage, "queued" | "completed" | "first-pass">;
export const pipelineRunStageSchema = runStageSchema.exclude(["queued", "completed", "first-pass"]);

/** Public stage reported for every internal first-pass checkpoint (`first-pass`, `first-pass:<step>`). */
export const FIRST_PASS_PUBLIC_STAGE = "first-pass" satisfies RunStage;

/**
 * Maps a stage name the worker recorded (run row, stage checkpoint, run event)
 * to the public stage enum. Internal sub-stages the contract does not list are
 * folded into their public stage; anything else unknown returns null so the
 * caller can substitute a safe value instead of failing response validation.
 */
export function publicRunStage(raw: unknown): RunStage | null {
  if (typeof raw !== "string") return null;
  const parsed = runStageSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  if (raw.startsWith(`${FIRST_PASS_PUBLIC_STAGE}:`)) return FIRST_PASS_PUBLIC_STAGE;
  return null;
}
export type PipelineStagePhaseKey = "intake" | "prep" | "extract" | "index";

export type PipelineStagePlanItem = {
  stage: PipelineRunStage;
  label: string;
  phase: PipelineStagePhaseKey;
  phaseLabel: string;
  isEnabled: (features: PipelineFeatures) => boolean;
};

export interface CompiledPipelinePlanPhase {
  key: PipelineStagePhaseKey;
  label: string;
  stages: PipelineRunStage[];
}

export interface CompiledPipelinePlan {
  features: PipelineFeatures;
  /** Stages this run executes, in pipeline order. */
  stages: PipelineStagePlanItem[];
  stageOrder: PipelineRunStage[];
  phases: CompiledPipelinePlanPhase[];
  stagesByName: Record<PipelineRunStage, PipelineStagePlanItem>;
  /**
   * Enabled stages a partial run (restartFromStage / stageSubset) does not
   * execute: their outputs are reused from the source document. Empty for
   * full runs.
   */
  reusedStages: PipelineRunStage[];
  /** Stages a partial run executes although they were not selected, and why. */
  addedStages: Array<{ stage: PipelineRunStage; reason: string }>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateOutputSchemaDefinition(
  schema: Record<string, unknown>,
  ctx: z.RefinementCtx,
) {
  if ((schema.type ?? null) !== "object") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["outputSchema", "type"],
      message: "outputSchema.type must be 'object'",
    });
  }

  const properties = schema.properties;
  if (!isPlainRecord(properties) || Object.keys(properties).length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["outputSchema", "properties"],
      message: "outputSchema.properties must declare at least one field",
    });
  }

  const required = schema.required;
  if (required === undefined) {
    return;
  }

  if (!Array.isArray(required)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["outputSchema", "required"],
      message: "outputSchema.required must be an array when provided",
    });
    return;
  }

  required.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outputSchema", "required", index],
        message: "outputSchema.required entries must be non-empty strings",
      });
      return;
    }

    if (isPlainRecord(properties) && !(entry in properties)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outputSchema", "required", index],
        message: `outputSchema.required references missing property '${entry}'`,
      });
    }
  });
}

/**
 * Project privacy execution mode. Enforced by the guard in `./privacy.ts`:
 * - `standard`: hosted AI providers may receive project content.
 * - `local-only`: no hosted/remote LLM, vision, embedding, rerank or STT calls;
 *   optional hosted-only stages are skipped, required ones fail closed.
 * - `strict-privacy`: same call policy as `local-only`, plus every blocked hosted
 *   attempt is recorded in `privacy_audit_log`.
 * Non-standard modes reject configs whose required routes are hosted-only (see
 * the superRefine on `pipelineFeaturesSchema`).
 */
export const privacyModeSchema = z.enum([
  "standard",
  "local-only",
  "strict-privacy",
]);
export type PrivacyMode = z.infer<typeof privacyModeSchema>;

// Model IDs belong in defaults/catalogs; runtime stages resolve project settings.
export const DEFAULT_PIPELINE_TEXT_MODEL = "qwen/qwen3.5-flash-02-23";
export const pipelineTextOperationSchema = z.enum([
  "document-summary", "document-map", "proposition-extraction", "structured-extraction",
  "graph-extraction", "community-summary", "contextual-chunk-preamble",
  // Section summaries of the summary tree (summary-tree.ts). Its prompt and reasoning effort are fixed by the worker.
  "summary-tree",
]);
export type PipelineTextOperation = z.infer<typeof pipelineTextOperationSchema>;
// `llm://openrouter/<id>` (stored as the bare OpenRouter id, which is also
// accepted), or an operator-registered private endpoint route
// (`llm://private/<alias>/<model>`); no other llm:// providers serve text stages.
const configuredTextModelSchema = z.string().trim().min(1).max(220).transform(normalizeHostedModelRef).pipe(
  z.string().min(1).max(200).refine(
    (value) => !value.startsWith("llm://") || parsePrivateModelUri(value) !== null,
    "Text model routes must be llm://openrouter/<vendor>/<model> (or the bare OpenRouter id) or llm://private/<alias>/<model>",
  ),
);
export const textGenerationProfileSchema = z.enum(["provider-default", "grounded-low"]);
export type TextGenerationProfile = z.infer<typeof textGenerationProfileSchema>;
export const textReasoningEffortSchema = z.enum(["none", "low", "medium", "high", "max"]);
export const textGenerationConfigSchema = z.object({
  model: configuredTextModelSchema.nullable().default(null),
  models: z.partialRecord(pipelineTextOperationSchema, configuredTextModelSchema).default({}),
  profile: textGenerationProfileSchema.nullable().optional(),
  reasoningEffort: textReasoningEffortSchema.nullable().optional(),
  reasoningEfforts: z.partialRecord(pipelineTextOperationSchema, textReasoningEffortSchema).optional(),
  maxOutputTokens: z.partialRecord(pipelineTextOperationSchema, z.number().int().min(1).max(16_384)).optional(),
});
export type TextGenerationConfig = z.infer<typeof textGenerationConfigSchema>;
export const defaultTextGenerationConfig: TextGenerationConfig = { model: null, models: {} };

// General source-faithful transformation policy; no model or fixture recognition.
export const groundedTextInstruction = "Use only facts explicitly supported by the supplied source. Do not invent contact roles, responsibilities, dates, causal ordering, or other claims absent from the source. Do not recommend actions or assign roles beyond what is stated. Preserve explicit negation and distinguish current terms from superseded terms. When evidence is missing, omit unsupported claims or use null where requested. Return a complete, concise response in the requested format.";
export const groundedTextTaskInstructions: Partial<Record<PipelineTextOperation, string>> = {
  "contextual-chunk-preamble": "Write a single complete plain-text sentence of at most 300 characters naming the main entities, document scope, and purpose. Omit detailed numbers, schedules, historical comparisons, and commentary about embedded instructions.",
  "community-summary": "Use at most 80 words in one plain-text paragraph. State the central entities and supported relationships; omit instructions to contact people and commentary about missing information.",
};
const groundedTextTokenLimits: Partial<Record<PipelineTextOperation, number>> = {
  "contextual-chunk-preamble": 128, "community-summary": 256,
};

export function resolvePipelineTextGenerationOptions(args: {
  operation: PipelineTextOperation;
  config?: TextGenerationConfig;
  deploymentProfile?: TextGenerationProfile;
  maxOutputTokens: number;
}) {
  const profile = args.config?.profile ?? args.deploymentProfile ?? "provider-default";
  const grounded = profile === "grounded-low";
  return {
    profile,
    reasoningEffort: args.config?.reasoningEfforts?.[args.operation] ?? args.config?.reasoningEffort ?? (grounded ? "low" as const : undefined),
    maxOutputTokens: args.config?.maxOutputTokens?.[args.operation] ?? (grounded ? groundedTextTokenLimits[args.operation] : undefined) ?? args.maxOutputTokens,
    systemSuffix: grounded ? [groundedTextInstruction, groundedTextTaskInstructions[args.operation]].filter(Boolean).join("\n\n") : undefined,
  };
}

/** Task override → project default → deployment default → built-in default. */
export function resolvePipelineTextModel(
  pipeline: { textGeneration?: TextGenerationConfig },
  operation: PipelineTextOperation,
  deploymentModel?: string,
): string {
  return pipeline.textGeneration?.models[operation]
    ?? pipeline.textGeneration?.model
    ?? deploymentModel
    ?? DEFAULT_PIPELINE_TEXT_MODEL;
}

export const structuredExtractionConfigSchema = z.object({
  model: configuredTextModelSchema.nullable().default(null),
  supportingPrompt: z.string().trim().max(2000).nullable().default(null),
  maxOutputTokens: z.number().int().min(256).max(16_384).default(4096),
});
export type StructuredExtractionConfig = z.infer<
  typeof structuredExtractionConfigSchema
>;

export const defaultStructuredExtractionConfig: StructuredExtractionConfig = {
  model: null,
  supportingPrompt: null,
  maxOutputTokens: 4096,
};

/** Entity types graph extraction uses when a project does not name its own. */
export const defaultGraphEntityTypes = [
  "person",
  "organization",
  "concept",
  "date",
  "location",
  "product",
] as const;

export const graphEntityTypeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/[\s-]+/g, "_"))
  .pipe(z.string().regex(/^[a-z][a-z0-9_]{1,39}$/, "Entity types use letters, digits, and underscores"));

/**
 * Per-project knowledge-graph tuning. Every lever is optional: the defaults
 * extract a generic people/organization/concept graph that suits most corpora.
 *
 * - `domain`: plain-language description of the business, project, or scope so
 *   extraction favors the subjects and relationships that matter here.
 * - `entityTypes`: the node vocabulary. Empty uses the generic defaults.
 * - `depth`: how much of each document is read and how many facts are kept.
 */
export const graphConfigSchema = z.object({
  domain: z.string().trim().max(2000).nullable().default(null),
  entityTypes: z.array(graphEntityTypeSchema).max(16).default([]),
  depth: z.enum(["lean", "standard", "deep"]).default("standard"),
});
export type GraphConfig = z.infer<typeof graphConfigSchema>;
export type GraphDepth = GraphConfig["depth"];

export const defaultGraphConfig: GraphConfig = {
  domain: null,
  entityTypes: [],
  depth: "standard",
};

export const projectWebhookSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  events: z.array(z.string().trim().min(1).max(80)).max(32).default([]),
});
export type ProjectWebhookSettings = z.infer<typeof projectWebhookSettingsSchema>;
export const defaultProjectWebhookSettings: ProjectWebhookSettings = { enabled: true, events: [] };

/** True when this project lets `eventType` through to its users' webhooks. */
export function projectAllowsWebhookEvent(
  pipeline: { webhooks?: Partial<ProjectWebhookSettings> | null } | null | undefined,
  eventType: string,
): boolean {
  const settings = pipeline?.webhooks;
  if (!settings) return true;
  if (settings.enabled === false) return false;
  return !settings.events?.length || settings.events.includes(eventType);
}

/**
 * Default fallback chain (E3 requalification, 2026-10-12): Luna first, then Clef Flash and Jev. The Perplexity
 * decider stays last and is quarantined by the worker's health history until its noul and choice canaries have
 * both passed on three distinct UTC days; it also needs a calibration in the policy pack to serve. Liquid d1 is
 * opt-in only (list it explicitly): its calibrated answers are near chance on two of the three content questions
 * (calibration AUROC 0.52 plain_ocr / 0.81 math / 0.50 table) and E3 ranked it in the lowest band (pairwise AUROC
 * -0.06 vs Clef Flash).
 */
export const DEFAULT_PAGE_ROUTER_DECISION_MODELS: readonly string[] = [
  "openai/gpt-6-luna-decisions",
  "cloudflare/clef-flash",
  "typesafe/jev-1.13",
  "perplexity/pplx-decider-v1.1-27b",
];

export const pageRouterModeSchema = z.enum(["off", "shadow", "active"]);
export type PageRouterMode = z.infer<typeof pageRouterModeSchema>;

/**
 * Project page-router settings. `mode` is the opt-in: unset (or "off") leaves
 * the pipeline without a route-pages stage, so existing projects keep today's
 * behavior. The worker's PAGE_ROUTER_MODE env is a ceiling on top of this (see
 * resolvePageRouterMode). Routing decisions are made by decision models, never
 * by a generative LLM.
 */
export const pageRouterConfigSchema = z.object({
  mode: pageRouterModeSchema.optional(),
  objective: routingObjectiveSchema.default("cost-quality"),
  // Free feature routing by default; paid decision-model triage remains opt-in.
  router: z.enum(["heuristic", "baseline", "decision-model"]).default("baseline"),
  /**
   * One decision model id, or an ordered fallback chain. Each entry is used only while it is healthy
   * (known-answer canary + runtime degeneracy checks) and the policy pack has calibrations for it;
   * when none qualifies the no-model baseline router plans the document.
   */
  decisionModel: z
    .union([z.string().trim().min(1).max(200), z.array(z.string().trim().min(1).max(200)).min(1).max(8)])
    .default(() => [...DEFAULT_PAGE_ROUTER_DECISION_MODELS]),
  /** One page per call (W4: single-page 384px with facts + excerpt beats grids; Clef bills the state once per call). */
  triageFormat: decisionFormatSchema.default("per-page"),
  pagesPerCall: z.number().int().min(1).max(16).default(1),
  tilePx: z.number().int().min(128).max(1024).default(384),
  /** Chunk (per-document) budget for the router's own calls plus extraction, USD. */
  budgetPerDocumentUsd: z.number().min(0).max(100).default(1),
  /** Minimum gross margin fraction the org must retain on the chunk. */
  marginFloor: z.number().min(0).max(1).default(0.5),
  /**
   * USD the project gets from one unit (0..1) of page-content quality. The decision-model verifier
   * (TL3) only runs at or above 0.5: below that the free cascade checks capture the gain. Null/unset: no verifier.
   */
  valueUsdPerQualityUnit: z.number().min(0).max(1000).nullable().optional(),
});
export type PageRouterConfig = z.infer<typeof pageRouterConfigSchema>;
export const defaultPageRouterConfig: PageRouterConfig = pageRouterConfigSchema.parse({});

/** Normalizes `pageRouter.decisionModel` (single string or list) to an ordered, de-duplicated list. */
export function pageRouterDecisionModels(config: Pick<PageRouterConfig, "decisionModel">): string[] {
  const raw = Array.isArray(config.decisionModel) ? config.decisionModel : [config.decisionModel];
  return [...new Set(raw.map((id) => id.trim()).filter((id) => id.length > 0))];
}

const PAGE_ROUTER_MODE_RANK: Record<PageRouterMode, number> = { off: 0, shadow: 1, active: 2 };

/**
 * Effective page-router mode: the project setting capped by the worker env
 * ceiling. A missing value on either side means off, so nothing runs until both
 * the operator (env) and the project opt in.
 */
export function resolvePageRouterMode(
  projectMode: PageRouterMode | null | undefined,
  envMode: PageRouterMode | null | undefined,
): PageRouterMode {
  const w = projectMode ?? "off";
  const e = envMode ?? "off";
  return PAGE_ROUTER_MODE_RANK[w] <= PAGE_ROUTER_MODE_RANK[e] ? w : e;
}

/**
 * Platform default for a new run's `pageRouter.mode`, from the deployment's PAGE_ROUTER_MODE. A project that
 * sets a mode keeps it (the worker ceiling still applies). A project that leaves it unset gets `shadow` when the
 * platform runs shadow or active, so the route-pages stage is planned (the plan is compiled without the worker env)
 * and telemetry is gathered with no project setup. `active` is never a default: it stays an explicit project opt-in.
 */
export function withPlatformPageRouterMode<T extends { pageRouter?: Partial<PageRouterConfig> | null }>(
  features: T,
  platformMode: PageRouterMode | null | undefined,
): T {
  if (features.pageRouter?.mode !== undefined) return features;
  if (platformMode !== "shadow" && platformMode !== "active") return features;
  return { ...features, pageRouter: { ...(features.pageRouter ?? {}), mode: "shadow" } };
}

/** Validate configured hosted generation routes before sanitization or run persistence. */
export function assertPipelineSpeedBoost(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const pipeline = value as Record<string, unknown>;
  if (pipeline.speedBoost === true) return;
  const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const vision = record(pipeline.vision), text = record(pipeline.textGeneration), router = record(pipeline.pageRouter);
  const candidates = [vision.model, vision.modelUri, vision.remoteFallbackModelUri, text.model,
    ...Object.values(record(text.models)), ...(Array.isArray(router.decisionModel) ? router.decisionModel : [router.decisionModel])];
  if (candidates.some((model) => typeof model === "string" && !model.startsWith("llm://private/")
    && (!model.startsWith("llm://") || model.startsWith("llm://openrouter/")) && model.trim().endsWith(":nitro"))) {
    throw new PipelineSpeedBoostRequiredError();
  }
}

export class PipelineSpeedBoostRequiredError extends Error {
  readonly statusCode = 400;
  readonly status = 400;
  readonly code = "speed_boost_required";
  constructor() { super("Configured Nitro models require explicit speedBoost: true"); this.name = "PipelineSpeedBoostRequiredError"; }
}

const pipelineFeaturesObjectSchema = z
  .object({
    // Deferred indexing: `full` indexes eagerly; `map`/`visual` defer parsing until a query needs pages.
    speedBoost: z.boolean().default(false),
    /**
     * The first pass: the run's PDFs converted in sandboxed batches, each document keyword searchable as soon as its result
     * arrives. `auto` follows the deploy flag DOCSLURP_FIRST_PASS; `on` asks for it (the deploy flag still has to be on:
     * unsetting it is the rollback); `off` never.
     */
    firstPass: z.enum(["auto", "on", "off"]).default("auto"),
    /** After the first pass: `auto` runs the project's pipeline for what it did not finish; `none` stops when it finished everything. */
    afterFirstPass: z.enum(["auto", "none"]).default("auto"),
    /**
     * Finishing figures a pass left resumable (figure-resume.ts): `auto` queues a resume when a partial level commits,
     * `manual` only on request (API, SDK, chat), `off` never. The deploy flag DOCSLURP_FIGURE_RESUME is the ceiling.
     */
    figureResume: z.enum(["auto", "manual", "off"]).default("auto"),
    indexingMode: indexingModeSchema.default("full"),
    materialization: materializationPolicyOverridesSchema.default({}),
    visualPages: z
      .object({
        route: z.enum(["auto", "jina-private", "gemini"]).default("auto"),
        // Map mode only: embed uncovered pages of scanned documents at index time. Costs per page; off unless chosen.
        coarseFallback: z.boolean().default(false),
      })
      .default({ route: "auto", coarseFallback: false }),
    inferenceLane: inferenceLaneSchema.default("standard"),
    textGeneration: textGenerationConfigSchema.default(defaultTextGenerationConfig),
    // Stored processing quality (`auto`; `fast` on older rows). The public level (`fastest` / `smartest`,
    // extraction-config.ts) lives in the ladder's highest rung below. Retired `good`, `parserPlaybook` and
    // `vision.forceAllPages` inputs are mapped by migrateLegacyQualitySettings.
    quality: qualityModeSchema.default(DEFAULT_QUALITY_MODE),
    // Auto ladder (auto-ladder.ts): the highest rung a page may be read on (`fast` Fastest, the default; `ocr` Auto;
    // `intelligent` Smartest) and per-document escalation share caps. Ignored outside `auto`.
    ladder: pipelineLadderSchema.default({ ...defaultPipelineLadder, maxRung: "fast" }),
    // Page images (thumbnails, the reader and cited-page previews): `false` keeps no viewer page image. OCR and vision
    // still render the pages they read, in scratch only.
    pageImages: z.boolean().default(true),
    documentExtraction: documentExtractionConfigSchema.default(
      defaultDocumentExtractionConfig,
    ),
    visionFallback: z.boolean().default(true),
    vision: visionConfigSchema.default(defaultVisionConfig),
    // Top-level so workers that predate the stamp can still read run snapshots.
    visionModelFromProfile: z.literal(true).optional(),
    htmlExtraction: z.boolean().default(false),
    // `false` skips Markdown extraction only when no planned stage reads the document's text. Accepted from every caller for
    // compatibility; where parsing is VM-only (every non-development deployment) a run that embeds, scans for PII,
    // summarizes or builds an index still extracts (`requireMarkdownExtraction`), so no stage reads the source file itself.
    markdownExtraction: z.boolean().default(true),
    embed: z.boolean().default(true),
    indexVectors: z.boolean().default(true),
    embedding: embeddingConfigSchema.default(defaultEmbeddingConfig),
    vectorBackends: z.array(vectorBackendSchema).min(1).default(["lancedb"]),
    preserveTables: z.boolean().default(true),
    preserveCode: z.boolean().default(true),
    preserveImages: z.boolean().default(true),
    maxCostCents: z.number().int().nonnegative().nullable().default(null),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    structuredExtraction: structuredExtractionConfigSchema.default(
      defaultStructuredExtractionConfig,
    ),
    pageIndex: z.boolean().default(false),
    summarize: z.boolean().default(false),
    chunkOverlap: z.boolean().default(false),
    // Whether chunks are embedded with a preamble at all (true = structural, false = none); older clients send only this.
    contextualChunkPreambles: z.boolean().default(true),
    // The text before each embedded chunk. Absent in configs stored before it existed: resolveChunkPreamble derives it
    // from contextualChunkPreambles. When present it wins, and normalization keeps contextualChunkPreambles in step.
    chunkPreamble: chunkPreambleSchema.optional(),
    propositionIndex: z.boolean().default(false),
    graphRag: z.boolean().default(false),
    graphCommunitySummaries: z.boolean().default(false),
    entityIndex: z.boolean().default(false),
    graph: graphConfigSchema.default(defaultGraphConfig),
    // Partial reprocess (set only by run reprocess): execute the enabled stages
    // from restartFromStage onward, or exactly stageSubset, and reuse the
    // other stages' outputs from the source document. See compilePipelinePlan.
    restartFromStage: z.string().optional(),
    stageSubset: z.array(z.string()).min(1).optional(),
    // PII detection policy (Feature 2)
    piiPolicy: z
      .object({
        enabled: z.boolean().default(false),
        // Only detectors that exist: an unknown name is rejected here instead of being dropped by a scan.
        patterns: z
          .array(piiPatternTypeSchema)
          .default([
            "ssn",
            "credit-card",
            "openai-api-key",
            "anthropic-api-key",
            "github-token",
            "generic-api-key",
            "aws-access-key",
            "stripe-api-key",
            "private-key",
          ]),
        action: z
          .enum(["flag_for_review", "redact_artifacts", "block_indexing", "block_document"])
          .default("flag_for_review"),
        allowlistPatterns: z.array(z.string()).default([]),
      })
      .default({
        enabled: false,
        patterns: [],
        action: "flag_for_review",
        allowlistPatterns: [],
      }),
    // Privacy execution mode (Feature 3)
    privacyMode: privacyModeSchema.default("standard"),
    // Optional PDF region extraction: extracts text blocks with bounding boxes
    // per semantic region (header/body/footer/sidebar) for richer chunking and citations.
    pdfRegionExtraction: z.boolean().default(false),
    /**
     * Webhook notifications for this project. Subscriptions belong to users;
     * this decides whether the project's events reach them. `events` narrows
     * delivery to a subset (empty means every subscribed event).
     */
    webhooks: projectWebhookSettingsSchema.default(defaultProjectWebhookSettings),
    /**
     * Web tools (web search, page fetch, site map, crawl, website ingest) for
     * this project's REST, MCP and chat calls. On by default and written
     * explicitly into every project's pipeline (migration 0080); set false to
     * opt the project out. Queries go to a hosted web provider, so privacy
     * modes that forbid hosted calls block web tools regardless.
     */
    webTools: z.boolean().default(true),
    /** Per-page decision-model router (shadow/active); off unless `mode` is set. */
    pageRouter: pageRouterConfigSchema.default(defaultPageRouterConfig),
    /**
     * Read sampled video frames with a vision model (needs MEDIA_VIDEO_ENABLED on the worker).
     * Enabled by default; an explicit false also disables silent-video frames. The other settings can only reduce
     * work below the deployment preset: fewer frames, a slower scan, a lower cost cap. Batch settings
     * (`imagesPerCall`, `maxVisualTokensPerCall`, `maxClipSeconds`) are accepted for compatibility and never split
     * frames into more calls than the preset.
     */
    mediaVideo: z.object({
      enabled: z.boolean().default(true),
      scanFps: z.number().min(.1).max(10).optional(),
      maxSelectedFps: z.number().min(.1).max(10).optional(),
      maxFrames: z.number().int().min(1).max(1200).optional(),
      imagesPerCall: z.number().int().min(1).max(32).optional(),
      maxVisualTokensPerCall: z.number().int().min(2048).max(24576).optional(),
      maxClipSeconds: z.number().min(1).max(120).optional(),
      maxCostCents: z.number().positive().max(10000).optional(),
    }).default({ enabled: true }),
    /**
     * Chart and diagram export: re-express detected charts/diagrams as description, Mermaid, Vega-Lite,
     * matplotlib and CSV. `tier` unset means the run origin's default (app uploads: `free`; API, MCP, SDK, CLI:
     * `off`, see `resolveChartExportTier`); the server stamps the resolved tier on each run.
     */
    chartExport: chartExportConfigSchema.default(defaultChartExportConfig),
    /**
     * Figure extraction from PDFs (the sandboxed figure pass): on by default. Off skips the pass for this project's
     * new runs; existing figures stay until the documents are reprocessed. The deployment ceiling
     * (`DOCSLURP_DOPPLER_IMAGE_EXTRACT`) still decides whether the pass exists at all.
     */
    figures: z.boolean().default(true),
    /**
     * Summary tree (summary-tree.ts): model-written section summaries inside each long document, searched beside the
     * chunks. Off unless the project turns it on through its own endpoint (`PATCH /v1/projects/:projectId/summary-tree`):
     * no template, default, upload override or general settings save can enable it. It needs `embed` and
     * `indexVectors`, and turns `summarize` on.
     */
    summaryTree: summaryTreePipelineConfigSchema.default(defaultSummaryTreePipelineConfig),
  })
  .superRefine((value, ctx) => {
    const summaryTreeProblem = summaryTreeVectorProblem(value);
    if (summaryTreeProblem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summaryTree", "enabled"], message: summaryTreeProblem });
    }
    if (value.afterFirstPass === "none" && value.firstPass === "off") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["afterFirstPass"], message: "afterFirstPass 'none' needs the first pass (firstPass is 'off')" });
    }
    try { assertPipelineSpeedBoost(value); } catch (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["speedBoost"], message: error instanceof Error ? error.message : "Nitro requires Speed boost" });
    }
    if (value.privacyMode !== "standard") {
      if (value.embed && value.embedding.target === "hosted") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["embedding"],
          message: `privacyMode '${value.privacyMode}' requires a local embedding profile`,
        });
      }
      // Syntactic check: a private fallback is allowed here and resolved against
      // the operator registry (fail closed) when the worker calls it.
      if (
        value.vision.remoteFallbackModelUri &&
        !(isPrivateModelUri(value.vision.remoteFallbackModelUri) || isProviderCallAllowed(value.privacyMode, {
          provider: parseLlmModelUri(value.vision.remoteFallbackModelUri).provider,
          modelUri: value.vision.remoteFallbackModelUri,
        }))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["vision", "remoteFallbackModelUri"],
          message: `privacyMode '${value.privacyMode}' does not allow a hosted vision fallback`,
        });
      }
    }

    if (value.indexVectors && !value.embed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["indexVectors"],
        message: "indexVectors requires embed to stay enabled",
      });
    }

    if (
      (value.graphRag || value.graphCommunitySummaries || value.entityIndex) &&
      !value.embed
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["embed"],
        message:
          "GraphRAG, graph communities, and entity indexing require embed to stay enabled",
      });
    }

    if (value.outputSchema !== undefined) {
      if (Array.isArray(value.outputSchema) || value.outputSchema === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["outputSchema"],
          message: "outputSchema must be a JSON object",
        });
      } else {
        validateOutputSchemaDefinition(value.outputSchema, ctx);
        try { validateGeoAnnotations(value.outputSchema); } catch (error) { ctx.addIssue({ code: "custom", path: ["outputSchema"], message: String(error) }); }
      }
    }

    if (value.restartFromStage !== undefined) {
      if (!pipelineRunStageSchema.safeParse(value.restartFromStage).success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["restartFromStage"],
          message: "restartFromStage must be a runnable pipeline stage",
        });
      }
    }

    value.stageSubset?.forEach((stage, index) => {
      if (!pipelineRunStageSchema.safeParse(stage).success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stageSubset", index],
          message: `stageSubset entry '${stage}' is not a runnable pipeline stage`,
        });
      }
    });

    if (value.restartFromStage !== undefined && value.stageSubset !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stageSubset"],
        message: "Use either restartFromStage or stageSubset, not both",
      });
    }
  });
/**
 * The project/run pipeline. Accepts both extraction shapes (extraction-config.ts): the new `quality` words
 * (`fastest`/`balanced`/`smart`) and `visuals` are rewritten onto the legacy fields R0 stores, and a `visuals` that
 * disagrees with `figures` or `chartExport.tier` in the same object is a validation error.
 */
export const pipelineFeaturesSchema = z.preprocess((value, ctx) => {
  if (isPlainRecord(value) && "visuals" in value && value.visuals !== null && value.visuals !== undefined && !isVisualsLevel(value.visuals)) {
    ctx.addIssue({ code: "custom", path: ["visuals"], message: "visuals must be one of none, figures, charts, charts-ai", input: value });
    return value;
  }
  try {
    // A whole pipeline (create, PATCH) carries the stored legacy fields: visuals wins over them.
    return convertExtractionConfigInput(value, { preferNew: true }).value;
  } catch (error) {
    if (!(error instanceof ExtractionConfigConflictError) && !(error instanceof UnsupportedConfigVersionError)) throw error;
    ctx.addIssue({ code: "custom", path: [error instanceof UnsupportedConfigVersionError ? "configVersion" : error.field], message: error.message, input: value });
    return value;
  }
}, pipelineFeaturesObjectSchema);
/** The pipeline object schema itself (no shape conversion), for introspection. */
export const pipelineFeaturesShape = pipelineFeaturesObjectSchema.shape;
export type PipelineFeatures = z.infer<typeof pipelineFeaturesSchema>;

export const defaultPipelineFeatures: PipelineFeatures = {
  speedBoost: false,
  firstPass: "auto",
  afterFirstPass: "auto",
  figureResume: "auto",
  indexingMode: "full",
  materialization: {},
  visualPages: { route: "auto", coarseFallback: false },
  inferenceLane: "standard",
  textGeneration: defaultTextGenerationConfig,
  quality: DEFAULT_QUALITY_MODE,
  ladder: { ...defaultPipelineLadder, maxRung: "fast" },
  pageImages: true,
  documentExtraction: defaultDocumentExtractionConfig,
  visionFallback: true,
  vision: defaultVisionConfig,
  visionModelFromProfile: true,
  htmlExtraction: false,
  markdownExtraction: true,
  embed: true,
  indexVectors: true,
  embedding: defaultEmbeddingConfig,
  vectorBackends: ["lancedb"],
  preserveTables: true,
  preserveCode: true,
  preserveImages: true,
  maxCostCents: null,
  structuredExtraction: defaultStructuredExtractionConfig,
  pageIndex: false,
  summarize: false,
  chunkOverlap: false,
  contextualChunkPreambles: true,
  propositionIndex: false,
  graphRag: false,
  graphCommunitySummaries: false,
  entityIndex: false,
  graph: defaultGraphConfig,
  piiPolicy: {
    enabled: false,
    patterns: [
      "ssn",
      "credit-card",
      "openai-api-key",
      "anthropic-api-key",
      "github-token",
      "generic-api-key",
      "aws-access-key",
      "stripe-api-key",
      "private-key",
    ],
    action: "flag_for_review",
    allowlistPatterns: [],
  },
  privacyMode: "standard",
  pdfRegionExtraction: false,
  webhooks: defaultProjectWebhookSettings,
  webTools: true,
  pageRouter: defaultPageRouterConfig,
  mediaVideo: { enabled: true },
  chartExport: defaultChartExportConfig,
  figures: true,
  summaryTree: defaultSummaryTreePipelineConfig,
};

const alwaysEnabled = () => true;

export function isDeferredMode(features: Pick<PipelineFeatures, "indexingMode">): boolean {
  return features.indexingMode !== "full";
}

const basePipelineStagePlan: readonly PipelineStagePlanItem[] = [
  {
    stage: "quarantine",
    label: "Quarantine",
    phase: "intake",
    phaseLabel: "Intake",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "format-detect",
    label: "Format detect",
    phase: "intake",
    phaseLabel: "Intake",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "to-canonical",
    label: "To canonical",
    phase: "intake",
    phaseLabel: "Intake",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "format-tooling",
    label: "Format tooling",
    phase: "prep",
    phaseLabel: "Prep",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "normalize",
    label: "Normalize",
    phase: "prep",
    phaseLabel: "Prep",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "pdf-tooling",
    label: "PDF tooling",
    phase: "prep",
    phaseLabel: "Prep",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "split-pages",
    label: "Split pages",
    phase: "prep",
    phaseLabel: "Prep",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "document-map",
    label: "Document map",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) => features.indexingMode === "map",
  },
  {
    stage: "page-embed",
    label: "Page embed",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) => features.indexingMode === "visual",
  },
  {
    stage: "extract-markdown",
    label: "Markdown",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) => features.markdownExtraction,
  },
  {
    stage: "extract-html",
    label: "HTML",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) => features.htmlExtraction,
  },
  {
    stage: "classify-route",
    label: "Classify",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) => features.markdownExtraction,
  },
  {
    stage: "route-pages",
    label: "Route pages",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) =>
      features.markdownExtraction &&
      features.pageRouter?.mode !== undefined &&
      features.pageRouter.mode !== "off",
  },
  {
    stage: "render-images",
    label: "Render images",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: alwaysEnabled,
  },
  {
    stage: "vision-extract",
    label: "Vision",
    phase: "extract",
    phaseLabel: "Extract",
    // Chart export runs here too, with or without general vision fallback; the free tier (the default) included. The
    // free tier only reads charts that carry their own data: no page is re-read and no model is called.
    // An unset tier resolves per run (the server stamps it at run creation), so only an explicit `off` drops the stage.
    isEnabled: (features) => features.visionFallback || features.chartExport?.tier !== "off",
  },
  {
    stage: "pii-detect",
    label: "PII",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) =>
      features.piiPolicy.enabled && (features.piiPolicy.patterns?.length ?? 0) > 0,
  },
  {
    stage: "document-summary",
    label: "Summary",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) => features.summarize,
  },
  {
    stage: "structured-extract",
    label: "Structured extract",
    phase: "extract",
    phaseLabel: "Extract",
    isEnabled: (features) =>
      features.outputSchema !== undefined && Object.keys(features.outputSchema).length > 0,
  },
  {
    stage: "embed",
    label: "Embed",
    phase: "index",
    phaseLabel: "Index",
    isEnabled: (features) => features.embed,
  },
  {
    stage: "graph-enrich",
    label: "Graph enrich",
    phase: "index",
    phaseLabel: "Index",
    isEnabled: (features) =>
      features.graphRag || features.entityIndex || features.graphCommunitySummaries,
  },
  {
    stage: "page-index",
    label: "Page index",
    phase: "index",
    phaseLabel: "Index",
    isEnabled: (features) => features.pageIndex,
  },
  {
    stage: "proposition-index",
    label: "Propositions",
    phase: "index",
    phaseLabel: "Index",
    isEnabled: (features) => features.propositionIndex,
  },
  {
    stage: "index",
    label: "Index",
    phase: "index",
    phaseLabel: "Index",
    isEnabled: (features) => features.indexVectors,
  },
  {
    // Last, after `index`: the document is searchable before its tree is built. The stage itself also needs the
    // deployment's build switch (summaryTreeBuildActive) and makes no model call without it.
    stage: "summary-tree",
    label: "Summary tree",
    phase: "index",
    phaseLabel: "Index",
    isEnabled: (features) => summaryTreeEnabled(features) && features.embed && features.indexVectors,
  },
];

const deferredLocatorStages: ReadonlySet<PipelineRunStage> = new Set(["document-map", "page-embed"]);
const eagerStartIndex = basePipelineStagePlan.findIndex((item) => item.stage === "extract-markdown");

/** Deferred modes skip every eager extract/index stage: wrap their predicates. */
export const pipelineStagePlan: readonly PipelineStagePlanItem[] = basePipelineStagePlan.map(
  (item, position) =>
    position < eagerStartIndex || deferredLocatorStages.has(item.stage)
      ? item
      : { ...item, isEnabled: (features) => !isDeferredMode(features) && item.isEnabled(features) },
);

/**
 * Stages that read a document's text. Without Markdown extraction each of them would have to read the source file itself;
 * see `requireMarkdownExtraction`.
 */
export const textConsumingStages: ReadonlySet<PipelineRunStage> = new Set([
  "pii-detect",
  "document-summary",
  "structured-extract",
  "embed",
  "graph-enrich",
  "page-index",
  "proposition-index",
]);

/**
 * Features whose plan runs `extract-markdown` whenever any stage in `textConsumingStages` is planned. The worker applies
 * this under the VM-only parsing floor, where no host process may read a source file for its text: one extraction in the
 * parser VM produces the text every later stage (PII scan, summary, embed, indexes) reads, and measures the pages the run
 * bills. `markdownExtraction: false` is still accepted from every caller; it now only takes effect when nothing in the plan
 * needs the text. Returns the same object when nothing changes.
 */
export function requireMarkdownExtraction<T extends PipelineFeatures>(features: T): T {
  if (features.markdownExtraction) return features;
  const forced = { ...features, markdownExtraction: true };
  const needsText = pipelineStagePlan.some((item) => textConsumingStages.has(item.stage) && item.isEnabled(forced));
  return needsText ? forced : features;
}

export const pipelineStageOrder: PipelineRunStage[] = pipelineStagePlan.map(
  (item) => item.stage,
);

export const runStageOrder: RunStage[] = [
  "queued",
  ...pipelineStageOrder,
  "completed",
];

export const pipelineStageLabels: Record<RunStage, string> = {
  queued: "Queued",
  "first-pass": "First pass",
  ...(Object.fromEntries(
    pipelineStagePlan.map((item) => [item.stage, item.label]),
  ) as Record<PipelineRunStage, string>),
  completed: "Completed",
};

export type PipelineFeatureOverrides = Omit<
  Partial<PipelineFeatures>,
  "vision" | "embedding" | "piiPolicy" | "documentExtraction" | "textGeneration" | "graph" | "structuredExtraction" | "webhooks" | "chartExport" | "ladder"
> & {
  ladder?: Partial<PipelineFeatures["ladder"]> | null;
  chartExport?: Partial<PipelineFeatures["chartExport"]> | null;
  structuredExtraction?: Partial<PipelineFeatures["structuredExtraction"]> | null;
  webhooks?: Partial<ProjectWebhookSettings> | null;
  graph?: Partial<GraphConfig> | null;
  textGeneration?: Partial<TextGenerationConfig> | null;
  vision?: Partial<PipelineFeatures["vision"]> | null;
  embedding?: Partial<PipelineFeatures["embedding"]> | null;
  piiPolicy?: Partial<NonNullable<PipelineFeatures["piiPolicy"]>> | null;
  documentExtraction?: Partial<PipelineFeatures["documentExtraction"]> | null;
};

export function normalizePipelineFeatures(
  source?: PipelineFeatureOverrides | PipelineFeatures | null,
): PipelineFeatures {
  const suppliedBuiltInVision = source?.vision === defaultVisionConfig;
  source = convertExtractionConfigInput(migrateLegacyQualitySettings(migrateStoredModelSettings(source))).value;
  // Privacy-only configuration must never opt into a hosted embedding call.
  // Explicit model/profile selections still pass through the privacy validator.
  const fallbackEmbedding = source?.privacyMode && source.privacyMode !== "standard"
    ? { ...defaultPipelineFeatures.embedding, ...embeddingProfileCatalog["good-fast-local"].config }
    : defaultPipelineFeatures.embedding;
  const embeddingBase =
    source?.embedding?.profile &&
    source.embedding.profile in embeddingProfileCatalog
      ? {
          ...embeddingProfileCatalog[source.embedding.profile].config,
          lateChunking: defaultPipelineFeatures.embedding.lateChunking,
          lateChunkingWindow:
            defaultPipelineFeatures.embedding.lateChunkingWindow,
        }
      : fallbackEmbedding;
  const visionProfile = retiredVisionProfile(source?.vision?.profile) ?? source?.vision?.profile;
  const visionBase =
    visionProfile && Object.hasOwn(visionProfileCatalog, visionProfile)
      ? {
          ...defaultPipelineFeatures.vision,
          ...visionProfileCatalog[visionProfile as VisionProfileKey].config,
        }
      : defaultPipelineFeatures.vision;

  const vision = { ...visionBase, ...source?.vision };
  const visionModelFromProfile = vision.profile === defaultVisionConfig.profile
    && vision.modelUri === defaultVisionConfig.modelUri
    && (suppliedBuiltInVision || source?.vision?.modelUri === undefined || source.visionModelFromProfile);
  const { visionModelFromProfile: _storedVisionModelSource, ...settings } = source ?? {};
  return withChunkPreambleInStep(pipelineFeaturesSchema.parse({
    ...defaultPipelineFeatures,
    ...settings,
    visionModelFromProfile: visionModelFromProfile || undefined,
    textGeneration: {
      ...defaultTextGenerationConfig,
      ...(source?.textGeneration ?? {}),
    },
    ladder: {
      ...defaultPipelineFeatures.ladder,
      ...(source?.ladder ?? {}),
    },
    vision,
    documentExtraction: {
      ...defaultPipelineFeatures.documentExtraction,
      ...(source?.documentExtraction ?? {}),
      order: {
        ...defaultPipelineFeatures.documentExtraction.order,
        ...(source?.documentExtraction?.order ?? {}),
      },
      components: {
        ...defaultPipelineFeatures.documentExtraction.components,
        ...(source?.documentExtraction?.components ?? {}),
      },
      voting: {
        ...defaultPipelineFeatures.documentExtraction.voting,
        ...(source?.documentExtraction?.voting ?? {}),
      },
      options: {
        ...defaultPipelineFeatures.documentExtraction.options,
        ...(source?.documentExtraction?.options ?? {}),
      },
      ocr: {
        ...defaultPipelineFeatures.documentExtraction.ocr,
        ...(source?.documentExtraction?.ocr ?? {}),
      },
    },
    embedding: {
      ...embeddingBase,
      ...(source?.embedding ?? {}),
    },
    indexVectors:
      source?.embed === false && source.indexVectors === undefined
        ? false
        : source?.indexVectors ?? defaultPipelineFeatures.indexVectors,
    vectorBackends: source?.vectorBackends?.length
      ? [...source.vectorBackends]
      : [...defaultPipelineFeatures.vectorBackends],
    piiPolicy: {
      ...defaultPipelineFeatures.piiPolicy,
      ...(source?.piiPolicy ?? {}),
    },
    graph: {
      ...defaultGraphConfig,
      ...(source?.graph ?? {}),
    },
    chartExport: {
      ...defaultChartExportConfig,
      ...(source?.chartExport ?? {}),
    },
    structuredExtraction: {
      ...defaultStructuredExtractionConfig,
      ...(source?.structuredExtraction ?? {}),
    },
    webhooks: {
      ...defaultProjectWebhookSettings,
      ...(source?.webhooks ?? {}),
    },
    summaryTree: {
      ...defaultSummaryTreePipelineConfig,
      ...(source?.summaryTree ?? {}),
    },
    // The tree's root is the document summary, so the tree turns summaries on; `summarize` never implies the tree.
    ...(summaryTreeEnabled(source) ? { summarize: true } : {}),
    // Smartest reads every page the text layer cannot carry with the vision model and skips OCR, so it turns vision on:
    // with vision off its scans would be read by nothing. A run cost cap (maxCostCents) can still stop vision early.
    ...(source && qualityLevelOfPipeline(source).quality === "smartest" ? { visionFallback: true } : {}),
    // Smartest always keeps page images: the reader and cited-page previews show what the vision model read.
    ...(source && smartestLocksPageImages(source) ? { pageImages: true } : {}),
  }));
}

/** A stored `chunkPreamble` wins (the retired `contextual` is stored as `structural`); the boolean mirrors it. */
function withChunkPreambleInStep(features: PipelineFeatures): PipelineFeatures {
  if (features.chunkPreamble === undefined) return features;
  features.chunkPreamble = resolveChunkPreamble(features);
  features.contextualChunkPreambles = features.chunkPreamble !== "none";
  return features;
}

/**
 * True when Smartest overrides `pageImages: false` (Smartest always stores page images). Callers that accept a request
 * report it as a warning (`pageImagesForcedWarning`); normalizePipelineFeatures applies it.
 */
export function smartestLocksPageImages(source: { quality?: unknown; ladder?: unknown; pageImages?: unknown } | null | undefined): boolean {
  return !!source && source.pageImages === false && qualityLevelOfPipeline(source).quality === "smartest";
}

/** The response warning for a request whose `pageImages: false` Smartest kept on. */
export const PAGE_IMAGES_FORCED_WARNING = {
  code: "page_images_forced",
  field: "pageImages",
  message: "Smartest always stores page images; pageImages stays true.",
} as const;

/** `value` with its `documentExtraction` extractor ids aliased to their canonical ids (extractor-aliases.ts). */
function withCanonicalExtractorIds<T>(value: T): T {
  if (!isPlainRecord(value) || !isPlainRecord(value.documentExtraction)) return value;
  const extraction = normalizeDocumentExtractionAliases(value.documentExtraction);
  return extraction === value.documentExtraction ? value : ({ ...value, documentExtraction: extraction } as T);
}

/**
 * `normalizePipelineFeatures` for a stored pipeline (a project or run row). Stored extractor settings that the
 * strict schemas now reject (an unknown extractor id or key, a Dolphin path, an invalid OCR language) are dropped
 * with a loud log naming `source` and the dropped paths (sanitizeStoredDocumentExtraction), instead of failing the
 * read. Requests stay strict, and nothing else is relaxed: an invalid `quality` or any other setting still throws.
 */
export function normalizeStoredPipelineFeatures(
  stored: PipelineFeatureOverrides | PipelineFeatures | null | undefined,
  source: string,
): PipelineFeatures {
  const sanitized = sanitizeStoredPipeline(stored, source);
  const unknown = unknownEnabledPiiDetectors(sanitized);
  if (unknown.length === 0) return normalizePipelineFeatures(sanitized);
  // An enabled policy's detectors this build does not know are never dropped: the strict schema parses the known ones,
  // then the unknown ones are put back, so a reader that runs the policy (pii-detect) refuses instead of scanning a
  // subset, and a writer that persists it keeps them. projectPolicyReadable reads such a policy as unreadable.
  const policy = (sanitized as { piiPolicy: Record<string, unknown> }).piiPolicy;
  const known = (policy.patterns as unknown[]).filter((pattern) => piiPatternTypeSchema.safeParse(pattern).success);
  const parsed = normalizePipelineFeatures({ ...(sanitized as PipelineFeatureOverrides), piiPolicy: { ...policy, patterns: known } as never });
  return { ...parsed, piiPolicy: { ...parsed.piiPolicy, patterns: [...parsed.piiPolicy.patterns, ...unknown] as PiiPatternType[] } };
}

/**
 * The detector names an enabled PII policy in a stored pipeline holds that this build does not know (an empty list for a
 * disabled policy, a missing one, or one with only known names). Such a policy is kept as stored everywhere it is read,
 * persisted or run; a consumer that cannot run it fails closed at its own boundary.
 */
export function unknownEnabledPiiDetectors(stored: unknown): string[] {
  if (!isPlainRecord(stored) || !isPlainRecord(stored.piiPolicy) || stored.piiPolicy.enabled !== true) return [];
  const patterns = stored.piiPolicy.patterns;
  if (!Array.isArray(patterns)) return [];
  return [...new Set(patterns.filter((pattern): pattern is string => typeof pattern === "string" && !piiPatternTypeSchema.safeParse(pattern).success))];
}

/**
 * Drops what a stored pipeline holds that the strict schemas now reject (see normalizeStoredPipelineFeatures), logging
 * what it dropped: invalid extractor settings, and, from a disabled PII policy only, detector names this build does not
 * know. An enabled policy's unknown detectors are never dropped (a newer build added them): the value keeps them, and
 * whoever persists or runs it either carries them or refuses (projectPolicyReadable, pii-detect). New writes stay strict.
 */
export function sanitizeStoredPipeline<T>(stored: T, source: string): T {
  const report = sanitizeStoredPipelineReport(stored, source);
  if (report.log) logStoredReadOnce(`${source}|${report.dropped.join(",")}`, report.log);
  return report.value;
}

/** One log line per stored row and outcome per process: a degraded row is read on most requests, the log should not be. */
const loggedStoredReads = new Set<string>();
function logStoredReadOnce(key: string, message: string): void {
  if (loggedStoredReads.has(key)) return;
  if (loggedStoredReads.size > 5_000) loggedStoredReads.clear();
  loggedStoredReads.add(key);
  console.error(message);
}

/**
 * sanitizeStoredPipeline without logging: the value, the dotted paths it dropped (for logs; never shown to callers as
 * is), the settings it set to their strictest value (`restricted`), and the log line for the caller to write once.
 */
function sanitizeStoredPipelineReport<T>(stored: T, source: string): { value: T; dropped: string[]; restricted: string[]; log: string | null } {
  if (!isPlainRecord(stored)) return { value: stored, dropped: [], restricted: [], log: null };
  const restricted: string[] = [];
  // Canonical ids drop retired extractors silently; a stored read reports what they named.
  const retired = isPlainRecord(stored.documentExtraction) ? dropRetiredExtractorIds(stored.documentExtraction).dropped : [];
  // Legacy chart export keys (rows from before migration 0151 or from an older API during a deploy): mapped, not dropped.
  let next: Record<string, unknown> = readStoredExtractionShape(upgradeStoredPipelineChartExport(withCanonicalExtractorIds(stored)), source);
  const dropped: string[] = retired.map((entry) => `documentExtraction.${entry}`);
  // Reason codes for the log (no stored values): what kind of setting stopped validating.
  const reasons = new Set<string>(retired.length > 0 ? ["extractor-retired"] : []);
  if (isPlainRecord(next.documentExtraction)) {
    const extraction = sanitizeStoredDocumentExtraction(next.documentExtraction);
    if (extraction.dropped.length > 0) {
      next = { ...next, documentExtraction: extraction.value };
      dropped.push(...extraction.dropped);
      reasons.add("extraction-setting-invalid");
    }
  }
  // A vision model that was allowed when the row was written and is not usable now (refused for its hosting region or
  // image-token bound, removed from the catalog, repriced past the cap, a Pro/Ultra tier): the setting is dropped, so
  // the row reads with its profile's or the default model. No page is sent to such a model either way; without this one
  // such row fails every read. Rows name the model as a URI, or (older rows) as a catalog id in `model`/`remoteFallbackModel`.
  // A model URI whose endpoint the shared rule refuses for its own shape (model-endpoints.ts storedModelEndpointRefusal:
  // a hosted provider with a baseUrl, or a local server URL with user info, a query, a fragment or a non-loopback host)
  // can never be sent, so the URI is dropped, with the target and sizes that described it. A row with an explicit
  // profile keeps it and reads that profile's model, and a row without one reads the product default every reader
  // applies for a missing setting; the one exception is a dropped local-server route, which never reads a hosted model. What an operator setting decides (the flag, the port
  // list) is not judged here: such a row stays as written and the worker refuses it before each request with its code,
  // so a self-hoster sees that error rather than a silent model switch. Logged by path and reason code only (the URL can
  // hold credentials).
  for (const head of ["embedding", "vision"] as const) {
    if (!isPlainRecord(next[head])) continue;
    const current = { ...next[head] } as Record<string, unknown>;
    const keys = (head === "embedding" ? ["modelUri"] : ["modelUri", "remoteFallbackModelUri"])
      .filter((key) => storedModelEndpointRefusal(current[key]) !== null);
    if (keys.length === 0) continue;
    // A dropped primary that named a local model server must not read a hosted model next (the schema fills a hosted
    // profile at save, so "keep the profile" alone would send this deployment's pages or chunks to a provider its
    // operator never chose): unless the row's profile is already a local one, it reads the in-process local profile.
    const localRoute = keys.includes("modelUri") && isLocalServerModelUri(current.modelUri);
    for (const key of keys) delete current[key];
    if (keys.includes("modelUri")) for (const key of ["target", "dimensions", "batchSize"]) delete current[key];
    if (localRoute && !(typeof current.profile === "string" && current.profile.endsWith("-local"))) current.profile = "cheapest-local";
    next = { ...next, [head]: current };
    dropped.push(...keys.map((key) => `${head}.${key}`));
    reasons.add("model-endpoint-refused");
  }
  if (isPlainRecord(next.vision)) {
    const vision = { ...next.vision } as Record<string, unknown>;
    // A URI that names its own endpoint (a `baseUrl`, or an operator's private route) was a deliberate destination: it
    // is never swapped for the default hosted model here. One whose endpoint the shared rule refuses was already dropped
    // above (its profile kept); an allowed one that fails for another reason keeps failing, as before.
    const pinsEndpoint = (value: string) => {
      // Judged on the decoded text as well, so a percent-encoded key or separator is not a way around it.
      let decoded = value;
      try { decoded = decodeURIComponent(value); } catch { /* keep the raw text */ }
      return [value, decoded].some((text) => /baseurl\s*=/i.test(text) || /^\s*llm:\/\/private\//i.test(text));
    };
    const unusableUri = (value: unknown) => typeof value === "string" && !pinsEndpoint(value)
      && (!llmModelUriSchema.safeParse(value).success || visionModelUriProblem(value) !== null);
    const unusableId = (value: unknown) => typeof value === "string" && (visionModelRefusal(value) !== null || !visionModelCatalog.some((spec) => spec.id === value));
    const refused = [
      ...(["modelUri", "remoteFallbackModelUri"] as const).filter((key) => unusableUri(vision[key])),
      ...(["model", "remoteFallbackModel"] as const).filter((key) => unusableId(vision[key])),
    ] as string[];
    if (refused.length > 0) {
      // A row that pinned its own endpoint is not rerouted to the default one: it keeps failing, as it did before.
      const customEndpoint = typeof vision.baseUrl === "string" && vision.baseUrl !== ""
        && vision.baseUrl.replace(/\/$/, "") !== "https://openrouter.ai/api/v1";
      if (!(refused.includes("model") && customEndpoint)) {
        for (const key of refused) delete vision[key];
        // The stored target described the dropped model; the profile's or the default model brings its own.
        if (refused.includes("model") || refused.includes("modelUri")) delete vision.target;
        if (refused.includes("model")) {
          // The legacy shape is converted only while `model` is present (stored-model-settings.ts): finish it here.
          delete vision.runtime;
          delete vision.baseUrl;
          // A fallback id still here is in the catalog and admitted (an unusable one was dropped above).
          const fallback = visionModelCatalog.find((spec) => spec.id === vision.remoteFallbackModel);
          if (fallback) vision.remoteFallbackModelUri ??= fallback.uri;
          delete vision.remoteFallbackModel;
        }
        next = { ...next, vision };
        dropped.push(...refused.map((key) => `vision.${key}`));
        reasons.add("vision-model-refused");
      }
    }
  }
  // The same for an older row's embedding model named by an id the catalog no longer has (or not by a string at all):
  // the profile decides. The stored dimensions and target described that model, so they go with it.
  if (isPlainRecord(next.embedding) && "model" in next.embedding
    && !Object.values(embeddingModelCatalogByUri).some((spec) => spec.model === (next.embedding as Record<string, unknown>).model)) {
    const { model: _model, runtime: _runtime, provider: _provider, batchSize: _batchSize, dimensions: _dimensions, target: _target, ...rest } = next.embedding as Record<string, unknown>;
    next = { ...next, embedding: rest };
    dropped.push("embedding.model");
    reasons.add("embedding-model-unknown");
  }
  if (isPlainRecord(stored.piiPolicy) && Array.isArray(stored.piiPolicy.patterns)) {
    const patterns = stored.piiPolicy.patterns;
    const known = patterns.filter((pattern) => piiPatternTypeSchema.safeParse(pattern).success);
    // On unless exactly false (a string, a number, null or a missing switch included): a policy admission may read as on
    // (projectPolicyReadable, docslurp_pipeline_policy_covers) is never narrowed here. Fails closed: kept as stored.
    const enabledNames = stored.piiPolicy.enabled !== false && patterns.every((pattern) => typeof pattern === "string");
    // An enabled policy naming a detector or an action this build does not know, beside a malformed entry, is not rewritten
    // either: the strictest policy this build knows would drop the unknown detector and downgrade the unknown action, making
    // an unreadable policy (projectPolicyReadable false) read as a weaker readable one.
    const namesUnknown = stored.piiPolicy.enabled !== false && patterns.some((pattern) => typeof pattern !== "string") && (
      patterns.some((pattern) => typeof pattern === "string" && !piiPatternTypeSchema.safeParse(pattern).success)
      || (typeof stored.piiPolicy.action === "string" && !piiPolicyActionSchema.safeParse(stored.piiPolicy.action).success));
    if (known.length !== patterns.length && (enabledNames || namesUnknown)) {
      // Kept as stored: an enabled policy naming detectors this build does not know is never narrowed here.
      reasons.add("pii-pattern-unknown-kept");
    } else if (known.length !== patterns.length) {
      const unknown = patterns.filter((pattern) => !piiPatternTypeSchema.safeParse(pattern).success);
      dropped.push(...unknown.map((pattern) => `piiPolicy.patterns[${typeof pattern === "string" ? pattern.slice(0, 64) : typeof pattern}]`));
      // A detector list that is not all names, or an enabled policy left with no detector, is not a narrower policy
      // but an unreadable one: every detector, matches kept out of the index (the strictest policy).
      if (patterns.some((pattern) => typeof pattern !== "string") || (stored.piiPolicy.enabled !== false && known.length === 0)) {
        // A stored block_document stays: run admission compares runs against the raw row, so reading it as
        // block_indexing would refuse every run in a Block-document project.
        next = { ...next, piiPolicy: strictestPiiPolicy(stored.piiPolicy.action === "block_document" ? "block_document" : "block_indexing") };
        restricted.push("piiPolicy");
        reasons.add("pii-policy-unreadable");
      } else {
        next = { ...next, piiPolicy: { ...stored.piiPolicy, patterns: known } };
        reasons.add("pii-pattern-unknown");
      }
    }
  }
  if (dropped.length === 0) return { value: next as T, dropped, restricted, log: null };
  return { value: next as T, dropped, restricted, log: `[pipeline] stored pipeline of ${source} has settings the schema rejects; dropped ${dropped.join(", ")} reasons=${[...reasons].join(",")}` };
}

/**
 * For the settings view only (readStoredPipelineSettings): an enabled PII policy naming detectors this build does not
 * know is shown with the detectors it knows (the unknown ones reported as retired), or, with none it knows, as the
 * strictest policy (restricted). Never used to persist or run a pipeline: a project save keeps the stored privacy mode
 * and PII policy (or refuses to edit them) whenever projectPolicyReadable is false on the raw row, an execution reads the raw row, refuses it
 * where projectPolicyReadable is false (project_policy_unreadable, RunPolicyUnrankable), and normalizeStoredPipelineFeatures
 * keeps the unknown detectors so pii-detect refuses rather than scanning a subset.
 */
export function withoutUnknownPiiDetectorsForSettingsView(stored: Record<string, unknown>): { value: Record<string, unknown>; dropped: string[]; restricted: string[] } {
  const unknown = unknownEnabledPiiDetectors(stored);
  if (unknown.length === 0) return { value: stored, dropped: [], restricted: [] };
  const policy = stored.piiPolicy as Record<string, unknown>;
  const known = (policy.patterns as string[]).filter((pattern) => piiPatternTypeSchema.safeParse(pattern).success);
  const dropped = unknown.map((pattern) => `piiPolicy.patterns[${pattern.slice(0, 64)}]`);
  if (known.length === 0) {
    return { value: { ...stored, piiPolicy: strictestPiiPolicy(policy.action === "block_document" ? "block_document" : "block_indexing") }, dropped, restricted: ["piiPolicy"] };
  }
  return { value: { ...stored, piiPolicy: { ...policy, patterns: known } }, dropped, restricted: [] };
}

/**
 * The strictest PII policy short of blocking whole documents (which not every fleet runs): every detector, pages with a
 * match kept out of the index. A row that already chose block_document keeps it.
 */
function strictestPiiPolicy(action: "block_indexing" | "block_document" = "block_indexing"): Record<string, unknown> {
  return { enabled: true, action, patterns: [...piiPatternTypeSchema.options] };
}

/**
 * A stored row in either extraction shape, read onto the legacy fields (extraction-config.ts). A row holding both names
 * that disagree keeps its legacy fields and logs (never a raise from the newer name). An unsupported `configVersion`
 * throws (fail closed).
 */
function readStoredExtractionShape(stored: Record<string, unknown>, source: string): Record<string, unknown> {
  try {
    return convertExtractionConfigInput(stored).value;
  } catch (error) {
    if (!(error instanceof ExtractionConfigConflictError)) throw error;
    console.error(`[pipeline] stored pipeline of ${source} has conflicting extraction names; kept the legacy fields: ${error.message}`);
    const { visuals: _visuals, ...rest } = stored;
    return convertExtractionConfigInput(rest).value;
  }
}

/** Keys whose override value replaces the base value instead of merging into it. */
const replacedPipelineKeys = new Set(["outputSchema", "vectorBackends"]);

function mergeOverrideRecord(
  base: Record<string, unknown>,
  overrides: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    const current = next[key];
    next[key] =
      !(depth === 0 && replacedPipelineKeys.has(key)) && isPlainRecord(value) && isPlainRecord(current)
        ? mergeOverrideRecord(current, value, depth + 1)
        : value;
  }
  return next;
}

/**
 * Deep-merges partial per-request overrides onto a full pipeline (usually a
 * project's stored pipeline). Nested settings merge key by key; arrays,
 * `outputSchema` and `vectorBackends` replace. The result is normalized.
 */
export function mergePipelineFeatures(
  base: PipelineFeatures | PipelineFeatureOverrides | null | undefined,
  overrides?: PipelineFeatureOverrides | null,
): PipelineFeatures {
  const normalizedBase = normalizePipelineFeatures(base ?? defaultPipelineFeatures);
  // New names (`quality` words, `visuals`) become legacy fields; `visuals: null` unsets the base's chart tier.
  const migratedOverrides = migrateLegacyQualitySettings(overrides);
  // `readScans` alone toggles the base's level: it reads the base's highest rung, so Read scans on a Smartest project
  // keeps Smartest and Read scans off lowers it to Fastest without scans.
  const rungContext = isPlainRecord(migratedOverrides) && "readScans" in migratedOverrides && migratedOverrides.quality !== "auto" && normalizeQualityLevel(migratedOverrides.quality) === null
    && !(isPlainRecord(migratedOverrides.ladder) && migratedOverrides.ladder.maxRung !== undefined)
    ? { ...migratedOverrides, ladder: { ...(isPlainRecord(migratedOverrides.ladder) ? migratedOverrides.ladder : {}), maxRung: normalizedBase.ladder.maxRung } }
    : migratedOverrides;
  const converted = convertExtractionConfigInput(rungContext);
  overrides = converted.value;
  // The summary tree is never an override: the base's stored value always wins (summary-tree.ts). An upload, a chat
  // proposal or a report recommendation that names it changes nothing.
  if (overrides && "summaryTree" in overrides) {
    const { summaryTree: _summaryTree, ...rest } = overrides;
    overrides = rest;
  }
  if (!overrides || Object.keys(overrides).length === 0) return normalizedBase;
  // A profile override changes the model: the base's model URI and target (its old profile's, or an admin override of
  // it) go, so the new profile's default applies, unless the override names its own.
  const baseRecord = { ...(normalizedBase as unknown as Record<string, unknown>) };
  if (converted.tierUnset && isPlainRecord(baseRecord.chartExport)) {
    const { tier: _tier, ...chartExport } = baseRecord.chartExport;
    baseRecord.chartExport = chartExport;
  }
  for (const section of ["embedding", "vision"] as const) {
    const override = (overrides as Record<string, unknown>)[section] as Record<string, unknown> | undefined;
    const current = baseRecord[section] as Record<string, unknown> | undefined;
    if (section === "vision" && override?.modelUri !== undefined) delete baseRecord.visionModelFromProfile;
    if (override && typeof override.profile === "string" && current && override.profile !== current.profile && override.modelUri === undefined) {
      const { modelUri: _modelUri, target: _target, ...rest } = current;
      baseRecord[section] = rest;
    }
  }
  // An older client toggles only contextualChunkPreambles: that switch then decides the mode (true = structural,
  // false = none), not a chunkPreamble stored on the base.
  if ("contextualChunkPreambles" in overrides && !("chunkPreamble" in overrides)) delete baseRecord.chunkPreamble;
  return normalizePipelineFeatures(
    mergeOverrideRecord(
      baseRecord,
      overrides as Record<string, unknown>,
      0,
    ) as PipelineFeatureOverrides,
  );
}

// `readScans` is input-only: mergePipelineFeatures converts it against the project (it is never stored).
const pipelineFeatureKeys = new Set(
  Object.keys(defaultPipelineFeatures).filter(key => key !== "visionModelFromProfile")
    .concat(["outputSchema", "restartFromStage", "readScans", "chunkPreamble"]),
);

/**
 * Validates partial pipeline overrides (as sent with an upload) without
 * filling in defaults, so they can be merged onto the project pipeline.
 */
export const pipelineFeatureOverridesSchema = z
  .preprocess((value, ctx) => {
    const migrated = withCanonicalExtractorIds(migrateLegacyQualitySettings(value as never)) as unknown;
    // A per-request override (upload, extract, publication patch) merges onto the project and cannot express "reset to
    // the default": `visuals: null` is refused, like any value outside the ladder.
    if (isPlainRecord(migrated) && "visuals" in migrated && migrated.visuals !== undefined && !isVisualsLevel(migrated.visuals)) {
      ctx.addIssue({ code: "custom", path: ["visuals"], message: "visuals must be one of none, figures, charts, charts-ai (omit it for the project's setting)", input: value });
      const { visuals: _visuals, ...rest } = migrated;
      return rest;
    }
    // `readScans: true` alone keeps the project's level (Smartest stays Smartest), which only the merge onto the
    // project can tell: it stays in the override for mergePipelineFeatures to convert against the base.
    const deferReadScans = isPlainRecord(migrated) && migrated.readScans === true && migrated.quality !== "auto" && normalizeQualityLevel(migrated.quality) === null
      && !(isPlainRecord(migrated.ladder) && migrated.ladder.maxRung !== undefined);
    try {
      if (deferReadScans) {
        const { readScans: _readScans, ...rest } = migrated as Record<string, unknown>;
        return { ...(convertExtractionConfigInput(rest).value as Record<string, unknown>), readScans: true };
      }
      return convertExtractionConfigInput(migrated).value;
    } catch (error) {
      if (!(error instanceof ExtractionConfigConflictError) && !(error instanceof UnsupportedConfigVersionError)) throw error;
      ctx.addIssue({ code: "custom", path: [error instanceof UnsupportedConfigVersionError ? "configVersion" : error.field], message: error.message, input: value });
      return migrated;
    }
  }, z.record(z.string(), z.unknown()))
  .superRefine((value, ctx) => {
    const unknownKeys = Object.keys(value).filter((key) => !pipelineFeatureKeys.has(key));
    for (const key of unknownKeys) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `Unknown pipeline setting '${key}'` });
    }
    if (unknownKeys.length) return;
    const merged = mergeOverrideRecord(defaultPipelineFeatures as unknown as Record<string, unknown>, value, 0);
    const parsed = pipelineFeaturesSchema.safeParse(merged);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
      }
    }
  })
  .transform((value) => value as PipelineFeatureOverrides);

export function getPipelineStagePlan(
  source?: PipelineFeatureOverrides | PipelineFeatures | null,
): PipelineStagePlanItem[] {
  return compilePipelinePlan(source).stages;
}

export function getPipelineStageOrder(
  source?: PipelineFeatureOverrides | PipelineFeatures | null,
): PipelineRunStage[] {
  return compilePipelinePlan(source).stageOrder;
}

/**
 * Stages search does not need. A document is searchable once `index` marks
 * it completed; summaries, structured fields, graph evidence, page rows and
 * propositions add to it later. None of them produces an output that `embed`
 * or `index` consumes (see `stageDataFlow`).
 */
export const postIndexStages: readonly PipelineRunStage[] = [
  "document-summary",
  "structured-extract",
  "graph-enrich",
  "page-index",
  "proposition-index",
];

/**
 * The order a run executes its stages in. With `indexBeforeEnrich`, the
 * stages in `postIndexStages` move after `index` (keeping their relative
 * order), so the critical path to searchable is ... pii-detect, embed, index.
 * The run still completes only after every stage. Without `index` in the
 * order nothing moves. Canonical order (`pipelineStageOrder`) stays the
 * reference for partial-run planning and display.
 */
export function executionStageOrder(
  stageOrder: readonly PipelineRunStage[],
  options: { indexBeforeEnrich?: boolean } = {},
): PipelineRunStage[] {
  const indexAt = stageOrder.indexOf("index");
  if (!options.indexBeforeEnrich || indexAt < 0) return [...stageOrder];
  const deferred = stageOrder.filter(
    (stage, position) => position < indexAt && postIndexStages.includes(stage),
  );
  if (deferred.length === 0) return [...stageOrder];
  const kept = stageOrder.filter((stage) => !deferred.includes(stage));
  const keptIndexAt = kept.indexOf("index");
  return [...kept.slice(0, keptIndexAt + 1), ...deferred, ...kept.slice(keptIndexAt + 1)];
}

/**
 * The order a run is executing `stageOrder` in, for progress views. Whether
 * the run moved its enrichment stages after `index` is recorded only in the
 * workflow input, so it is inferred from stage state rows: every stage that
 * starts writes one, so an enrichment stage without rows while a stage it
 * canonically precedes (`embed`, `index`) has started or is current means the
 * run executes `executionStageOrder(..., { indexBeforeEnrich: true })`.
 * Without that, positional inference would show the moved stages completed.
 */
export function inferExecutionStageOrder<T extends string>(
  stageOrder: readonly T[],
  evidence: { hasState: (stage: string) => boolean; currentStage?: string | null },
): T[] {
  const stages = stageOrder as readonly string[];
  for (const reached of ["index", "embed"] as const) {
    if (!stages.includes(reached)) continue;
    if (!evidence.hasState(reached) && evidence.currentStage !== reached) continue;
    const reachedAt = pipelineStageOrder.indexOf(reached);
    const moved = postIndexStages.some((stage) =>
      stages.includes(stage) && pipelineStageOrder.indexOf(stage) < reachedAt && !evidence.hasState(stage));
    if (moved) return executionStageOrder(stageOrder as unknown as PipelineRunStage[], { indexBeforeEnrich: true }) as unknown as T[];
  }
  return [...stageOrder];
}

export function getPipelineStageLabel(stage: RunStage): string {
  return pipelineStageLabels[stage];
}

/**
 * Data flow of one stage: the outputs (document artifacts and derived rows)
 * it reads and writes. This one graph drives partial runs: which stages a
 * re-run stage invalidates, which stages must run together, and which inputs a
 * source document must supply.
 */
export interface StageDataFlow {
  /** Outputs the stage reads when present. A changed one makes the stage re-run. */
  consumes?: readonly string[];
  /**
   * Inputs the stage cannot run without: one of each group must come from an
   * earlier stage of the same run or from the source document.
   */
  requires?: readonly (readonly string[])[];
  /** Inputs that must be produced by this same run (they are keyed to its run or documents). */
  sameRun?: readonly string[];
  /** Outputs the stage writes, given the run's features. */
  produces?: readonly string[] | ((features: PipelineFeatures) => readonly string[]);
  /** Why a partial run cannot copy this stage's outputs and must always re-run it. */
  alwaysRerun?: string;
}

const extractedText = ["markdown", "canonical-document", "extraction-contract"] as const;

export const stageDataFlow: Record<PipelineRunStage, StageDataFlow> = {
  quarantine: {
    produces: ["quarantine"],
    // Fail closed (council R7-H1): parsers read only what this run's own quarantine decided and scanned (worker
    // lib/parse-source.ts); another run's decision predates this build or its copy goes with that run's retention.
    alwaysRerun: "every parse reads the scan decision and scanned copy of this run's own quarantine",
  },
  "format-detect": { produces: ["normalizedFormat"] },
  "to-canonical": { consumes: ["normalizedFormat"], produces: ["to-canonical"] },
  "format-tooling": { consumes: ["normalizedFormat"], produces: ["format-tooling"] },
  normalize: { consumes: ["normalizedFormat"], produces: ["normalize"] },
  "pdf-tooling": { produces: ["pdf-tooling"] },
  "split-pages": { produces: ["pages"] },
  "document-map": {
    consumes: ["pages", "normalizedFormat"],
    produces: ["document-map", "page-labels"],
  },
  "page-embed": { consumes: ["pages"], produces: ["page-image-vectors"] },
  "extract-markdown": {
    consumes: ["normalizedFormat", "parser-playbook", "hasTablePages", "images"],
    produces: [
      ...extractedText,
      "markdown-manifest",
      "artifact-graph",
      "heatmap",
      "markdown-critique",
      "parser-eval",
      "pdf-regions",
      "page-image-evidence",
    ],
  },
  "extract-html": { produces: ["html", "html-manifest"] },
  "classify-route": {
    consumes: ["canonical-document", "markdown-manifest", "extraction-contract", "page-image-evidence"],
    produces: ["classification", "parser-playbook"],
  },
  "route-pages": {
    consumes: ["classification", "canonical-document", "parser-playbook"],
    produces: ["page-route-plan"],
  },
  "render-images": { consumes: ["classification", "page-route-plan"], produces: ["images", "page-images"] },
  "vision-extract": {
    consumes: ["canonical-document", "extraction-contract", "parser-playbook", "classification", "images", "page-route-plan"],
    produces: [...extractedText, "canonical-reconciliation", "page-images"],
  },
  "pii-detect": {
    consumes: [...extractedText, "html"],
    // Redaction and page/section withholding rewrite the extracted text (the scan points the slots at its own copies), so every stage that reads it
    // (summary, propositions, structured fields, page text) re-runs instead of reusing what was built from the
    // unwithheld text. Redaction also rewrites the HTML rendering.
    produces: (features) =>
      features.piiPolicy.action === "redact_artifacts"
        ? ["pii-decision", ...extractedText, "html"]
        : features.piiPolicy.action === "block_indexing"
          ? ["pii-decision", ...extractedText]
          : ["pii-decision"],
    alwaysRerun: "PII policy decisions gate indexing of each document and are not copied",
  },
  "document-summary": { consumes: ["markdown"], requires: [["markdown"]], produces: ["summary"] },
  "structured-extract": {
    consumes: ["markdown", "canonical-document"],
    requires: [["markdown", "canonical-document"]],
    produces: ["structured"],
  },
  embed: {
    consumes: ["markdown", "canonical-document"],
    requires: [["markdown", "canonical-document"]],
    produces: ["embeddings", "chunks", "json-schema"],
  },
  "graph-enrich": {
    consumes: ["embeddings", "chunks"],
    sameRun: ["embeddings"],
    produces: ["knowledge-graph"],
    alwaysRerun: "graph evidence is keyed to the new document's chunks",
  },
  // page-index also links this run's chunks to their pages.
  "page-index": { consumes: ["markdown", "chunks"], requires: [["markdown"]], produces: ["page-text"] },
  "proposition-index": { consumes: ["markdown"], requires: [["markdown"]], produces: ["propositions"] },
  index: {
    consumes: ["embeddings", "pii-decision"],
    sameRun: ["embeddings"],
    produces: ["vectors"],
    alwaysRerun: "vector rows are keyed to the new document",
  },
  "summary-tree": {
    consumes: ["embeddings", "vectors"],
    sameRun: ["embeddings"],
    produces: ["summary-tree"],
    // Never copied from a source document: unchanged sections reuse the replaced version's summary text by hash instead.
    alwaysRerun: "summary rows are keyed to the new document",
  },
};

export function stageOutputs(stage: PipelineRunStage, features: PipelineFeatures): readonly string[] {
  const produces = stageDataFlow[stage].produces ?? [];
  return typeof produces === "function" ? produces(features) : produces;
}

/** Enabled stages before `stage` that write `output`, in pipeline order. */
function earlierProducers(
  stage: PipelineRunStage,
  output: string,
  enabled: readonly PipelineRunStage[],
  features: PipelineFeatures,
): PipelineRunStage[] {
  const position = pipelineStageOrder.indexOf(stage);
  return enabled.filter(
    (candidate) =>
      pipelineStageOrder.indexOf(candidate) < position && stageOutputs(candidate, features).includes(output),
  );
}

/**
 * Executed stages of a partial plan whose required inputs are produced by no
 * earlier executed stage and are missing on the source document. `available`
 * holds the source document's artifact names (`markdown`, ...).
 */
export function findMissingReuseInputs(
  plan: Pick<CompiledPipelinePlan, "stageOrder" | "reusedStages" | "features">,
  available: ReadonlySet<string>,
): Array<{ stage: PipelineRunStage; anyOf: string[] }> {
  if (plan.reusedStages.length === 0) return [];
  const missing: Array<{ stage: PipelineRunStage; anyOf: string[] }> = [];
  for (const stage of plan.stageOrder) {
    for (const group of stageDataFlow[stage].requires ?? []) {
      const satisfied = group.some(
        (input) =>
          available.has(input) || earlierProducers(stage, input, plan.stageOrder, plan.features).length > 0,
      );
      if (!satisfied) missing.push({ stage, anyOf: [...group] });
    }
  }
  return missing;
}

/**
 * Pipeline feature keys that select a partial run's stages rather than
 * describe its output. SQL comparisons drop them with `pipeline - keys`.
 */
export const stageSelectionKeys = ["restartFromStage", "stageSubset"] as const;

/** Pipeline features without the per-run stage selection (for copying, version hashes and dedup keys). */
export function withoutStageSelection<T extends { restartFromStage?: unknown; stageSubset?: unknown }>(
  features: T,
): Omit<T, "restartFromStage" | "stageSubset"> {
  const { restartFromStage: _restart, stageSubset: _subset, ...rest } = features;
  return rest;
}

/**
 * Pipeline features for version hashes: drops stage selection plus
 * `indexingMode`/`materialization`/`visualPages`, so switching modes (or the
 * new `visualPages` default appearing on stored pipelines) never marks chunks stale.
 * `summaryTree` is dropped too: the tree is a separate index built from the chunks, so
 * turning it on or off (or the key appearing on stored pipelines) changes no chunk. `ladder` is dropped at its defaults.
 * The stored pipeline keeps those fields (use `withoutStageSelection` there).
 */
export function pipelineVersionFeatures<T extends object>(
  features: T,
): Omit<T, "restartFromStage" | "stageSubset" | "indexingMode" | "materialization" | "visualPages" | "summaryTree"> {
  const {
    restartFromStage: _restart,
    stageSubset: _subset,
    indexingMode: _mode,
    materialization: _materialization,
    visualPages: _visualPages,
    summaryTree: _summaryTree,
    ...rest
  } = features as T & Record<string, unknown>;
  // The Auto ladder at its defaults (no limit) changes no output: dropped, so the key appearing on stored pipelines never
  // changes a version hash. A limit stays in the hash.
  if ("ladder" in rest) {
    // Hashed as its effective limits, so equal limits written differently (an explicit null, a share of 1) hash alike.
    const { active, ...limits } = effectiveLadder({ quality: "auto", ladder: rest.ladder as never });
    if (active) (rest as Record<string, unknown>).ladder = limits;
    else delete (rest as Record<string, unknown>).ladder;
  }
  return rest as Omit<T, "restartFromStage" | "stageSubset" | "indexingMode" | "materialization" | "visualPages" | "summaryTree">;
}

function selectStages(
  features: PipelineFeatures,
  enabled: PipelineStagePlanItem[],
): { selected: Set<PipelineRunStage>; addedStages: CompiledPipelinePlan["addedStages"] } | null {
  let selected: Set<PipelineRunStage>;
  if (features.stageSubset) {
    const subset = new Set<string>(features.stageSubset);
    selected = new Set(enabled.filter((item) => subset.has(item.stage)).map((item) => item.stage));
  } else if (features.restartFromStage) {
    const start = pipelineStageOrder.indexOf(features.restartFromStage as PipelineRunStage);
    selected = new Set(
      enabled
        .filter((item) => pipelineStageOrder.indexOf(item.stage) >= start)
        .map((item) => item.stage),
    );
  } else {
    return null;
  }

  return closeStageSelection(selected, enabled.map((item) => item.stage), features, true);
}

/**
 * Grow `selected` to the stages `stageDataFlow` forces. With `forceAlwaysRerun`, stages marked `alwaysRerun`
 * join whenever anything runs (partial reprocess); without it only data dependencies pull stages in
 * (impact analysis: a summary change must not re-run `index`).
 */
function closeStageSelection(
  selected: Set<PipelineRunStage>,
  enabledStages: PipelineRunStage[],
  features: PipelineFeatures,
  forceAlwaysRerun: boolean,
): { selected: Set<PipelineRunStage>; addedStages: CompiledPipelinePlan["addedStages"] } {
  const addedStages: CompiledPipelinePlan["addedStages"] = [];
  // Nothing requested is enabled: run nothing rather than only the forced stages.
  if (selected.size === 0) return { selected, addedStages };
  const add = (stage: PipelineRunStage, reason: string): boolean => {
    if (!enabledStages.includes(stage) || selected.has(stage)) return false;
    selected.add(stage);
    addedStages.push({ stage, reason });
    return true;
  };
  if (forceAlwaysRerun) {
    for (const stage of enabledStages) {
      const reason = stageDataFlow[stage].alwaysRerun;
      if (reason) add(stage, reason);
    }
  }
  // Fixed point: same-run inputs pull in their producers, and every output a
  // re-run stage writes re-runs the later stages that consume it.
  for (let changed = true; changed; ) {
    changed = false;
    for (const stage of enabledStages.filter((candidate) => selected.has(candidate))) {
      for (const input of stageDataFlow[stage].sameRun ?? []) {
        for (const producer of earlierProducers(stage, input, enabledStages, features)) {
          if (add(producer, `${stage} reads ${input} produced in the same run`)) changed = true;
        }
      }
      const outputs = stageOutputs(stage, features);
      const position = pipelineStageOrder.indexOf(stage);
      for (const consumer of enabledStages) {
        if (pipelineStageOrder.indexOf(consumer) <= position) continue;
        const input = (stageDataFlow[consumer].consumes ?? []).find((name) => outputs.includes(name));
        if (input && add(consumer, `input changed: ${input} (from ${stage})`)) changed = true;
      }
    }
  }
  return { selected, addedStages };
}

/**
 * The stages a run executes. Full runs execute every enabled stage. Partial
 * runs (restartFromStage / stageSubset) execute the selected enabled stages
 * plus the stages `stageDataFlow` forces, listed in `addedStages`; the other
 * enabled stages are `reusedStages`, whose outputs the worker seeds from the
 * source document before the first stage runs.
 */
export function compilePipelinePlan(
  source?: PipelineFeatureOverrides | PipelineFeatures | null,
): CompiledPipelinePlan {
  const features = normalizePipelineFeatures(source);
  const enabled = pipelineStagePlan.filter((item) => item.isEnabled(features));
  const selection = selectStages(features, enabled);
  const stages = selection ? enabled.filter((item) => selection.selected.has(item.stage)) : enabled;
  const reusedStages = selection
    ? enabled.filter((item) => !selection.selected.has(item.stage)).map((item) => item.stage)
    : [];
  const phases = Array.from(
    stages.reduce((byKey, item) => {
      const phase = byKey.get(item.phase) ?? {
        key: item.phase,
        label: item.phaseLabel,
        stages: [] as PipelineRunStage[],
      };
      phase.stages.push(item.stage);
      byKey.set(item.phase, phase);
      return byKey;
    }, new Map<PipelineStagePhaseKey, CompiledPipelinePlanPhase>()),
    ([, phase]) => phase,
  );

  return {
    features,
    stages,
    stageOrder: stages.map((item) => item.stage),
    phases,
    stagesByName: Object.fromEntries(
      pipelineStagePlan.map((item) => [item.stage, item]),
    ) as Record<PipelineRunStage, PipelineStagePlanItem>,
    reusedStages,
    addedStages: selection?.addedStages ?? [],
  };
}

/**
 * Why a stored setting was reset on read. Generic on purpose: callers see the setting's top-level name and one of
 * these, never the stored value or the validation text (which can name a model or an extractor).
 * - `retired`: it named something no longer offered (a model, an extractor, a PII detector); the default applies.
 * - `invalid`: it no longer validates; the product default applies.
 * - `restricted`: it restricts privacy, egress or spend and no longer validates; the strictest value applies.
 */
export type StoredSettingsRepairReason = "retired" | "invalid" | "restricted";
export interface StoredSettingsRepair {
  /** `pipeline.<setting>` (top-level setting only), or `pipeline` when the whole stored value was unreadable. */
  path: string;
  reason: StoredSettingsRepairReason;
}
export interface StoredPipelineRead {
  /** The settings to use: every stored value that validates, with a fallback for each one that does not. */
  features: PipelineFeatures;
  /** One entry per reset top-level setting; empty when the stored value read as is. */
  repairs: StoredSettingsRepair[];
  /** The exact dotted paths dropped, for logs only (may include stored ids). */
  dropped: string[];
  /** One log line describing the reset, or null; the reader never logs, callers write it once per row. */
  log: string | null;
}

/**
 * Read a stored pipeline snapshot (a run's, or an old project row) that may
 * predate the current schema: retired keys and nulls where values are now
 * required. Each validation pass drops exactly the fields the schema reports
 * so defaults fill them; a list of historical runs never fails on one row.
 */
export function parseStoredPipelineFeatures(stored: unknown, sourceName = "a stored pipeline"): PipelineFeatures {
  const read = readStoredPipelineSettings(stored, sourceName);
  if (read.log) logStoredReadOnce(`${sourceName}|${read.dropped.join(",")}`, read.log);
  return read.features;
}

const RESTRICTED_LOCAL_PROFILE = "cheapest-local";

/**
 * The one reader for a stored pipeline (project rows, run snapshots, project version snapshots). It never throws
 * because a stored field no longer validates: each such field is dropped and replaced, and reported in `repairs`.
 * A field that validates is kept as stored. Writes stay strict (normalizePipelineFeatures on the request).
 *
 * Fallbacks for a field that does not validate. A setting that restricts privacy, egress or spend is never replaced
 * by a value weaker than any valid value it could have held:
 *
 * | Setting                     | Fallback when unreadable                                                         |
 * |-----------------------------|----------------------------------------------------------------------------------|
 * | privacyMode                 | "strict-privacy" (no hosted calls, every blocked call audited)                   |
 * | piiPolicy                   | enabled, every detector, action "block_indexing"                                 |
 * | webTools                    | false (no web search or fetch)                                                   |
 * | webhooks                    | { enabled: false, events: [] } (no deliveries)                                   |
 * | maxCostCents                | a positive number is floored (at least 1); anything else is a 1 cent cap.        |
 * |                             | 0 and null mean "no cap" to the worker, so neither is ever the fallback.         |
 * | ladder                      | { maxRung: "fast" } (Auto never escalates a page to a billed rung)               |
 * | visionFallback              | false (no vision reads unless quality "good" turns them on)                      |
 * | mediaVideo                  | { enabled: false } (no frame reads)                                              |
 * | pageRouter                  | the default router: no mode, free feature routing (no decision-model spend)      |
 * | embedding, vision (section  | under a restricted privacy mode: profile "cheapest-local" (never a hosted model) |
 * |   or profile)               | under "standard": the product default                                            |
 * | quality                     | "fast" (the cheapest reading level); "auto" when the row indexes in visual mode,  |
 * |                             | which refuses Fast                                                               |
 * | contextualChunkPreambles    | false (no model call per chunk)                                                  |
 * | chunkPreamble               | "none" (no model call, no preamble)                                              |
 * | figures                     | false (no figure pass or chart reads)                                            |
 * | pii patterns                | unknown names dropped; a list with a non-name, or an enabled policy left with   |
 * |                             | none, is the strictest policy                                                    |
 * | embed vs graph features     | the graph features go off; a stored false is never deleted to resolve a conflict |
 * | Nitro model w/o Speed boost | the Nitro model goes (deployment default), Speed boost stays off                 |
 * | textGeneration,             | the product default: the deployment's default text model (hosted text calls are |
 * |   inferenceLane             | refused at call time under a restricted privacy mode), the "standard" lane       |
 * | anything else               | the product default (embed, indexVectors, summaryTree off, ...)                  |
 *
 * A stored value that is not an object at all (a string, a number, a list) reads as defaults with every guarded
 * setting above at its strictest value, and local profiles. `null`/absent reads as plain defaults (nothing stored).
 */
export function readStoredPipelineSettings(stored: unknown, sourceName = "a stored pipeline"): StoredPipelineRead {
  const repairs = new Map<string, StoredSettingsRepairReason>();
  const dropped: string[] = [];
  const rank: Record<StoredSettingsRepairReason, number> = { retired: 0, invalid: 1, restricted: 2 };
  const note = (path: string, reason: StoredSettingsRepairReason) => {
    dropped.push(path);
    const top = path === "" ? "pipeline" : `pipeline.${path.split(/[.[]/)[0]}`;
    const previous = repairs.get(top);
    if (previous === undefined || rank[reason] > rank[previous]) repairs.set(top, reason);
  };
  const result = (read: PipelineFeatures): StoredPipelineRead => {
    let features = read;
    // A restricted privacy mode never reads with a hosted vision model when the row's vision or privacy setting was
    // reset (the schema admits a hosted vision profile there; calls are refused at run time, the page must not show it).
    const touched = ["pipeline", "pipeline.vision", "pipeline.privacyMode"].some((path) => repairs.has(path));
    if (touched && features.privacyMode !== "standard" && features.vision.target !== "local") {
      try {
        features = normalizePipelineFeatures({ ...features, vision: { profile: RESTRICTED_LOCAL_PROFILE } } as PipelineFeatureOverrides);
        note("vision", "restricted");
      } catch {
        // Keep the read; the run-time privacy gate still refuses hosted vision calls.
      }
    }
    const list = [...repairs].map(([path, reason]) => ({ path, reason }));
    return {
      features,
      repairs: list,
      dropped,
      log: list.length === 0 ? null : `[pipeline] stored pipeline of ${sourceName} has settings that no longer validate; reset ${list.map((repair) => `${repair.path}(${repair.reason})`).join(", ")} (dropped ${dropped.map((path) => path || "pipeline").join(", ")})`,
    };
  };

  if (stored === null || stored === undefined) return result(normalizePipelineFeatures(null));
  if (!isPlainRecord(stored)) {
    // Not an object at all: nothing in it can be read, so every guarded setting is at its strictest.
    note("", "restricted");
    return result(strictestStoredPipelineFeatures());
  }

  let sanitized: Record<string, unknown>;
  try {
    // A settings view, not an execution: see withoutUnknownPiiDetectorsForSettingsView.
    const view = withoutUnknownPiiDetectorsForSettingsView(stored);
    for (const path of view.dropped) note(path, "retired");
    for (const path of view.restricted) note(path, "restricted");
    const report = sanitizeStoredPipelineReport(view.value, sourceName);
    sanitized = structuredClone(report.value);
    for (const path of report.dropped) note(path, "retired");
    for (const path of report.restricted) note(path, "restricted");
  } catch (error) {
    // A `configVersion` this build does not know was written by a newer one: its fields cannot be read with this
    // build's meanings, so the read fails closed. Callers that list rows show such a row with every guarded setting at
    // its strictest (strictestStoredPipelineFeatures) and refuse to save over it.
    if (error instanceof UnsupportedConfigVersionError) throw error;
    sanitized = structuredClone(stored);
  }
  try {
    return result(normalizePipelineFeatures(sanitized as PipelineFeatureOverrides));
  } catch {
    // Fall through to the per-field pass.
  }

  // Settings that restrict what may happen to a customer's content are never replaced by a weaker default: an
  // unreadable value becomes the strictest one.
  const guarded = guardedStoredSettings(sanitized);
  for (const key of guarded.replaced) note(key, "restricted");
  // The row holds a privacy mode whenever `guarded` does; absent means the default, "standard".
  const restrictedPrivacy = guarded.values.privacyMode !== undefined && guarded.values.privacyMode !== "standard";
  const source: Record<string, unknown> = { ...sanitized, ...guarded.values };
  const section = (key: string): Record<string, unknown> => (isPlainRecord(source[key]) ? { ...source[key] } : {});
  const setFalse = (key: string): boolean => {
    if (source[key] === false) return false;
    source[key] = false;
    note(key, "invalid");
    return true;
  };
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      return result(normalizePipelineFeatures(source as PipelineFeatureOverrides));
    } catch (error) {
      const issues = (error as { issues?: Array<{ code: string; path: PropertyKey[]; keys?: string[] }> }).issues;
      if (!issues?.length) {
        // Not a validation issue: the stored-model migration refused a legacy model it cannot place (not a catalog id,
        // or a model on an endpoint of its own). The model goes and the section reads with the local profile, never the
        // default hosted model (a row that pinned its own endpoint is never rerouted to ours).
        let stripped = false;
        for (const head of ["vision", ...(restrictedPrivacy ? ["embedding"] : [])]) {
          const current = section(head);
          const legacy = ["model", "remoteFallbackModel", "runtime", "baseUrl", "provider"].filter((key) => Object.hasOwn(current, key));
          if (legacy.length === 0) continue;
          for (const key of [...legacy, "modelUri", "target", "remoteFallbackModelUri", "dimensions", "batchSize"]) delete current[key];
          source[head] = { ...current, profile: RESTRICTED_LOCAL_PROFILE };
          note(`${head}.model`, "restricted");
          stripped = true;
        }
        if (stripped) continue;
        break;
      }
      let changed = false;
      for (const issue of issues) {
        const path = issue.path.map(String);
        const head = path[0];
        // Guarded settings were made valid above; an issue on one is a conflict with another field, which goes instead.
        if (path.length === 1 && Object.hasOwn(guarded.values, head!)) continue;
        // Under a restricted privacy mode an unreadable model section, profile or sub-key goes, and the section reads
        // with the local profile (never the hosted default, and never a stored model URI).
        if (restrictedPrivacy && (head === "embedding" || head === "vision")) {
          const current = path.length === 1 && issue.code !== "unrecognized_keys" ? {} : section(head);
          for (const key of [...(issue.code === "unrecognized_keys" ? issue.keys ?? [] : []), ...(path.length >= 2 ? [path[1]!] : []),
            "modelUri", "target", "remoteFallbackModelUri", "model", "remoteFallbackModel", "runtime", "baseUrl"]) delete current[key];
          const local = { ...current, profile: RESTRICTED_LOCAL_PROFILE };
          if (JSON.stringify(source[head]) !== JSON.stringify(local)) {
            source[head] = local;
            note(head, "restricted");
            changed = true;
          }
          continue;
        }
        if (issue.code === "custom") {
          // Refinements that relate two settings: narrow the dependent one, never re-enable what the row turned off.
          if (path.length === 1 && head === "embed") {
            // Graph features need embeddings; a row with embeddings off loses them rather than turning embedding on.
            for (const key of ["graphRag", "graphCommunitySummaries", "entityIndex"]) if (setFalse(key)) changed = true;
            continue;
          }
          if (path.length === 1 && head === "indexVectors") {
            if (setFalse("indexVectors")) changed = true;
            continue;
          }
          if (head === "summaryTree") {
            const tree = section("summaryTree");
            if (tree.enabled !== false) {
              source.summaryTree = { ...tree, enabled: false };
              note("summaryTree", "invalid");
              changed = true;
            }
            continue;
          }
          if (path.length === 1 && head === "speedBoost") {
            // A Nitro model without Speed boost: the Nitro model goes (the deployment default applies), Speed boost stays off.
            const nitro = (value: unknown) => typeof value === "string" && value.trim().endsWith(":nitro");
            for (const key of ["vision", "textGeneration", "pageRouter"]) {
              const record = section(key);
              let edited = false;
              for (const field of ["model", "modelUri", "remoteFallbackModelUri"]) if (nitro(record[field])) { delete record[field]; edited = true; }
              if (isPlainRecord(record.models)) {
                const models = { ...record.models };
                for (const [operation, model] of Object.entries(models)) if (nitro(model)) { delete models[operation]; edited = true; }
                record.models = models;
              }
              if (Array.isArray(record.decisionModel) && record.decisionModel.some(nitro)) { delete record.decisionModel; edited = true; }
              if (nitro(record.decisionModel)) { delete record.decisionModel; edited = true; }
              if (edited) { source[key] = record; note(`${key}.model`, "invalid"); changed = true; }
            }
            continue;
          }
          // A stored `false` named by a refinement is the narrower value: it is never deleted (the default may be on).
          if (path.length === 1 && source[head!] === false) continue;
        }
        let node: unknown = source;
        for (const segment of issue.path.slice(0, -1)) node = (node as Record<PropertyKey, unknown> | undefined)?.[segment];
        if (!node || typeof node !== "object") continue;
        if (issue.code === "unrecognized_keys") {
          const target = issue.path.length ? (node as Record<PropertyKey, unknown>)[issue.path.at(-1)!] : node;
          if (!target || typeof target !== "object") continue;
          for (const key of issue.keys ?? []) {
            if (!Object.hasOwn(target, key)) continue;
            delete (target as Record<string, unknown>)[key];
            note([...path, key].join("."), "invalid");
            changed = true;
          }
        } else if (issue.path.length) {
          const key = issue.path.at(-1)!;
          if (Object.hasOwn(node, key)) {
            delete (node as Record<PropertyKey, unknown>)[key];
            note(path.join("."), "invalid");
            changed = true;
          } else if (path.length === 1 && issue.code === "custom") {
            // A conflict on a setting the row does not hold: the narrower value, never the default that keeps conflicting.
            if (setFalse(String(key))) changed = true;
          }
        }
      }
      if (!changed) break;
    }
  }
  // Nothing else is readable. Keep the guarded settings, with the local profiles a restricted privacy mode requires;
  // if even that does not validate the row is unreadable, and a row with guarded settings never reads as plain defaults.
  note("", "invalid");
  const kept = { ...guarded.values, ...(restrictedPrivacy ? { embedding: { profile: RESTRICTED_LOCAL_PROFILE }, vision: { profile: RESTRICTED_LOCAL_PROFILE } } : {}) };
  if (Object.keys(kept).length === 0) return result(normalizePipelineFeatures(null));
  try {
    return result(normalizePipelineFeatures(kept as PipelineFeatureOverrides));
  } catch {
    return result(normalizePipelineFeatures({ ...kept, embedding: { profile: RESTRICTED_LOCAL_PROFILE }, vision: { profile: RESTRICTED_LOCAL_PROFILE } } as PipelineFeatureOverrides));
  }
}

/**
 * Defaults with every guarded setting at its strictest value and local model profiles: what a stored pipeline that
 * cannot be read at all (not an object, or written by a newer build) reads as wherever it must be shown.
 */
export function strictestStoredPipelineFeatures(): PipelineFeatures {
  return normalizePipelineFeatures(strictestGuardedSettings() as PipelineFeatureOverrides);
}

/** The strictest value of every guarded setting (readStoredPipelineSettings' table), with local model profiles. */
function strictestGuardedSettings(): Record<string, unknown> {
  return {
    privacyMode: "strict-privacy",
    piiPolicy: strictestPiiPolicy(),
    webTools: false,
    webhooks: { enabled: false, events: [] },
    maxCostCents: 1,
    ladder: { maxRung: "fast" },
    visionFallback: false,
    mediaVideo: { enabled: false },
    pageRouter: {},
    quality: "fast",
    contextualChunkPreambles: false,
    figures: false,
    embedding: { profile: RESTRICTED_LOCAL_PROFILE },
    vision: { profile: RESTRICTED_LOCAL_PROFILE },
  };
}

/** A stored cost cap that does not validate: never "no cap" (null or 0). A positive number is floored, else 1 cent. */
function fallbackCostCap(value: unknown): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) && numeric >= 1 ? Math.min(Math.floor(numeric), Number.MAX_SAFE_INTEGER) : 1;
}

/**
 * The stored settings a tolerant read must not weaken, each made valid: kept when it validates on its own, otherwise
 * the strictest value (readStoredPipelineSettings' table). Only settings the row actually holds are returned;
 * `replaced` names the ones that did not validate.
 */
function guardedStoredSettings(stored: Record<string, unknown>): { values: Record<string, unknown>; replaced: string[] } {
  const values: Record<string, unknown> = {};
  const replaced: string[] = [];
  const strictest = strictestGuardedSettings();
  const validAlone = (key: string, value: unknown) => {
    try { normalizePipelineFeatures({ [key]: value } as PipelineFeatureOverrides); return true; } catch { return false; }
  };
  const guard = (key: string, valid: (value: unknown) => boolean, fallback: (value: unknown) => unknown) => {
    if (stored[key] === undefined) return;
    if (valid(stored[key])) {
      values[key] = stored[key];
    } else {
      values[key] = fallback(stored[key]);
      replaced.push(key);
    }
  };
  // Same reading as the request-time gates: a mode that is not recognized is the strictest one.
  guard("privacyMode", (value) => privacyModeSchema.safeParse(value).success, () => strictest.privacyMode);
  // Unreadable: every detector on, and pages with a match kept out of the index.
  // A stored block_document stays block_document: run admission compares runs against the raw row.
  guard("piiPolicy", (value) => isPlainRecord(value) && validAlone("piiPolicy", value),
    () => (isPlainRecord(stored.piiPolicy) && stored.piiPolicy.action === "block_document" ? strictestPiiPolicy("block_document") : strictest.piiPolicy));
  guard("webTools", (value) => typeof value === "boolean", () => false);
  // A webhook setting that does not validate delivers nothing (dropping only a bad `events` list would widen it to all).
  guard("webhooks", (value) => isPlainRecord(value) && validAlone("webhooks", value), () => strictest.webhooks);
  guard("maxCostCents", (value) => value === null || validAlone("maxCostCents", value), fallbackCostCap);
  // Auto ladder limits exist only to cap spend: an unreadable one is the lowest rung.
  guard("ladder", (value) => isPlainRecord(value) && validAlone("ladder", value), () => strictest.ladder);
  guard("visionFallback", (value) => typeof value === "boolean", () => false);
  // Its per-document limits cap frame reads: an unreadable section reads no frames rather than the preset maximum.
  guard("mediaVideo", (value) => isPlainRecord(value) && validAlone("mediaVideo", value), () => strictest.mediaVideo);
  // Its per-document budget caps decision-model spend: an unreadable section is the default router (no mode, free
  // feature routing), never a default budget under a stored paid mode.
  guard("pageRouter", (value) => isPlainRecord(value) && validAlone("pageRouter", value), () => strictest.pageRouter);
  // Quality decides how many pages a billed reader sees: an unreadable level is the cheapest one, never Auto or Good.
  guard("quality", (value) => validAlone("quality", value), () => (stored.indexingMode === "visual" ? "auto" : strictest.quality));
  // One model call per chunk: an unreadable switch is off.
  guard("contextualChunkPreambles", (value) => typeof value === "boolean", () => false);
  // The preamble mode: an unreadable mode makes no model call and adds no text.
  guard("chunkPreamble", (value) => chunkPreambleSchema.safeParse(value).success, () => "none");
  // The figure pass and its chart reads: an unreadable switch is off.
  guard("figures", (value) => typeof value === "boolean", () => false);
  return { values, replaced };
}

/**
 * Stage of the pipeline each feature field feeds. A change to the field re-runs these stages (when enabled in
 * the new config) plus whatever consumes their outputs. `[]` means the field never changes stored data.
 */
const FIELD_SEED_STAGES: Record<keyof PipelineFeatures, readonly PipelineRunStage[]> = {
  speedBoost: [],
  visionModelFromProfile: [],
  firstPass: [],
  afterFirstPass: [],
  figureResume: [],
  indexingMode: [],
  materialization: [],
  visualPages: [],
  inferenceLane: [],
  textGeneration: [],
  quality: ["extract-markdown", "vision-extract"],
  ladder: ["extract-markdown", "vision-extract"],
  pageImages: ["render-images"],
  documentExtraction: ["extract-markdown"],
  visionFallback: ["vision-extract"],
  vision: ["vision-extract"],
  htmlExtraction: ["extract-html"],
  markdownExtraction: ["extract-markdown"],
  embed: ["embed"],
  indexVectors: ["index"],
  embedding: ["embed"],
  vectorBackends: ["index"],
  preserveTables: ["extract-markdown"],
  preserveCode: ["extract-markdown"],
  preserveImages: ["extract-markdown"],
  maxCostCents: [],
  outputSchema: ["structured-extract"],
  structuredExtraction: ["structured-extract"],
  pageIndex: ["page-index"],
  summarize: ["document-summary"],
  chunkOverlap: ["embed"],
  contextualChunkPreambles: ["embed"],
  chunkPreamble: ["embed"],
  propositionIndex: ["proposition-index"],
  graphRag: ["graph-enrich"],
  graphCommunitySummaries: ["graph-enrich"],
  entityIndex: ["graph-enrich"],
  graph: ["graph-enrich"],
  restartFromStage: [],
  stageSubset: [],
  piiPolicy: ["pii-detect"],
  privacyMode: ["pii-detect", "index"],
  pdfRegionExtraction: ["extract-markdown"],
  webhooks: [],
  webTools: [],
  pageRouter: ["route-pages"],
  mediaVideo: ["extract-markdown"],
  // Routed visual extraction (chart-data / diagram assignments) runs in vision-extract; exports attach there.
  chartExport: ["vision-extract"],
  figures: ["extract-markdown"],
  // No seed stage: saving the setting never queues a build. Existing documents get a tree only from its own job.
  summaryTree: [],
};

/**
 * Minimal stage set that brings an already-ingested document in line with `after`: the stages fed by changed
 * fields that are enabled in `after`, plus the later stages that consume their outputs (`stageDataFlow`).
 * Unlike a partial reprocess it does not force `alwaysRerun` stages, so a summary-only change is
 * `["document-summary"]`. Pure; order follows the pipeline.
 */
export function affectedStages(before: PipelineFeatures, after: PipelineFeatures): PipelineRunStage[] {
  const enabledItems = pipelineStagePlan.filter((item) => item.isEnabled(after));
  const enabled = enabledItems.map((item) => item.stage);
  const seeds = new Set<PipelineRunStage>();
  for (const key of Object.keys(FIELD_SEED_STAGES) as Array<keyof PipelineFeatures>) {
    if (pipelineValuesEqual(before[key], after[key])) continue;
    for (const stage of FIELD_SEED_STAGES[key]) if (enabled.includes(stage)) seeds.add(stage);
  }
  if (seeds.size === 0) return [];
  const { selected } = closeStageSelection(seeds, enabled, after, false);
  return enabled.filter((stage) => selected.has(stage));
}

/**
 * The stages that rebuild what `fields` feed, for an unchanged configuration: their enabled seed stages plus the later
 * stages that consume their outputs, in pipeline order. A plain index rebuild uses the index-identity settings.
 */
export function fieldRebuildStages(features: PipelineFeatures, fields: readonly (keyof PipelineFeatures)[]): PipelineRunStage[] {
  const enabled = pipelineStagePlan.filter((item) => item.isEnabled(features)).map((item) => item.stage);
  const seeds = new Set<PipelineRunStage>();
  for (const field of fields) for (const stage of FIELD_SEED_STAGES[field]) if (enabled.includes(stage)) seeds.add(stage);
  if (seeds.size === 0) return [];
  const { selected } = closeStageSelection(seeds, enabled, features, false);
  return enabled.filter((stage) => selected.has(stage));
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v);
}

/** Deep equality for pipeline feature values, independent of object key order. */
export function pipelineValuesEqual(a: unknown, b: unknown): boolean {
  return a === b || stableJson(a) === stableJson(b);
}

/**
 * Whether a run takes the first pass: the deploy flag DOCSLURP_FIRST_PASS=on and the pipeline not `off`. The deploy flag
 * always wins (unsetting it is the rollback), so `on` without it is today's pipeline.
 */
export function resolveFirstPass(features: Pick<PipelineFeatures, "firstPass">, env: Record<string, string | undefined> = {}): boolean {
  if (env.DOCSLURP_FIRST_PASS?.trim().toLowerCase() !== "on") return false;
  return features.firstPass !== "off";
}
