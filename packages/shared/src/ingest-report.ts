import { z } from "zod";

import { PAGE_EXTRACT_METHODS, PAGE_EXTRACT_PASSES, PAGE_EXTRACT_TAGS } from "./page-extracts.js";
import { DOCUMENT_FAILURE_MARKERS, PUBLIC_ERROR_MESSAGES, QUARANTINE_PUBLIC_REASONS, quarantineReasonOf } from "./public-errors.js";

/**
 * Ingest report: what DocSlurp observed about a project's files (pages,
 * bytes, text layer, images, vision, searchability, cost) plus the pipeline
 * settings that shaped it and rule-based recommendations. Built without any
 * model call (server/src/services/ingest-report.ts).
 */

const count = z.number().nonnegative().finite();
const nullableCount = count.nullable();

export const INGEST_REPORT_MAX_DOCUMENTS = 500;
export const INGEST_REPORT_MAX_PAGES = 20_000;
export const INGEST_REPORT_MAX_DOCUMENT_IDS = 100;
/** Per-page facts exist for files processed from this date (migration 0054). */
export const INGEST_REPORT_FACTS_SINCE = "2026-10-14";
/** A page with fewer plain-text bytes than this has effectively no text layer. */
export const INGEST_REPORT_NEAR_ZERO_TEXT_BYTES = 64;

export const ingestReportQuerySchema = z.object({
  runId: z.string().trim().min(1).max(128).optional(),
  /** Comma-separated document IDs (at most 100). */
  documentIds: z.string().trim().max(100 * 80).optional()
    .transform((value) => value ? [...new Set(value.split(",").map((id) => id.trim()).filter(Boolean))] : undefined)
    .refine((ids) => !ids || ids.length <= INGEST_REPORT_MAX_DOCUMENT_IDS, { message: `At most ${INGEST_REPORT_MAX_DOCUMENT_IDS} document IDs` }),
});
export type IngestReportQuery = z.infer<typeof ingestReportQuerySchema>;

export const ingestReportHistogramSchema = z.object({
  unit: z.literal("bytes"),
  /** Inclusive lower bound of each bin; the last bin is open-ended. */
  edges: z.array(count),
  counts: z.array(count),
  samples: count,
  p50: nullableCount,
  p95: nullableCount,
});
export type IngestReportHistogram = z.infer<typeof ingestReportHistogramSchema>;

export const ingestReportPageReasonSchema = z.enum([
  "scanned-no-vision",
  /** Quality fast kept a page without a text layer as its page image (never read). */
  "kept-as-image",
  "no-text",
  "vision-failed",
  "vision-page-limit",
  "vision-cost-cap",
  /** The run's vision attempt guard (page bound, rejection breaker, org attempt limit) refused this page. */
  "vision-stopped",
  /**
   * The page was selected for a model read, every reader in its fallback ladder was unavailable or refused, and only its
   * text layer or OCR text was kept. Searchable, but its tables and layout may be incomplete: a warning, not a success.
   */
  "vision-text-fallback",
  "not-indexed",
  "document-failed",
  "processing",
]);
export type IngestReportPageReason = z.infer<typeof ingestReportPageReasonSchema>;

export const ingestReportPageSchema = z.object({
  documentId: z.string(),
  filename: z.string(),
  pageNumber: z.number().int().positive(),
  searchable: z.boolean().nullable(),
  reason: ingestReportPageReasonSchema.nullable(),
  textBytes: nullableCount,
  imageCount: nullableCount,
  visionStatus: z.string().nullable(),
  chunkCount: count,
  /**
   * Page extract records (page-extracts.ts): the method of the pass whose text the page was indexed with, that pass, and
   * the page's tags. Null and empty for pages without records (reports stored before this field, or pages no pass recorded).
   */
  extractMethod: z.enum(PAGE_EXTRACT_METHODS).nullable().default(null),
  finalPass: z.enum(PAGE_EXTRACT_PASSES).nullable().default(null),
  extractTags: z.array(z.enum(PAGE_EXTRACT_TAGS)).default([]),
  /**
   * Whether the page's extract records are consistent: `ok` (one final row), `missing` (records but no final row on a
   * completed document), `duplicate` (more than one final row). Null without records or while processing.
   */
  extractRecordStatus: z.enum(["ok", "missing", "duplicate"]).nullable().default(null),
});
export type IngestReportPage = z.infer<typeof ingestReportPageSchema>;

