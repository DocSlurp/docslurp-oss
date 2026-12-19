import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  DOCUMENT_EXPORT_MAX_BYTES,
  DOCUMENT_EXPORT_MAX_DOCUMENTS,
  DOCUMENT_EXPORT_TTL_DAYS,
  documentExportFolderNames,
  isPageImageReferenceBlock,
  isPageImageWithheld,
  piiPolicyWithholds,
  slotOutsideScanEpoch,
  piiWholeDocumentServable,
  piiScanPendingPageText,
  withoutPendingScan,
  isPageWithheld,
  piiWithheldPageText,
  piiWithholding,
  withheldPageOfSlot,
  safeExportName,
  type DocumentExportContent,
} from "@docslurp/shared";
import type { Sql } from "postgres";

import { keyFromStorageUri, type ArtifactStore } from "../tools/storage.js";
import { discard, ZIP_MAX_ENTRIES, zipStream, type ZipStreamBody, type ZipStreamEntry } from "./zip-stream.js";
import {
  EXPORT_IMAGE_METADATA_MAX_BYTES, exportImageIndex, planExportImages, rewriteImageMarkdown, rewriteImageMarkdownStream,
  type ExportImagePlan,
} from "./export-images.js";

/**
 * Builds one queued document export: streams each document's files from
 * storage through a zip encoder into a multipart upload, so the worker holds
 * one chunk and one upload part at a time however large the export is.
 *
 * Layout: one folder per document (a document export is just that folder) with
 * `<name>.md`, `pages/page-0001.md`, `structured.json` and `metadata.json`;
 * "all" adds `original/`, `images/` and `outputs/`. `README.md` comes last and
 * lists anything left out.
 *
 * Embedded images go to `images/page-0001/image-001.webp` with `images/index.json`
 * (export-images.ts). They are written before the Markdown, and image references in
 * the Markdown become relative links only to files the zip actually holds.
 */

/** Pipeline outputs worth handing to a person, by artifact slot name. Indexes and vectors stay out. */
const READABLE_OUTPUTS = new Set([
  "html",
  "canonical-document",
  "heatmap",
  "document-summary",
  "document-map",
  "classification",
  "format-detect",
  "markdown-manifest",
  "html-manifest",
  "images",
  "media-summary",
]);

const PAGE_IMAGE_SLOT = /^page-(\d+)$/;

/** Activity attempts (temporal/workflows.ts); only the last records a failure. */
export const DOCUMENT_EXPORT_MAX_ATTEMPTS = 4;

interface ExportRow {
  id: string;
  org_id: string;
  project_id: string;
  document_id: string | null;
  /** Extract downloads: only this run's documents. */
  run_id?: string | null;
  content: DocumentExportContent;
  filename: string;
  object_key: string;
  expires_at: Date;
}

export interface ExportDocumentRow {
  id: string;
  project_id: string;
  run_id: string | null;
  filename: string;
  mime_type: string;
  source_key: string;
  status: string;
  extraction_mode: string;
  page_count: number;
  version_number: number | null;
  metadata: unknown;
  /** documents.indexing_mode, the run's PII policy and whether pii-detect completed for it (the serving rule's inputs). */
  indexing_mode?: string | null;
  pii_policy?: unknown;
  pii_detect_completed?: boolean;
  created_at: string;
  updated_at: string;
  tags: string[];
  /** This document's run artifacts by slot, loaded once per export (loadExportArtifacts). */
  artifacts: Record<string, string> | null;
  /**
   * The files a reference of this document vets under its current PII epoch (migration 20261217T2107), or null when the
   * document has no references (a run from before them, not backfilled): then the rule from before applies.
   */
  vetted_uris?: Set<string> | null;
}

/** Structured outputs up to this size are pretty-printed; larger ones stream as stored. */
const PRETTY_JSON_MAX_BYTES = 8 * 1024 * 1024;

export interface ExportSource {
  /** Pages in order for one document. */
  pages(documentId: string): Promise<Array<{ page_number: number; text: string }>>;
  /** An object by key, streamed. */
  open(key: string): Promise<{ stream: AsyncIterable<Uint8Array>; size: number | null }>;
  bucket: string;
}

function pageLabel(pageNumber: number): string {
  return `page-${String(pageNumber).padStart(4, "0")}`;
}

function extensionOf(key: string, fallback: string): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(key.split("?")[0] ?? "");
  return match ? `.${match[1]!.toLowerCase()}` : fallback;
}

