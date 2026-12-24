import { describe, expect, it } from "vitest";
import { DOCUMENT_FAILURE_MARKERS, PUBLIC_ERROR_MESSAGES, QUARANTINE_PUBLIC_REASONS, friendlyErrorMessage, publicDiagnostics, publicDocumentError, publicErrorForStatus, quarantineFailureText, quarantinePublicReason, quarantineReasonOf } from "./public-errors.js";

describe("publicDocumentError", () => {
  it("maps the worker's policy refusals to full-reprocess copy, never 'try again'", () => {
    const refused = `run r1 was ${DOCUMENT_FAILURE_MARKERS.policyRefusedRun}. Reprocess its documents in full.`;
    expect(publicDocumentError(refused)).toBe(PUBLIC_ERROR_MESSAGES.policyRefusedRun);
    const weaker = `partial run r2 cannot reuse embed,index: d1 reuses d0, which was ${DOCUMENT_FAILURE_MARKERS.policyWeakerSource}. Reprocess every stage instead.`;
    expect(publicDocumentError(weaker)).toBe(PUBLIC_ERROR_MESSAGES.policyWeakerSource);
    for (const copy of [PUBLIC_ERROR_MESSAGES.policyRefusedRun, PUBLIC_ERROR_MESSAGES.policyWeakerSource]) {
      expect(copy).toMatch(/Reprocess its documents in full/);
      expect(copy).not.toMatch(/try again/i);
    }
  });

  it("maps a known worker failure to reviewed copy, including inside a Run summary", () => {
    expect(publicDocumentError(DOCUMENT_FAILURE_MARKERS.silentVideo)).toBe(PUBLIC_ERROR_MESSAGES.silentVideo);
    expect(publicDocumentError(`All 1 document failed (extract-markdown: ${DOCUMENT_FAILURE_MARKERS.silentVideo})`))
      .toBe(PUBLIC_ERROR_MESSAGES.silentVideo);
  });

  it("names the cause when an image can be read by neither OCR nor vision, without echoing the diagnostic", () => {
    const stored = `${DOCUMENT_FAILURE_MARKERS.imageNeedsVision} (kreuzberg=Error: Error opening data file /home/runner/work/tessdata/eng.traineddata)`;
    expect(publicDocumentError(stored)).toBe(PUBLIC_ERROR_MESSAGES.imageNeedsVision);
    expect(PUBLIC_ERROR_MESSAGES.imageNeedsVision).toMatch(/OCR or vision/);
    expect(PUBLIC_ERROR_MESSAGES.imageNeedsVision).not.toMatch(/kreuzberg|tessdata|\/home/i);
  });

  it("never echoes unknown failure text", () => {
    expect(publicDocumentError("ffprobe (127): /secret/path missing")).toBe(PUBLIC_ERROR_MESSAGES.processing);
    expect(publicDocumentError(null)).toBeNull();
    expect(publicDocumentError("")).toBeNull();
  });
});

describe("quarantine refusals (council #339 correctness M2)", () => {
  it("maps every worker reason code to a public reason, unknown codes to a scan failure", () => {
    expect(quarantinePublicReason("malware-detected")).toBe("quarantine-malware");
    for (const code of ["malware-scan-encrypted-content", "malware-scan-pdf-decrypt-failed", "archive-encrypted-entry", "archive-nested-encrypted-entry", "archive-nested-encrypted-pdf"]) expect(quarantinePublicReason(code)).toBe("quarantine-encrypted");
    for (const code of ["mime-mismatch", "archive-embedded-container", "quarantine-inspection-inconsistent"]) expect(quarantinePublicReason(code)).toBe("quarantine-file-type");
    for (const code of ["malware-scan-limit-exceeded", "archive-entry-count-limit", "archive-depth-limit", "archive-expanded-bytes-limit", "archive-entry-size-limit", "archive-expansion-ratio-limit", "archive-nested-entry-size-limit", "archive-nested-entry-count-limit", "archive-nested-expanded-bytes-limit", "archive-nested-object-count-limit", "archive-nested-depth-limit"]) {
      expect(quarantinePublicReason(code), code).toBe("quarantine-scan-limit");
    }
    for (const code of ["archive-nested-zip64", "archive-nested-unsupported-format", "archive-nested-embedded-container", "archive-nested-ole-shared-sectors", "archive-hidden-entry", "archive-unsafe-path", "archive-inspection-failed", "archive-compression-unsupported"]) expect(quarantinePublicReason(code), code).toBe("quarantine-archive");
    for (const code of ["malware-scan-error", "malware-scan-unavailable", "something-new"]) expect(quarantinePublicReason(code)).toBe("quarantine-scan-failed");
  });

  it("reads the worker's stage error, picks the most actionable reason and never echoes the text", () => {
    const stored = quarantineFailureText(["archive-nested-zip64", "malware-detected", "BAD CODE; rm -rf"], ["a nested archive uses ZIP64", "malware detected"]);
    expect(stored.startsWith("quarantined [archive-nested-zip64,malware-detected]: ")).toBe(true);
    expect(quarantineReasonOf(stored)).toBe("quarantine-malware");
    expect(publicDocumentError(`All 1 document failed (quarantine: ${stored})`)).toBe(QUARANTINE_PUBLIC_REASONS["quarantine-malware"]);
    expect(publicDocumentError("quarantined [malware-scan-pdf-decrypt-failed]: encrypted PDF could not be decrypted")).toBe(QUARANTINE_PUBLIC_REASONS["quarantine-encrypted"]);
    expect(quarantineReasonOf("worker quarantined: 2 command teardown(s) could not be verified")).toBeNull();
    expect(publicDocumentError("quarantined: legacy text")).toBe(PUBLIC_ERROR_MESSAGES.processing);
  });
});

