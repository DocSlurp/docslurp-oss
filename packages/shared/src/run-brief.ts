import { z } from "zod";
import { sha256Hex } from "./hash.js";
import { piiPolicySchema, type PiiPolicy } from "./pii.js";

/** Dedicated Postgres LISTEN/NOTIFY channel for coalesced brief queue wakes. */
export const RUN_BRIEF_NOTIFY_CHANNEL = "brief_queue";

/** Usage ledger metric recorded for operator-absorbed brief synthesis calls. */
export const RUN_BRIEF_USAGE_METRIC = "brief_synthesis";

const nonBlank = (max: number) => z.string().trim().min(1).max(max);

/**
 * Strict provider-output schema for brief synthesis.
 * Uses opaque `sampleIndex` (0..5) only — zero authority fields (no documentIds,
 * pageNumbers, filenames, URLs, or typeBuckets).
 */
export const runBriefModelQuoteSchema = z
  .object({
    sampleIndex: z.number().int().min(0).max(5),
    snippet: nonBlank(280),
    highlightSpan: nonBlank(120).nullable(),
  })
  .strict();
export type RunBriefModelQuote = z.infer<typeof runBriefModelQuoteSchema>;

export const runBriefModelQuestionSchema = z
  .object({
    text: nonBlank(110),
    sampleIndex: z.number().int().min(0).max(5),
  })
  .strict();
export type RunBriefModelQuestion = z.infer<typeof runBriefModelQuestionSchema>;

export const runBriefModelOutputSchema = z
  .object({
    title: nonBlank(72),
    summary: nonBlank(220),
    emphasisSpan: nonBlank(120).nullable(),
    changed: z.boolean(),
    quotes: z.array(runBriefModelQuoteSchema).max(3),
    questions: z.array(runBriefModelQuestionSchema).max(3),
  })
  .strict();
export type RunBriefModelOutput = z.infer<typeof runBriefModelOutputSchema>;

/** Customer-facing grounded page excerpt. */
export const runBriefGroundedPageSchema = z
  .object({
    documentId: z.string().min(1),
    documentVersion: z.number().int().nonnegative(),
    filename: nonBlank(180),
    pageNumber: z.number().int().positive(),
    snippet: nonBlank(280),
    highlightSpan: nonBlank(120).nullable(),
    readiness: z.enum(["indexing", "searchable", "deferred_on_demand"]),
  })
  .strict();
export type RunBriefGroundedPage = z.infer<typeof runBriefGroundedPageSchema>;

/** Customer-facing grounded suggestion question. */
export const runBriefQuestionSchema = z
  .object({
    id: nonBlank(40),
    question: nonBlank(120),
    groundedPageIndex: z.number().int().nonnegative(),
    documentId: z.string().min(1),
    answerableNow: z.boolean(),
    blockedReason: z.enum(["indexing", "outside_filters", "deferred_on_demand"]).nullable(),
  })
  .strict();
export type RunBriefQuestion = z.infer<typeof runBriefQuestionSchema>;

/** Deterministic accepted file-type bucket computed at run enrollment. */
export const runBriefTypeBucketSchema = z
  .object({
    label: nonBlank(24),
    count: z.number().int().positive(),
  })
  .strict();
export type RunBriefTypeBucket = z.infer<typeof runBriefTypeBucketSchema>;

/** Customer-facing synthesized brief payload. */
export const runBriefViewSchema = z
  .object({
    visibleVersion: z.number().int().positive(),
    stage: z.enum(["initial", "settled"]),
    title: nonBlank(72),
    summary: nonBlank(220),
    emphasisSpan: nonBlank(120).nullable(),
    groundedPages: z.array(runBriefGroundedPageSchema).max(3),
    typeBuckets: z.array(runBriefTypeBucketSchema).max(4),
    questions: z.array(runBriefQuestionSchema).max(3),
    updatedAt: z.string().min(1),
  })
  .strict();