/** Where a document's run artifact lands in its folder, or null to leave it out. */
export function artifactExportPath(slotName: string, uri: string): { path: string; compress: boolean } | null {
  const page = PAGE_IMAGE_SLOT.exec(slotName);
  if (page) return { path: `images/${pageLabel(Number(page[1]))}${extensionOf(uri, ".png")}`, compress: false };
  if (!READABLE_OUTPUTS.has(slotName)) return null;
  return { path: `outputs/${slotName}${extensionOf(uri, ".json")}`, compress: true };
}

/** Media and already-compressed formats are stored, everything else deflated. */
function compressible(mimeType: string): boolean {
  return !/^(image|audio|video)\//.test(mimeType) && !/zip|compressed|pdf|epub|officedocument|msword|ms-excel/.test(mimeType);
}

async function readText(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/** Canonical documents read for page-image references are capped: a larger one ships no page images. */
export const CANONICAL_REFERENCE_MAX_BYTES = 32 * 1024 * 1024;

/** Reads a stream as text, or null (and stops reading) once it exceeds `maxBytes`. */
async function readTextCapped(stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) {
      (stream as { destroy?: () => void }).destroy?.();
      return null;
    }
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Pages whose Fast page-image reference is in a document's canonical document (blocks stamped with the page-image
 * adapter, never matched by text). None when the document has no canonical artifact, it cannot be read, or it is
 * larger than CANONICAL_REFERENCE_MAX_BYTES (checked on the stored size and again while reading).
 */
