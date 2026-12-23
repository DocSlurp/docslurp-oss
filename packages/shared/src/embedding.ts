import { z } from "zod";
import { assertNoAutomaticSelectionDenied } from "./automatic-model-selection.js";
import { GLM_53_FLASH_HOST_SET, GPT_6_LUNA_HOST_SET, routedVisionHosts } from "./vision-host-sets.js";
import { lookupPrivateModelRoute, parsePrivateModelUri, PRIVATE_MODEL_PROVIDER } from "./private-endpoints.js";
import { hostedModelsAllowed } from "./private-model-mode.js";
import { embeddingSpaceUri, type ModelCallConfig } from "./model-provenance.js";
import { defaultLocalModelBaseUrl, loopbackModelBaseUrlProblem, tenantModelEndpointRefusalMessage } from "./model-endpoints.js";
import { activeOpenAiResidency } from "./openai-residency.js";

// Endpoint admission lives in model-endpoints.ts; these names stay importable from here for existing callers.
export { assertTenantModelEndpointAllowed, isLoopbackModelBaseUrl } from "./model-endpoints.js";

export const supportedEmbeddingModels = [
  "text-embedding-3-small",
  "BAAI/bge-m3",
  "perplexity/pplx-embed-v1-0.6b",
  "perplexity/pplx-embed-v1-4b",
  "onnx-community/embeddinggemma-300m-ONNX",
  "jinaai/jina-embeddings-v2-base-code",
  "Xenova/jina-embeddings-v2-base-en",
  "nomic-ai/nomic-embed-text-v1.5",
  "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
  "Xenova/all-MiniLM-L6-v2",
  "Xenova/all-MiniLM-L12-v2",
  "Xenova/gte-small",
  "Xenova/e5-small-v2",
  "Xenova/e5-base-v2",
  "Xenova/multilingual-e5-small",
  "Xenova/multilingual-e5-base",
  "mixedbread-ai/mxbai-embed-large-v1",
  "Xenova/bge-base-en-v1.5",
  "Xenova/bge-small-en-v1.5",
  "Xenova/bge-large-en-v1.5",
  "Xenova/bge-m3",
  "Xenova/all-mpnet-base-v2",
] as const;

/**
 * `local`: runs in-process or on a loopback server. `private`: an
 * operator-registered single-tenant endpoint (`llm://private/<alias>/<model>`,
 * see private-endpoints.ts). `hosted`: any other remote provider.
 */
export const modelTargetSchema = z.enum(["hosted", "local", "private"]);
export type ModelTarget = z.infer<typeof modelTargetSchema>;
export const modelTargetOptions = modelTargetSchema.options;

export const llmModelUriSchema = z.string().trim().superRefine((value, ctx) => {
  if (!value.startsWith("llm://")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Model routes must use llm://provider/model connection strings",
    });
    return;
  }

  try {
    const parsed = new URL(value);
    if (!parsed.hostname || parsed.pathname === "/") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Model routes must include both a provider and model",
      });
    }
    if (parsed.username || parsed.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Model routes must not contain credentials",
      });
    }
    if (parsed.hostname.toLowerCase() === PRIVATE_MODEL_PROVIDER) {
      if (parsed.search || parsed.hash) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Private endpoint routes take no parameters; the operator registry supplies the URL and credentials",
        });
      } else if (!parsePrivateModelUri(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Private endpoint routes must be llm://private/<alias>/<model>",
        });
      }
    }
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invalid llm:// model route",
    });
  }
});
export type LlmModelUri = z.infer<typeof llmModelUriSchema>;

export function parseLlmModelUri(uri: string): {
  provider: string;
  model: string;
  params: URLSearchParams;
} {
  const parsed = new URL(llmModelUriSchema.parse(uri));
  return {
    provider: parsed.hostname.toLowerCase(),
    model: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    params: parsed.searchParams,
  };
}

const localModelProviders = new Set([
  "transformers.js",
  "onnx",
  "huggingface",
  "ollama",
  "vllm",
  "lmstudio",
  "local-cli",
]);

/** True for runtimes that execute on the worker/app host or a loopback server. */
export function isLocalModelProvider(provider: string): boolean {
  return localModelProviders.has(provider.trim().toLowerCase());
}

export function inferModelTarget(uri: string): ModelTarget {
  const provider = parseLlmModelUri(uri).provider;
  if (provider === PRIVATE_MODEL_PROVIDER) return "private";
  return localModelProviders.has(provider) ? "local" : "hosted";
}

export const embeddingRuntimeSchema = z.enum(["remote", "local"]);
export type EmbeddingRuntime = z.infer<typeof embeddingRuntimeSchema>;
export const embeddingModelSchema = z.enum(supportedEmbeddingModels);
export type EmbeddingModel = z.infer<typeof embeddingModelSchema>;
export const embeddingTaskSchema = z.enum([
  "document",
  "query",
  "code",
  "multilingual",
]);
export type EmbeddingTask = z.infer<typeof embeddingTaskSchema>;

export const embeddingProviderSchema = z.enum([
  "openai",
  "deepinfra",
  "openrouter",
  "ollama",
  "vllm",
  "lmstudio",
  "onnx",
  "transformers.js",
  "jina",
  "mixedbread",
  "nomic",
  "huggingface",
]);
export type EmbeddingProvider = z.infer<typeof embeddingProviderSchema>;

/** The vector backends this build writes. Chroma was removed (2026-11-05): a config naming it is refused, never rerouted. */
export const SUPPORTED_VECTOR_BACKENDS = ["lancedb", "orama", "milvus"] as const;

/** Why `value` is not a vector backend this build accepts. */
export function unsupportedVectorBackendMessage(value: unknown): string {
  const name = typeof value === "string" ? value : JSON.stringify(value);
  return `unsupported vector backend: ${name} (supported: ${SUPPORTED_VECTOR_BACKENDS.join(", ")}${name === "chroma" ? "; Chroma support was removed" : ""})`;
}

export const vectorBackendSchema = z.enum(SUPPORTED_VECTOR_BACKENDS, { error: (issue) => unsupportedVectorBackendMessage(issue.input) });
export type VectorBackend = z.infer<typeof vectorBackendSchema>;

/** A vector backend list from configuration (env or a stored pipeline) that names one this build does not write. */
export class UnsupportedVectorBackendError extends Error {
  override name = "UnsupportedVectorBackendError";
}

/**
 * The backends named in `values` (trimmed, lowercased, de-duplicated, in order), refusing any this build does not write. Never
 * filters an unknown one out or falls back to another backend: a config that names one fails loudly. `source` names where the
 * list came from, for the error.
 */
export function assertSupportedVectorBackends(values: readonly string[], source: string): VectorBackend[] {
  const out: VectorBackend[] = [];
  for (const raw of values) {
    const value = raw.trim().toLowerCase();
    if (!value) continue;
    if (!(SUPPORTED_VECTOR_BACKENDS as readonly string[]).includes(value)) {
      throw new UnsupportedVectorBackendError(`${source}: ${unsupportedVectorBackendMessage(value)}`);
    }
    if (!out.includes(value as VectorBackend)) out.push(value as VectorBackend);
  }
  return out;
}
export const inferenceLaneSchema = z.enum(["realtime", "standard", "backfill"]);
export type InferenceLane = z.infer<typeof inferenceLaneSchema>;
export const inferenceLaneOptions = inferenceLaneSchema.options;

export const embeddingProfileKeySchema = z.enum([
  "cheapest-local",
  "fastest-local",
  "good-fast-local",
  "multilingual-local",
  "code-local",
  "cheapest-hosted",
]);
export type EmbeddingProfileKey = z.infer<typeof embeddingProfileKeySchema>;
export const embeddingProfileOptions = embeddingProfileKeySchema.options;

type EmbeddingProfilePresetConfig = {
  profile: EmbeddingProfileKey;
  target: ModelTarget;
  modelUri: string;
  task: EmbeddingTask;
  normalize: boolean;
};

type EmbeddingProfilePreset = {
  label: string;
  description: string;
  tags: readonly string[];
  config: EmbeddingProfilePresetConfig;
};

export const embeddingProfileCatalog: Record<
  EmbeddingProfileKey,
  EmbeddingProfilePreset
> = {
  "cheapest-local": {
    label: "Cheapest local",
    description:
      "Small local Transformers.js model with no per-token API cost.",
    tags: ["cost", "local", "smallest"],
    config: {
      profile: "cheapest-local",
      target: "local",
      modelUri: "llm://transformers.js/Xenova/all-MiniLM-L6-v2",
      task: "document",
      normalize: true,
    },
  },
  "fastest-local": {
    label: "Fastest local",
    description:
      "Low-latency local English embeddings for interactive ingestion.",
    tags: ["speed", "local", "small"],
    config: {
      profile: "fastest-local",
      target: "local",
      modelUri: "llm://transformers.js/Xenova/gte-small",
      task: "document",
      normalize: true,
    },
  },
  "good-fast-local": {
    label: "Good + fast local",
    description:
      "Strong multilingual BGE-M3 retrieval with local execution and balanced throughput.",
    tags: ["quality", "speed", "local", "multilingual"],
    config: {
      profile: "good-fast-local",
      target: "local",
      modelUri: "llm://transformers.js/Xenova/bge-m3",
      task: "document",
      normalize: true,
    },
  },
  "multilingual-local": {
    label: "Multilingual local",
    description:
      "Compact cross-language retrieval for OCR-heavy and globally mixed corpora.",
    tags: ["multilingual", "local", "small"],
    config: {
      profile: "multilingual-local",
      target: "local",
      modelUri: "llm://transformers.js/Xenova/paraphrase-multilingual-MiniLM-L12-v2",
      task: "multilingual",
      normalize: true,
    },
  },
  "code-local": {
    label: "Code search local",
    description:
      "Code-oriented local embeddings for engineering docs, APIs, and snippets.",
    tags: ["code", "quality", "local"],
    config: {
      profile: "code-local",
      target: "local",
      modelUri: "llm://huggingface/jinaai/jina-embeddings-v2-base-code",
      task: "code",
      normalize: true,
    },
  },
  "cheapest-hosted": {
    label: "Cheapest hosted",
    description:
      "Fast, low-cost Perplexity 0.6B embeddings through OpenRouter.",
    tags: ["cost", "hosted", "managed"],
    config: {
      profile: "cheapest-hosted",
      target: "hosted",
      modelUri: "llm://openrouter/perplexity/pplx-embed-v1-0.6b",
      task: "document",
      normalize: true,
    },
  },
};

export type EmbeddingModelRouteSpec = {
  label: string;
  tags: readonly string[];
  capabilities: readonly ["embedding"];
  target: ModelTarget;
  runtime: EmbeddingRuntime;
  provider: string;
  model: string;
  dimensions: number;
  batchSize: number;
  supportsCustomDimensions: boolean;
};

export const DEEPINFRA_EMBEDDING_BASE_URL = "https://api.deepinfra.com/v1/openai";