export type RunBriefView = z.infer<typeof runBriefViewSchema>;

/** Synthesis-independent authoritative search coverage for this execution. */
export const runBriefSearchableCoverageSchema = z
  .object({
    hasSearchablePages: z.boolean(),
    searchablePages: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.searchablePages !== null) {
      if (val.hasSearchablePages && val.searchablePages === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "hasSearchablePages cannot be true when searchablePages is 0",
        });
      }
      if (!val.hasSearchablePages && val.searchablePages > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "hasSearchablePages cannot be false when searchablePages is positive",
        });
      }
    }
  });
export type RunBriefSearchableCoverage = z.infer<typeof runBriefSearchableCoverageSchema>;

/** Bounded per-file pipeline failure visible outside Details. */
export const runBriefFailedFileItemSchema = z
  .object({
    filename: nonBlank(180),
    reason: nonBlank(200),
    fix: nonBlank(200),
  })
  .strict();
export type RunBriefFailedFileItem = z.infer<typeof runBriefFailedFileItemSchema>;
/** Singular alias matching the upload-brief contract name. */
export type RunBriefFailedFile = RunBriefFailedFileItem;

export const runBriefFailedFilesSchema = z
  .object({
    total: z.number().int().nonnegative(),
    items: z.array(runBriefFailedFileItemSchema).max(5),
  })
  .strict();
export type RunBriefFailedFiles = z.infer<typeof runBriefFailedFilesSchema>;

/** Compact run counters fallback when a run is outside WS activity's 200-run cap. */
export const runBriefCountersSchema = z
  .object({
    status: z.string().min(1),
    stage: z.string().nullable(),
    controlState: z.string().nullable(),
    pauseReason: z.string().nullable(),
    workerStartedAt: z.string().nullable(),
    pagesCountedAt: z.string().nullable(),
    pagesProcessed: z.number().int().nonnegative(),
    pagesTotal: z.number().int().nonnegative(),
    totalDocuments: z.number().int().nonnegative(),
    processedDocuments: z.number().int().nonnegative(),
    failedDocuments: z.number().int().nonnegative(),
    updatedAt: z.string().min(1),
  })
  .strict();
export type RunBriefCounters = z.infer<typeof runBriefCountersSchema>;

/** Persisted authorized scan advice independent of brief synthesis. */
export const runBriefScanAdviceSchema = z
  .object({
    hasUpgradeableScans: z.boolean(),
    scannedPages: z.number().int().nonnegative(),
    recommendationId: z.string().min(1).nullable(),
  })
  .strict();
export type RunBriefScanAdvice = z.infer<typeof runBriefScanAdviceSchema>;

