import { z } from "zod";

import { isBillingEnforced, pipelineProfileIdFor, pipelineProfileIdSchema, pricingVersion } from "./billing.js";
import { fileProfileSchema, normalizeFileProfile, type FileProfile } from "./file-profile.js";
import { type CostEstimate } from "./jobs.js";
import type { UploadMediaEstimate, UploadMediaFile } from "./media-upload-estimate.js";
import { pricing } from "./pricing-provider.js";

export * from "./upload-pages.js";
import { profilePageEquivalentRange } from "./upload-pages.js";
import { compilePipelinePlan, type PipelineFeatures } from "./pipeline.js";
import { figuresEnabled } from "./doppler-figures.js";
import { effectiveLadder, ladderShareBudget, pageReadingQuality } from "./auto-ladder.js";
import { uploadMediaKind } from "./media-upload-estimate.js";
import { quoteFilePageRange, quoteHighIsCeiling } from "./upload-pages.js";

/*
 * Upload quotes without a database: what `POST /v1/uploads/estimate` returns. This module holds the generic parts (page
 * counts and ranges from a file's name, type and size, the project's EstimateProfile, file-profile merging); the price
 * itself is the pricing provider's (pricing-provider.ts).
 */

/** One file of an upload quote, as `POST /v1/uploads/estimate` accepts it. Unknown fields are ignored. */
export const quoteFileSchema = z.object({
  name: z.string().min(1).max(1024),
  size: z.number().int().nonnegative().max(10 ** 13),
  pages: z.number().int().positive().max(10_000_000).optional(),
  /** MIME type, so audio, video and images are priced as such even when the name has no extension. */
  type: z.string().max(255).optional(),
  /** Length in seconds when the client can read it; otherwise estimated from the size. */
  durationSeconds: z.number().positive().max(24 * 3600).optional(),
  /**
   * What the offline profiler (`@docslurp/estimate`) measured about the file (file-profile.ts). Untrusted: validated, clamped
   * against `size` and used only to estimate, never to charge.
   */
  profile: fileProfileSchema.optional(),
});

/** What pricing an upload reads from a project: its compiled pipeline and org capacity, nothing else. */
export const estimateProfileSchema = z.strictObject({
  /** Pricing version (the pricing provider's) the profile was built under. */
  pricingVersion: z.string().max(64),
  quality: pipelineProfileIdSchema,
  /** Optional per-document features whose stage runs on upload. */
  documentFeatures: z.strictObject({
    documentSummary: z.boolean(),
    structuredFields: z.boolean(),
    knowledgeGraph: z.boolean(),
    propositions: z.boolean(),
  }),
  /** Whether video frames are read (`mediaVideo.enabled`), which raises a video minute's price above an audio minute's. */
  videoFrames: z.boolean(),
  /** Org concurrent worker ceiling; omitted uses the provider's funded worker slots. */
  workerSlots: z.number().int().positive().optional(),
  /** Stages an upload runs; only shown in the estimate's basis. */
  stageCount: z.number().int().nonnegative(),
  /**
   * Whether this run extracts figures: the deploy flag (DOCSLURP_DOPPLER_IMAGE_EXTRACT) and the project's opt-out
   * (`pipeline.figures`, figuresEnabled). Stored figure files are billed as storage, measured after the fact
   * (QuoteFile.measured.assetBytes once stored); for a new upload a pricing provider may add its own prior when this is
   * true. Omitted means unknown.
   */
  figures: z.boolean().optional(),
  billing: z.enum(["enforced", "disabled"]),
  /**
   * Auto ladder (`pipeline.ladder.maxEscalationShare.aboveFast`): the largest share of each document's pages a model may
   * read. The quote caps its Rich pages at this share (capQuoteToLadderShare); the pricing provider never sees it.
   */
  aboveFastShare: z.number().finite().min(0).max(1).optional(),
});
export type EstimateProfile = z.infer<typeof estimateProfileSchema>;

/** figuresEnabled for an estimate: the deploy flag and the project's opt-out; a malformed flag is off here, never a throw. */
function figuresOn(pipeline: { figures?: boolean | null }, env: Record<string, string | undefined>): boolean {
  try { return figuresEnabled(pipeline, env); } catch { return false; }
}