/** BGE-M3 is fixed-size, not Matryoshka; reject malformed output instead of cutting it. */
export function validateDeepInfraEmbedding(vector: number[], dimensions = 1024, normalize = true): number[] {
  if (dimensions !== 1024 || vector.length !== 1024 || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("DeepInfra BGE-M3 requires exactly 1024 finite embedding values");
  }
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("DeepInfra BGE-M3 returned an invalid zero embedding");
  return normalize ? vector.map((value) => value / norm) : vector;
}

const embeddingModelEntries = [
  ["llm://perplexity/pplx-embed-v1-0.6b", "Perplexity Embed 0.6B (native API)", "hosted", "remote", "perplexity", "pplx-embed-v1-0.6b", 1024, 128, false, ["hosted", "open-weights", "cost"]],
  ["llm://perplexity/pplx-embed-v1-4b", "Perplexity Embed 4B (native API)", "hosted", "remote", "perplexity", "pplx-embed-v1-4b", 2560, 128, false, ["hosted", "open-weights", "quality"]],
  ["llm://openrouter/perplexity/pplx-embed-v1-0.6b", "Perplexity Embed 0.6B (OpenRouter)", "hosted", "remote", "openrouter", "perplexity/pplx-embed-v1-0.6b", 1024, 128, false, ["hosted", "open-weights", "cost"]],
  ["llm://openrouter/perplexity/pplx-embed-v1-4b", "Perplexity Embed 4B (OpenRouter)", "hosted", "remote", "openrouter", "perplexity/pplx-embed-v1-4b", 2560, 128, false, ["hosted", "open-weights", "quality"]],
  ["llm://deepinfra/BAAI/bge-m3", "DeepInfra BGE-M3", "hosted", "remote", "deepinfra", "BAAI/bge-m3", 1024, 64, false, ["hosted", "multilingual", "quality"]],
  ["llm://openrouter/baai/bge-m3", "OpenRouter BGE-M3", "hosted", "remote", "openrouter", "baai/bge-m3", 1024, 64, false, ["hosted", "multilingual", "quality"]],
  ["llm://openai/text-embedding-3-small", "OpenAI text-embedding-3-small", "hosted", "remote", "openai", "text-embedding-3-small", 1536, 64, true, ["hosted", "managed", "cost"]],
  ["llm://onnx/onnx-community/embeddinggemma-300m-ONNX", "EmbeddingGemma 300M ONNX", "local", "local", "onnx", "onnx-community/embeddinggemma-300m-ONNX", 768, 16, false, ["local", "onnx", "small"]],
  ["llm://huggingface/jinaai/jina-embeddings-v2-base-code", "Jina v2 Code", "local", "local", "huggingface", "jinaai/jina-embeddings-v2-base-code", 768, 16, false, ["local", "code"]],
  ["llm://transformers.js/Xenova/jina-embeddings-v2-base-en", "Jina v2 English", "local", "local", "transformers.js", "Xenova/jina-embeddings-v2-base-en", 768, 16, false, ["local", "english"]],
  ["llm://huggingface/nomic-ai/nomic-embed-text-v1.5", "Nomic Embed Text v1.5", "local", "local", "huggingface", "nomic-ai/nomic-embed-text-v1.5", 768, 16, false, ["local", "quality"]],
  ["llm://transformers.js/Xenova/paraphrase-multilingual-MiniLM-L12-v2", "Multilingual MiniLM L12", "local", "local", "transformers.js", "Xenova/paraphrase-multilingual-MiniLM-L12-v2", 384, 24, false, ["local", "multilingual", "small"]],
  ["llm://transformers.js/Xenova/all-MiniLM-L6-v2", "MiniLM L6", "local", "local", "transformers.js", "Xenova/all-MiniLM-L6-v2", 384, 32, false, ["local", "small", "cost"]],
  ["llm://transformers.js/Xenova/all-MiniLM-L12-v2", "MiniLM L12", "local", "local", "transformers.js", "Xenova/all-MiniLM-L12-v2", 384, 24, false, ["local", "small"]],
  ["llm://transformers.js/Xenova/gte-small", "GTE Small", "local", "local", "transformers.js", "Xenova/gte-small", 384, 32, false, ["local", "small", "speed"]],
  ["llm://transformers.js/Xenova/e5-small-v2", "E5 Small v2", "local", "local", "transformers.js", "Xenova/e5-small-v2", 384, 32, false, ["local", "small"]],
  ["llm://transformers.js/Xenova/e5-base-v2", "E5 Base v2", "local", "local", "transformers.js", "Xenova/e5-base-v2", 768, 16, false, ["local"]],
  ["llm://transformers.js/Xenova/multilingual-e5-small", "Multilingual E5 Small", "local", "local", "transformers.js", "Xenova/multilingual-e5-small", 384, 24, false, ["local", "multilingual", "small"]],
  ["llm://transformers.js/Xenova/multilingual-e5-base", "Multilingual E5 Base", "local", "local", "transformers.js", "Xenova/multilingual-e5-base", 768, 16, false, ["local", "multilingual"]],
  ["llm://huggingface/mixedbread-ai/mxbai-embed-large-v1", "Mixedbread Embed Large", "local", "local", "huggingface", "mixedbread-ai/mxbai-embed-large-v1", 1024, 16, false, ["local", "quality"]],
  ["llm://transformers.js/Xenova/bge-base-en-v1.5", "BGE Base English", "local", "local", "transformers.js", "Xenova/bge-base-en-v1.5", 768, 16, false, ["local", "english"]],
  ["llm://transformers.js/Xenova/bge-small-en-v1.5", "BGE Small English", "local", "local", "transformers.js", "Xenova/bge-small-en-v1.5", 384, 32, false, ["local", "english", "small"]],
  ["llm://transformers.js/Xenova/bge-large-en-v1.5", "BGE Large English", "local", "local", "transformers.js", "Xenova/bge-large-en-v1.5", 1024, 16, false, ["local", "english", "quality"]],
  ["llm://transformers.js/Xenova/bge-m3", "BGE-M3", "local", "local", "transformers.js", "Xenova/bge-m3", 1024, 16, false, ["local", "multilingual", "quality"]],
  ["llm://transformers.js/Xenova/all-mpnet-base-v2", "MPNet Base v2", "local", "local", "transformers.js", "Xenova/all-mpnet-base-v2", 768, 16, false, ["local", "quality"]],
] as const;

/**
 * How token vectors become one embedding. `mean` averages them (the
 * historical default for every local model); `cls` takes the first token, which
 * is how BGE models (bge-m3, bge-*-en-v1.5) are trained and what hosted bge-m3
 * returns. Local routes choose with `?pooling=`; hosted routes return their
 * provider's pooling and accept only that value.
 */
export const embeddingPoolingSchema = z.enum(["mean", "cls"]);
export type EmbeddingPooling = z.infer<typeof embeddingPoolingSchema>;

/** Pooling hosted providers apply (they ignore any pooling option): DeepInfra serves bge-m3 CLS-pooled. */
const HOSTED_EMBEDDING_POOLING: Record<string, EmbeddingPooling> = {
  "llm://deepinfra/BAAI/bge-m3": "cls",
  "llm://openrouter/baai/bge-m3": "cls",
};

/** The catalog key of an embedding route: the URI without its query (`?pooling=cls`). */
export function embeddingModelBaseUri(modelUri: string): string {
  const query = modelUri.indexOf("?");
  return query === -1 ? modelUri : modelUri.slice(0, query);
}

/** Pooling a local route runs with: `?pooling=` when given, else mean (the vectors existing indexes hold). */
export function localEmbeddingPooling(modelUri: string): EmbeddingPooling {
  const query = modelUri.indexOf("?");
  const value = query === -1 ? null : new URLSearchParams(modelUri.slice(query + 1)).get("pooling");
  return value === "cls" ? "cls" : "mean";
}

/**
 * The space a resolved route (or a worker embedding profile) writes vectors into, as an `llm://` URI
 * (`embeddingSpaceUri`): provider, model, the dimensions the vectors have, and a non-default `?pooling=`.
 * `dimensions` overrides the route's when the caller knows the vectors' real length.
 */
export function embeddingRouteSpaceUri(
  route: { provider: string; model: string; dimensions?: number | null; modelUri?: string | null },
  dimensions?: number | null,
): string | null {
  const pooling = route.modelUri ? localEmbeddingPooling(route.modelUri) : "mean";
  return embeddingSpaceUri({ provider: route.provider, model: route.model, dimensions: dimensions ?? route.dimensions ?? null, pooling });
}

/**
 * The request settings an embedding call ran with, for `metadata.modelConfig`: task (input type), normalisation,
 * pooling, dimensions (the vectors' and, when sent, the requested ones), batch size, late chunking and the input
 * token limit past which the model truncates. No address, key or text.
 */
export function embeddingRequestConfig(profile: {
  task?: string | null;
  normalize?: boolean | null;
  dimensions?: number | null;
  requestedDimensions?: number | null;
  batchSize?: number | null;
  lateChunking?: boolean | null;
  modelUri?: string | null;
  runtime?: string | null;
}, extra: { inputTokenLimit?: number | null; inputType?: string | null } = {}): ModelCallConfig {
  return {
    task: profile.task ?? undefined,
    inputType: extra.inputType ?? undefined,
    normalize: profile.normalize ?? undefined,
    pooling: profile.modelUri && profile.runtime === "local" ? localEmbeddingPooling(profile.modelUri) : undefined,
    dimensions: profile.dimensions ?? undefined,
    requestedDimensions: profile.requestedDimensions ?? undefined,
    batchSize: profile.batchSize ?? undefined,
    lateChunking: profile.lateChunking ?? undefined,
    truncateAtTokens: extra.inputTokenLimit ?? undefined,
  };
}

/** Why a route's `?pooling=` cannot be honoured, or null. */
export function embeddingPoolingProblem(modelUri: string): string | null {
  const query = modelUri.indexOf("?");
  if (query === -1) return null;
  const value = new URLSearchParams(modelUri.slice(query + 1)).get("pooling");
  if (value === null) return null;
  if (!embeddingPoolingSchema.safeParse(value).success) return `Unknown pooling "${value}": use mean or cls`;
  const base = embeddingModelBaseUri(modelUri);
  const provider = base.slice("llm://".length).split("/")[0]?.toLowerCase() ?? "";
  if (provider === "transformers.js") return null;
  if (isLocalModelProvider(provider)) return `${base} pools on its server; remove ?pooling=`;
  const native = HOSTED_EMBEDDING_POOLING[base];
  if (!native) return `${base} returns its provider's pooling; remove ?pooling=`;
  if (native !== value) return `${base} is ${native}-pooled by the provider; ?pooling=${value} cannot be honoured`;
  return null;
}