/**
 * Why a file failed, classified from the worker's stored error. The raw error
 * text stays in the database and logs; the report carries only this reason,
 * reviewed copy and a short sanitized detail.
 */
export const ingestReportFailureReasonSchema = z.enum([
  "ocr_unavailable",
  "extractor_failed",
  "unsupported_format",
  "unreadable_file",
  "timeout",
  "provider_failed",
  "policy_blocked",
  "cancelled",
  /** The PDF's page tree was walked, but the PDF reader refuses it and sees no pages (a page count claimed beyond the file). */
  "pdf-structure-rejected",
  /** The run stopped after its infrastructure retries ran out (sandbox, network, database): nothing was found wrong with the file. */
  "infrastructure-retries-exhausted",
  /** Quarantine refusals (worker quarantine stage, public-errors.ts QUARANTINE_PUBLIC_REASONS). */
  "quarantine-malware",
  "quarantine-encrypted",
  "quarantine-file-type",
  "quarantine-archive",
  "quarantine-scan-limit",
  "quarantine-scan-failed",
  "quarantine-rescan-required",
  "unknown",
]);
export type IngestReportFailureReason = z.infer<typeof ingestReportFailureReasonSchema>;

export const ingestReportFailureSchema = z.object({
  documentId: z.string(),
  filename: z.string(),
  /** The pipeline stage that failed, when a failed stage was recorded. */
  stage: z.string().nullable(),
  reason: ingestReportFailureReasonSchema,
  /** Reviewed, user-facing explanation of the reason. */
  message: z.string(),
  /** A reviewed phrase about the failure (publicFailureDetail), never the recorded error's text; null when none applies. */
  detail: z.string().nullable(),
  /** False when running the same file again fails the same way until something else is fixed. */
  retryable: z.boolean(),
});
export type IngestReportFailure = z.infer<typeof ingestReportFailureSchema>;

export const ingestReportFailuresSchema = z.object({
  total: count,
  byReason: z.array(z.object({ reason: ingestReportFailureReasonSchema, documents: count })),
  /** Up to 20 failed files, newest first. */
  examples: z.array(ingestReportFailureSchema),
});
export type IngestReportFailures = z.infer<typeof ingestReportFailuresSchema>;

/** Why an extractor tried for a file did not serve it: public codes only, never error text. */
export const ingestReportExtractorFallbackReasonSchema = z.enum(["unavailable", "failed", "timeout", "low-quality"]);
export type IngestReportExtractorFallbackReason = z.infer<typeof ingestReportExtractorFallbackReasonSchema>;

const extractorId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

/**
 * A file that completed with a fallback extractor: the one wanted (first tried) failed, timed out or returned output rejected
 * as low quality, and another served it. The file looks like a success, so the report says what it is missing.
 */
export const ingestReportExtractionWarningSchema = z.object({
  documentId: z.string(),
  filename: z.string(),
  wantedExtractor: extractorId,
  servedExtractor: extractorId,
  reasons: z.array(z.object({ extractor: extractorId, reason: ingestReportExtractorFallbackReasonSchema })).max(16),
  /** Reviewed, user-facing explanation. */
  message: z.string(),
});
export type IngestReportExtractionWarning = z.infer<typeof ingestReportExtractionWarningSchema>;

export const ingestReportExtractionWarningsSchema = z.object({
  total: count,
  /** Up to 20 files, newest first. */
  examples: z.array(ingestReportExtractionWarningSchema),
});

/**
 * Files with pages whose extracted text counts as more than DENSE_PAGE_EQUIVALENTS pages (page-equivalents.ts): text that is
 * tiny, invisible, outside the visible page or layered, or simply very dense. It is indexed and billed by its volume; it is
 * reported because hidden text is also a prompt-injection and search-stuffing vector.
 */
