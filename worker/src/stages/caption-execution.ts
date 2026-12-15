import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  OPEN_PRICING,
  automaticModelCallProblem,
  orgScopedCacheKey,
  pricing,
  pricingRequired,
  privacyModeAllowsHosted,
  tenantModelEndpointProblem,
  visionInputUsdPerMillion,
  visionModelTokenPricing,
  visionModelUriProblem,
  type VisionConfig,
} from "@docslurp/shared";
import { visionPageRouteRegionProblem } from "../lib/capability-pools.js";

const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 8;
const MAX_CACHED_CAPTIONS = 256;
const MAX_CACHED_CAPTION_CHARS = 4096;

type CaptionImage = {
  mimeType: string;
  /** Complete identity of every eligible model route, prompt and request policy. Omit if any are unknown. */
  policyIdentity?: string;
} & ({ imageBytes: Uint8Array; imagePath?: never } | { imagePath: string; imageBytes?: never });

interface CaptionProvenance {
  /** Used only for per-page unit accounting, never reported as a new model call. */
  outputTokens?: number;
  text: string;
  model: string;
  runtime: string;
  provider?: string;
  servedModel?: string;
  servedProvider?: string;
}

type CaptionResult<T> = ({ hit: true; describedTokens: number } & Omit<CaptionProvenance, "outputTokens">) | { hit: false; output: T | null };

async function digestImage(image: CaptionImage, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  if (image.imageBytes) return hash.update(image.imageBytes).digest("hex");
  for await (const chunk of createReadStream(image.imagePath, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

/** One activity's in-memory caption reuse and bounded batches. Model admission and usage belong to the caller. */
export function createCaptionExecution(options: { orgId?: string | null; signal?: AbortSignal; concurrency?: number }) {
  const { orgId, signal } = options;
  const configured = options.concurrency ?? DEFAULT_CONCURRENCY;
  const concurrency = Number.isFinite(configured)
    ? Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(configured)))
    : DEFAULT_CONCURRENCY;
  type Cached = Omit<CaptionProvenance, "outputTokens"> & { describedTokens: number };
  const completed = new Map<string, Cached>();
  const pending = new Map<string, Promise<Cached | null>>();

  return {
    /** Preserve output order and drain started work before reporting failure or cancellation. */
    async map<T, R>(items: readonly T[], work: (item: T, index: number) => Promise<R>): Promise<R[]> {
      signal?.throwIfAborted();
      const results = new Array<R>(items.length);
      let nextIndex = 0;
      let failure: { error: unknown } | undefined;
      const workNext = async () => {
        while (nextIndex < items.length && !failure && !signal?.aborted) {
          const index = nextIndex++;
          try {
            results[index] = await work(items[index]!, index);
          } catch (error) {
            failure ??= { error };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, workNext));
      signal?.throwIfAborted();
      if (failure) throw failure.error;
      return results;
    },

    /** Keep successful captions only. Reuse returns no usage, latency or original document/page information. */
    async caption<T extends CaptionProvenance>(
      image: CaptionImage,
      read: () => Promise<T | null>,
      reusable?: (output: T) => boolean,
    ): Promise<CaptionResult<T>> {
      const uncached = async (): Promise<CaptionResult<T>> => {
        signal?.throwIfAborted();
        const output = await read();
        signal?.throwIfAborted();
        return { hit: false, output };
      };
      signal?.throwIfAborted();
      if (!orgId?.trim() || !image.policyIdentity) return await uncached();
      const imageDigest = await digestImage(image, signal);
      signal?.throwIfAborted();
      const key = orgScopedCacheKey(orgId, "caption-execution", image.mimeType, image.policyIdentity, imageDigest);
      const cached = completed.get(key);
      if (cached) return { hit: true, ...cached };
      const inFlight = pending.get(key);
      if (inFlight) {
        const caption = await inFlight;
        signal?.throwIfAborted();
        return caption ? { hit: true, ...caption } : await uncached();
      }

      if (pending.size >= MAX_CACHED_CAPTIONS) return await uncached();
      let output: T | null = null;
      const request = Promise.resolve().then(async (): Promise<Cached | null> => {
        signal?.throwIfAborted();
        output = await read();
        signal?.throwIfAborted();
        if (!output || !output.text.trim() || reusable?.(output) === false) return null;
        const { text, model, runtime, provider, servedModel, servedProvider } = output;
        const size = text.length + model.length + runtime.length + (provider?.length ?? 0)
          + (servedModel?.length ?? 0) + (servedProvider?.length ?? 0);
        if (size > MAX_CACHED_CAPTION_CHARS) return null;
        return {
          text, model, runtime, describedTokens: output.outputTokens ?? 0,
          ...(provider !== undefined && { provider }),
          ...(servedModel !== undefined && { servedModel }),
          ...(servedProvider !== undefined && { servedProvider }),
        };
      });
      pending.set(key, request);
      try {
        const caption = await request;
        if (caption) {
          if (completed.size >= MAX_CACHED_CAPTIONS) completed.delete(completed.keys().next().value!);
          completed.set(key, caption);
        }
        return { hit: false, output };
      } finally {
        pending.delete(key);
      }
    },
  };
}

/**
 * Optional caption reads have no page or chart revenue on which to base an automatic margin decision.
 * Only the open pricing provider can reorder a project's existing, explicitly configured hosted routes.
 * The caller still admits and accounts for each read and decides whether the first caption needs escalation.
 */
export function captionVisionRoutes(selection: VisionConfig, privacyMode?: string | null): {
  primary: VisionConfig;
  escalation: VisionConfig | null;
} {
  const configured = { ...selection, remoteFallbackModelUri: null };
  const single = { primary: configured, escalation: null };
  const fallback = selection.remoteFallbackModelUri;
  if (!fallback || fallback === selection.modelUri || selection.target !== "hosted" ||
      !privacyModeAllowsHosted(privacyMode) || pricingRequired() || pricing() !== OPEN_PRICING) return single;

  for (const model of [selection.modelUri, fallback]) {
    // Limit reordering to the same managed provider and reject custom endpoints and unproven regions.
    if (!model.startsWith("llm://openrouter/") || visionModelUriProblem(model) ||
        automaticModelCallProblem(model) || tenantModelEndpointProblem(model) || visionPageRouteRegionProblem(model)) return single;
  }
  const primaryPrice = visionModelTokenPricing(selection.modelUri);
  const fallbackPrice = visionModelTokenPricing(fallback);
  if (!primaryPrice || !fallbackPrice) return single;
  const primaryInput = visionInputUsdPerMillion(primaryPrice);
  const fallbackInput = visionInputUsdPerMillion(fallbackPrice);
  if (fallbackInput > primaryInput || fallbackPrice.outputUsdPerMillion > primaryPrice.outputUsdPerMillion ||
      (fallbackInput === primaryInput && fallbackPrice.outputUsdPerMillion === primaryPrice.outputUsdPerMillion)) return single;

  return { primary: { ...configured, modelUri: fallback }, escalation: configured };
}
