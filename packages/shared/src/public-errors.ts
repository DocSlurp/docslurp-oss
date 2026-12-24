import { isPublicReasonCode } from "./vision-public-reasons.js";

/** Browser-safe, closed vocabulary. Never use an exception's text as public copy. */
export const PUBLIC_ERROR_MESSAGES = {
  chatCapacityUnavailable: "Chat is temporarily unavailable. Please try again in a few seconds.",
  chatToolFailed: "A required tool failed. The task is blocked. No successful answer or action has been confirmed. Try again after resolving the error.",
  noSpeech: "No speech was detected. Try again.",
  noAudio: "No audio was recorded. Try again.",
  recordingTooLarge: "Recording is too large. Try a shorter question.",
  signIn: "We couldn’t sign you in. Check your email and password.",
  verificationCode: "That code is invalid or has expired. Please request a new one.",
  quickSignIn: "Quick sign-in is unavailable here. Please use your email and password.",
  unexpected: "We couldn’t complete that request. Please try again in a moment.",
  unavailable: "This feature is temporarily unavailable. Please try again later.",
  invalid: "Please check the information you entered and try again.",
  unauthorized: "Please sign in again to continue.",
  forbidden: "You don’t have access to this action. Ask your project administrator for help.",
  missing: "We couldn’t find what you’re looking for. It may have been moved or removed.",
  conflict: "Something changed while you were working. Refresh and try again.",
  tooLarge: "This file is too large. Please choose a smaller file and try again.",
  rateLimit: "Please wait a moment before trying again.",
  spendLimit: "This API key has reached its spending limit for the current window. Try again later or raise the limit.",
  searchLimit: "This API key has reached its search limit for this mode in the current window. Try again later, search in a cheaper mode, or raise the limit.",
  dailyPageLimit: "This API key has used its page allowance for today. Try again tomorrow or raise the limit.",
  ipBlocked: "Too many requests from this network. Try again later.",
  sessionRequired: "Sign in to your account to do this. API keys can’t perform this action.",
  unsupportedType: "This file type isn’t supported.",
  unreadableSource: "This file couldn’t be read. It may be corrupt, truncated or password-protected.",
  processing: "We couldn’t finish processing this document. Please try again.",
  graphRebuildFailed: "The knowledge graph rebuild failed. Start it again; if it keeps failing, contact support.",
  summaryTreeBackfillFailed: "The summary tree backfill failed. Start it again; what was already built is kept. If it keeps failing, contact support.",
  silentVideo: "This video has no audio track, and video frame reading is disabled for this project or server.",
  imageNeedsVision: "This image can only be read with OCR or vision, and neither is available for this project. Check the project's vision and privacy settings.",
  imageTooManyFrames: "This image has more than 64 frames (pages), the most one image file can hold. Split it into files of 64 frames or fewer, or upload it as a PDF.",
  policyRefusedRun: "This run was processed under a less strict privacy or PII policy than the project's now, so it can't continue. Reprocess its documents in full to apply the project's policy.",
  policyWeakerSource: "This run would reuse results processed under a less strict privacy or PII policy than the project's now. Reprocess its documents in full to apply the project's policy.",
  policyUnrankable: "This project's privacy or PII settings include values this version of DocSlurp can't read, so the run stopped. Reprocess its documents in a few minutes, and contact support if this keeps happening.",
  imageFramesUnfunded: "This image has more frames (pages) than your organization's balance covers. Processing is paused; buy credits and reprocess the file.",
  paused: "Processing is paused. Your project administrator can help you resume it.",
  projectMissing: "We couldn’t find that project. It may have been moved or removed.",
  personalOrganization: "Personal organizations can’t be changed this way.",
  lastOwner: "An organization must keep at least one owner.",
  ownershipTransfer: "Make another member an owner before you delete your account.",
  organizationMissing: "We couldn’t find that organization. It may have been moved or removed.",
  chatDisabled: "Chat is turned off for this project. Enable it in project settings.",
  searchScope: "Search must stay within a single project.",
  modelNotAllowed: "DocSlurp manages the models behind each tier and category. Send a chat tier (fastest, balanced or smart) or a pipeline category instead of a model.",
  chatDeadline: "The chat turn reached its time limit. The task is blocked; no successful answer or action has been confirmed.",
  creditExhausted: "Your organization is out of credits. Buy credits to continue.",
  budgetPaused: "The monthly budget cap has been reached, so AI processing is paused. Raise the budget to resume.",
  planRequired: "This isn’t available to your organization.",
} as const;