export const ingestReportDenseTextSchema = z.object({
  total: count,
  /** Up to 20 files, with up to 50 of their dense pages. */
  examples: z.array(z.object({
    documentId: z.string(),
    filename: z.string(),
    densePages: z.array(count),
    densePageCount: count,
    /** The file's measured page equivalents. */
    pageEquivalents: count,
  })),
});
export type IngestReportDenseText = z.infer<typeof ingestReportDenseTextSchema>;

/**
 * Files whose PDF reader extracted fewer pages than the page tree holds (its page tree is inconsistent, for example a page
 * count that under-claims its pages): only the extracted pages are searchable and billed. Public reason code only.
 */
export const ingestReportPartialExtractionSchema = z.object({
  total: count,
  /** Up to 20 files. */
  examples: z.array(z.object({
    documentId: z.string(),
    filename: z.string(),
    reason: z.literal("pdf-partially-extracted"),
    pagesExtracted: count,
    pagesInFile: count,
    /** Reviewed, user-facing explanation (partialExtractionMessage). */
    message: z.string(),
  })),
});
export type IngestReportPartialExtraction = z.infer<typeof ingestReportPartialExtractionSchema>;

/**
 * Files the PII policy withheld part of (page-scoped `block_indexing`): page numbers and counts only, never what
 * matched. The rest of each file completed and is searchable.
 */
const ingestReportPiiCategorySchema = z.object({ id: z.string().max(48), label: z.string().max(80) });

export const ingestReportPiiWithheldSchema = z.object({
  total: count,
  pages: count,
  /** Up to 20 files. */
  examples: z.array(z.object({
    documentId: z.string(),
    filename: z.string(),
    scope: z.enum(["pages", "sections"]),
    withheldPages: z.array(z.number().int().positive()).max(1000),
    withheldPageCount: count,
    withheldSectionCount: count,
    /**
     * Kinds of PII detected in what was withheld (stable category ids with labels); empty when the file was processed
     * before types were recorded. Categories only, never what matched.
     */
    types: z.array(ingestReportPiiCategorySchema).max(32).default([]),
    /** Per withheld page: its categories and a short reason ("Page 3 withheld: contains an email address."). */
    pages: z.array(z.object({
      page: z.number().int().positive(),
      types: z.array(ingestReportPiiCategorySchema).max(32),
      message: z.string(),
    })).max(1000).default([]),
    /** "N pages withheld for privacy (pages 3, 7): contains an email address". */
    message: z.string(),
  })),
});
export type IngestReportPiiWithheld = z.infer<typeof ingestReportPiiWithheldSchema>;

/**
 * Files with pages selected for a model read that ended as plain text (page reason `vision-text-fallback`): every reader in
 * the vision fallback ladder (other hosts, a secondary model, the OCR pool) was unavailable or refused. The pages are
 * searchable but may be missing tables and layout, so the report flags them like a failure. Page numbers only.
 */
export const ingestReportVisionFallbackSchema = z.object({
  total: count,
  pages: count,
  /** Up to 20 files. */
  examples: z.array(z.object({
    documentId: z.string(),
    filename: z.string(),
    pages: z.array(z.number().int().positive()).max(1000),
    pageCount: count,
    /** Reviewed, user-facing explanation (visionTextFallbackMessage). */
    message: z.string(),
  })),
});
export type IngestReportVisionFallback = z.infer<typeof ingestReportVisionFallbackSchema>;

/** The warning for pages a model should have read but that were kept as plain text. Never tool or provider text. */
export function visionTextFallbackMessage(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].filter((page) => Number.isInteger(page) && page > 0).sort((a, b) => a - b);
  const shown = sorted.slice(0, 10).join(", ") + (sorted.length > 10 ? ", …" : "");
  const noun = sorted.length === 1 ? "page" : "pages";
  return `${sorted.length} ${noun} (${shown}) could not be read with the page reader and kept only plain text. Tables and layout on ${sorted.length === 1 ? "this page" : "these pages"} may be incomplete; reprocess the file to read ${sorted.length === 1 ? "it" : "them"} again.`;
}

