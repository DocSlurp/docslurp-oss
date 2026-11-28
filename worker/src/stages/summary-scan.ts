import type { ReadStoppedBy } from "@docslurp/shared";

import { stripSummaryControlCharacters } from "../summary-tree/summary.js";
import { buildTrustedDocumentTaskPrompt } from "../lib/trusted-llm-task.js";

// The deployment flag (`DOCSLURP_SUMMARY_SCAN`) and its parser live beside the summary tree switches in
// `@docslurp/shared` (`summaryScanAvailable`); the stage reads it from the process environment.

export const DOC_TYPES = [
  "contract", "financial-report", "invoice", "manual", "research-paper", "legal-filing",
  "correspondence", "presentation", "form", "book", "dataset", "mixed", "other",
] as const;
export type DocType = (typeof DOC_TYPES)[number];

export interface ScanState { docType: DocType; topics: string[]; summary: string }

export const SCAN_MAX_TOPICS = 6;
export const SCAN_TOPIC_MAX_CHARS = 40;
export const SCAN_SUMMARY_MAX_CHARS = 2_000;
export const SCAN_FILENAME_MAX_CHARS = 200;
/** Output budget of the first attempt (labels, summary paragraph and proposals); a cut-off reply is retried at double. */
export const SCAN_OUTPUT_TOKENS = 640;

function foldTopic(topic: string): string {
  return topic.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

// --- The reply ----------------------------------------------------------------------------------------------------

function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("").trim() : text;
}

/**
 * Strict parse of the model reply. Invalid JSON, a non-object, an out-of-enum type or an empty summary throws. A `next`
 * list in the reply is ignored: the prompt still invites one (see the note on the prompt) and nothing acts on it.
 */
export function parseScanReply(text: string): { state: ScanState } {
  const body = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/u, "$1").trim();
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("summary scan reply is not an object");
  const reply = value as Record<string, unknown>;
  const docType = reply.docType;
  if (typeof docType !== "string" || !(DOC_TYPES as readonly string[]).includes(docType)) throw new Error("summary scan reply has an unknown docType");
  if (!Array.isArray(reply.topics)) throw new Error("summary scan reply has no topics list");
  const topics: string[] = [];
  const seen = new Set<string>();
  for (const raw of reply.topics) {
    if (typeof raw !== "string") continue;
    const topic = clipChars(stripSummaryControlCharacters(raw).replace(/\s+/gu, " ").trim(), SCAN_TOPIC_MAX_CHARS);
    const key = foldTopic(topic);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    topics.push(topic);
    if (topics.length >= SCAN_MAX_TOPICS) break;
  }
  if (typeof reply.summary !== "string") throw new Error("summary scan reply has no summary");
  const summary = clipChars(stripSummaryControlCharacters(reply.summary).trim(), SCAN_SUMMARY_MAX_CHARS);
  if (!summary) throw new Error("summary scan reply has an empty summary");
  return { state: { docType: docType as DocType, topics, summary } };
}

// --- The prompt ---------------------------------------------------------------------------------------------------
//
// The wording below is the first round of a multi-round design, kept word for word. That design read further pages in
// later calls; two evaluations found the later calls added cost and no measurable quality, so they were removed
// (docs/document-summaries.md). The measured results belong to this exact prompt, including its mention of rounds and
// its "next" proposals, so the wording changes only together with a new evaluation.

const INSTRUCTION = "Label this document and summarize it for a search index. You are reading it in rounds: the first round shows pages sampled from across the document, and each later round shows a few more pages.";

const NEXT_CONTRACT = `"next" is a list holding at most a few of these actions, and nothing else is allowed: {"do":"read","unit":"page","at":N} or {"do":"read","unit":"page","at":N,"to":M} to read page N (or N to M); {"do":"read","unit":"page","relative":"next"|"prev"|"around","span":N} to read N pages after, before or around the pages shown now; {"do":"stop","reason":"answered"} when more pages would not change the result. Reading is limited and a proposal may be refused.`;

const TYPE_LIST = DOC_TYPES.map((type) => `"${type}"`).join(", ");

function outputContract(): string {
  return [
    "Return only one JSON object, with no markdown fence and no commentary:",
    `{"docType": one of ${TYPE_LIST}, "topics": at most ${SCAN_MAX_TOPICS} short strings (each at most ${SCAN_TOPIC_MAX_CHARS} characters), "summary": a one-paragraph summary that is concise and captures the main topics, entities and purpose, "next": optional list of what to read next}.`,
    "The input contains representative excerpts, not the full document. Do not claim exhaustive coverage or infer details from omitted sections.",
    NEXT_CONTRACT,
  ].join("\n");
}