async function referencedPageImages(source: ExportSource, canonicalKey: string | null): Promise<Set<number>> {
  const pages = new Set<number>();
  if (!canonicalKey) return pages;
  try {
    const opened = await source.open(canonicalKey);
    if (opened.size !== null && opened.size > CANONICAL_REFERENCE_MAX_BYTES) {
      (opened.stream as { destroy?: () => void }).destroy?.();
      console.warn(`[document-export] canonical document too large for page-image references key=${canonicalKey} bytes=${opened.size}`);
      return pages;
    }
    const text = await readTextCapped(opened.stream, CANONICAL_REFERENCE_MAX_BYTES);
    if (text === null) {
      console.warn(`[document-export] canonical document too large for page-image references key=${canonicalKey}`);
      return pages;
    }
    const parsed = JSON.parse(text) as { blocks?: unknown };
    for (const block of Array.isArray(parsed.blocks) ? parsed.blocks : []) {
      if (!block || typeof block !== "object" || !isPageImageReferenceBlock(block as { metadata?: Record<string, unknown> })) continue;
      const page = (block as { pageNumber?: unknown }).pageNumber;
      pages.add(typeof page === "number" && Number.isInteger(page) && page > 0 ? page : 1);
    }
  } catch (error) {
    console.warn(`[document-export] page-image references unreadable key=${canonicalKey}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return pages;
}

export async function* documentExportEntries(
  args: {
    root: string;
    scope: "document" | "project";
    content: DocumentExportContent;
    documents: ExportDocumentRow[];
    truncated: boolean;
    /** Leave out pages/*.md so the archive stays under the zip file-count limit. */
    omitPageFiles?: boolean;
  },
  source: ExportSource,
  skipped: Array<{ path: string; reason: string }>,
  /** Paths the zip accepted so far (zipStream onAdd). Without it, every yielded entry counts as added. */
  added?: ReadonlySet<string>,
): AsyncGenerator<ZipStreamEntry> {
  const skippedPaths = () => new Set(skipped.map((entry) => entry.path));
  const isAdded = (path: string) => added ? added.has(path) : !skippedPaths().has(path);
  const folders = args.scope === "document"
    ? [args.root]
    : documentExportFolderNames(args.documents.map((row) => row.filename)).map((name) => `${args.root}/${name}`);
  const keyOf = (uri: unknown) => typeof uri === "string" ? keyFromStorageUri(uri, source.bucket) : null;
  const streamed = (key: string) => async (): Promise<ZipStreamBody> => await source.open(key);

  for (const [index, row] of args.documents.entries()) {
    const folder = folders[index]!;
    const stem = folder.slice(folder.lastIndexOf("/") + 1);
    const modifiedAt = new Date(row.updated_at);
    const prefix = `${row.id}:`;
    // Page-scoped PII: per-page artifacts of withheld pages (renders written after the scan included) are withheld too.
    const piiState = piiWithholding({ status: row.status, metadata: row.metadata, indexingMode: row.indexing_mode });
    const withheld = withheldUris(row.metadata);
    // The source and every artifact without a page: one shared rule (scan done, not withheld whole, every page scanned).
    const wholeServable = piiWholeDocumentServable({
      status: row.status, pii: (row.metadata as { pii?: unknown } | null)?.pii, indexingMode: row.indexing_mode,
      piiPolicy: row.pii_policy, piiDetectCompleted: row.pii_detect_completed === true,
    });
    for (const [slot, uri] of Object.entries(row.artifacts ?? {})) {
      if (!slot.startsWith(prefix)) continue;
      const page = withheldPageOfSlot(slot.slice(prefix.length));
      // A scan in progress withholds every artifact without a page, and the unscanned pages' own.
      if (piiState.scope === "document" || (page !== null && isPageImageWithheld(piiState, page)) || (page === null && !wholeServable)) withheld.add(uri);
      // As the file proxy: under a withholding policy, a file without a page is exported only when the completed scan
      // vetted it (a file written before the scan, or by a stale attempt, that the slot still names is not).
      else if (page === null && row.vetted_uris && row.pii_detect_completed === true && piiPolicyWithholds(row.pii_policy)
        && !slotOutsideScanEpoch(slot.slice(prefix.length)) && !row.vetted_uris.has(uri)) withheld.add(uri);
    }
    const completed = row.status === "completed";
    const artifacts = completed
      ? Object.entries(row.artifacts ?? {})
          .filter(([slot, uri]) => slot.startsWith(prefix) && !withheld.has(uri) && keyOf(uri))
          .map(([slot, uri]) => ({ name: slot.slice(prefix.length), uri, key: keyOf(uri)! }))
          .sort((left, right) => left.name.localeCompare(right.name, "en", { numeric: true }))
      : [];
    const artifactKey = (name: string) => artifacts.find((entry) => entry.name === name)?.key ?? null;
    if (completed && args.content === "all") {
      for (const [slot, uri] of Object.entries(row.artifacts ?? {})) {
        const target = slot.startsWith(prefix) && withheld.has(uri) ? artifactExportPath(slot.slice(prefix.length), uri) : null;
        if (target) skipped.push({ path: `${folder}/${target.path}`, reason: "withheld by the project's privacy (PII) policy" });
      }
    }
    // A withheld page's stored text is already the placeholder; it is replaced here as well, never read through.
    // A document withheld whole (including an outcome that cannot be read) exports no page text (fail closed).
    const pages = (completed && piiState.scope !== "document" ? await source.pages(row.id) : []).map((page) =>
      !isPageWithheld(piiState, page.page_number)
        ? page
        // Withheld only because a deferred scan has not read it: pending, not withheld for PII.
        : !isPageWithheld(withoutPendingScan(piiState), page.page_number)
          ? { ...page, text: piiScanPendingPageText(page.page_number) }
          : { ...page, text: piiWithheldPageText(page.page_number, piiState.scope === "pages" ? piiState.pageTypes?.get(page.page_number) : undefined) });
    const imagePlan = completed ? await documentImagePlan(source, artifacts, withheld, artifactKey("artifact-graph"), args.content === "all") : null;
    if (imagePlan?.problem) skipped.push({ path: `${folder}/images/`, reason: `embedded images left out: ${imagePlan.problem}` });
    const links = new Map<string, string>();
    if (imagePlan?.plan) {
      // Images first: by the time the Markdown is written, `isAdded` says which files the zip holds.
      for (const image of imagePlan.plan.images) {
        if (!image.owner) continue;
        if (image.key === null) {
          skipped.push({ path: `${folder}/${image.path}`, reason: image.unavailable ?? "not available" });
          continue;
        }
        yield { path: `${folder}/${image.path}`, compress: false, modifiedAt, body: streamed(image.key) };
      }
      for (const image of imagePlan.plan.images) {
        if (image.key !== null && isAdded(`${folder}/${image.path}`)) links.set(`p${image.pageNumber}o${image.occurrence}|${image.artifactId}`, image.path);
      }
    }
    if (!completed) {
      skipped.push({ path: `${folder}/`, reason: row.status === "failed" ? "processing failed, so only metadata.json is included" : "still processing, so only metadata.json is included; export again when it finishes" });
    }

    const markdownKey = artifactKey("markdown");
    yield {
      path: `${folder}/${stem}.md`,
      compress: true,
      modifiedAt,
      // Streamed as stored; the indexed page text stands in when there is no Markdown artifact.
      body: async () => {
        const markdown = markdownKey ? await source.open(markdownKey).catch(() => null) : null;
        // Image references become links to files in this zip, or their alt text when the file is not here.
        if (markdown && markdown.size !== 0) return { stream: rewriteImageMarkdownStream(markdown.stream, links, ""), size: null };
        if (markdown) await discard(markdown.stream);
        const joined = pages.map((page) => page.text).filter((text) => text.trim()).join("\n\n");
        return rewriteImageMarkdown(joined, links, "") || null;
      },
    };

    if (pages.length > 1 && !args.omitPageFiles) {
      for (const page of pages) {
        yield { path: `${folder}/pages/${pageLabel(page.page_number)}.md`, compress: true, modifiedAt, body: async () => rewriteImageMarkdown(page.text, links, "../") };
      }
    }

    const structuredKey = artifactKey("structured");
    if (structuredKey) {
      yield {
        path: `${folder}/structured.json`,
        compress: true,
        modifiedAt,
        body: async () => {
          const opened = await source.open(structuredKey);
          if (opened.size === null || opened.size > PRETTY_JSON_MAX_BYTES) return opened;
          const text = await readText(opened.stream);
          try {
            return `${JSON.stringify(JSON.parse(text), null, 2)}\n`;
          } catch {
            return text;
          }
        },
      };
    }

    if (args.content !== "all" && completed) {
      // Fast references these page images from the Markdown; ship them so the links resolve. The pages come from
      // the reference blocks in this run's canonical document, the same structure the Markdown was written from.
      // Read only when there is a page image to ship: most documents (no kept page images) never open it.
      const pageImages = artifacts.filter((entry) => PAGE_IMAGE_SLOT.test(entry.name));
      const kept = pageImages.length > 0 ? await referencedPageImages(source, artifactKey("canonical-document")) : new Set<number>();
      for (const entry of pageImages) {
        const page = PAGE_IMAGE_SLOT.exec(entry.name);
        if (!page || !kept.has(Number(page[1]))) continue;
        const target = artifactExportPath(entry.name, entry.key)!;
        yield { path: `${folder}/${target.path}`, compress: target.compress, modifiedAt, body: streamed(entry.key) };
      }
    }

    if (args.content === "all") {
      const originalPath = `${folder}/original/${safeExportName(row.filename, "original", { keepExtension: true })}`;
      if (!wholeServable || withheld.has(`s3://${source.bucket}/${row.source_key}`)) {
        skipped.push({ path: originalPath, reason: "withheld by the project's privacy (PII) policy" });
      } else {
        yield {
          path: originalPath,
          compress: compressible(row.mime_type),
          modifiedAt,
          body: streamed(row.source_key),
        };
      }
      for (const entry of artifacts) {
        const target = artifactExportPath(entry.name, entry.key);
        if (target) yield { path: `${folder}/${target.path}`, compress: target.compress, modifiedAt, body: streamed(entry.key) };
      }
    }

    if (imagePlan?.plan) {
      const plan: ExportImagePlan = imagePlan.plan;
      yield { path: `${folder}/images/index.json`, compress: true, modifiedAt,
        body: async () => exportImageIndex({ documentId: row.id, plan, added: isAdded, folder }) };
    }

    yield {
      path: `${folder}/metadata.json`,
      compress: true,
      modifiedAt,
      body: async () => `${JSON.stringify({
        id: row.id,
        filename: row.filename,
        mimeType: row.mime_type,
        status: row.status,
        pageCount: Math.max(row.page_count, pages.length),
        version: row.version_number ?? 1,
        extractionMode: row.extraction_mode,
        tags: row.tags,
        projectId: row.project_id,
        runId: row.run_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }, null, 2)}\n`,
    };
  }

  yield {
    path: `${args.root}/README.md`,
    compress: true,
    required: true,
    body: async () => exportReadme(args, folders.map((folder) => folder.slice(args.root.length + 1) || "."), skipped),
  };
}