/** The warning for a partially extracted PDF: N of M pages, why, and what was billed. Never tool text. */
export function partialExtractionMessage(extracted: number, inFile: number): string {
  return `Only ${extracted} of this PDF's ${inFile} pages could be extracted because its page structure is inconsistent. Only the extracted pages are searchable and billed; re-save or re-export the PDF to recover the rest.`;
}

const FALLBACK_COPY: Record<IngestReportExtractorFallbackReason, string> = {
  unavailable: "was not available on the processing server",
  failed: "failed on this file",
  timeout: "timed out on this file",
  "low-quality": "returned too little usable text",
};

/** The reviewed message for a fallback: what was wanted, why it did not serve, and what served instead. */
export function extractionWarningMessage(wanted: string, served: string, reason: IngestReportExtractorFallbackReason): string {
  return `The ${wanted} extractor ${FALLBACK_COPY[reason]}, so ${served} read this file instead. Its text may lack headings, tables or layout the preferred extractor keeps; reprocess it once the cause is fixed.`;
}


const FAILURE_COPY: Record<IngestReportFailureReason, { message: string; retryable: boolean }> = {
  ocr_unavailable: {
    message: "Text recognition (OCR) is not working on the processing server, so this file's text could not be read. Retrying fails the same way until an operator fixes the OCR setup.",
    retryable: false,
  },
  extractor_failed: { message: "None of the text extractors could read this file.", retryable: true },
  unsupported_format: { message: PUBLIC_ERROR_MESSAGES.unsupportedType, retryable: false },
  unreadable_file: { message: PUBLIC_ERROR_MESSAGES.unreadableSource, retryable: false },
  timeout: { message: "Processing timed out before this file finished.", retryable: true },
  provider_failed: { message: "An AI provider call failed or was rate-limited while processing this file.", retryable: true },
  policy_blocked: { message: "Project or server policy (privacy mode, spend cap or PII rules) stopped processing this file.", retryable: false },
  cancelled: { message: "Processing of this file was cancelled.", retryable: true },
  "pdf-structure-rejected": {
    message: "This PDF's internal page structure is inconsistent, so its pages could not be read. Nothing was charged for it. Re-save or re-export the PDF and upload it again.",
    retryable: false,
  },
  "infrastructure-retries-exhausted": {
    message: "Processing stopped after repeated failures on our side, not because of this file. Upload it again to retry.",
    retryable: true,
  },
  "quarantine-malware": { message: QUARANTINE_PUBLIC_REASONS["quarantine-malware"], retryable: false },
  "quarantine-encrypted": { message: QUARANTINE_PUBLIC_REASONS["quarantine-encrypted"], retryable: false },
  "quarantine-file-type": { message: QUARANTINE_PUBLIC_REASONS["quarantine-file-type"], retryable: false },
  "quarantine-archive": { message: QUARANTINE_PUBLIC_REASONS["quarantine-archive"], retryable: false },
  "quarantine-scan-limit": { message: QUARANTINE_PUBLIC_REASONS["quarantine-scan-limit"], retryable: false },
  "quarantine-scan-failed": { message: QUARANTINE_PUBLIC_REASONS["quarantine-scan-failed"], retryable: true },
  "quarantine-rescan-required": { message: QUARANTINE_PUBLIC_REASONS["quarantine-rescan-required"], retryable: true },
  unknown: { message: "Processing failed and the cause was not recorded.", retryable: true },
};

/** Most specific, least recoverable causes first: an OCR crash arrives wrapped in "no extractor produced output". */
/** The worker's fixed refusal text for a PDF its reader rejects after the page tree was walked (lib/pdf-page-count.ts). */
const PDF_STRUCTURE_REJECTED_TEXT = "PDF structure rejected";
/**
 * The marker the worker writes on a document whose run stopped after its infrastructure retries ran out (store.failRun):
 * the document's public reason is then "infrastructure-retries-exhausted", whatever raw run error follows it.
 */
export const INFRASTRUCTURE_RETRIES_EXHAUSTED_TEXT = "Infrastructure retries exhausted";