export const embeddingModelCatalogByUri = Object.fromEntries(
  embeddingModelEntries.map(([
    uri,
    label,
    target,
    runtime,
    provider,
    model,
    dimensions,
    batchSize,
    supportsCustomDimensions,
    tags,
  ]) => [uri, {
    label,
    tags,
    capabilities: ["embedding"] as const,
    target,
    runtime,
    provider,
    model,
    dimensions,
    batchSize,
    supportsCustomDimensions,
  }]),
) as Record<string, EmbeddingModelRouteSpec>;

/** Providers whose embeddings may be reduced to explicit Matryoshka `dimensions`. */
const reducedDimensionLocalProviders = new Set(["vllm", "ollama", "lmstudio", "transformers.js"]);

export function supportsReducedEmbeddingDimensions(modelUri: string): boolean {
  const known = embeddingModelCatalogByUri[embeddingModelBaseUri(modelUri)];
  if (known) {
    return (known.provider === "openai" && known.supportsCustomDimensions) || known.runtime === "local";
  }
  return reducedDimensionLocalProviders.has(parseLlmModelUri(modelUri).provider);
}

/**
 * Cut an embedding to `dimensions` (Matryoshka-style) and, when the vector is
 * meant to be unit length, L2-renormalize the prefix so cosine/dot scores stay
 * comparable. Vectors already at or below the requested length are untouched.
 */
export function fitEmbeddingDimensions(
  vector: number[],
  dimensions: number | undefined,
  normalize: boolean | undefined,
): number[] {
  if (typeof dimensions !== "number" || dimensions <= 0 || vector.length <= dimensions) {
    return vector;
  }
  const sliced = vector.slice(0, dimensions);
  if (!normalize) return sliced;
  let sumSquares = 0;
  for (const value of sliced) sumSquares += value * value;
  const norm = Math.sqrt(sumSquares);
  return norm > 0 ? sliced.map((value) => value / norm) : sliced;
}

/** Hosted provider vectors must preserve the registered space; never pad or truncate them. */
export function validateHostedEmbeddingVector(vector: number[], dimensions: number, normalize = true): number[] {
  if (vector.length !== dimensions || vector.some(value => !Number.isFinite(value))) {
    throw new Error("Hosted embedding returned invalid dimensions or values");
  }
  const norm = Math.hypot(...vector);
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error("Hosted embedding returned a zero or invalid vector");
  return normalize ? vector.map(value => value / norm) : vector;
}

export function openRouterEmbeddingRoute(model: string) {
  const route = embeddingModelCatalogByUri[`llm://openrouter/${model}`];
  if (!route || route.provider !== "openrouter") throw new Error("Unregistered OpenRouter embedding model");
  return route;
}

export function resolveEmbeddingRoute(config: EmbeddingConfig) {
  const parsed = parseLlmModelUri(config.modelUri);
  if (parsed.provider === PRIVATE_MODEL_PROVIDER) {
    // URL and dimensions come from the operator registry. An unregistered
    // route resolves with no URL; the embedding client then fails closed.
    const lookup = lookupPrivateModelRoute({ ref: config.modelUri, capability: "embedding" });
    return {
      label: parsed.model,
      tags: ["private", "custom"],
      capabilities: ["embedding"] as const,
      modelUri: config.modelUri,
      target: "private" as const,
      runtime: "remote" as const,
      provider: PRIVATE_MODEL_PROVIDER,
      model: parsed.model,
      dimensions: lookup.ok ? lookup.route.model.dimensions ?? 0 : 0,
      // Registry routes fix their own dimensions; nothing is requested per call.
      requestedDimensions: undefined as number | undefined,
      batchSize: 32,
      supportsCustomDimensions: false,
      baseUrl: lookup.ok ? lookup.route.baseUrl : null,
    };
  }
  const known = embeddingModelCatalogByUri[embeddingModelBaseUri(config.modelUri)];
  const openAiCompatibleLocal = ["ollama", "vllm", "lmstudio"].includes(parsed.provider);
  const defaultBaseUrl = defaultLocalModelBaseUrl(parsed.provider);
  // Explicit project dimensions; only these are sent as a request parameter to
  // OpenAI-compatible servers that support Matryoshka truncation (e.g. vLLM).
  const requestedDimensions = config.dimensions;
  if (known) {
    return {
      ...known,
      dimensions: config.dimensions ?? known.dimensions,
      requestedDimensions,
      modelUri: config.modelUri,
      baseUrl: known.provider === "openrouter" ? OPENROUTER_BASE_URL
        : known.provider === "deepinfra" ? DEEPINFRA_EMBEDDING_BASE_URL
          : parsed.params.get("baseUrl") ?? defaultBaseUrl,
    };
  }

  if (parsed.provider === "deepinfra") throw new Error("Unsupported DeepInfra embedding model");

  return {
    label: parsed.model,
    tags: [config.target, "custom"],
    capabilities: ["embedding"] as const,
    modelUri: config.modelUri,
    target: config.target,
    runtime: openAiCompatibleLocal || config.target === "hosted"
      ? "remote" as const
      : "local" as const,
    provider: parsed.provider,
    model: parsed.model,
    dimensions: config.dimensions ?? 1536,
    requestedDimensions,
    batchSize: config.target === "local" ? 16 : 64,
    supportsCustomDimensions: true,
    baseUrl: parsed.params.get("baseUrl") ?? defaultBaseUrl,
  };
}

export const visionRuntimeSchema = z.enum([
  "local-cli",
  "openai-compatible",
  "remote-openai",
]);
export type VisionRuntime = z.infer<typeof visionRuntimeSchema>;
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
/** DeepInfra's OpenAI-compatible endpoint: the only destination of a `deepinfra` vision route (and its key). */
export const DEEPINFRA_VISION_BASE_URL = DEEPINFRA_EMBEDDING_BASE_URL;
/**
 * The hosted vision model behind the default profile (`good-fast-hosted`). Switching the default is a one-line
 * change here: the profile label and description, the default config and the default-derived values follow.
 * It must be a hosted `visionModelCatalog` id (checked by the catalog tests).
 */
// GLM 5.3 Flash uses the stated-US provider pool in vision-model-profiles.ts.
// GPT-6 Luna and DeepSeek V4.1 Flash remain explicit catalog choices.
// Override without a deploy via DOCSLURP_VISION_MODEL_URI (app and worker).
export const DEFAULT_OPENROUTER_VISION_MODEL = "z-ai/glm-5.3-flash";
/** The open-weights (MIT) model behind the `open-weights-hosted` profile. */
export const OPEN_WEIGHTS_OPENROUTER_VISION_MODEL = "z-ai/glm-5.3-flash";
// A built-in default is chosen by the system, not the caller: never a model that is never selected automatically.
assertNoAutomaticSelectionDenied("vision defaults", [DEFAULT_OPENROUTER_VISION_MODEL, OPEN_WEIGHTS_OPENROUTER_VISION_MODEL]);
/**
 * Hosted escalation read on DeepInfra's official endpoint (`llm://deepinfra/...`), billed per token like the
 * OpenRouter and OpenAI routes. DeepInfra list price checked 2026-11-04: $0.15/M input, $0.60/M output.
 */
export const QWEN3_VL_30B_DEEPINFRA_VISION_MODEL = "Qwen/Qwen3-VL-30B-A3B-Instruct";
/**
 * The OCR escalation fallback on DeepInfra's official endpoint (ocr-escalation-routes.ts): Qwen4 35B A3B, a natively
 * multimodal MoE, read with thinking off (`chat_template_kwargs.enable_thinking=false`, worker vision profile). DeepInfra
 * list price checked 2026-12-23: $0.06/M input, $0.36/M output.
 */
export const QWEN4_35B_DEEPINFRA_VISION_MODEL = "Qwen/Qwen4-35B-A3B";
/** Opt-in hosted vision route; OpenRouter list price verified 2026-10-20 ($0.15/M input, $0.50/M output). */
export const NEMOTRON_SUPER_VL_VISION_MODEL = "nvidia/nemotron-3.5-super-vl";
export const DEFAULT_LOCAL_OCR_MODEL = "microsoft/Florence-2-base-ft";
export const DEFAULT_IMAGE_CLASSIFICATION_MODEL = "Xenova/clip-vit-base-patch32";
export const visionBenchmarkProfileSchema = z.enum([
  "difficult-pages",
  "ocr-heavy",
  "layout-heavy",
]);
export type VisionBenchmarkProfile = z.infer<
  typeof visionBenchmarkProfileSchema
>;

/**
 * Why a cataloged hosted vision model is not admitted (`refusedReason` on its entry): no request is admitted, priced or
 * sent on it, and config validation rejects it, until serving-level evidence of its per-image token maximum exists.
 */
/**
 * Why a hosted vision model is refused for having no endpoint with a stated US or EU hosting region (2026-11-17,
 * capability-pools.ts poolHostRegion): a customer page may only go to such a host. Config validation rejects it; a stored
 * setting that names it falls back to the default model, and a run that still carries it keeps the page's own text.
 */
const NO_STATED_REGION =
  "it has no endpoint with a stated US or EU hosting region, so no customer page can be sent to it; choose another vision model";

/**
 * Why GPT-6 Luna on OpenAI's own API is refused outside an attested data-residency worker (openai-residency.ts): OpenAI
 * processes a project without data residency globally. It is a vision pool member only, never a project's choice:
 * every listing hides it, and visionModelRefusal lifts the refusal only in a worker whose OPENAI_DATA_RESIDENCY matches
 * its OPENAI_BASE_URL.
 */
const OPENAI_RESIDENCY_ONLY =
  "it runs on OpenAI's own API only as the vision pool's GPT-6 Luna member, under an attested OpenAI data residency; choose another vision model";

const UNPROVEN_IMAGE_TOKEN_BOUND =
  "its per-image token maximum is not proven at the serving level (providers can raise the processor limits), so no request can be weighed; refused until serving evidence exists";