export function publicErrorForStatus(status: number): string {
  if (status === 401) return PUBLIC_ERROR_MESSAGES.unauthorized;
  if (status === 402 || status === 503) return PUBLIC_ERROR_MESSAGES.unavailable;
  if (status === 403) return PUBLIC_ERROR_MESSAGES.forbidden;
  if (status === 404) return PUBLIC_ERROR_MESSAGES.missing;
  if (status === 409) return PUBLIC_ERROR_MESSAGES.conflict;
  if (status === 413) return PUBLIC_ERROR_MESSAGES.tooLarge;
  if (status === 429) return PUBLIC_ERROR_MESSAGES.rateLimit;
  if (status >= 400 && status < 500) return PUBLIC_ERROR_MESSAGES.invalid;
  return PUBLIC_ERROR_MESSAGES.unexpected;
}

/** Only our reviewed vocabulary crosses an untrusted error boundary. */
export function friendlyErrorMessage(error: unknown, fallback: string = PUBLIC_ERROR_MESSAGES.unexpected): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : null;
  const aliases: Record<string, string> = {
    "Invalid email or password": PUBLIC_ERROR_MESSAGES.signIn,
    "Invalid password": PUBLIC_ERROR_MESSAGES.signIn,
    "Invalid or expired code": PUBLIC_ERROR_MESSAGES.verificationCode,
    "Seed sign-in is only available in development": PUBLIC_ERROR_MESSAGES.quickSignIn,
  };
  if (message && Object.hasOwn(aliases, message)) return aliases[message]!;
  return Object.values(PUBLIC_ERROR_MESSAGES).some(value => value === message) ? message! : fallback;
}

/** Diagnostic objects only: never apply this to document text, schemas or model output. */
export function publicDiagnostics(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicDiagnostics);
  if (!value || typeof value !== "object") return value;
  // A stable public code (vision-public-reasons.ts) recorded beside an internal `reason` is shown in its place. Read once,
  // from the object's own enumerable properties only; any other value of `reasonCode` is withheld whatever its type.
  const entries = Object.entries(value);
  const rawReasonCode: unknown = entries.find(([key]) => key === "reasonCode")?.[1];
  const reasonCode = isPublicReasonCode(rawReasonCode) ? rawReasonCode : null;
  return Object.fromEntries(entries.flatMap(([key, item]) => {
    if (key === "benchmarkKey") return [];
    if (key === "reasonCode") {
      if (reasonCode) return [[key, reasonCode]];
      return [[key, item === null || item === undefined || item === "" ? item : "Diagnostic details withheld."]];
    }
    if (reasonCode && key === "reason" && typeof item === "string") return [[key, reasonCode]];
    if (/stack|exception|traceback|stderr|stdout|debug|raw.?response|provider.?response/i.test(key)) return [];
    // Internal extractor routing (engine versions, rollout state, attempt order) stays operator-only.
    if (/^(nativePdf|extractorOrder|extractorAttempts|extractorOutputs|secondaryExtractor|retryStrategy)$/.test(key)) return [];
    if (/error|failure|warning|reason|message|detail/i.test(key)) {
      if (item == null || item === false || item === "") return [[key, item]];
      if (typeof item === "number" || typeof item === "boolean") return [[key, item]];
      // Reasons and warnings also describe successful routing/tuning decisions.
      // Redact their private text without inventing a processing failure.
      const replacement = /error|failure/i.test(key)
        ? PUBLIC_ERROR_MESSAGES.processing
        : "Diagnostic details withheld.";
      return [[key, Array.isArray(item)
        ? item.map(entry => typeof entry === "string" ? replacement : publicDiagnostics(entry))
        : typeof item === "object" ? publicDiagnostics(item) : replacement]];
    }
    return [[key, publicDiagnostics(item)]];
  }));
}

/**
 * Worker failure text for conditions the uploader can act on. The worker throws
 * these exact strings; the API maps them to reviewed copy and everything else
 * to the generic processing message.
 */
export const DOCUMENT_FAILURE_MARKERS = {
  silentVideo: "Video has no audio track and video frame reading is disabled",
  imageNeedsVision: "Image needs OCR or vision to read and neither is available",
  imageTooManyFrames: "Image has more frames than OCR reads in one file",
  imageFramesUnfunded: "Image frames counted beyond the balance",
  /** A run whose privacy or PII policy no longer covers its project's: refused at start or on resume, never retried. */
  policyRefusedRun: "admitted under a privacy or PII policy less strict than its project's",
  /** A partial run whose source documents were processed under a policy that does not cover the run's. */
  policyWeakerSource: "processed under a less strict privacy or PII policy",
  /** A policy this worker cannot rank (a newer action, privacy mode or detector, or a damaged row) still unreadable once
   * the workflow's wait for a rollout ran out. */
  policyUnrankable: "privacy or PII policy cannot be ranked by this worker",
} as const;

/**
 * Public reasons a quarantine refusal reaches users as, with reviewed copy. The worker's stage error starts with
 * `quarantined [<reason codes>]:` (quarantineFailureText); the codes are its own closed vocabulary, mapped here. Raw
 * scanner output, qpdf stderr and signature names stay in the quarantine artifact and telemetry.
 */