const FAILURE_PATTERNS: Array<[IngestReportFailureReason, RegExp]> = [
  // First: its text also says "PDF", "page" and "structure", which later patterns would claim.
  ["pdf-structure-rejected", new RegExp(PDF_STRUCTURE_REJECTED_TEXT)],
  // Before every cause pattern: the raw run error that follows the marker would match one of them.
  ["infrastructure-retries-exhausted", new RegExp(`^${INFRASTRUCTURE_RETRIES_EXHAUSTED_TEXT}`)],
  // Current OCR (sandboxed VM provider) failures, plus the markers of the retired local OCR engine: stage errors stored
  // before the cutover keep that text, and reports over those runs must still say OCR was unavailable.
  ["ocr_unavailable", /model-refused|DOCSLURP_OCR_MODE|OCR provider plugin|tessdata|traineddata|tesseract|leptonica|\bocr\b.*(?:unavailable|refused|is off|not (?:installed|found|available)|failed to (?:init|load))/i],
  ["unsupported_format", /unsupported (?:file|format|media|mime|content)|(?:unknown|unrecognized|unrecognised) (?:file )?(?:format|type)|no (?:parser|handler) (?:for|available for)/i],
  ["unreadable_file", /password[- ]protected|requires? a password|(?:incorrect|wrong|missing) password|\bencrypted\b|corrupt|truncated|malformed|damaged|invalid (?:pdf|zip|xref|header|image)|cross-reference|xref|not a valid|bad (?:zip|header)|unexpected end of file|premature end/i],
  ["timeout", /timed? ?out|timeout|deadline exceeded|ETIMEDOUT/i],
  ["policy_blocked", /privacy mode|local-only|strict-privacy|cost cap|spend cap|maxCostCents|budget|\bpii\b|policy/i],
  ["provider_failed", /rate.?limit|\b429\b|\bprovider\b|openrouter|upstream|overloaded|quota|\b50[0234]\b|auth-refused|payment-required|redirect-refused|network-error|not-found|bad-request|http-error/i],
  ["extractor_failed", /no extractor produced output|extractor/i],
  // A converter that is missing or did not start (an executable absent from the image, a plan marked unavailable): the
  // extractor could not run at all.
  ["extractor_failed", /\b(?:unavailable|not installed|not found on PATH|command not found|missing (?:binary|converter|executable))\b|spawn \S+ ENOENT|\bENOENT\b.*\bspawn\b|exited with (?:code )?127\b/i],
];

/** Maps a stored worker error (and the document status) to a reason and reviewed copy. Never echoes the raw text. */
export function classifyIngestFailure(error: string | null | undefined, documentStatus?: string): { reason: IngestReportFailureReason; message: string; retryable: boolean } {
  const text = error ?? "";
  const marker = Object.entries(DOCUMENT_FAILURE_MARKERS).find(([, value]) => text.includes(value));
  const quarantine = quarantineReasonOf(text);
  const reason: IngestReportFailureReason = documentStatus === "cancelled" ? "cancelled"
    : documentStatus === "pii_blocked" || marker ? "policy_blocked"
      : quarantine ? quarantine
      : FAILURE_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? "unknown";
  const copy = FAILURE_COPY[reason];
  // Conditions the uploader can act on keep their own reviewed copy (for example a silent video).
  return { reason, message: marker ? PUBLIC_ERROR_MESSAGES[marker[0] as keyof typeof DOCUMENT_FAILURE_MARKERS] : copy.message, retryable: copy.retryable };
}

/**
 * Reviewed detail phrases a failure may show, matched against the stored error; the stored text itself never reaches users
 * (it goes to telemetry). First match wins.
 */
const PUBLIC_FAILURE_DETAILS: ReadonlyArray<[RegExp, string]> = [
  [/password[- ]protected|requires? a password|(?:incorrect|wrong|missing) password|\bencrypted\b/i, "The file is password-protected or encrypted."],
  [/truncated|unexpected end of file|premature end/i, "The file appears to be truncated."],
  [/corrupt|damaged|malformed|cross-reference|\bxref\b|bad (?:zip|header)|not a valid/i, "The file's internal structure is damaged."],
  [/too large|exceed(?:s|ing|ed)? (?:the )?(?:\d|max|limit|size)|byte limit/i, "The file exceeds a processing size limit."],
  [/timed? ?out|timeout|deadline exceeded/i, "Processing took longer than its time limit."],
  [/unsupported (?:file|format|media|mime|content)|no (?:parser|handler)/i, "This file format is not supported."],
];

