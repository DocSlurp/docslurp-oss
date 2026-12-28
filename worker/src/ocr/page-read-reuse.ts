import { formatLogError } from "@docslurp/shared/error-details";
import { createHash } from "node:crypto";

import { documentArtifactRoot } from "../lib/artifact-root.js";
import { artifactReadFailureKind } from "../lib/artifact-read-error.js";
import type { ArtifactStore } from "../tools/storage.js";

/*
 * Auto scan reader results kept for the rest of their run. A document can reach the Auto scan route twice in one run (the
 * later extract-markdown pass that escalates it reads its scan pages again), and a reader read is paid GPU time. The first
 * outcome for a page is stored under the run's own artifact root and reused by the later pass instead of a second read.
 *
 * Scope: the key carries the run's artifact root (run-scoped, `<user>/<run>` or the extract's own prefix), the
 * organization, the document, the reading (reader, model, tables rule), the page and the SHA-256 of the exact PNG the
 * reader would be sent. The stored record repeats all of them and is reused only when every one matches the caller's: a
 * record is never found by its content hash alone, and never for another organization, run, document, page, reading or
 * render. Records sit beside the page rasters they were read from and share their lifetime (document and run deletion).
 */

/** Bumped when what a stored outcome means changes (the set-aside rule): older records are then never reused. */
export const PAGE_READ_RULE_VERSION = 1;

export type StoredPageReadOutcome =
  | { outcome: "kept"; text: string }
  | { outcome: "set-aside"; reason: "table" | "figure-only" };

export interface PageReadBinding {
  orgId: string;
  runId: string;
  documentId: string;
  /** The reader's provider id and model, and the route's tables rule: a different reading is never reused. */
  reader: string;
  model: string;
  tables: "ocr" | "reader";
  pageNumber: number;
  /** SHA-256 (hex) of the PNG bytes the reader reads. */
  imageSha256: string;
}

export type PageReadReuseStorage = Pick<ArtifactStore, "getBytes" | "putBytes">;

const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,200}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function checkedBinding(binding: PageReadBinding): PageReadBinding {
  const { orgId, runId, documentId, reader, model, tables, pageNumber, imageSha256 } = binding;
  if (![orgId, runId, documentId].every((value) => typeof value === "string" && SAFE_SEGMENT.test(value)) ||
      ![reader, model].every((value) => typeof value === "string" && value.length > 0 && value.length <= 200) ||
      (tables !== "ocr" && tables !== "reader") ||
      !Number.isSafeInteger(pageNumber) || pageNumber < 1 || !SHA256.test(imageSha256)) {
    throw new Error("page read reuse needs an explicit organization, run, document, reading, page and image digest");
  }
  return binding;
}

function bindingText(binding: PageReadBinding): string {
  const { orgId, runId, documentId, reader, model, tables, pageNumber, imageSha256 } = binding;
  return JSON.stringify({ version: PAGE_READ_RULE_VERSION, orgId, runId, documentId, reader, model, tables, pageNumber, imageSha256 });
}

/** The record's storage key: under the run's artifact root, then the organization, the document and the reading. */
export function pageReadReuseKey(document: { id: string; userId: string; runId: string; artifactRoot?: string | null }, binding: PageReadBinding): string {
  const { orgId, runId, documentId, reader, model, tables, pageNumber, imageSha256 } = checkedBinding(binding);
  if (document.id !== documentId) throw new Error("page read reuse binding names another document");
  // The reading as one fixed-length segment: a provider id or model name never shapes the path.
  const reading = digest(JSON.stringify({ version: PAGE_READ_RULE_VERSION, reader, model, tables })).slice(0, 32);
  return `${documentArtifactRoot(document, runId)}/page-reads/${orgId}/${documentId}/${reading}/page-${pageNumber}-${imageSha256}.json`;
}

/** Where this document's records for one reading live (pageReadReuseKey without the page). */
export function pageReadReusePrefix(document: { id: string; userId: string; runId: string; artifactRoot?: string | null }, binding: Omit<PageReadBinding, "pageNumber" | "imageSha256">): string {
  const key = pageReadReuseKey(document, { ...binding, pageNumber: 1, imageSha256: "0".repeat(64) });
  return key.slice(0, key.lastIndexOf("/") + 1);
}

/**
 * The stored outcome for exactly this binding, or null: none stored, unreadable, or a record whose binding or digest does
 * not match (logged; the page is read again, as it would be with reuse off).
 */
export async function loadPageRead(
  storage: PageReadReuseStorage,
  document: { id: string; userId: string; runId: string; artifactRoot?: string | null },
  binding: PageReadBinding,
  logTag: string,
): Promise<StoredPageReadOutcome | null> {
  const key = pageReadReuseKey(document, binding);
  let bytes: Buffer;
  try {
    bytes = await storage.getBytes(key, { maxBytes: MAX_RECORD_BYTES });
  } catch (error) {
    if (artifactReadFailureKind(error) !== "missing") {
      console.warn(`${logTag} reuse lookup failed document=${binding.documentId} page=${binding.pageNumber}: the page is read again`, formatLogError(error));
    }
    return null;
  }
  try {
    const envelope = JSON.parse(bytes.toString("utf8")) as { binding?: unknown; payload?: unknown; digest?: unknown };
    if (envelope.binding !== bindingText(binding) || typeof envelope.payload !== "string" || envelope.digest !== digest(envelope.payload)) {
      throw new Error("binding or digest mismatch");
    }
    const payload = JSON.parse(envelope.payload) as Record<string, unknown>;
    if (payload.outcome === "kept" && typeof payload.text === "string" && payload.text.trim()) return { outcome: "kept", text: payload.text };
    if (payload.outcome === "set-aside" && (payload.reason === "table" || payload.reason === "figure-only")) {
      return { outcome: "set-aside", reason: payload.reason };
    }
    throw new Error("unknown outcome");
  } catch (error) {
    console.error(`${logTag} reuse record refused document=${binding.documentId} page=${binding.pageNumber}: ${(error as Error).message}`, formatLogError(error));
    return null;
  }
}

/** Store this page's outcome for the rest of the run. A failed write is logged: a later pass reads the page again. */
export async function savePageRead(
  storage: PageReadReuseStorage,
  document: { id: string; userId: string; runId: string; artifactRoot?: string | null },
  binding: PageReadBinding,
  outcome: StoredPageReadOutcome,
  logTag: string,
): Promise<void> {
  try {
    const key = pageReadReuseKey(document, binding);
    const payload = JSON.stringify(outcome);
    const bytes = Buffer.from(JSON.stringify({ binding: bindingText(binding), payload, digest: digest(payload) }));
    if (bytes.length > MAX_RECORD_BYTES) return;
    await storage.putBytes(key, bytes, "application/json");
  } catch (caughtError) {
    console.warn(`${logTag} reuse record not stored document=${binding.documentId} page=${binding.pageNumber}`, formatLogError(caughtError));
  }
}