/** Reduce a project pipeline to its EstimateProfile, exactly as the upload estimate prices it. */
export function estimateProfileFor(
  pipeline: PipelineFeatures,
  options: { workerSlots?: number; env: Record<string, string | undefined> },
): EstimateProfile {
  const stages = compilePipelinePlan(pipeline).stageOrder;
  return {
    pricingVersion: pricingVersion(),
    // The pricing profile the pipeline reads with: Read scans off (the fast rung) is quoted as Fast.
    quality: pipelineProfileIdFor(pipeline),
    documentFeatures: {
      documentSummary: stages.includes("document-summary"),
      structuredFields: stages.includes("structured-extract"),
      knowledgeGraph: stages.includes("graph-enrich") && Boolean(pipeline.graphRag),
      propositions: stages.includes("proposition-index"),
    },
    videoFrames: pipeline.mediaVideo?.enabled !== false,
    ...(options.workerSlots ? { workerSlots: options.workerSlots } : {}),
    stageCount: stages.length,
    figures: figuresOn(pipeline as { figures?: boolean | null }, options.env),
    billing: isBillingEnforced(options.env) ? "enforced" : "disabled",
    ...ladderShareProfile(pipeline),
  };
}

/** The ladder's above-fast share for an EstimateProfile, when Auto runs with one. */
export function ladderShareProfile(pipeline: Pick<PipelineFeatures, "quality" | "ladder">): { aboveFastShare?: number } {
  const ladder = effectiveLadder(pipeline);
  return ladder.active && ladder.aboveFast !== undefined ? { aboveFastShare: ladder.aboveFast } : {};
}

/**
 * Caps a quote's credits at the ladder's above-fast share: at most budget(share, pages) pages of each paged file are read
 * (Rich), the rest bill Fast. `credits` is the provider's Auto price and `fastCredits` its Fast price for the same files;
 * the surcharge per page is the provider's own (Auto minus Fast over the pages, so page equivalents and multi-page reads
 * count as the provider counts them), and the cap is never above the uncapped quote. Prices are the provider's.
 */
export function capCreditsToLadderShare(args: {
  credits: { low: number; high: number };
  fastCredits: { low: number; high: number };
  files: readonly QuoteFile[];
  share: number;
}): { low: number; high: number } {
  let pagesLow = 0;
  let pagesHigh = 0;
  let allowedLow = 0;
  let allowedHigh = 0;
  for (const file of args.files) {
    if (uploadMediaKind(file)) continue;
    const range = quoteFilePageRange(file);
    pagesLow += range.low;
    pagesHigh += range.high;
    // A multi-frame image is kept unread under a share by the worker, which classifies it by its sniffed type; the quote
    // cannot see that, so it prices the share's budget for it like any file (never below what the worker can read).
    allowedLow += ladderShareBudget(args.share, range.low);
    allowedHigh += ladderShareBudget(args.share, range.high);
  }
  const perPage = (auto: number, fast: number, pages: number) => (pages > 0 ? Math.max(0, auto - fast) / pages : 0);
  const cappedHigh = Math.min(args.credits.high, args.fastCredits.high + allowedHigh * perPage(args.credits.high, args.fastCredits.high, pagesHigh));
  const cappedLow = Math.min(args.credits.low, args.fastCredits.low + allowedLow * perPage(args.credits.low, args.fastCredits.low, pagesLow), cappedHigh);
  return { low: Math.max(0, cappedLow), high: Math.max(0, cappedHigh) };
}

/** One file to quote: name, size and type, a counted page count or duration when known, and the client's file profile. */
export type QuoteFile = UploadMediaFile & {
  pages?: number;
  /**
   * Page equivalents the billing measurement will count for the file (profilePageEquivalents), when its profile measured
   * them: the structural pages plus what stuffed pages hold beyond one page each. Never below `pages`.
   */
  pageEquivalents?: number;
  /** The high end of the page equivalents (profilePageEquivalentRange): wider when text was estimated or pages unsampled. */
  pageEquivalentsHigh?: number;
  /**
   * For a document already processed: its pages and how many a model read, as the worker recorded them (trusted), and the
   * bytes of its stored figure files (the asset ledger's level, billed as storage like the source).
   */
  measured?: { pages: number; readPages: number; assetBytes?: number };
  /**
   * Server-set for every stored-document group (storedQuoteFile), measured or not: the file is already stored, so a pricing
   * provider never adds a new-upload prior (e.g. figure bytes) to it. A client cannot set it (quoteFileSchema strips it).
   */
  stored?: true;
  profile?: FileProfile;
};