/** The document's embedded images, read only through its own (not withheld) artifact slots. */
async function documentImagePlan(
  source: ExportSource,
  artifacts: Array<{ name: string; uri: string; key: string }>,
  withheld: ReadonlySet<string>,
  manifestKey: string | null,
  includeAll: boolean,
): Promise<{ plan: ExportImagePlan | null; problem?: string } | null> {
  if (!manifestKey) return null;
  const readJson = async (key: string): Promise<unknown> => {
    const opened = await source.open(key);
    if (opened.size !== null && opened.size > EXPORT_IMAGE_METADATA_MAX_BYTES) {
      (opened.stream as { destroy?: () => void }).destroy?.();
      throw new Error("too large");
    }
    const text = await readTextCapped(opened.stream, EXPORT_IMAGE_METADATA_MAX_BYTES);
    if (text === null) throw new Error("too large");
    return JSON.parse(text);
  };
  let manifest: unknown;
  try {
    manifest = await readJson(manifestKey);
  } catch (error) {
    console.warn(`[document-export] artifact graph unreadable key=${manifestKey}: ${error instanceof Error ? error.message : String(error)}`);
    return { plan: null, problem: "artifact graph unreadable" };
  }
  const allowed = new Map(artifacts.map((entry) => [entry.uri, entry.key]));
  return await planExportImages({ manifest: manifest as never, allowed, withheld, readJson, includeAll });
}

