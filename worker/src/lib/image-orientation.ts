import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { defaultVisionRequestWeightCents, type VisionRequestGate } from './vision-attempt-guard.js';
import { imageOrientationProvider, type ImageOrientationProvider, type OrientationResult } from '../extractors/plugins.js';
import { SandboxRunError } from '../sandbox/types.js';
import { findCommandTeardownError, findWorkerQuarantinedError } from '../sandbox/teardown-breaker.js';
import { findHungWorkError } from './hung-work.js';
import { isWorkerShuttingDown } from './worker-lifecycle.js';
import type { UsageEvent } from '../models.js';
import { orientationResultSchema } from '@docslurp/shared';

export type { OrientationResult };

/**
 * Quarter-turn correction runs only through an isolated orientation provider plugin. Without one it is off: the
 * worker never decodes image pixels itself. DOCSLURP_IMAGE_ORIENTATION=false turns it off with a provider present.
 */
export function imageOrientationEnabled(): boolean {
  const value = process.env.DOCSLURP_IMAGE_ORIENTATION ?? 'true';
  if (!['false','true','0','1'].includes(value)) throw new Error('DOCSLURP_IMAGE_ORIENTATION must be true, false, 0 or 1');
  return (value === 'true' || value === '1') && imageOrientationProvider() !== null;
}

function requireOrientationProvider(): ImageOrientationProvider {
  const provider = imageOrientationProvider();
  if (!provider) throw new Error('Image orientation needs an orientation provider plugin; refusing local fallback');
  return provider;
}

/** Whether orientation changed the pixels: a rotation, or an applied EXIF turn. */
export function orientationChangedPixels(metadata: Pick<OrientationResult, 'status' | 'exifApplied'>): boolean {
  return metadata.status === 'corrected' || metadata.exifApplied;
}