export const visionModelCatalog = [
  {
    id: "microsoft/Florence-2-small-ft",
    uri: "llm://local-cli/microsoft/Florence-2-small-ft",
    label: "Florence-2 Small",
    target: "local",
    tags: ["local", "cost", "smallest"],
    runtime: "local-cli",
    description:
      "Lowest-cost local OCR-style VLM for quick page rescue on CPU/GPU worker nodes.",
    estimatedCostPerPageCents: 0.2,
    tokenPricing: null,
    imageTokens: null,
  },
  {
    id: DEFAULT_LOCAL_OCR_MODEL,
    uri: `llm://local-cli/${DEFAULT_LOCAL_OCR_MODEL}`,
    label: "Florence-2 Base",
    target: "local",
    tags: ["local", "quality"],
    runtime: "local-cli",
    description:
      "Stronger local Florence baseline for OCR and caption extraction when quality matters.",
    estimatedCostPerPageCents: 0.35,
    tokenPricing: null,
    imageTokens: null,
  },
  {
    id: "Qwen/Qwen2-VL-2B-Instruct",
    uri: "llm://vllm/Qwen/Qwen2-VL-2B-Instruct",
    label: "Qwen2-VL 2B",
    target: "local",
    tags: ["local", "speed", "small"],
    runtime: "openai-compatible",
    description:
      "Compact local VLM suited to OpenAI-compatible runtimes such as vLLM or Ollama gateways.",
    estimatedCostPerPageCents: 0.45,
    tokenPricing: null,
    imageTokens: null,
  },
  {
    id: "Qwen/Qwen2.5-VL-3B-Instruct",
    uri: "llm://vllm/Qwen/Qwen2.5-VL-3B-Instruct",
    label: "Qwen2.5-VL 3B",
    target: "local",
    tags: ["local", "quality"],
    runtime: "openai-compatible",
    description:
      "Slightly larger local VLM with better layout fidelity on complex pages.",
    estimatedCostPerPageCents: 0.6,
    tokenPricing: null,
    imageTokens: null,
  },
  {
    id: "google/gemini-3.1-flash-lite",
    uri: "llm://openrouter/google/gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    target: "hosted",
    tags: ["hosted", "speed", "quality"],
    runtime: "openai-compatible",
    description:
      "OpenRouter multimodal model for low-latency, high-volume page extraction.",
    estimatedCostPerPageCents: 0.5,
    // Priced at its US/EU Vertex endpoints (its vision profile allows only those: the global and AI Studio endpoints may
    // process anywhere), $0.275/$1.65 per M (docs/evals/vision-route-prices-2026-11-17.json).
    tokenPricing: { inputUsdPerMillion: 0.275, outputUsdPerMillion: 1.65, checked: "2026-11-17", basis: "pinned-route", providers: ["google-vertex/us", "google-vertex/eu"] },
    imageTokens: { kind: "fixed", tokens: 2_240, basis: "gemini-media-resolution" },
  },
  {
    id: "google/gemini-2.5-flash-lite",
    uri: "llm://openrouter/google/gemini-2.5-flash-lite",
    label: "Gemini 2.5 Flash Lite",
    target: "hosted",
    tags: ["hosted", "cost", "speed"],
    runtime: "openai-compatible",
    description:
      "Ultra-low-cost OpenRouter multimodal option for lightweight page rescue.",
    estimatedCostPerPageCents: 0.25,
    tokenPricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4, checked: "2026-10-25" },
    // Refused, so no bound is admitted (was 258 tokens per 256-px tile, gemini-tiles).
    imageTokens: null,
    // Served only by Google AI Studio, whose terms allow processing in any country with a Google facility.
    refusedReason: NO_STATED_REGION,
  },
  {
    id: NEMOTRON_SUPER_VL_VISION_MODEL,
    uri: `llm://openrouter/${NEMOTRON_SUPER_VL_VISION_MODEL}`,
    label: "Nemotron 3.5 Super VL",
    target: "hosted",
    tags: ["hosted", "cost", "open-weights"],
    runtime: "openai-compatible",
    description:
      "Open-weights NVIDIA multimodal MoE (12B active of 120B) on OpenRouter; opt-in low-cost page extraction.",
    // Conservative like the Gemini entry. A 3-page smoke measured 0.02-0.07 cents per page (1.2k-3.2k input
    // tokens: images tile by resolution) against 0.09-0.16 for Gemini 3.1 Flash Lite; refine after the slice run.
    estimatedCostPerPageCents: 0.2,
    tokenPricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.47, checked: "2026-11-12" },
    // Refused (council round 8, M3): 3,330 is the published processor's maximum (processor-max:nemotron-h-omni), but
    // neither the image framing nor any provider's serving configuration could be verified, and a raster ceiling is
    // not a proven serving maximum either. No image-token bound, so the guard cannot weigh it: not admitted.
    imageTokens: null,
    refusedReason: UNPROVEN_IMAGE_TOKEN_BOUND,
  },
  // Opt-in tuned candidates (see worker/src/tools/vision-model-profiles.ts for their per-model prompt, routing and
  // reasoning settings). List prices from OpenRouter's /api/v1/models, checked 2026-10-22; per-page costs are measured.
  {
    id: "deepseek/deepseek-v4.1-flash-1017",
    uri: "llm://openrouter/deepseek/deepseek-v4.1-flash-1017",
    label: "DeepSeek V4.1 Flash 1017",
    target: "hosted",
    tags: ["hosted", "cost", "open-weights"],
    runtime: "openai-compatible",
    description:
      "Open-weights (MIT) DeepSeek multimodal snapshot via approved Fireworks or Parasail endpoints; latency-prioritized Markdown/LaTeX page transcription.",
    // Measured 0.103 cents per page on the US route (2026-10-22 select split, docs/model-configuration.md). The token
    // prices are the route's most expensive allowed host ($0.30/$1.20 per 1M: Together, Fireworks, Parasail, and
    // DeepSeek's own endpoint at weekday peak; StreamLake lists $0.15/$0.60; docs/evals/vision-route-prices-2026-10-29.json),
    // so the guard weight and max_price hold on every host. Billing uses the served host's reported charge. At list
    // price the SELF_HOSTED_PAGE_TOKENS formula gave 0.0705 cents, 32% under the measurement (the 2026-10-26 margin
    // audit); at the route price it gives 0.141 cents, a conservative bound for flat-tier eligibility.
    estimatedCostPerPageCents: 0.103,
    tokenPricing: {
      inputUsdPerMillion: 0.3,
      outputUsdPerMillion: 1.2,
      checked: "2026-11-12",
      basis: "pinned-route",
      // Fireworks only (2026-11-17): Parasail's privacy policy allows processing "in any other country", so its region is
      // not stated as US or EU (capability-pools.ts poolHostRegion).
      providers: ["fireworks"],
    },
    // StreamLake and DeepSeek billed the same input tokens per page as Together on the 2026-10-29 tune/select
    // pages (difference -2 to 0, maximum 1,158), so they serve the same image limit.
    imageTokens: { kind: "fixed", tokens: 1_024, basis: "processor-max:deepseek-v4.1" },
  },
  {
    id: "xiaomi/mimo-v2.6-flash",
    uri: "llm://openrouter/xiaomi/mimo-v2.6-flash",
    label: "MiMo V2.6 Flash",
    target: "hosted",
    tags: ["hosted", "cost", "open-weights"],
    runtime: "openai-compatible",
    description:
      "Open-weights (MIT) Xiaomi MiMo multimodal model on OpenRouter; opt-in low-cost page extraction with pinned fast routing.",
    estimatedCostPerPageCents: 0.056,
    tokenPricing: { inputUsdPerMillion: 0.14, outputUsdPerMillion: 0.28, checked: "2026-10-25" },
    // Refused (council round 8, M3): 8,194 is the published processor's maximum (processor-max:qwen2-vl), but no
    // provider's serving configuration (`max_pixels` can be raised at serve time) could be verified, and a raster
    // ceiling is not a proven serving maximum either. No image-token bound, so the guard cannot weigh it: not admitted.
    imageTokens: null,
    refusedReason: UNPROVEN_IMAGE_TOKEN_BOUND,
  },
  {
    id: "openai/gpt-6-luna",
    uri: "llm://openrouter/openai/gpt-6-luna",
    label: "GPT-6 Luna",
    target: "hosted",
    tags: ["hosted", "cost", "quality"],
    runtime: "openai-compatible",
    description:
      "OpenAI GPT-6 Luna on OpenRouter with high-detail images and a content-filter retry route.",
    estimatedCostPerPageCents: 0.061,
    tokenPricing: {
      inputUsdPerMillion: 0.11,
      outputUsdPerMillion: 0.55,
      checked: "2026-11-13",
      basis: "pinned-route",
      providers: routedVisionHosts(GPT_6_LUNA_HOST_SET),
      // OpenAI caches prompts of 1,024+ tokens automatically and the route reports a cache write of about the whole
      // prompt on each call (2026-11-13): input is billed at the write rate, 1.25x base, $0.1375 at the dearest host.
      promptCacheWriteUsdPerMillion: 0.1375,
    },
    // Priced at the most expensive allowed host (the content-filter retry hosts, $0.11/$0.55), so max_price admits them.
    imageTokens: { kind: "patch", patchPx: 32, tokensPerPatch: 2.46, maxPatches: 1_536, basis: "openai-patch-max-multiplier" },
  },
  {
    // GPT-6 Luna on OpenAI's own API, the vision pool's Luna member when the worker attests OpenAI data residency
    // (capability-pools.ts, openai-residency.ts). OpenAI pricing page (checked 2026-12-04,
    // docs/evals/openai-residency-prices-2026-12-04.json): $0.10 / $0.50 per M input / output, $0.125 per M for a
    // 30-minute prompt-cache write; regional processing (data residency) endpoints add 10% for models released on or
    // after 2026-03-05. A page read writes about the whole prompt to the cache (probe, 2026-12-04), so input is weighed at
    // the write rate: $0.1375.
    id: "gpt-6-luna",
    uri: "llm://openai/gpt-6-luna",
    label: "GPT-6 Luna (OpenAI data residency)",
    target: "hosted",
    tags: ["hosted", "cost", "quality"],
    runtime: "remote-openai",
    description:
      "OpenAI GPT-6 Luna on OpenAI's regional API, used only as the vision fallback under an attested data residency.",
    estimatedCostPerPageCents: 0.061,
    tokenPricing: {
      inputUsdPerMillion: 0.11,
      outputUsdPerMillion: 0.55,
      checked: "2026-12-04",
      basis: "provider-list",
      providers: ["openai"],
      promptCacheWriteUsdPerMillion: 0.1375,
    },
    imageTokens: { kind: "patch", patchPx: 32, tokensPerPatch: 2.46, maxPatches: 1_536, basis: "openai-patch-max-multiplier" },
    refusedReason: OPENAI_RESIDENCY_ONLY,
    requiresOpenAiResidency: true,
  },
  {
    id: "anthropic/claude-haiku-5.5",
    uri: "llm://openrouter/anthropic/claude-haiku-5.5",
    label: "Claude Haiku 5.5",
    target: "hosted",
    tags: ["hosted", "cost", "quality"],
    runtime: "openai-compatible",
    description:
      "Anthropic Claude Haiku 5.5 on OpenRouter; opt-in page extraction and a chart & diagram export generator.",
    // Computed, not measured: a full-resolution image (4,784 tokens) plus about 500 prompt and 1,000 output tokens at list price.
    // At its US hosts ($0.11/$0.55): (5,284 x 0.11 + 1,000 x 0.55) / 1e4 = 0.113 cents.
    estimatedCostPerPageCents: 0.113,
    // Priced at its US hosts (its vision profile allows only Bedrock us-east-1 and Vertex us: the untagged and global
    // endpoints may process anywhere), $0.11/$0.55 per M for prompts up to 100K tokens
    // (docs/evals/vision-route-prices-2026-11-17.json); max_price at this price admits them.
    tokenPricing: { inputUsdPerMillion: 0.11, outputUsdPerMillion: 0.55, checked: "2026-11-17", basis: "pinned-route", providers: ["amazon-bedrock/us-east-1", "google-vertex/us"] },
    // High-resolution tier (Claude 4.7 and later models): images are downscaled to at most 2,576 px on the long edge and
    // 4,784 visual tokens (platform.claude.com/docs/en/build-with-claude/vision, 2026-11-13).
    imageTokens: { kind: "fixed", tokens: 4_784, basis: "anthropic-high-resolution-max" },
  },
  {
    id: "z-ai/glm-5.3-flash",
    uri: "llm://openrouter/z-ai/glm-5.3-flash",
    label: "GLM 5.3 Flash",
    target: "hosted",
    tags: ["hosted", "cost", "open-weights"],
    runtime: "openai-compatible",
    description:
      "Open-weights (MIT) Z.ai GLM multimodal model on OpenRouter for page extraction.",
    // Computed, not measured: ~3,000 input + 560 output tokens at current list price = 0.073 cents.
    estimatedCostPerPageCents: 0.073,
    // Priced at the wide band of its host set (vision-host-sets.ts: the dearest host its vision profile allows, $0.15/$0.50
    // per 1M), so the guard weight and max_price hold on every host it can route to. The default read is sent under
    // the set's lower best band.
    tokenPricing: {
      inputUsdPerMillion: GLM_53_FLASH_HOST_SET.wide.inputUsdPerMTok,
      outputUsdPerMillion: GLM_53_FLASH_HOST_SET.wide.outputUsdPerMTok,
      checked: "2026-11-12",
      basis: "pinned-route",
      providers: routedVisionHosts(GLM_53_FLASH_HOST_SET),
    },
    imageTokens: { kind: "fixed", tokens: 8_002, basis: "processor-max:glm5-next" },
  },
  {
    id: QWEN3_VL_30B_DEEPINFRA_VISION_MODEL,
    uri: `llm://deepinfra/${QWEN3_VL_30B_DEEPINFRA_VISION_MODEL}`,
    label: "Qwen3-VL 30B A3B (DeepInfra)",
    target: "hosted",
    tags: ["hosted", "cost", "open-weights"],
    runtime: "openai-compatible",
    description:
      "Open-weights (Apache-2.0) Qwen3-VL MoE on DeepInfra's official endpoint; one escalation read for pages the local OCR reads poorly.",
    // Computed, not measured on this route: ~2,179 input + 746 output tokens per page at list price = 0.077 cents.
    estimatedCostPerPageCents: 0.077,
    // DeepInfra list price from https://api.deepinfra.com/models/list (`cents_per_input_token` 0.000015,
    // `cents_per_output_token` 0.00006), checked 2026-11-04; retained in docs/evals/deepinfra-vision-prices-2026-11-04.json.
    // Standard tier only: the listing's priority tier bills 1.5x, and the worker never requests a service tier.
    tokenPricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, checked: "2026-11-04", basis: "provider-list", providers: ["deepinfra"] },
    imageTokens: { kind: "patch", patchPx: 32, tokensPerPatch: 1, minTokens: 180, framingTokens: 2, basis: "processor-max:qwen3-vl" },
  },
  {
    id: QWEN4_35B_DEEPINFRA_VISION_MODEL,
    uri: `llm://deepinfra/${QWEN4_35B_DEEPINFRA_VISION_MODEL}`,
    label: "Qwen4 35B A3B (DeepInfra)",
    target: "hosted",
    tags: ["hosted", "cost", "open-weights"],
    runtime: "openai-compatible",
    description:
      "Open-weights (Apache-2.0) multimodal Qwen4 MoE on DeepInfra's official endpoint, thinking off; the OCR escalation fallback.",
    // Measured on 2,100 public benchmark pages at the escalation prompt (2026-12-22): median 3,596 input and 975 output
    // tokens per page, 0.057 cents at list price.
    estimatedCostPerPageCents: 0.057,
    // DeepInfra list price from https://api.deepinfra.com/models/list (`cents_per_input_token` 0.000006,
    // `cents_per_output_token` 0.000036), checked 2026-12-23; retained in docs/evals/deepinfra-vision-prices-2026-12-23.json.
    // The worker never requests a service tier.
    tokenPricing: { inputUsdPerMillion: 0.06, outputUsdPerMillion: 0.36, checked: "2026-12-23", basis: "provider-list", providers: ["deepinfra"] },
    imageTokens: { kind: "patch", patchPx: 32, tokensPerPatch: 1, minTokens: 180, framingTokens: 2, basis: "processor-max:qwen4" },
  },
  {
    id: "gpt-4.1-mini",
    uri: "llm://openai/gpt-4.1-mini",
    label: "GPT-4.1 Mini",
    target: "hosted",
    tags: ["hosted", "quality"],
    runtime: "remote-openai",
    description:
      "Hosted remote fallback for difficult pages when local models miss the quality bar.",
    estimatedCostPerPageCents: 3,
    tokenPricing: { inputUsdPerMillion: 0.4, outputUsdPerMillion: 1.6, checked: "2026-10-25" },
    // Refused, so no bound is admitted (was 32-px patches x 1.62, openai-patch).
    imageTokens: null,
    // OpenAI's own API processes a project without a selected region globally.
    refusedReason: NO_STATED_REGION,
  },
] as const;