function withheldUris(metadata: unknown): Set<string> {
  const pii = metadata && typeof metadata === "object" ? (metadata as { pii?: unknown }).pii : null;
  const list = pii && typeof pii === "object" ? (pii as { withheldArtifactUris?: unknown }).withheldArtifactUris : null;
  return new Set(Array.isArray(list) ? list.filter((uri): uri is string => typeof uri === "string") : []);
}

function exportReadme(
  args: { root: string; content: DocumentExportContent; documents: ExportDocumentRow[]; truncated: boolean; omitPageFiles?: boolean },
  folders: string[],
  skipped: Array<{ path: string; reason: string }>,
): string {
  const count = args.documents.length;
  const lines = [
    `# ${args.root}`,
    "",
    `Exported from DocSlurp on ${new Date().toISOString().slice(0, 10)}: ${count} ${count === 1 ? "document" : "documents"}, ${args.content === "all" ? "Markdown and all assets" : "Markdown and data"}.`,
    "",
    "Each document folder holds:",
    "",
    "- `<name>.md`: the extracted Markdown for the whole document",
    args.omitPageFiles
      ? "- page-by-page Markdown is left out: this export has more pages than one zip can hold as separate files. Export fewer documents to get it."
      : "- `pages/page-0001.md`: the same text page by page (documents with more than one page)",
    "- `structured.json`: fields extracted against the project schema, when it has one",
    "- `metadata.json`: filename, type, status, page count, version and tags",
  ];
  if (args.content !== "all") {
    lines.push("- `images/`: page images for pages kept as images in Fast mode, and the embedded images the Markdown references");
  }
  if (args.content === "all") {
    lines.push(
      "- `original/`: the uploaded file",
      "- `images/`: rendered page images, for pages that were rendered",
      "- `outputs/`: other readable pipeline outputs, such as HTML and the canonical document",
    );
  }
  lines.push(
    "",
    "## Images",
    "",
    "- `images/page-0001.webp` or `images/page-0001.png`: a rendered page image",
    "- `images/page-0001/image-001.webp`: an image embedded in page 1, numbered by its occurrence on the page; masks sit beside the image they mask (`image-001.smask.webp`). An image repeated on several pages is stored once, at its first occurrence.",
    "- `images/index.json`: every embedded image occurrence with its page, occurrence, size, class and export path (`null` when the file is not included, with the reason)",
    "- In `<name>.md`, image links are relative to the document folder (`images/page-0001/image-001.webp`); in `pages/page-0001.md` they start with `../`. An image that is not in this export keeps only its alt text, and is listed below.",
  );
  if (count > 1) {
    lines.push("", "## Documents", "", "| Folder | File | Pages | Status |", "| --- | --- | ---: | --- |");
    args.documents.forEach((row, index) => {
      lines.push(`| ${cell(folders[index]!)} | ${cell(row.filename)} | ${row.page_count} | ${row.status} |`);
    });
  }
  if (args.truncated) {
    lines.push("", `Only the first ${DOCUMENT_EXPORT_MAX_DOCUMENTS.toLocaleString("en-US")} documents are included. Export the rest one document at a time.`);
  }
  if (skipped.length > 0) {
    lines.push("", "## Not included", "");
    for (const entry of skipped) lines.push(`- \`${entry.path.slice(args.root.length + 1)}\`: ${entry.reason}`);
  }
  return `${lines.join("\n")}\n`;
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|");
}

const documentColumns = (sql: Sql) => sql`
  d.id, d.project_id, d.run_id, d.filename, d.mime_type, d.source_key, d.status, d.extraction_mode,
  d.page_count, d.version_number, d.metadata, d.created_at::text, d.updated_at::text, d.indexing_mode,
  -- Only a missing run row (deleted: run_id set null) falls back to the project's current policy; a run without a
  -- policy key has none.
  case when exists (select 1 from project_runs r where r.id = d.run_id)
    then (select r.pipeline->'piiPolicy' from project_runs r where r.id = d.run_id)
    else (select p.pipeline->'piiPolicy' from projects p where p.id = d.project_id) end as pii_policy,
  exists (select 1 from document_run_stage_states s where s.run_id = d.run_id and s.document_id = d.id
    and s.stage_name = 'pii-detect' and s.status = 'completed') as pii_detect_completed,
  coalesce((select array_agg(dt.tag order by dt.tag) from document_tags dt where dt.document_id = d.id), '{}') as tags,
  null::jsonb as artifacts
`;

/**
 * Attaches each document's own run artifacts. A run's artifact map holds every
 * document of the run, so it is read once per run and only these documents'
 * slots come back, instead of the whole map once per document.
 */