describe("public error policy", () => {
  it.each([
    "OpenRouter 402 insufficient credits: balance=$0",
    "Postgres ECONNREFUSED postgres://user:secret@internal:5432/db",
    "<html>Gateway stack trace</html>",
    "Please try again: sk-secret-token",
  ])("never trusts arbitrary exception text: %s", message => {
    expect(friendlyErrorMessage(new Error(message))).toBe(PUBLIC_ERROR_MESSAGES.unexpected);
    expect(friendlyErrorMessage(message, "Couldn’t upload this file. Try again.")).toBe("Couldn’t upload this file. Try again.");
  });

  it("keeps safe guidance, including neutral credit-limit copy", () => {
    expect(publicErrorForStatus(402)).toBe(PUBLIC_ERROR_MESSAGES.unavailable);
    expect(friendlyErrorMessage(PUBLIC_ERROR_MESSAGES.rateLimit)).toBe(PUBLIC_ERROR_MESSAGES.rateLimit);
  });

  it("sanitizes nested stored diagnostics without mutating originals or losing measurements", () => {
    const raw = { error: "provider key rejected", pages: 4, errors: 2, nested: { failureReason: "SQL failed", stack: "secret stack", latencyMs: 20 } };
    expect(publicDiagnostics(raw)).toEqual({ error: PUBLIC_ERROR_MESSAGES.processing, pages: 4, errors: 2, nested: { failureReason: PUBLIC_ERROR_MESSAGES.processing, latencyMs: 20 } });
    expect(raw.error).toBe("provider key rejected");
  });

  it("sanitizes string arrays inside error and warning fields", () => {
    expect(publicDiagnostics({ warnings: ["provider credits exhausted"], nested: { errors: ["SQL failed"] } })).toEqual({
      warnings: ["Diagnostic details withheld."], nested: { errors: [PUBLIC_ERROR_MESSAGES.processing] },
    });
  });

  it("does not label successful routing diagnostics as processing failures", () => {
    const raw = {
      status: "completed",
      error: null,
      stats: {
        adaptiveTuning: { reasons: ["private adaptive tuning decision"], docConcurrency: 4 },
        decisionChain: [{ reason: "private provider routing decision", confidence: 0.9 }],
        message: "postgres://user:secret@internal/db",
      },
    };
    expect(publicDiagnostics(raw)).toEqual({
      status: "completed",
      error: null,
      stats: {
        adaptiveTuning: { reasons: ["Diagnostic details withheld."], docConcurrency: 4 },
        decisionChain: [{ reason: "Diagnostic details withheld.", confidence: 0.9 }],
        message: "Diagnostic details withheld.",
      },
    });
    expect(raw.stats.message).toContain("secret");
  });

  it("preserves only the approved blocked-chat copy through browser sanitization", () => {
    expect(friendlyErrorMessage(PUBLIC_ERROR_MESSAGES.chatToolFailed)).toBe(PUBLIC_ERROR_MESSAGES.chatToolFailed);
    expect(friendlyErrorMessage(PUBLIC_ERROR_MESSAGES.chatDeadline)).toBe(PUBLIC_ERROR_MESSAGES.chatDeadline);
    expect(friendlyErrorMessage("A required tool failed: private upstream response and secret")).toBe(PUBLIC_ERROR_MESSAGES.unexpected);
  });

  it("keeps internal extractor routing and engine details operator-only", () => {
    expect(publicDiagnostics({
      strategy: "kreuzberg-solo",
      extractor: "kreuzberg",
      extractionMs: 120,
      nativePdf: { engine: "loaded", engineVersion: "0.13.0+abc", shadow: { status: "ran", agreement: 0.98 } },
      extractorOrder: ["kreuzberg", "native-pdf"],
      extractorAttempts: { attempted: ["kreuzberg"], unavailable: [] },
      secondaryExtractor: null,
      retryStrategy: "default",
      extractorOutputs: { publishedMarkdownUri: "s3://internal/run/document.md" },
    })).toEqual({ strategy: "kreuzberg-solo", extractor: "kreuzberg", extractionMs: 120 });
  });
});

it("keeps benchmark classification out of public run diagnostics", () => {
  expect(publicDiagnostics({ stats: { benchmarkKey: true, pages: 2 } })).toEqual({ stats: { pages: 2 } });
});