/**
 * A reviewed phrase describing a stored failure, or null. Never an excerpt: stored errors can carry credentials, paths,
 * hostnames and provider text in any form (JSON, query strings, headers), so only the allowlisted phrases above are shown.
 */
export function publicFailureDetail(error: string | null | undefined): string | null {
  if (!error) return null;
  return PUBLIC_FAILURE_DETAILS.find(([pattern]) => pattern.test(error))?.[1] ?? null;
}

export const ingestReportConfigItemSchema =z.object({
  key: z.string(),
  label: z.string(),
  value: z.string(),
  /** Why this setting matters for what was observed. */
  note: z.string(),
});
export type IngestReportConfigItem = z.infer<typeof ingestReportConfigItemSchema>;

export const ingestReportRecommendationSchema = z.object({
  id: z.string(),
  severity: z.enum(["high", "medium", "info"]),
  title: z.string(),
  reason: z.string(),
  effect: z.string(),
  affectedPages: count,
  affectedDocuments: count,
  cost: z.object({
    /** Estimated added spend per 100 future pages; null when not estimable. */
    centsPer100Pages: nullableCount,
    /** Estimated spend to reprocess the affected files with the change. */
    reprocessCents: nullableCount,
    basis: z.string(),
  }),
  /** The pipeline change "Turn on" applies (merged onto the current pipeline server-side). */
  patch: z.record(z.string(), z.unknown()).nullable(),
  /** Files a reprocess would re-run with the project's current settings. */
  reprocessDocumentIds: z.array(z.string()),
});
export type IngestReportRecommendation = z.infer<typeof ingestReportRecommendationSchema>;

export const INGEST_REPORT_MAX_FILE_ITEMS = 50;

/** Per-file status row; present only on run-scoped reports (at most 50, newest first). Never carries storage keys or URLs. */
export const ingestReportFileItemSchema = z.object({
  documentId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  status: z.enum(["queued", "processing", "completed", "failed"]),
  /** Null until the page count is known. */
  pages: count.nullable(),
  /** Null until page-level facts are read for this file. */
  searchablePages: count.nullable(),
  /** Short, non-sensitive failure summary (names the failed stage); null unless failed. */
  error: z.string().nullable(),
});
export type IngestReportFileItem = z.infer<typeof ingestReportFileItemSchema>;