/** Schema-complete HTTP 200 response for GET /v1/projects/:projectId/runs/:runId/brief. */
export const runBriefResponseSchema = z
  .object({
    runId: z.string().min(1),
    executionGeneration: z.string().min(1),
    deliveryRevision: z.number().int().nonnegative(),
    status: z.enum(["pending", "ready", "settled", "skipped", "withdrawn", "unavailable"]),
    brief: runBriefViewSchema.nullable(),
    searchableCoverage: runBriefSearchableCoverageSchema.nullable(),
    failedFiles: runBriefFailedFilesSchema,
    runCounters: runBriefCountersSchema,
    scanAdvice: runBriefScanAdviceSchema.nullable(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === "ready") {
      if (val.brief === null || val.brief.stage !== "initial") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "ready status requires brief with stage 'initial'",
        });
      }
    }
    if (val.status === "settled" && val.brief !== null && val.brief.stage !== "settled") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "settled status with brief requires stage 'settled'",
      });
    }
    if (
      (val.status === "withdrawn" ||
        val.status === "skipped" ||
        val.status === "unavailable" ||
        val.status === "pending") &&
      val.brief !== null
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${val.status} status requires null brief`,
      });
    }
    if (
      val.searchableCoverage !== null &&
      val.searchableCoverage.hasSearchablePages &&
      val.searchableCoverage.searchablePages === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "hasSearchablePages cannot be true when searchablePages is 0",
      });
    }
    if (val.brief) {
      const seenQuestionIds = new Set<string>();
      for (const q of val.brief.questions) {
        if (seenQuestionIds.has(q.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `duplicate question id '${q.id}'`,
          });
        }
        seenQuestionIds.add(q.id);
        const gp = val.brief.groundedPages[q.groundedPageIndex];
        if (!gp || gp.documentId !== q.documentId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "question documentId must match groundedPageIndex",
          });
        }
        if (val.searchableCoverage?.hasSearchablePages === false && q.answerableNow) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "zero searchable coverage cannot mark questions answerableNow",
          });
        }
        if (q.answerableNow && q.blockedReason !== null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "answerableNow question must have null blockedReason",
          });
        }
        if (!q.answerableNow && q.blockedReason === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "unanswerable question must specify a blockedReason",
          });
        }
      }
    }
  });
export type RunBriefResponse = z.infer<typeof runBriefResponseSchema>;

/** Exclusive handle submitted to chat routes when sending a brief suggestion. */
export const runBriefQuestionHandleSchema = z
  .object({
    runId: z.string().min(1).max(128),
    executionGeneration: z.string().min(1).max(128),
    deliveryRevision: z.number().int().nonnegative(),
    questionId: nonBlank(40),
  })
  .strict();
export type RunBriefQuestionHandle = z.infer<typeof runBriefQuestionHandleSchema>;

/** Private contributing-source provenance record stored on project_run_briefs. */
export const runBriefContributingSourceSchema = z
  .object({
    pageId: z.string().min(1),
    documentId: z.string().min(1),
    pageNumber: z.number().int().positive(),
    textSha256: z.string().regex(/^[a-f0-9]{64}$/),
    materializationGeneration: z.number().int().nonnegative(),
    policyFingerprint: z.string().min(1),
  })
  .strict();
export type RunBriefContributingSource = z.infer<typeof runBriefContributingSourceSchema>;

const utf8Encoder = new TextEncoder();

/** UTF-8 byte-order comparator matching PostgreSQL `COLLATE "C"` across all Unicode code points. */
function compareUtf8Bytes(a: string, b: string): number {
  const ab = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    if (ab[i]! !== bb[i]!) return ab[i]! - bb[i]!;
  }
  return ab.length - bb.length;
}

const DEFAULT_PII_FINGERPRINT_PATTERNS: readonly string[] = piiPolicySchema.parse({}).patterns;

/** Deterministic canonical PII policy fingerprint shared by worker candidates and API verification. */
export function runBriefPiiPolicyFingerprint(
  policy: Partial<PiiPolicy> | null | undefined,
): string {
  const enabled = policy?.enabled === true;
  const rawPatterns =
    policy && policy.patterns !== undefined
      ? (policy.patterns as readonly unknown[])
      : DEFAULT_PII_FINGERPRINT_PATTERNS;
  const canonical = enabled
    ? {
        enabled: true,
        action: typeof policy.action === "string" ? policy.action : "block_document",
        patterns: [
          ...new Set(
            (Array.isArray(rawPatterns) ? rawPatterns : []).filter(
              (p): p is string => typeof p === "string",
            ),
          ),
        ].sort(compareUtf8Bytes),
        allowlistPatterns: [
          ...new Set(
            ((policy.allowlistPatterns as readonly unknown[] | undefined) ?? []).filter(
              (p): p is string => typeof p === "string",
            ),
          ),
        ].sort(compareUtf8Bytes),
      }
    : { enabled: false };
  return sha256Hex(JSON.stringify(canonical));
}

/** Browser-safe SHA-256 hex digest of UTF-8 page text for provenance verification. */
export function runBriefTextSha256(text: string): string {
  return sha256Hex(text);
}