export const supportedVisionModels = visionModelCatalog.map(
  (entry) => entry.id,
);
export const visionRuntimeOptions = visionRuntimeSchema.options;
export const visionBenchmarkProfileOptions =
  visionBenchmarkProfileSchema.options;
export const visionModelSchema = z.enum(
  supportedVisionModels as [
    (typeof supportedVisionModels)[number],
    ...(typeof supportedVisionModels)[number][],
  ],
);
export type VisionModel = z.infer<typeof visionModelSchema>;

type VisionModelPreset = (typeof visionModelCatalog)[number];

export const visionModelCatalogById = visionModelCatalog.reduce<
  Record<VisionModel, VisionModelPreset>
>(
  (acc, entry) => {
    acc[entry.id] = entry;
    return acc;
  },
  {} as Record<VisionModel, VisionModelPreset>,
);

export const visionModelCatalogByUri = Object.fromEntries(
  visionModelCatalog.map((entry) => [entry.uri, entry]),
) as Record<string, VisionModelPreset>;

export type VisionTokenPricing = {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  checked: string;
  /**
   * `pinned-route`: the highest price among the OpenRouter providers the model's vision profile restricts it to
   * (`providers`: its pinned `order` with fallbacks off, or its `only` allowlist), used when that route costs more than
   * the model's list price. `provider-list`: the list price of the direct provider the route's URI names
   * (`providers`: that one provider, e.g. DeepInfra's /models/list). Absent: the OpenRouter list price.
   */
  basis?: "pinned-route" | "provider-list";
  providers?: readonly string[];
  /**
   * The provider's prompt cache-write rate, when the route bills a cache write on effectively every request (OpenAI's
   * automatic prompt caching on GPT-6 Luna reports `cache_write_tokens` of about the whole prompt on prompts of 1,024
   * tokens or more, billed at the write rate). Estimates and the request guard price input at the higher of this and
   * `inputUsdPerMillion` (`visionInputUsdPerMillion`), as the usage ledger prices reported writes. `max_price` still
   * carries the base input price, which is what providers are filtered on.
   */
  promptCacheWriteUsdPerMillion?: number;
};

/** The input price estimates and the request guard use: the base rate, or the cache-write rate when the route bills one. */
export function visionInputUsdPerMillion(pricing: Pick<VisionTokenPricing, "inputUsdPerMillion" | "promptCacheWriteUsdPerMillion">): number {
  return Math.max(pricing.inputUsdPerMillion, pricing.promptCacheWriteUsdPerMillion ?? 0);
}

/** List token price of a cataloged hosted vision model (by id or `llm://` URI); null for local or unknown models. */
export function visionModelTokenPricing(idOrUri: string): VisionTokenPricing | null {
  const entry = visionModelCatalogByUri[idOrUri] ?? visionModelCatalog.find((spec) => spec.id === idOrUri);
  return entry?.tokenPricing ?? null;
}

/** Fractional USD cents for a vision call priced from catalog list prices; null when the model has none. */
export function visionListPriceCents(
  idOrUri: string,
  usage: { inputTokens: number; outputTokens: number },
): number | null {
  const pricing = visionModelTokenPricing(idOrUri);
  if (!pricing) return null;
  return (usage.inputTokens * visionInputUsdPerMillion(pricing) + usage.outputTokens * pricing.outputUsdPerMillion) / 1e4;
}