/**
 * Merge a validated, clamped profile's counts into a quote file: the counted pages, the read duration and the sniffed type,
 * each only where the caller gave none. The rest of the profile stays on `file.profile` for the pricing provider.
 */
export function applyFileProfile(file: QuoteFile): QuoteFile {
  if (!file.profile) return file;
  const profile = normalizeFileProfile(file.profile, file);
  if (!profile) {
    const { profile: _dropped, ...rest } = file;
    return rest;
  }
  return {
    ...file,
    ...(file.pages === undefined && profile.pages !== undefined ? { pages: profile.pages } : {}),
    ...(() => {
      const range = profilePageEquivalentRange({ ...(file.pages !== undefined ? { pages: file.pages } : {}), profile }, pricing().pageEquivalentAllowance);
      return range !== undefined ? { pageEquivalents: range.low, pageEquivalentsHigh: range.high } : {};
    })(),
    ...(file.durationSeconds === undefined && profile.durationSeconds !== undefined ? { durationSeconds: profile.durationSeconds } : {}),
    ...(!file.type && profile.mimeType ? { type: profile.mimeType } : {}),
    profile,
  };
}

/**
 * Quote an upload of `files` into a project with `profile`: the active pricing provider's estimate. File profiles are
 * validated, clamped and merged first (applyFileProfile). An estimate only: billing is measured by the worker.
 */
export function quoteUpload(args: {
  files: readonly QuoteFile[];
  profile: EstimateProfile;
  speedBoost?: boolean;
}): { estimate: CostEstimate; media: UploadMediaEstimate | null } {
  // A profile from a newer server (unknown quality or feature) is refused rather than priced as something cheaper.
  const { aboveFastShare, ...profile } = estimateProfileSchema.parse(args.profile);
  const files = args.files.map(applyFileProfile);
  const speedBoost = args.speedBoost === true;
  const quote = withUnboundedFiles(pricing().quoteUpload({ files, profile, speedBoost }), files);
  if (aboveFastShare === undefined || (profile.quality !== "fastest" && profile.quality !== "smartest") || !quote.estimate.credits) return quote;
  // Auto with an above-fast share (pipeline.ladder): pages beyond the share are not read, so they are not quoted Rich.
  const fast = pricing().quoteUpload({ files, profile: { ...profile, quality: "fast" }, speedBoost });
  if (!fast.estimate.credits) return quote;
  const credits = capCreditsToLadderShare({ credits: quote.estimate.credits, fastCredits: fast.estimate.credits, files, share: aboveFastShare });
  return {
    ...quote,
    estimate: {
      ...quote.estimate,
      credits,
      basis: `${quote.estimate.basis}; at most ${Math.round(aboveFastShare * 1000) / 10}% of each document's pages read by a model (pipeline.ladder)`,
    },
  };
}

/**
 * Marks an upload quote whose high end is not a ceiling (quoteHighIsCeiling): Word, slide, sheet or EPUB files quoted without
 * a file profile's body size, and sheets. Their count and a sentence go on the estimate, whichever pricing provider made it,
 * so a caller confirming the quote is told that such files can measure more pages than the range shows.
 */
function withUnboundedFiles<T extends { estimate: CostEstimate }>(quote: T, files: readonly QuoteFile[]): T {
  const unbounded = files.filter((file) => !uploadMediaKind(file) && !quoteHighIsCeiling(file)).length;
  if (unbounded === 0) return quote;
  return {
    ...quote,
    estimate: {
      ...quote.estimate,
      unboundedFiles: unbounded,
      basis: `${quote.estimate.basis}; the high end is not a ceiling for ${unbounded} Word, slide, sheet or EPUB file(s) quoted `
        + "from their size alone (no file profile, or a sheet): files of repetitive content can measure more pages",
    },
  };
}