export const ingestReportSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  generatedAt: z.string(),
  scope: z.object({
    runId: z.string().nullable(),
    documentIds: z.array(z.string()).nullable(),
    /** Files matching the scope. */
    matchedDocuments: count,
    /** Files the report read (newest first, capped). */
    documents: count,
    /** Files whose pages were read page by page (page cap). */
    pageDetailDocuments: count,
    truncated: z.boolean(),
  }),
  files: z.object({
    total: count,
    byType: z.array(z.object({ type: z.string(), files: count, pages: count, bytes: count })),
    byStatus: z.object({ completed: count, processing: count, queued: count, failed: count, other: count }),
    /** Run-scoped reports only. */
    items: z.array(ingestReportFileItemSchema).max(INGEST_REPORT_MAX_FILE_ITEMS).optional(),
  }),
  /** Run-scoped reports only: the run the report is scoped to (null when it is not found). */
  run: z.object({
    id: z.string(),
    status: z.string(),
    durationMs: nullableCount,
  }).nullable().optional(),
  pages: z.object({ total: count, avgPerFile: nullableCount }),
  bytes: z.object({
    total: count,
    avgPerFile: nullableCount,
    avgPerPage: nullableCount,
    unknownSizeFiles: count,
    perFile: ingestReportHistogramSchema,
  }),
  text: z.object({
    /** Pages with a recorded text-layer measurement. */
    recordedPages: count,
    avgBytesPerPage: nullableCount,
    zeroTextPages: count,
    nearZeroTextPages: count,
    perPage: ingestReportHistogramSchema,
    /** Bytes of indexed chunk text per page (after vision and chunking). */
    indexedAvgBytesPerPage: nullableCount,
    indexedPerPage: ingestReportHistogramSchema,
  }),
  images: z.object({
    recordedPages: count,
    avgPerPage: nullableCount,
    pagesWithImages: count,
    /** Pages with images and almost no text layer: scans or pictures of text. Pages of failed files are excluded (see `failures`). */
    scannedLookingPages: count,
  }),
  extraction: z.object({
    visionEnabled: z.boolean(),
    visionPages: count,
    visionNotSelectedPages: count,
    visionOverCapPages: count,
    visionFailedPages: count,
    visionCostCapPages: count,
    /** Vision output was rejected (degenerate, refusal, truncated); the page kept its native or OCR text. */
    visionRejectedPages: count.optional(),
    /** The run's vision attempt guard (page bound, rejection breaker, org attempt limit) refused these pages. */
    visionStoppedPages: count.optional(),
    nativeTextPages: count,
    /** Credits the covered runs charged for Vision pages; null when unknown. Never a provider cost. */
    visionCents: nullableCount,
  }),
  searchability: z.object({
    searchablePages: count,
    unsearchablePages: count,
    pendingPages: count,
    unknownPages: count,
    byReason: z.array(z.object({ reason: ingestReportPageReasonSchema, pages: count })),
    /** Up to 20 unsearchable pages with their reason. */
    examples: z.array(ingestReportPageSchema),
  }),
  /** Files that failed, why, and at which stage. Defaults to none for reports stored before this field existed. */
  failures: ingestReportFailuresSchema.default({ total: 0, byReason: [], examples: [] }),
  /** Files that completed with a fallback extractor. Defaults to none for reports stored before this field existed. */
  extractionWarnings: ingestReportExtractionWarningsSchema.default({ total: 0, examples: [] }),
  /** Files with pages holding many pages of text (possible hidden or stuffed text). Defaults to none for older reports. */
  denseText: ingestReportDenseTextSchema.default({ total: 0, examples: [] }),
  /** PDFs extracted short of their page tree (`pdf-partially-extracted`). Defaults to none for older reports. */
  partialExtraction: ingestReportPartialExtractionSchema.default({ total: 0, examples: [] }),
  /** Files with pages (or sections) withheld by the PII policy. Defaults to none for older reports. */
  piiWithheld: ingestReportPiiWithheldSchema.default({ total: 0, pages: 0, examples: [] }),
  /** Files with pages kept as plain text after every page reader failed (a warning shown like a failure). */
  visionFallback: ingestReportVisionFallbackSchema.default({ total: 0, pages: 0, examples: [] }),
  focus: ingestReportPageSchema.array().nullable(),
  languages: z.array(z.object({ code: z.string(), documents: count })),
  stages: z.object({
    failed: z.array(z.object({ stage: z.string(), documents: count })),
    skipped: z.array(z.object({ stage: z.string(), reason: z.string(), documents: count })),
  }),
  media: z.object({ audioFiles: count, videoFiles: count, mediaSeconds: nullableCount, mediaFilesWithoutText: count }),
  tables: z.object({ pages: count, documents: count }),
  performance: z.object({
    /** Run cost as run records report it: the credits the covered runs charged. */
    costCents: nullableCount,
    /** Billed spend only: what the run cost cap (`maxCostCents`) is enforced against. */
    billedCostCents: nullableCount.optional(),
    /** Always false: run cost is credits charged, an exact figure (kept for compatibility). */
    computeEstimated: z.boolean().optional(),
    pagesPerMinute: nullableCount,
    minutesPer100Pages: nullableCount,
    pagesPerDollar: nullableCount,
    runs: count,
    basis: z.literal("run-wall-time-including-queue"),
  }),
  coverage: z.object({
    factsSince: z.string(),
    documentsWithFacts: count,
    documentsWithoutFacts: count,
    note: z.string().nullable(),
  }),
  config: z.array(ingestReportConfigItemSchema),
  recommendations: z.array(ingestReportRecommendationSchema),
  permissions: z.object({ canEdit: z.boolean() }),
});
export type IngestReport = z.infer<typeof ingestReportSchema>;