export async function loadExportArtifacts(sql: Sql, documents: ExportDocumentRow[]): Promise<void> {
  const runIds = [...new Set(documents.map((row) => row.run_id).filter((id): id is string => Boolean(id)))];
  if (runIds.length === 0) return;
  const slots = await sql<Array<{ run_id: string; document_id: string; slot: string; uri: string }>>`
    select r.id as run_id, split_part(artifact.key, ':', 1) as document_id, artifact.key as slot, artifact.value as uri
    from project_runs r
    cross join lateral jsonb_each_text(coalesce(r.artifacts, '{}'::jsonb)) as artifact
    where r.id = any(${sql.array(runIds)})
      and split_part(artifact.key, ':', 1) = any(${sql.array(documents.map((row) => row.id))})
  `;
  // Only the document's own (current) run: another run in the export never contributes its artifacts.
  const runOf = new Map(documents.map((row) => [row.id, row.run_id]));
  const byDocument = new Map<string, Record<string, string>>();
  for (const { run_id, document_id, slot, uri } of slots) {
    if (runOf.get(document_id) !== run_id) continue;
    const map = byDocument.get(document_id) ?? {};
    map[slot] = uri;
    byDocument.set(document_id, map);
  }
  for (const row of documents) row.artifacts = byDocument.get(row.id) ?? null;
  // Only once the deploy decides files from references (the file proxy's switch, DOCSLURP_FILE_PROXY_ARTIFACT_REFS, and
  // every run backfilled): until then exports behave as before references, and make no query for them.
  if (!(await artifactRefsVettingEnabled(sql))) return;
  // Each document whose run's references are recorded (backfilled, or written by this release): the files vetted under
  // its current epoch, read once per document.
  const refs = await sql<Array<{ document_id: string; uri: string | null; vetted: boolean | null }>>`
    with docs as materialized (
      -- materialized: the epoch function runs once per document, not once per reference row.
      select x.id, docslurp_pii_epoch(x.id) as epoch
      from documents x
      join project_runs r on r.id = x.run_id and r.artifact_refs_backfilled_at is not null
      where x.id = any(${sql.array(documents.map((row) => row.id), 1009)}::text[])
    )
    select docs.id as document_id, v.uri, bool_or(coalesce(v.pii_token, '') = docs.epoch) as vetted
    from docs left join document_artifact_refs v on v.document_id = docs.id
    group by docs.id, v.uri
  `;
  const vetted = new Map<string, Set<string>>();
  for (const ref of refs) {
    const set = vetted.get(ref.document_id) ?? new Set<string>();
    if (ref.uri && ref.vetted) set.add(ref.uri);
    vetted.set(ref.document_id, set);
  }
  for (const row of documents) row.vetted_uris = vetted.get(row.id) ?? null;
}

let vettingReady: boolean | undefined;
let vettingCheckedAt = 0;
let vettingCheck: Promise<boolean> | undefined;

/** Test hook: forget the once-per-process readiness check. */
export function resetArtifactRefsVettingCheck(ready?: boolean): void {
  vettingReady = ready;
  vettingCheckedAt = 0;
  vettingCheck = undefined;
}

/**
 * Whether exports hold files to the PII scan's vetting: the deploy's switch (DOCSLURP_FILE_PROXY_ARTIFACT_REFS, as the
 * file proxy) is on and every run's references are recorded. Checked once per process; a pending or failed check is
 * retried a minute after it settles. Exports that arrive while the check runs wait for it (one shared query): none
 * skips the vetting because another export's check is still in flight.
 */
async function artifactRefsVettingEnabled(sql: Sql): Promise<boolean> {
  if (!["1", "true", "on"].includes((process.env.DOCSLURP_FILE_PROXY_ARTIFACT_REFS ?? "").trim().toLowerCase())) return false;
  if (vettingReady) return true;
  if (vettingCheck) return await vettingCheck;
  if (Date.now() - vettingCheckedAt < 60_000) return false;
  const check = (async () => {
    try {
      const [row] = await sql<Array<{ pending: boolean }>>`
        select to_regclass('public.document_artifact_refs') is null
          or exists (select 1 from project_runs where artifact_refs_backfilled_at is null) as pending`;
      vettingReady = row?.pending === false;
    } catch (error) {
      console.error(`[export] artifact references check failed (${error instanceof Error ? error.message : String(error)}); exporting as before references`);
      vettingReady = false;
    } finally {
      vettingCheckedAt = Date.now();
      vettingCheck = undefined;
    }
    return vettingReady;
  })();
  vettingCheck = check;
  return await check;
}

/**
 * The export's documents: the one document, or the project's live versions.
 * `superseded_at` is set only once a newer version completes, so a pending or
 * failed re-upload never hides the version that is still searchable.
 */
