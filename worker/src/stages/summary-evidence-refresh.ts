import type { Document } from "../models.js";
import type { DocumentArtifactLedger } from "../pipeline/artifact-ledger.js";
import { buildPageOffsetsJsonl, pageOffsetsKey } from "../lib/page-offsets.js";
import { keyFromStorageUri, SCAN_ROOT_KEY, type ArtifactStore } from "../tools/storage.js";
import { buildSummaryEvidence } from "./summary-evidence.js";

/**
 * Writes the page offset index next to the evidence at `evidenceKey`, or deletes it. `stored` is the text exactly as the
 * Markdown object at `sourceUri` holds it, or null when the caller cannot prove that (the offsets are byte offsets into the
 * stored object, so they are never built from text that might differ from it). A text whose form-feed page count is not
 * `pageCount` has no index either. Never throws: an index failure must not fail the document, so it logs the ids and the
 * error class only (never document text) and carries on; a failed write or delete leaves the reader to reject any stale
 * index by its `sourceBytes` check.
 */
export async function syncPageOffsets(
  storage: Pick<ArtifactStore, "putBytes" | "deleteKeys">,
  args: { evidenceKey: string; documentId: string; pageCount: number; sourceUri: string; stored: string | Buffer | null },
): Promise<"written" | "deleted" | "failed"> {
  const key = pageOffsetsKey(args.evidenceKey);
  try {
    const jsonl = args.stored === null ? null : buildPageOffsetsJsonl({
      markdown: typeof args.stored === "string" ? Buffer.from(args.stored, "utf8") : args.stored, pageCount: args.pageCount, documentId: args.documentId, sourceUri: args.sourceUri,
    });
    if (jsonl === null) {
      await storage.deleteKeys([key]);
      return "deleted";
    }
    await storage.putBytes(key, Buffer.from(jsonl, "utf8"), "application/x-ndjson");
    return "written";
  } catch (error) {
    console.warn(`[summary-evidence] page offsets failed document=${args.documentId} error=${error instanceof Error ? error.name : typeof error}`);
    return "failed";
  }
}

/**
 * Summary evidence is derived from the document's markdown. Any stage that
 * replaces or rewrites that markdown (vision reconciliation, PII redaction)
 * must call this so the summary reads the current text: it rebuilds the
 * evidence from `text` when given, or deletes it so the summary falls back to
 * the markdown artifact. The object is rewritten under its existing key, so a
 * superseded copy (for example unredacted text) does not survive in storage.
 * No-op when the run recorded no evidence (summaries disabled).
 *
 * The page offset index beside it follows the evidence: rebuilt when `text` is exactly the bytes stored at `sourceUri`
 * (the caller says so with `textIsStored`), deleted otherwise, and deleted with the evidence.
 */
export async function refreshSummaryEvidence(args: {
  storage: Pick<ArtifactStore, "bucket" | "uri" | "putJson" | "putBytes" | "deleteKeys">;
  ledger: DocumentArtifactLedger;
  document: Pick<Document, "id" | "pageCount">;
  /** Current markdown text, or null when it could not be read. */
  text: string | null;
  /** URI recorded in the document's `markdown` slot for that text. */
  sourceUri: string | undefined;
  /**
   * True only when the object at `sourceUri` is exactly `Buffer.from(text, "utf8")`. Leave it unset when the text was
   * derived from the stored one (blanked pages, redaction not written back, a decoded read): the index is then deleted.
   */
  textIsStored?: boolean;
  /**
   * Write the rebuilt evidence (and its page offsets) at this key instead and point the slot at it, leaving the previous
   * object in place unless `deletePrevious`. The PII scan writes under a key of its own attempt: a delayed writer of the
   * fixed key can then never change what the slot serves (pii-detect.ts).
   */
  targetKey?: string;
  /** With `targetKey`: delete the previous evidence object and its page offsets once the new one is written. */
  deletePrevious?: boolean;
}): Promise<"rebuilt" | "deleted" | "absent"> {
  const evidenceUri = args.ledger.readDocument(args.document.id, "summary-evidence");
  if (!evidenceUri) return "absent";
  const previous = keyFromStorageUri(evidenceUri, args.storage.bucket);
  if (!previous) throw new Error("Summary evidence must be in the configured bucket");
  // A pre-scan stage refreshing evidence that the PII scan copied into its own folder writes the document's ordinary key
  // instead (unvetted until a scan reads it): the scan's copy is never rewritten in place, and the store refuses it.
  const scanCopy = SCAN_ROOT_KEY.exec(previous);
  const ownKey = scanCopy ? `${previous.slice(0, scanCopy.index)}${scanCopy[1]}summary-evidence/${args.document.id}.json` : previous;
  const key = args.text !== null && args.sourceUri && args.targetKey ? args.targetKey : ownKey;
  if (args.text !== null && args.sourceUri) {
    await args.storage.putJson(key, buildSummaryEvidence({
      text: args.text, pageCount: args.document.pageCount,
      documentId: args.document.id, sourceUri: args.sourceUri,
    }));
    await syncPageOffsets(args.storage, {
      evidenceKey: key, documentId: args.document.id, pageCount: args.document.pageCount, sourceUri: args.sourceUri,
      stored: args.textIsStored === true ? args.text : null,
    });
    if (key !== previous) {
      args.ledger.recordDocument(args.document.id, "summary-evidence", args.storage.uri(key));
      if (args.deletePrevious === true) await args.storage.deleteKeys([previous, pageOffsetsKey(previous)]);
    }
    return "rebuilt";
  }
  await args.storage.deleteKeys([key]);
  await syncPageOffsets(args.storage, {
    evidenceKey: key, documentId: args.document.id, pageCount: args.document.pageCount, sourceUri: args.sourceUri ?? "", stored: null,
  });
  return "deleted";
}