export const applyIngestRecommendationSchema = z.object({
  recommendationId: z.string().trim().min(1).max(64),
  /** The scope of the report the action was taken from, so the server recomputes the same report. */
  runId: z.string().trim().min(1).max(128).optional(),
  documentIds: z.array(z.string().trim().min(1).max(128)).min(1).max(INGEST_REPORT_MAX_DOCUMENT_IDS).optional(),
}).strict();
export const reprocessIngestRecommendationSchema = applyIngestRecommendationSchema.extend({ speedBoost: z.boolean().optional() });

/** Doubling byte bins, 0 then 1 B, 64 B, 256 B ... 4 MB+. */
export const INGEST_REPORT_TEXT_BYTE_EDGES = [0, 1, 64, 256, 1024, 4096, 16_384, 65_536];
export const INGEST_REPORT_FILE_BYTE_EDGES = [0, 10_240, 51_200, 204_800, 1_048_576, 5_242_880, 26_214_400, 104_857_600];

export function buildByteHistogram(values: readonly number[], edges: readonly number[]): IngestReportHistogram {
  const counts = edges.map(() => 0);
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  for (const value of sorted) {
    let index = 0;
    while (index < edges.length - 1 && value >= edges[index + 1]!) index += 1;
    counts[index] = (counts[index] ?? 0) + 1;
  }
  const quantile = (q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))]! : null;
  return { unit: "bytes", edges: [...edges], counts, samples: sorted.length, p50: quantile(0.5), p95: quantile(0.95) };
}

const SLASH_COMMAND = /^\s*\/(?:status|report|ingest(?:-report)?)\b/i;
const NATURAL_INTENTS = [
  /\bingest(?:ion)?\s+(?:report|status|stats|summary)\b/i,
  /^\s*(?:show\s+(?:me\s+)?)?(?:the\s+)?(?:processing|indexing)\s+(?:report|status)\s*[?.!]?\s*$/i,
  /\b(?:processing|indexing)\s+(?:report|status)\s+(?:of|for)\s+(?:my|our|these|the\s+uploaded)\s+(?:files?|documents?|docs|uploads?|pdfs?|project)\b/i,
  /\bhow\s+(?:did|were|have|has)\s+(?:my|our|these|those|all\s+my|the\s+uploaded|my\s+uploaded)\s+(?:\w+\s+)?(?:files?|documents?|docs|uploads?|pdfs?|scans?)\s+(?:\w+\s+){0,3}?(?:process(?:ed|ing)?|ingest(?:ed)?|index(?:ed)?|go|went|do|done)\b/i,
  /\bwhy\s+(?:can'?t|cannot|couldn'?t|doesn'?t|didn'?t|won'?t|isn'?t|does\s?n'?t)\s+(?:it|you|search|docslurp|chat|the\s+search)\s+(?:\w+\s+){0,2}?(?:find|see|search|show|return|cite|answer\s+from)\b/i,
  /^\s*(?:why\s+(?:is|isn'?t)\s+)?(?:my\s+|this\s+|the\s+)?(?:page|file|document|pdf)\s*\S*\s+(?:is\s+)?(?:not|n'?t)\s+(?:searchable|indexed|showing\s+up|found)\b/i,
];

/**
 * True when a chat message asks how files were processed or why content is
 * missing, so chat answers with the ingest report instead of a model call.
 * `natural: false` accepts only the slash commands.
 */
export function requestsIngestReport(query: string, options: { natural?: boolean } = {}): boolean {
  const text = query.trim();
  if (!text || text.length > 600) return false;
  if (SLASH_COMMAND.test(text)) return true;
  return options.natural !== false && NATURAL_INTENTS.some((pattern) => pattern.test(text));
}

/** "page 4", "p. 12" and "pages 3" in a chat message (at most 5). */
export function ingestReportFocusPages(query: string): number[] {
  const pages = new Set<number>();
  for (const match of query.matchAll(/\b(?:pages?|p\.)\s*(\d{1,5})\b/gi)) {
    const page = Number(match[1]);
    if (page >= 1) pages.add(page);
    if (pages.size >= 5) break;
  }
  return [...pages];
}