export async function loadExportDocuments(sql: Sql, row: Pick<ExportRow, "project_id" | "document_id" | "run_id">): Promise<{ documents: ExportDocumentRow[]; truncated: boolean }> {
  if (row.run_id) {
    // An extract's download: its run's completed documents, still in the export's project.
    const documents = await sql<ExportDocumentRow[]>`
      select ${documentColumns(sql)}
      from documents d
      where d.run_id = ${row.run_id} and d.project_id = ${row.project_id}
        and d.status = 'completed' and d.purged_at is null
      order by lower(d.filename), d.created_at, d.id
      limit ${DOCUMENT_EXPORT_MAX_DOCUMENTS + 1}
    `;
    return { documents: documents.slice(0, DOCUMENT_EXPORT_MAX_DOCUMENTS), truncated: documents.length > DOCUMENT_EXPORT_MAX_DOCUMENTS };
  }
  if (row.document_id) {
    const documents = await sql<ExportDocumentRow[]>`
      select ${documentColumns(sql)}
      from documents d
      where d.id = ${row.document_id} and d.project_id = ${row.project_id} and d.purged_at is null
    `;
    return { documents, truncated: false };
  }
  const documents = await sql<ExportDocumentRow[]>`
    select ${documentColumns(sql)}
    from documents d
    where d.project_id = ${row.project_id}
      and d.superseded_at is null and d.archived_at is null and d.purged_at is null
    order by lower(d.filename), d.created_at, d.id
    limit ${DOCUMENT_EXPORT_MAX_DOCUMENTS + 1}
  `;
  return { documents: documents.slice(0, DOCUMENT_EXPORT_MAX_DOCUMENTS), truncated: documents.length > DOCUMENT_EXPORT_MAX_DOCUMENTS };
}

/** Log progress at most once per this many bytes written. */
const PROGRESS_LOG_BYTES = 256 * 1024 * 1024;

/** Wakes the (auto-suspending) app so its sweep sends the export email promptly. */
async function wakeApp(): Promise<void> {
  const url = process.env.WORKER_APP_KEEPALIVE_URL?.trim();
  if (!url) return;
  await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { "user-agent": "docslurp-worker-keepalive" } }).catch(() => undefined);
}

/**
 * Runs one export attempt to completion. Each attempt writes its own key
 * (`<prefix>a<attempt>.zip`), so a stale attempt can never overwrite or delete
 * the zip another attempt finished. Only a running export becomes ready or
 * failed, and `final` marks the last attempt: only then is a failure recorded,
 * so a retried storage hiccup does not show the user an error.
 */