/**
 * Trusted: instruction, output contract, progress. Untrusted: the file name hint and the evidence text. The block is
 * delimited by a per-call tag.
 */
export function buildScanPrompt(input: { fileName: string; evidenceText: string; pagesRead: number; pagesTotal: number }) {
  const name = clipChars(stripSummaryControlCharacters(input.fileName).replace(/\s+/gu, " ").trim(), SCAN_FILENAME_MAX_CHARS);
  const parts = [
    `File name hint: ${name || "(none)"}`,
    "Result so far: none yet (this is the first round)",
    input.evidenceText,
  ];
  return buildTrustedDocumentTaskPrompt({
    delimiter: "per-call",
    instruction: INSTRUCTION,
    outputContract: outputContract(),
    trustedContext: [{ label: "Progress", value: `Pages read so far: ${input.pagesRead} of ${input.pagesTotal}` }],
    untrustedContent: parts.join("\n\n"),
    untrustedContentLabel: "document text",
  });
}

// --- The call -----------------------------------------------------------------------------------------------------

/** One model attempt. The stage owns the model, key, privacy mode, reasoning floor and usage recording. */
export interface ScanModelResult { text: string; finishReason: string; inputTokens: number; outputTokens: number; costCents?: number; metadata?: Record<string, unknown> }
export type ScanModelCall = (args: { system: string; prompt: string; maxOutputTokens: number; signal: AbortSignal }) => Promise<ScanModelResult>;

export interface ScanOutcome {
  state: ScanState;
  /** Always 1; kept because the summary artifact's `scan.steps` field is read by existing consumers. */
  steps: number;
  stoppedBy: ReadStoppedBy;
  pagesRead: number;
  pagesTotal: number;
  /** Provider cost and tokens of every attempt, for the caller's totals. */
  costCents: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Labels and summary from one call over the summary evidence: no page reads and no loop. A cut-off reply is retried
 * once at double the output tokens. `pagesRead` is the number of evidence pages (the whole document when omitted);
 * `stoppedBy` is "exhausted" when the evidence holds every page and "steps" when it is a sample. Returns null when the
 * reply cannot be used (the caller uses the single call).
 */
export async function runEvidenceLabels(args: {
  call: ScanModelCall;
  onAttempt: (result: ScanModelResult, info: { step: number; attempt: number }) => void;
  fileName: string;
  evidenceText: string;
  pagesTotal: number;
  pagesRead?: number;
  signal: AbortSignal;
}): Promise<ScanOutcome | null> {
  const pagesRead = Math.min(args.pagesRead ?? args.pagesTotal, args.pagesTotal);
  let costCents = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  try {
    const prompt = buildScanPrompt({ fileName: args.fileName, evidenceText: args.evidenceText, pagesRead, pagesTotal: args.pagesTotal });
    let budget = SCAN_OUTPUT_TOKENS;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await args.call({ ...prompt, maxOutputTokens: budget, signal: args.signal });
      costCents += result.costCents ?? 0;
      inputTokens += result.inputTokens;
      outputTokens += result.outputTokens;
      args.onAttempt(result, { step: 1, attempt });
      if (result.finishReason === "length") {
        budget *= 2;
        continue;
      }
      return { state: parseScanReply(result.text).state, steps: 1, stoppedBy: pagesRead < args.pagesTotal ? "steps" : "exhausted",
        pagesRead, pagesTotal: args.pagesTotal, costCents, inputTokens, outputTokens };
    }
    return null;
  } catch {
    return null;
  }
}

/** Whether a document's evidence holds every page. */
export function evidenceIsWholeDocument(coverage: { totalPages: number | null; pages: Array<{ pageNumber: number }>; pageReferences: "verified" | "unavailable" } | undefined): boolean {
  return !!coverage && coverage.pageReferences === "verified" && coverage.totalPages !== null
    && coverage.totalPages > 0 && coverage.pages.length === coverage.totalPages;
}

/** The optional artifact fields for a labelled summary. */
export function scanArtifactFields(outcome: ScanOutcome) {
  return {
    labels: { docType: outcome.state.docType, topics: outcome.state.topics },
    scan: { steps: outcome.steps, stoppedBy: outcome.stoppedBy, pagesRead: outcome.pagesRead, pagesTotal: outcome.pagesTotal },
  };
}

/** Whether a document's evidence is a verified sample of a larger paged document. */
export function scanEligible(coverage: { totalPages: number | null; pages: Array<{ pageNumber: number }>; pageReferences: "verified" | "unavailable" } | undefined, sampled: boolean): coverage is NonNullable<typeof coverage> & { totalPages: number } {
  return !!coverage && sampled && coverage.pageReferences === "verified" && coverage.totalPages !== null
    && coverage.pages.length > 0 && coverage.pages.length < coverage.totalPages;
}
