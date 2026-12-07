import { PdfPageCountError } from "./pdf-page-count.js";
import type { DocumentFailure } from "@docslurp/shared";
import { OcrRefusedError, OcrDeterministicFailure, OcrInfrastructureError } from "../ocr/mode.js";
import { findArtifactReadError } from "./artifact-read-error.js";

/**
 * Every extractor of a document failed. `soleReaderError` is the one reader's own error when only one ran: evidence for
 * the stored failure code only, never a `cause` (retry classification walks causes, and an extractor's own timeout must
 * still fall through to the next strategy).
 */
export class ExtractorsFailedError extends Error {
  constructor(message: string, readonly soleReaderError?: Error) {
    super(message);
    this.name = "ExtractorsFailedError";
  }
}

/** Only typed worker evidence supplies retry policy. Text and arbitrary `retryable` fields are not evidence. */
export function trustedDocumentFailure(error: unknown): DocumentFailure {
  if (error instanceof PdfPageCountError) {
    if (error.outcome === "unavailable") return { code: "infrastructure_unavailable", retryable: true };
    return { code: error.outcome === "encrypted" ? "source_encrypted" : "source_rejected", retryable: false };
  }
  if (error instanceof OcrRefusedError) return { code: "capability_unavailable", retryable: false };
  if (error instanceof OcrDeterministicFailure) return { code: "source_rejected", retryable: false };
  if (error instanceof OcrInfrastructureError) return { code: "infrastructure_unavailable", retryable: true };
  // The sole reader's verdict on the source (an OCR input refusal): the document already failed, so only verdicts that
  // advise no retry are read from it, never retry advice the stage itself did not act on.
  if (error instanceof ExtractorsFailedError) {
    const reader = error.soleReaderError;
    if (reader instanceof OcrRefusedError) return { code: "capability_unavailable", retryable: false };
    if (reader instanceof OcrDeterministicFailure) return { code: "source_rejected", retryable: false };
  }
  const artifact = findArtifactReadError(error);
  if (artifact) return artifact.retryable ? { code: "infrastructure_unavailable", retryable: true } : { code: "source_rejected", retryable: false };
  return { code: "processing_failed", retryable: null };
}