export async function buildDocumentExport(
  deps: { sql: Sql; storage: ArtifactStore },
  exportId: string,
  options: { signal?: AbortSignal; heartbeat?: () => void; final?: boolean; attempt?: number; maxBytes?: number } = {},
): Promise<{ status: "ready" | "skipped"; sizeBytes?: number }> {
  const { sql, storage } = deps;
  const [row] = await sql<Array<ExportRow & { attempts: number; notify_email: boolean }>>`
    update document_exports set status = 'running', started_at = coalesce(started_at, now()), attempts = attempts + 1
    where id = ${exportId} and status in ('queued', 'running') and expires_at > now()
    returning id, org_id, project_id, document_id, run_id, content, filename, object_key, expires_at, attempts, notify_email
  `;
  if (!row) return { status: "skipped" };
  const prefix = row.object_key.endsWith("/") ? row.object_key : `${row.object_key.slice(0, row.object_key.lastIndexOf("/") + 1)}`;
  const key = `${prefix}a${options.attempt ?? row.attempts}.zip`;
  const started = Date.now();
  console.log(`[document-export] start export=${row.id} attempt=${options.attempt ?? row.attempts} content=${row.content} scope=${row.document_id ? "document" : "project"} project=${row.project_id}`);

  try {
    const { documents, truncated } = await loadExportDocuments(sql, row);
    if (documents.length === 0) throw new Error("Nothing to export: the document or project has no documents left.");
    await loadExportArtifacts(sql, documents);
    // Zip without ZIP64 holds 65,535 files: drop page-by-page files rather than the documents.
    const [pageCount] = await sql<Array<{ pages: number }>>`
      select count(*)::int as pages from document_pages where document_id = any(${sql.array(documents.map((document) => document.id))})
    `;
    // Markdown-only exports add the page images Fast kept (at most one per page), counted as page images here.
    // Embedded images (one slot each, at most) and one images/index.json per document that has any.
    const imageEntries = documents.reduce((sum, document) => {
      const slots = Object.keys(document.artifacts ?? {});
      const embedded = slots.filter((slot) => /:embedded-image-artifact:\d+$/.test(slot)).length;
      return sum + slots.filter((slot) => /:page-\d+$/.test(slot)).length + embedded + (embedded > 0 ? 1 : 0);
    }, 0);
    const omitPageFiles = documents.length * 12 + imageEntries + (pageCount?.pages ?? 0) > ZIP_MAX_ENTRIES;
    const root = row.filename.replace(/\.zip$/i, "");
    const skipped: Array<{ path: string; reason: string }> = [];
    let files = 0;
    let sizeBytes = 0;
    let nextProgressLog = PROGRESS_LOG_BYTES;
    const source: ExportSource = {
      bucket: storage.bucket,
      open: (objectKey) => storage.openStream(objectKey, options.signal),
      pages: async (documentId) => await sql<Array<{ page_number: number; text: string }>>`
        select page_number, text from document_pages where document_id = ${documentId} order by page_number
      `,
    };
    const added = new Set<string>();
    const entries = documentExportEntries({ root, scope: row.document_id ? "document" : "project", content: row.content, documents, truncated, omitPageFiles }, source, skipped, added);
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of zipStream(entries, {
        maxBytes: options.maxBytes ?? DOCUMENT_EXPORT_MAX_BYTES,
        onSkip: (path, reason) => skipped.push({ path, reason }),
        onAdd: (path) => { files += 1; added.add(path); },
        onProgress: options.heartbeat,
      })) {
        sizeBytes += chunk.byteLength;
        if (sizeBytes >= nextProgressLog) {
          nextProgressLog += PROGRESS_LOG_BYTES;
          console.log(`[document-export] progress export=${row.id} files=${files} bytes=${sizeBytes} elapsed_ms=${Date.now() - started}`);
        }
        yield chunk;
      }
    };
    // No HTTP Expires header: storage would echo it on downloads and let caches keep the zip.
    const upload = storage.createMultipartUploadStream(key, "application/zip", {
      object: {
        metadata: {
          "docslurp-export-id": row.id,
          "docslurp-expires-at": new Date(Date.now() + DOCUMENT_EXPORT_TTL_DAYS * 86_400_000).toISOString(),
          "docslurp-ttl-days": String(DOCUMENT_EXPORT_TTL_DAYS),
        },
      },
    });
    await Promise.all([pipeline(Readable.from(chunks()), upload.writable, { signal: options.signal }), upload.done]);

    // Only a running export becomes ready: one the sweep already failed or
    // removed, or another attempt already finished, stays as it is.
    const finished = await sql`
      update document_exports
      set status = 'ready', completed_at = now(), object_key = ${key},
        -- An extract's download never outlives the extract (max_expires_at).
        expires_at = least(now() + make_interval(days => ${DOCUMENT_EXPORT_TTL_DAYS}), coalesce(max_expires_at, 'infinity'::timestamptz)),
        document_ids = ${sql.array(documents.map((document) => document.id))},
        size_bytes = ${sizeBytes}, file_count = ${files}, skipped_count = ${skipped.length},
        document_count = ${documents.length}, error = null
      where id = ${row.id} and status = 'running'
      returning id
    `;
    if (finished.length === 0) {
      console.warn(`[document-export] finished after it was failed, removed or completed by another attempt export=${row.id}; deleting this attempt's zip`);
      await storage.deleteKeys([key]).catch(() => undefined);
      return { status: "skipped" };
    }
    // Drop other attempts' leftovers: finished zips, and parts of uploads that were cut off.
    const leftovers = await storage.listKeys({ prefix }).catch(() => ({ keys: [] as string[] }));
    await storage.deleteKeys(leftovers.keys.filter((other) => other !== key)).catch(() => undefined);
    await storage.abortMultipartUploads(prefix).catch(() => undefined);

    console.log(`[document-export] ready export=${row.id} documents=${documents.length} files=${files} skipped=${skipped.length} bytes=${sizeBytes} elapsed_ms=${Date.now() - started}`);
    if (row.notify_email) await wakeApp();
    return { status: "ready", sizeBytes };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[document-export] failed export=${row.id} attempt=${options.attempt ?? row.attempts} final=${options.final ?? true} elapsed_ms=${Date.now() - started}: ${message}`);
    await storage.deleteKeys([key]).catch(() => undefined);
    if (options.final ?? true) {
      await sql`
        update document_exports set status = 'failed', completed_at = now(), error = ${publicExportError(message)}
        where id = ${row.id} and status = 'running'
      `;
      if (row.notify_email) await wakeApp();
    }
    throw error;
  }
}

function publicExportError(message: string): string {
  return message.startsWith("Nothing to export") ? message : "The export could not be built. Try again; if it keeps failing, contact support.";
}