/**
 * Upper bound on the input tokens one image costs on a hosted vision model (`imageTokens` in the catalog). Every
 * priced catalog model must carry one: the vision guard weighs requests with it and refuses a model without it.
 *
 * - `patch`: ceil(width / patchPx) × ceil(height / patchPx) × tokensPerPatch, with no credit for the provider's
 *   own downscaling, so it bounds any resize, except a patch count the provider documents as its maximum
 *   (`maxPatches`: the image is scaled down to fit it before it is counted); at least `minTokens` (a processor's
 *   minimum-size upscaling), plus `framingTokens` (image start/end markers) when set.
 * - `fixed`: a constant per image, the family's largest documented per-image count.
 *
 * A hosted entry with `refusedReason` (MiMo V2.6 Flash: processor maximum 8,194, `qwen2-vl`; Nemotron 3.5 Super VL:
 * 3,330, `nemotron-h-omni`) has no bound: its processor maximum is not a proven serving maximum, so it is refused.
 *
 * Bases (checked 2026-10-29):
 * - `openai-patch`: OpenAI's patch formula (32-px patches, model multiplier; gpt-4.1-mini 1.62), images-vision guide:
 *   an image needing more than 1,536 patches is scaled down to fit 1,536 first (`maxPatches`).
 * - `openai-patch-max-multiplier`: the same formula at the largest multiplier OpenAI lists (2.46, gpt-4.1-nano),
 *   for an OpenAI model with no listed multiplier. GPT-6 Luna (2026-12-06): without the 1,536-patch cap a US Letter
 *   page at 200 dpi was planned at 9,166 image tokens, and the margin gate refused every table page read on it, so
 *   Smartest read table pages with its default model instead. Measured single calls stay inside the capped bound
 *   (5,888 recorded Luna page reads, at most about 3,700 input tokens with the prompt; a Letter page reads at about
 *   3,300), so the cap applies here too.
 * - `gemini-media-resolution`: Gemini 3's largest per-image count (`ultra_high`, 2,240; the default is 1,120).
 * - `gemini-tiles`: Gemini 2.x's 258 tokens per tile, counted per 256-px square rather than its documented 768-px
 *   tile (9x), which covers its crop-unit rescaling.
 * - `processor-max:<processor>`: the most tokens the model's published Hugging Face image processor can give one
 *   image at any size, after its minimum-size upscaling, resizing, tiling and patch merging, plus the image's
 *   framing tokens (start/end markers, row separators). Open-weights models only; read from the model repository's
 *   `preprocessor_config.json` / `processor_config.json` and processor code (checked 2026-10-29):
 *   - `deepseek-v4.1` (deepseek-ai/DeepSeek-V4.1-Flash-1017, `inference/image_processor.py`): the resize plan keeps
 *     the full image span (start, rows with their new-line tokens, end) at or below `vision_max_n_token` 1,024,
 *     after `vision_min_pixels` upscaling. The bound holds only while every pinned provider serves the published
 *     `vision_max_n_token`; a provider that raises it bills above the bound, which the vision guard's per-route
 *     weight correction absorbs (worker/src/lib/vision-attempt-guard.ts).
 *   - `glm5-next` (zai-org/GLM-5.3-Flash, `Glm5NextImageProcessor`): `smart_resize` to at most `max_image_tokens`
 *     8,000 merged 28-px tokens, plus the image start and end tokens: 8,002.
 *   - `qwen3-vl` (Qwen/Qwen3-VL-30B-A3B-Instruct, `preprocessor_config.json` checked 2026-11-04: `Qwen2VLImageProcessorFast`,
 *     16-px patches, 2x2 merge, `shortest_edge` 65,536 and `longest_edge` 16,777,216 pixels): `smart_resize` rounds
 *     each side to a multiple of 32 px (never above the ceiling), so one merged token per 32-px cell, plus the vision
 *     start and end tokens. Images under 65,536 px are upscaled to about 64 tokens; with ceil rounding at the 200:1
 *     aspect limit that is under 180. The published maximum (16,777,216 px) equals the largest raster the worker
 *     renders, so a provider raising it cannot add tokens; only a raised minimum (upscaling) could, and the vision
 *     guard's per-route weight correction absorbs that overrun (worker/src/lib/vision-attempt-guard.ts).
 *   - `qwen4` (Qwen/Qwen4-35B-A3B, `preprocessor_config.json` and `config.json` `vision_config` checked 2026-12-23:
 *     `Qwen2VLImageProcessorFast`, 16-px patches, 2x2 spatial merge, the same `shortest_edge` and `longest_edge`): the
 *     same bound as `qwen3-vl`. Measured page reads agree (median 3,596 prompt tokens against 3,570 for Qwen3-VL).
 */
export type VisionImageTokenBound =
  | { kind: "patch"; patchPx: number; tokensPerPatch: number; minTokens?: number; framingTokens?: number; maxPatches?: number; basis: string }
  | { kind: "fixed"; tokens: number; basis: string };

/** Why a cataloged vision model is refused (no request is admitted on it), or null. */
export function visionModelRefusal(idOrUri: string): string | null {
  const entry = visionModelCatalogByUri[idOrUri] ?? visionModelCatalog.find((spec) => spec.id === idOrUri);
  if (!entry || !("refusedReason" in entry)) return null;
  // OpenAI's own API is admitted only in a worker that attested data residency (openai-residency.ts).
  if ("requiresOpenAiResidency" in entry && entry.requiresOpenAiResidency && activeOpenAiResidency()) return null;
  return entry.refusedReason;
}

/** Largest raster edge the worker renders (lib/raster-bounds.ts caps it at 4,095 px): the bound for an unknown size. */
export const VISION_MAX_IMAGE_EDGE_PX = 4_096;

/** The catalog image-token bound of a vision model (by id or `llm://` URI); null for local or unknown models. */
export function visionModelImageTokenBound(idOrUri: string): VisionImageTokenBound | null {
  const entry = visionModelCatalogByUri[idOrUri] ?? visionModelCatalog.find((spec) => spec.id === idOrUri);
  return (entry?.imageTokens as VisionImageTokenBound | null | undefined) ?? null;
}

/**
 * Upper bound on one image's input tokens on `idOrUri`, at its pixel size (unknown: the largest raster).
 * Null when the model has no catalog bound. `asSent` ignores `maxPatches` and counts the image at the size we send,
 * before the provider scales it down: an image size limit (chart export) measures that, while pricing uses the cap.
 */
export function visionImageTokens(
  idOrUri: string,
  image: { widthPx: number | null; heightPx: number | null } | null,
  options: { asSent?: boolean } = {},
): number | null {
  const bound = visionModelImageTokenBound(idOrUri);
  if (!bound) return null;
  if (bound.kind === "fixed") return bound.tokens;
  const known = Boolean(image?.widthPx && image.heightPx && image.widthPx > 0 && image.heightPx > 0);
  const width = known ? image!.widthPx! : VISION_MAX_IMAGE_EDGE_PX;
  const height = known ? image!.heightPx! : VISION_MAX_IMAGE_EDGE_PX;
  const patches = Math.ceil(width / bound.patchPx) * Math.ceil(height / bound.patchPx);
  const tokens = Math.ceil((bound.maxPatches && !options.asSent ? Math.min(patches, bound.maxPatches) : patches) * bound.tokensPerPatch);
  return Math.max(tokens, bound.minTokens ?? 0) + (bound.framingTokens ?? 0);
}

/** Output price at or above which a model is never offered or called (repository model-cost rule). */
export const VISION_MAX_OUTPUT_USD_PER_MILLION = 50;

/**
 * Hosted providers a vision route may use: each bills per token, is priced from the catalog and is reached only at
 * its fixed official endpoint (OpenAI: the configured OpenAI base URL; `DEEPINFRA_VISION_BASE_URL`; `OPENROUTER_BASE_URL`).
 */
export const HOSTED_VISION_PROVIDERS = ["openai", "openrouter", "deepinfra"] as const;
/** Local providers a vision route may use: in-process, or a loopback OpenAI-compatible server. */
export const LOCAL_VISION_PROVIDERS = ["local-cli", "ollama", "vllm", "lmstudio"] as const;
/** Local providers whose server address a `baseUrl` parameter may set (loopback hosts only). */
export const LOCAL_BASE_URL_PROVIDERS = ["ollama", "vllm", "lmstudio"] as const;

/** OpenAI "Pro" / "Ultra" tiers (`o3-pro`, `gpt-5-pro-2025-10-06`, `…-ultra`): never offered or called. */
export function isProhibitedPremiumModelId(model: string): boolean {
  return /-(pro|ultra)(?=$|[-_.:/@])/i.test(model);
}

/**
 * Why `uri` cannot be a vision route, or null. Hosted vision is limited to the priced catalog: an `openai` or
 * `openrouter` route must be a catalog entry with a token price and an image-token bound, so every hosted request
 * is priced, capped and billed (likewise a `deepinfra` route, always at DeepInfra's official endpoint). Other providers are `private` (operator registry) or local (`LOCAL_VISION_PROVIDERS`);
 * any other provider would resolve to an OpenAI-compatible route with no base URL, which is api.openai.com.
 * Pro/Ultra ids and models at or above `VISION_MAX_OUTPUT_USD_PER_MILLION` output are refused on every provider.
 */
export function visionModelUriProblem(uri: string): string | null {
  const { provider, model, params } = parseLlmModelUri(uri);
  if (isProhibitedPremiumModelId(model)) return `Vision model ${model} is a Pro/Ultra tier, which is never used`;
  // A baseUrl moves the request's destination (and so its billing and key): only a local server on a loopback host.
  const baseUrl = params.get("baseUrl");
  if (baseUrl !== null) {
    if (!(LOCAL_BASE_URL_PROVIDERS as readonly string[]).includes(provider)) return "baseUrl overrides are only supported for local model providers";
    const shape = loopbackModelBaseUrlProblem(baseUrl);
    if (shape) return tenantModelEndpointRefusalMessage(shape);
  }
  if (provider === PRIVATE_MODEL_PROVIDER) return null;
  if ((LOCAL_VISION_PROVIDERS as readonly string[]).includes(provider)) return null;
  if (!(HOSTED_VISION_PROVIDERS as readonly string[]).includes(provider)) {
    return `Vision provider ${provider} is not supported: use ${HOSTED_VISION_PROVIDERS.join(", ")}, private or a local provider (${LOCAL_VISION_PROVIDERS.join(", ")})`;
  }
  const entry = visionModelCatalogByUri[uri];
  const refusal = visionModelRefusal(uri);
  if (refusal) return `Hosted vision model ${model} is not admitted: ${refusal}`;
  const pricing = entry?.tokenPricing ?? null;
  if (!entry || !pricing || !visionModelImageTokenBound(uri)) {
    return `Hosted vision model ${model} is not in the priced vision catalog: use one of ${
      visionModelCatalog.filter((spec) => spec.tokenPricing && !("refusedReason" in spec)).map((spec) => spec.uri).join(", ")
    }`;
  }
  if (pricing.outputUsdPerMillion >= VISION_MAX_OUTPUT_USD_PER_MILLION) {
    return `Vision model ${model} costs $${pricing.outputUsdPerMillion}/M output tokens, at or above the $${VISION_MAX_OUTPUT_USD_PER_MILLION}/M limit`;
  }
  return null;
}

/** The profile a project gets when it picks no vision model or profile. */
export const DEFAULT_VISION_PROFILE = "good-fast-hosted" satisfies VisionProfileKey;

export const visionProfileKeySchema = z.enum([
  "cheapest-local",
  "cheapest-hosted",
  "good-fast-hosted",
  "open-weights-hosted",
]);
export type VisionProfileKey = z.infer<typeof visionProfileKeySchema>;

/**
 * Retired vision profiles (2026-11-26) and the nearest current profile each reads as. Stored projects and runs that
 * name one keep working: the profile is rewritten on read, and an explicit stored `modelUri` is kept as is.
 */
export const RETIRED_VISION_PROFILES = {
  "fastest-local": "cheapest-local",
  "good-fast-local": "cheapest-local",
} as const satisfies Record<string, VisionProfileKey>;

/** The current profile a retired vision profile name maps to, or undefined for any other value. */
export function retiredVisionProfile(profile: unknown): VisionProfileKey | undefined {
  return typeof profile === "string" && Object.hasOwn(RETIRED_VISION_PROFILES, profile)
    ? RETIRED_VISION_PROFILES[profile as keyof typeof RETIRED_VISION_PROFILES]
    : undefined;
}