export const QUARANTINE_PUBLIC_REASONS = {
  "quarantine-malware": "This file was blocked because the malware scanner flagged it.",
  "quarantine-encrypted": "This file is encrypted or password-protected, so it can’t be scanned for malware. Remove the password and upload it again.",
  "quarantine-file-type": "This file’s contents don’t match its file type (for example, extra data before the file’s header, or a second file hidden inside it). Re-save or re-export it and upload it again.",
  "quarantine-archive": "This file contains an attachment or embedded archive that can’t be scanned safely (encrypted, in an unsupported format, or hidden). Remove the attachment and upload it again.",
  "quarantine-scan-limit": "This file is too large, holds too many files, or is nested too deeply for the malware scanner to check completely. Split or simplify it and upload it again.",
  "quarantine-scan-failed": "We couldn’t finish the malware scan for this file. Please try again.",
  "quarantine-rescan-required": "This file must be scanned again by the current malware checks before it can be read. Reprocess it to continue.",
} as const;
export type QuarantinePublicReason = keyof typeof QUARANTINE_PUBLIC_REASONS;

/** Most specific first: a file refused for several reasons shows the one the uploader most needs to act on. */
const QUARANTINE_REASON_PRIORITY: readonly QuarantinePublicReason[] = [
  "quarantine-malware",
  "quarantine-encrypted",
  "quarantine-file-type",
  "quarantine-archive",
  "quarantine-scan-limit",
  "quarantine-rescan-required",
  "quarantine-scan-failed",
];

/** The public reason of one worker quarantine reason code; unknown codes are a scan failure, never echoed. */
export function quarantinePublicReason(code: string): QuarantinePublicReason {
  if (code === "malware-detected") return "quarantine-malware";
  if (code === "parse-source-unscanned") return "quarantine-rescan-required";
  if (code === "malware-scan-encrypted-content" || code === "malware-scan-pdf-decrypt-failed" || code === "pdf-encryption-inconsistent" || code === "archive-encrypted-entry" || code === "archive-nested-encrypted-entry" || code === "archive-nested-encrypted-pdf") return "quarantine-encrypted";
  if (code === "mime-mismatch" || code === "archive-embedded-container" || code === "quarantine-inspection-inconsistent") return "quarantine-file-type";
  if (code === "malware-scan-limit-exceeded" || /^archive-(?:nested-)?(?:entry-count|depth|expanded-bytes|entry-size|expansion-ratio|object-count)-limit$/.test(code)) return "quarantine-scan-limit";
  if (code.startsWith("archive-")) return "quarantine-archive";
  return "quarantine-scan-failed";
}

const QUARANTINE_TEXT = /\bquarantined \[([a-z0-9,-]{1,2000})\]/;

/** The worker's stage error for a quarantine refusal: the reason codes in a parseable prefix, then the reviewed messages. */
export function quarantineFailureText(codes: readonly string[], messages: readonly string[]): string {
  const safe = [...new Set(codes.filter((code) => /^[a-z0-9-]{1,80}$/.test(code)))];
  return `quarantined [${safe.join(",")}]: ${messages.join("; ")}`;
}

/** The public quarantine reason of a stored error, or null when it is not a quarantine refusal. */
export function quarantineReasonOf(error: string | null | undefined): QuarantinePublicReason | null {
  const match = error ? QUARANTINE_TEXT.exec(error) : null;
  if (!match) return null;
  const reasons = new Set(match[1]!.split(",").filter(Boolean).map(quarantinePublicReason));
  return QUARANTINE_REASON_PRIORITY.find((reason) => reasons.has(reason)) ?? "quarantine-scan-failed";
}

/** Public copy for a stored Document, stage or Run error. Never echoes the raw text. */
export function publicDocumentError(error: string | null | undefined): string | null {
  if (!error) return null;
  for (const [key, marker] of Object.entries(DOCUMENT_FAILURE_MARKERS)) {
    if (error.includes(marker)) return PUBLIC_ERROR_MESSAGES[key as keyof typeof DOCUMENT_FAILURE_MARKERS];
  }
  const quarantine = quarantineReasonOf(error);
  if (quarantine) return QUARANTINE_PUBLIC_REASONS[quarantine];
  return PUBLIC_ERROR_MESSAGES.processing;
}

export function publicProcessingMessage(status: string | null): string {
  switch (status) {
    case "failed": return PUBLIC_ERROR_MESSAGES.processing;
    case "paused": return PUBLIC_ERROR_MESSAGES.paused;
    case "completed": return "Processing complete.";
    case "cancelled": case "canceled": return "Processing stopped.";
    case "queued": return "Your documents are waiting to be processed.";
    case "skipped": return "This processing step was skipped.";
    default: return "Processing your documents.";
  }
}
