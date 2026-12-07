import { PdfPageCountError } from "../lib/pdf-page-count.js";
import { describe, expect, it } from "vitest";
import { ExtractorsFailedError, trustedDocumentFailure } from "../lib/trusted-document-failure.js";
import { OcrRefusedError, OcrInfrastructureError, OcrDeterministicFailure } from "../ocr/mode.js";

describe("trusted failure evidence", () => {
  it("uses actual typed evidence", () => {
    expect(trustedDocumentFailure(new PdfPageCountError("/secret encrypted", "encrypted"))).toEqual({ code: "source_encrypted", retryable: false });
    expect(trustedDocumentFailure(new OcrRefusedError("private", "off"))).toEqual({ code: "capability_unavailable", retryable: false });
    expect(trustedDocumentFailure(new OcrInfrastructureError("private"))).toEqual({ code: "infrastructure_unavailable", retryable: true });
    expect(trustedDocumentFailure(new OcrDeterministicFailure("private", "invalid-input"))).toEqual({ code: "source_rejected", retryable: false });
  });
  it("reads the sole reader's source verdict when every extractor failed (an image's OCR refusing its input, 2026-12-06)", () => {
    const refused = new OcrDeterministicFailure("OCR boundary refused the job: too-many-pixels", "boundary-refused");
    expect(trustedDocumentFailure(new ExtractorsFailedError("no extractor produced output: ocr=refused, secondary=skipped", refused)))
      .toEqual({ code: "source_rejected", retryable: false });
    expect(trustedDocumentFailure(new ExtractorsFailedError("no extractor produced output", new OcrRefusedError("private", "off"))))
      .toEqual({ code: "capability_unavailable", retryable: false });
    // The stage wraps it before it is recorded: still found.
    expect(trustedDocumentFailure(Object.assign(new Error("extract-markdown failed", { cause: new ExtractorsFailedError("no extractor produced output", refused) }), { name: "DocumentStageError" })))
      .toEqual({ code: "source_rejected", retryable: false });
    // No retry advice is taken from it, and two failed readers (no sole reader) or prose stay unexplained.
    expect(trustedDocumentFailure(new ExtractorsFailedError("no extractor produced output", new OcrInfrastructureError("private"))))
      .toEqual({ code: "processing_failed", retryable: null });
    expect(trustedDocumentFailure(new ExtractorsFailedError("no extractor produced output: ocr=OcrDeterministicFailure: refused")))
      .toEqual({ code: "processing_failed", retryable: null });
  });
  it("never derives retry advice from input prose or lookalike properties", () => {
    for (const error of [new Error("encrypted PDF retryable timeout"), { name: "OcrInfrastructureError", retryable: true }, "ECONNRESET"]) expect(trustedDocumentFailure(error)).toEqual({ code: "processing_failed", retryable: null });
  });
});