export const visionProfileCatalog = {
  "cheapest-local": {
    label: "Cheapest local",
    description: "Small Florence model with no hosted inference charge.",
    tags: ["cost", "local", "smallest"],
    config: {
      profile: "cheapest-local",
      target: "local",
      modelUri: "llm://local-cli/microsoft/Florence-2-small-ft",
    },
  },
  "cheapest-hosted": {
    label: "Cheapest hosted",
    // Was Gemini 2.5 Flash Lite (refused 2026-11-17: no endpoint with a stated US or EU region).
    description: "Low-cost hosted GLM 5.3 Flash route through its US hosts.",
    tags: ["cost", "speed", "hosted"],
    config: {
      profile: "cheapest-hosted",
      target: "hosted",
      modelUri: "llm://openrouter/z-ai/glm-5.3-flash",
    },
  },
  "good-fast-hosted": {
    label: "Good + fast hosted",
    // Derived from the default model's catalog entry so switching DEFAULT_OPENROUTER_VISION_MODEL needs no copy edits.
    description: `Default hosted route (${visionModelCatalogById[DEFAULT_OPENROUTER_VISION_MODEL].label}) balancing extraction quality and latency.`,
    tags: ["quality", "speed", "hosted"],
    config: {
      profile: "good-fast-hosted",
      target: "hosted",
      modelUri: `llm://openrouter/${DEFAULT_OPENROUTER_VISION_MODEL}`,
    },
  },
  "open-weights-hosted": {
    label: "Open-weights hosted",
    // Was Nemotron 3.5 Super VL (refused until its image-token bound has serving evidence), then the DeepSeek default.
    description: `Open-weights (MIT) hosted route (${visionModelCatalogById[OPEN_WEIGHTS_OPENROUTER_VISION_MODEL].label}) through its measured OpenRouter hosts.`,
    tags: ["cost", "hosted", "open-weights"],
    config: {
      profile: "open-weights-hosted",
      target: "hosted",
      modelUri: `llm://openrouter/${OPEN_WEIGHTS_OPENROUTER_VISION_MODEL}`,
    },
  },
} as const satisfies Record<VisionProfileKey, {
  label: string;
  description: string;
  tags: readonly string[];
  config: { profile: VisionProfileKey; target: ModelTarget; modelUri: string };
}>;

// Parser playbooks: internal presets that describe extraction/vision tradeoffs. Not a public setting: the worker
// derives the playbook from `pipeline.quality` (parserPlaybookForQuality), and classify-route may suggest one per
// document inside `auto`.
export const parserPlaybookKeySchema = z.enum([
  "fast",
  "balanced",
  "layout-aware",
  "agentic",
  "review-grade",
]);
export type ParserPlaybookKey = z.infer<typeof parserPlaybookKeySchema>;

export type ParserPlaybookPreset = {
  label: string;
  description: string;
  // Estimated envelope hints for UI/cost forecasting.
  est: { costCentsPer100Pages: number; latencySecPer100Pages: number };
  // Parser/vision guidance used by the worker.
  guidance: {
    // Prefer table/layout-aware markdown extractors when available.
    preferLayoutMarkdown: boolean;
    // Try multiple extractors and do voting when true.
    multiStrategyVoting: boolean;
    // Page-level OCR escalation density threshold override (0..1). Lower = escalate more.
    visionDensityThreshold?: number;
    // False: this playbook never sends pages to vision (text layer only). Vision reads every page the
    // routing selects otherwise; there is no per-document page count (spend is bounded by maxCostCents).
    visionAllowed?: boolean;
  };
};

export const adaptivePageRouteSchema = z.enum([
  "straightforward-text",
  "formula-heavy",
  "code-heavy",
  "chemical-notation-heavy",
  "table-heavy",
  "form",
  "chart-or-figure",
  "handwriting-or-degraded",
  "image-heavy",
]);
export type AdaptivePageRoute = z.infer<typeof adaptivePageRouteSchema>;

export const adaptiveDocumentComplexitySchema = z.enum([
  "simple",
  "mixed",
  "complex",
]);
export type AdaptiveDocumentComplexity = z.infer<
  typeof adaptiveDocumentComplexitySchema
>;

export const adaptiveVisionPolicySchema = z.enum([
  "skip",
  "selective",
  "aggressive",
]);
export type AdaptiveVisionPolicy = z.infer<typeof adaptiveVisionPolicySchema>;

export const adaptiveSpecializedContentKindSchema = z.enum([
  "formula",
  "source-code",
  "chemical-notation",
]);
export type AdaptiveSpecializedContentKind = z.infer<
  typeof adaptiveSpecializedContentKindSchema
>;

export const adaptiveExtractorHintSchema = z.enum([
  "cheap-text",
  "layout-aware",
  "vision-rescue",
  "syntax-preserving",
]);
export type AdaptiveExtractorHint = z.infer<typeof adaptiveExtractorHintSchema>;

export const adaptiveSpecializedContentEntrySchema = z.object({
  kind: adaptiveSpecializedContentKindSchema,
  confidence: z.number().min(0).max(1),
  signals: z.array(z.string()).default([]),
});
export type AdaptiveSpecializedContentEntry = z.infer<
  typeof adaptiveSpecializedContentEntrySchema
>;

export const adaptiveSpecializedContentSummarySchema = z.object({
  kind: adaptiveSpecializedContentKindSchema,
  pageCount: z.number().int().positive(),
  pageNumbers: z.array(z.number().int().positive()).default([]),
  maxConfidence: z.number().min(0).max(1),
});
export type AdaptiveSpecializedContentSummary = z.infer<
  typeof adaptiveSpecializedContentSummarySchema
>;

export const adaptiveOcrDecisionSchema = z.object({
  authorized: z.boolean(),
  confidence: z.number().min(0).max(1),
  signals: z.array(z.string()).default([]),
});
export type AdaptiveOcrDecision = z.infer<typeof adaptiveOcrDecisionSchema>;

/** One crop in displayed CropBox points, with a top-left origin. */
export const mixedRasterRegionSchema = z.object({
  bbox: z.object({ x: z.number().nonnegative(), y: z.number().nonnegative(), width: z.number().positive(), height: z.number().positive() }),
  widthPt: z.number().positive(),
  heightPt: z.number().positive(),
  /**
   * `table`: a facts-routed table region (worker lib/table-region.ts), read with the table-region prompt and kept only when
   * the read is a table. Absent: a mixed raster region (any content). `source` says what found it: `scan` and `text`
   * (a born-digital page's text-layer tables) also decide how the read's tables are placed in the page.
   */
  kind: z.literal("table").optional(),
  source: z.enum(["raster", "outlined", "grid", "scan", "text"]).optional(),
});

export const adaptivePageRoutingEntrySchema = z.object({
  pageNumber: z.number().int().positive(),
  route: adaptivePageRouteSchema,
  confidence: z.number().min(0).max(1),
  textDensityScore: z.number().min(0).max(1),
  signals: z.array(z.string()).default([]),
  extractorHint: adaptiveExtractorHintSchema,
  specializedContent: z
    .array(adaptiveSpecializedContentEntrySchema)
    .default([]),
  ocrDecision: adaptiveOcrDecisionSchema.optional(),
  mixedRasterRegion: mixedRasterRegionSchema.optional(),
});
export type AdaptivePageRoutingEntry = z.infer<
  typeof adaptivePageRoutingEntrySchema
>;

export const adaptiveRoutingArtifactSchema = z.object({
  documentId: z.string(),
  label: z.string(),
  confidence: z.number().min(0).max(1),
  signals: z.array(z.string()).default([]),
  suggestedPlaybook: parserPlaybookKeySchema.nullable().default(null),
  documentComplexity: adaptiveDocumentComplexitySchema,
  dominantRoutes: z.array(adaptivePageRouteSchema).default([]),
  visionPolicy: adaptiveVisionPolicySchema,
  specializedContentSummary: z
    .array(adaptiveSpecializedContentSummarySchema)
    .default([]),
  pages: z.array(adaptivePageRoutingEntrySchema).default([]),
});
export type AdaptiveRoutingArtifact = z.infer<
  typeof adaptiveRoutingArtifactSchema
>;

export const adaptiveRoutingEvidenceSchema = z.object({
  source: z.enum([
    "canonical-document",
    "markdown-manifest",
    "extraction-contract",
    "page-image-evidence",
  ]),
  artifactUri: z.string(),
  characterCount: z.number().int().nonnegative(),
  pageCount: z.number().int().positive(),
});

export const adaptiveRoutingReadySurfaceSchema = adaptiveRoutingArtifactSchema.extend({
  status: z.literal("ready"),
  evidence: adaptiveRoutingEvidenceSchema,
});

export const adaptiveRoutingDeferredSurfaceSchema = z.object({
  status: z.literal("deferred"),
  documentId: z.string(),
  reason: z.literal("extraction-evidence-unavailable"),
  pages: z.array(adaptivePageRoutingEntrySchema).length(0),
});

export const adaptiveRoutingDecisionSurfaceSchema = z.discriminatedUnion("status", [
  adaptiveRoutingReadySurfaceSchema,
  adaptiveRoutingDeferredSurfaceSchema,
]);
export type AdaptiveRoutingDecisionSurface = z.infer<
  typeof adaptiveRoutingDecisionSurfaceSchema
>;
export type AdaptiveRoutingReadySurface = z.infer<
  typeof adaptiveRoutingReadySurfaceSchema
>;

export const parserPlaybookCatalog: Record<
  ParserPlaybookKey,
  ParserPlaybookPreset
> = {
  fast: {
    label: "Fast",
    description:
      "Cheapest and fastest. Text-layer only; minimal layout fidelity.",
    est: { costCentsPer100Pages: 5, latencySecPer100Pages: 30 },
    guidance: {
      preferLayoutMarkdown: false,
      multiStrategyVoting: false,
      visionDensityThreshold: 0.12,
      visionAllowed: false,
    },
  },
  balanced: {
    label: "Balanced",
    description:
      "Default. Cheap text path with table-aware markdown when useful; OCR on hard pages.",
    est: { costCentsPer100Pages: 5.71, latencySecPer100Pages: 90 },
    guidance: {
      preferLayoutMarkdown: true,
      multiStrategyVoting: true,
      visionDensityThreshold: 0.25,
    },
  },
  "layout-aware": {
    label: "Dynamic",
    description:
      "Prefer layout-aware PDF Markdown; align blocks with parser geometry.",
    est: { costCentsPer100Pages: 10, latencySecPer100Pages: 180 },
    guidance: {
      preferLayoutMarkdown: true,
      multiStrategyVoting: true,
      visionDensityThreshold: 0.22,
    },
  },
  agentic: {
    label: "Smart",
    description:
      "Richer reasoning/cleanup later; extraction still favors accuracy over speed.",
    est: { costCentsPer100Pages: 13.33, latencySecPer100Pages: 300 },
    guidance: {
      preferLayoutMarkdown: true,
      multiStrategyVoting: true,
      visionDensityThreshold: 0.2,
    },
  },
  "review-grade": {
    label: "Review Grade",
    description:
      "Highest fidelity. Always run layout markdown + parser alignment; aggressive OCR.",
    est: { costCentsPer100Pages: 120, latencySecPer100Pages: 600 },
    guidance: {
      preferLayoutMarkdown: true,
      multiStrategyVoting: true,
      visionDensityThreshold: 0.3,
    },
  },
};