async function hasOutput(file: string): Promise<boolean> {
  try { return (await stat(file)).size > 0; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Shared for page scans and extracted image assets; no local parsing/fallback. `written` is false when the provider left
 * `path` absent or empty because nothing changed: read the input instead. A changed image without output is refused.
 */
export async function normalizeImageOrientation(input: string, recordUsage: (event: UsageEvent) => void, signal?: AbortSignal) {
  const provider = requireOrientationProvider();
  const output = `${input}.${randomUUID()}.upright.png`;
  try {
    const { result, usage } = await provider.orient(input, output, signal);
    if (usage) recordUsage(usage);
    const metadata: OrientationResult = validateOrientationResult(result, provider.id);
    const written = await hasOutput(output);
    if (!written && orientationChangedPixels(metadata)) throw new Error('Image orientation provider reported a changed image but wrote no output');
    return { path:output, written, metadata, release:() => rm(output,{force:true}) };
  } catch (error) {
    if (error instanceof SandboxRunError && error.usage) recordUsage(error.usage);
    await rm(output,{force:true});
    throw error;
  }
}

/**
 * Orientation is optional preparation for a vision read: when the provider fails (a VM exit, a refused or malformed result),
 * the caller reads the image as uploaded instead of failing the page. Nothing is decoded on the host either way: the bytes go
 * to the model unchanged, exactly as with orientation off. The provider's spend is still recorded. A cancelled read
 * (`signal` aborted) still throws, and so does this worker going away (shutting down, quarantined, a command teardown or
 * hung work): those retry the page on another worker instead of reading it unrotated.
 */
export async function normalizeImageOrientationOrKeep(
  input: string,
  recordUsage: (event: UsageEvent) => void,
  signal?: AbortSignal,
): Promise<{ normalized: Awaited<ReturnType<typeof normalizeImageOrientation>> | null; error: Error | null }> {
  try {
    return { normalized: await normalizeImageOrientation(input, recordUsage, signal), error: null };
  } catch (error) {
    if (signal?.aborted || isWorkerShuttingDown() || findCommandTeardownError(error) || findWorkerQuarantinedError(error) || findHungWorkError(error)) throw error;
    return { normalized: null, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/**
 * Provider output is untrusted: a strict, bounded record whose `model` (recorded as the derived artifact's producer id)
 * is the provider's own id. Anything else refuses the image rather than recording what the provider claimed.
 */
export function validateOrientationResult(result: unknown, providerId: string): OrientationResult {
  const parsed = orientationResultSchema.safeParse(result);
  if (!parsed.success) throw new Error(`Image orientation provider returned an invalid result: ${parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || 'result'} ${issue.message}`).join('; ')}`);
  if (parsed.data.model !== providerId) throw new Error('Image orientation provider result names a different model than its provider id');
  return parsed.data;
}

/** Reserve admission before paid preprocessing; the actual VLM request is admitted separately.
 * No model request was sent under this reservation, so release it as cancelled afterward.
 * Compute spend is recorded separately even when preparation fails.
 */
export async function withOrientationAdmission<T>(gate: VisionRequestGate, prepare: () => Promise<T>): Promise<T> {
  await gate.admit({ weightCents: defaultVisionRequestWeightCents() + requireOrientationProvider().maxCostCents });
  try { return await prepare(); } finally { await gate.unbilled('cancelled'); }
}

/** A bounded allowance per workflow state; failures consume an attempt too.
 * Checkpoints persist the count, but this is not an exactly-once monetary budget.
 */
export function reserveOrientationAttempt(state: { run: { stats: Record<string, unknown> } }): boolean {
  const count = state.run.stats.imageOrientationAttempts ?? 0;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Invalid image orientation attempt counter');
  }
  if (count >= 64) return false;
  state.run.stats.imageOrientationAttempts = count + 1;
  return true;
}

/** What a vision read does with an orientation result: which image it sends and whether the decision is recorded. */
export interface OrientedVisionChoice {
  /** Send the oriented PNG instead of the page image. */
  useOriented: boolean;
  /** Keep the result (its file and its decision) for the page record; otherwise release it. */
  keepRecord: boolean;
  /** The pixels changed, but the oriented PNG would undo the fitted upload's byte budget. */
  budgetSkipped: boolean;
  /** The provider wrote no image for a page that is not a JPEG or PNG: treated as a failed orientation. */
  unwrittenRefused: boolean;
}

/**
 * Chooses what a vision read sends. Only an unchanged JPEG or PNG may come back without an image (the provider contract);
 * for any other page type a missing image counts as a failed orientation, so the page is read as uploaded with no decision
 * recorded. An unchanged PNG without an image is sent as uploaded with its decision kept; a JPEG keeps its fitted bytes.
 */
export async function chooseOrientedVisionImage(
  normalized: { path: string; written: boolean; metadata: Pick<OrientationResult, "status" | "exifApplied"> } | null,
  original: string, mimeType: string, budgetBytes: number,
): Promise<OrientedVisionChoice> {
  const none = { useOriented: false, keepRecord: false, budgetSkipped: false, unwrittenRefused: false };
  if (!normalized) return none;
  if (!normalized.written) {
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") return { ...none, unwrittenRefused: true };
    return { ...none, keepRecord: mimeType === "image/png" };
  }
  const useOriented = mimeType !== "image/jpeg" || await useOrientedImage(normalized, original, budgetBytes);
  return { ...none, useOriented, keepRecord: useOriented, budgetSkipped: orientationChangedPixels(normalized.metadata) && !useOriented };
}

/**
 * Whether a vision read sends the oriented PNG instead of the image it was given: only when orientation changed the pixels
 * (a rotation or an applied EXIF turn), and only within the byte budget, so an upright fitted upload is sent as fitted and a
 * corrected one is never re-inflated past what the fit bounded. Sizes come from stat; nothing is decoded.
 */
export async function useOrientedImage(oriented: { path: string; metadata: Pick<OrientationResult, "status" | "exifApplied"> }, original: string,
  budgetBytes: number): Promise<boolean> {
  if (!orientationChangedPixels(oriented.metadata)) return false;
  const [orientedSize, originalSize] = await Promise.all([stat(oriented.path), stat(original)]).then((s) => s.map((x) => x.size));
  return orientedSize! <= Math.max(budgetBytes, originalSize!);
}