export const embeddingConfigSchema = z
  .object({
    profile: embeddingProfileKeySchema.default("cheapest-hosted"),
    dimensions: z.number().int().min(128).max(3072).optional(),
    target: modelTargetSchema.optional(),
    modelUri: llmModelUriSchema.optional(),
    task: embeddingTaskSchema.optional(),
    normalize: z.boolean().optional(),
    lateChunking: z.boolean().default(false),
    lateChunkingWindow: z.number().int().min(1).max(6).default(2),
  })
  .strict()
  .superRefine((value, ctx) => {
    const defaults = embeddingProfileCatalog[value.profile].config;
    const modelUri = value.modelUri ?? defaults.modelUri;
    if (!llmModelUriSchema.safeParse(modelUri).success) return;
    const poolingProblem = embeddingPoolingProblem(modelUri);
    if (poolingProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["modelUri"], message: poolingProblem });
    if (parseLlmModelUri(modelUri).provider === "openrouter" && parseLlmModelUri(modelUri).params.has("baseUrl")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["modelUri"], message: "OpenRouter embedding routes use the fixed official endpoint" });
    }
    if (value.dimensions !== undefined) {
      const model = embeddingModelCatalogByUri[embeddingModelBaseUri(modelUri)];
      if (!supportsReducedEmbeddingDimensions(modelUri) || (model && value.dimensions > model.dimensions)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dimensions"], message: "Custom dimensions require a supported OpenAI embedding model, a local transformers.js model, or a local OpenAI-compatible server (vLLM, Ollama, LM Studio), and cannot exceed the model's native dimensions" });
      }
    }
    const inferredTarget = inferModelTarget(modelUri);
    if (value.target && value.target !== inferredTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target"],
        message: `Target must be ${inferredTarget} for this model URI`,
      });
    }
    const { provider, params } = parseLlmModelUri(modelUri);
    const baseUrl = params.get("baseUrl");
    if (baseUrl && !["ollama", "vllm", "lmstudio"].includes(provider)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["modelUri"],
        message: "baseUrl overrides are only supported for local model providers",
      });
    }
    const baseUrlShape = baseUrl ? loopbackModelBaseUrlProblem(baseUrl) : null;
    if (baseUrlShape) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["modelUri"],
        message: tenantModelEndpointRefusalMessage(baseUrlShape),
      });
    }
  })
  .transform((value) => {
    const defaults = embeddingProfileCatalog[value.profile].config;
    const modelUri = value.modelUri ?? defaults.modelUri;
    return {
      ...defaults,
      ...value,
      profile: value.profile,
      modelUri,
      target: value.target ?? inferModelTarget(modelUri),
    };
  });
export type EmbeddingConfig = z.infer<typeof embeddingConfigSchema>;

export const defaultEmbeddingConfig: EmbeddingConfig = {
  ...embeddingProfileCatalog["cheapest-hosted"].config,
  lateChunking: false,
  lateChunkingWindow: 2,
};

// Retired keys that stored pipelines still carry, accepted and dropped instead of failing the strict schema:
// `maxPagesPerDocument` (a per-document vision page cap, removed 2026-10-29) and `forceAllPages` (vision on every
// page, now `pipeline.quality: "good"`; the pipeline schema maps it before this runs).
const LEGACY_VISION_KEYS = ["maxPagesPerDocument", "forceAllPages"] as const;
const dropLegacyVisionKeys = (value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const retired = retiredVisionProfile(record.profile);
  if (!retired && !LEGACY_VISION_KEYS.some((key) => key in record)) return value;
  const rest = { ...record };
  for (const key of LEGACY_VISION_KEYS) delete rest[key];
  if (retired) rest.profile = retired;
  return rest;
};

const visionConfigObjectSchema = z
  .object({
    profile: visionProfileKeySchema.default(DEFAULT_VISION_PROFILE),
    target: modelTargetSchema.optional(),
    modelUri: llmModelUriSchema.optional(),
    prompt: z.string().trim().min(1).max(200).default("<OCR>"),
    captionVariant: z.enum(["legacy", "additive", "selective", "optimized"]).optional(),
    remoteFallbackModelUri: llmModelUriSchema.nullable().default(null),
    benchmarkProfile: visionBenchmarkProfileSchema.default("difficult-pages"),
  })
  .strict()
  .superRefine((value, ctx) => {
    const defaults = visionProfileCatalog[value.profile].config;
    const modelUri = value.modelUri ?? defaults.modelUri;
    if (!llmModelUriSchema.safeParse(modelUri).success) return;
    const inferredTarget = inferModelTarget(modelUri);
    if (value.target && value.target !== inferredTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target"],
        message: `Target must be ${inferredTarget} for this model URI`,
      });
    }
    for (const [path, uri] of [
      ["modelUri", modelUri],
      ["remoteFallbackModelUri", value.remoteFallbackModelUri],
    ] as const) {
      if (!uri) continue;
      if (!llmModelUriSchema.safeParse(uri).success) continue;
      const problem = visionModelUriProblem(uri);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: problem });
    }
  })
  .transform((value) => {
    const defaults = visionProfileCatalog[value.profile].config;
    const modelUri = value.modelUri ?? defaults.modelUri;
    return {
      ...value,
      profile: value.profile,
      modelUri,
      target: value.target ?? inferModelTarget(modelUri),
    };
  });
export const visionConfigSchema = z.preprocess(dropLegacyVisionKeys, visionConfigObjectSchema);
export type VisionConfig = z.output<typeof visionConfigObjectSchema>;

export const defaultVisionConfig: VisionConfig = {
  ...visionProfileCatalog[DEFAULT_VISION_PROFILE].config,
  prompt: "<OCR>",
  remoteFallbackModelUri: null,
  benchmarkProfile: "difficult-pages",
};

/** Env var that replaces the default hosted vision model (a global switch and kill switch). */
export const VISION_MODEL_URI_ENV = "DOCSLURP_VISION_MODEL_URI";

const reportedVisionOverrideErrors = new Set<string>();

/**
 * The validated `DOCSLURP_VISION_MODEL_URI` value, or null when unset or invalid. It must be an `llm://` URI of a
 * hosted model in `visionModelCatalog`: uncataloged models would be priced at the generic fallback rates and
 * under-count spend. An invalid value is reported once and ignored, so a typo never breaks ingestion.
 */
export function readVisionModelUriOverride(
  env: Record<string, string | undefined> = process.env,
  onError: (message: string) => void = (message) => console.error(message),
): string | null {
  const raw = env[VISION_MODEL_URI_ENV]?.trim();
  if (!raw) return null;
  const entry = llmModelUriSchema.safeParse(raw).success ? visionModelCatalogByUri[raw] : undefined;
  // A refused catalog model is never the default: every vision call on it would be refused at call time.
  if (entry?.target === "hosted" && !("refusedReason" in entry)) return entry.uri;
  if (!reportedVisionOverrideErrors.has(raw)) {
    reportedVisionOverrideErrors.add(raw);
    onError(
      `[config] ${VISION_MODEL_URI_ENV}=${raw} ignored: expected one of ${
        visionModelCatalog.filter((model) => model.target === "hosted" && !("refusedReason" in model)).map((model) => model.uri).join(", ")
      }`,
    );
  }
  return null;
}

export function resetVisionModelUriOverrideReports(): void {
  reportedVisionOverrideErrors.clear();
}

/**
 * Applies `DOCSLURP_VISION_MODEL_URI` to the profile-derived default. A supplied URI, including an older run
 * snapshot without a source marker, stays pinned. Non-standard privacy modes are left untouched.
 * Apply this when a run or preview consumes a stored pipeline so the override never persists as a project choice.
 */
export function applyDefaultVisionOverride<T extends { vision: VisionConfig; privacyMode?: string; visionModelFromProfile?: true }>(
  pipeline: T,
  env: Record<string, string | undefined> = process.env,
  onError?: (message: string) => void,
): T {
  const override = readVisionModelUriOverride(env, onError);
  if (!override) return pipeline;
  // Restricted projects, and every project in private model mode, never take a hosted default.
  if (!hostedModelsAllowed(pipeline.privacyMode, env)) return pipeline;
  const defaults = visionProfileCatalog[DEFAULT_VISION_PROFILE].config;
  const { vision } = pipeline;
  if ((!pipeline.visionModelFromProfile && vision !== defaultVisionConfig)
    || vision.profile !== DEFAULT_VISION_PROFILE || vision.modelUri !== defaults.modelUri) return pipeline;
  if (override === vision.modelUri) return pipeline;
  return { ...pipeline, vision: { ...vision, modelUri: override, target: "hosted" } };
}

export type VisionExecutionConfig = {
  target: ModelTarget;
  modelUri: string;
  provider: string;
  runtime: VisionRuntime;
  model: string;
  baseUrl: string | null;
  prompt: string;
  remoteFallbackModelUri: string | null;
  benchmarkProfile: VisionBenchmarkProfile;
};

export function resolveVisionRoute(config: VisionConfig): VisionExecutionConfig {
  const parsed = parseLlmModelUri(config.modelUri);
  const preset = visionModelCatalogByUri[config.modelUri];
  const provider = parsed.provider;
  const runtime: VisionRuntime = preset?.runtime ?? (
    provider === "local-cli" ? "local-cli" :
      provider === "openai" ? "remote-openai" : "openai-compatible"
  );
  if (provider === PRIVATE_MODEL_PROVIDER) {
    const lookup = lookupPrivateModelRoute({ ref: config.modelUri, capability: "vision" });
    return {
      target: "private",
      modelUri: config.modelUri,
      provider,
      runtime: "openai-compatible",
      model: parsed.model,
      baseUrl: lookup.ok ? lookup.route.baseUrl : null,
      prompt: config.prompt,
      remoteFallbackModelUri: config.remoteFallbackModelUri,
      benchmarkProfile: config.benchmarkProfile,
    };
  }
  // DeepInfra is reached only at its official endpoint: a `baseUrl` parameter (refused by `visionModelUriProblem`)
  // is ignored here too, so neither the route's billing nor its key can follow a URI to another host.
  if (provider === "deepinfra") {
    return {
      target: config.target,
      modelUri: config.modelUri,
      provider,
      runtime,
      model: preset?.id ?? parsed.model,
      baseUrl: DEEPINFRA_VISION_BASE_URL,
      prompt: config.prompt,
      remoteFallbackModelUri: config.remoteFallbackModelUri,
      benchmarkProfile: config.benchmarkProfile,
    };
  }
  const defaultBaseUrl = provider === "openrouter" ? OPENROUTER_BASE_URL : defaultLocalModelBaseUrl(provider);

  return {
    target: config.target,
    modelUri: config.modelUri,
    provider,
    runtime,
    model: preset?.id ?? parsed.model,
    baseUrl: parsed.params.get("baseUrl") ?? defaultBaseUrl,
    prompt: config.prompt,
    remoteFallbackModelUri: config.remoteFallbackModelUri,
    benchmarkProfile: config.benchmarkProfile,
  };
}
