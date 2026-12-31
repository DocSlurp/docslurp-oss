import type { Sql } from "postgres";
import { deferredProfilesEnabled, documentLadderPolicy, qualityAllowsPageReading, runBriefPiiPolicyFingerprint, splitTextIntoPagesStrict, splitTextIntoRulePages, type NormalizedFormat } from "@docslurp/shared";
import type { DocumentRowScope } from "../db/document-records.js";
import { ensurePageRows } from "../deferred/page-ledger.js";
import type { Stage, WorkflowState } from "../pipeline/pipeline.js";
import { runDocumentStage, runDocuments } from "../pipeline/checkpoints.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { extractTextForEmbedding, estimateTokens } from "./embedding-runtime.js";
import { indexableDocuments } from "../pipeline/pii-gate.js";
import { createPiiTextScanner } from "../lib/pii-redaction.js";
import { resolvePolicy } from "./pii-detect.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { TEXT_RULE_FORMATS } from "../lib/text-page-count.js";

/**
 * The page texts page-index files for a document, or null when its text does not say where its pages are.
 * Form feeds that describe exactly `pageCount` pages are the pages (PDF and Office extractors write one per page). A
 * text-rule file (Markdown, plain text, HTML, CSV, JSON, LaTeX) has no structural pages: its page count is the text page
 * rule over its text, so its text is cut into those virtual pages. Without this, a multi-page text file whose form feeds
 * do not happen to match its count stored no pages, and on the Text option (no chunks) none of its text was searchable.
 */
export function pageIndexTexts(text: string, pageCount: number, format: string | null | undefined): { pages: string[]; alignment: "form-feed" | "text-rule" } | null {
  const aligned = splitTextIntoPagesStrict(text, pageCount);
  if (aligned !== null) return { pages: aligned, alignment: "form-feed" };
  if (format && TEXT_RULE_FORMATS.has(format as NormalizedFormat)) return { pages: splitTextIntoRulePages(text, pageCount), alignment: "text-rule" };
  return null;
}

export function buildPageIndexSearchMetadata(pageCount: number): {
  mode: "page-index";
  searchablePages: number;
  fullyIndexed: false;
} {
  return {
    mode: "page-index",
    searchablePages: pageCount,
    fullyIndexed: false
  };
}

export class PageIndexStage implements Stage {
  readonly name = "page-index";

  constructor(
    private readonly runner: CommandRunner,
    private readonly storage: ArtifactStore,
    private readonly sql?: () => Sql<Record<string, unknown>>
  ) {}

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    if (!state.run.pipeline.pageIndex) {
      return;
    }

    await runDocuments(indexableDocuments(state), state.docConcurrency, async (document) => {
      const artifactSlot = `${document.id}:page-index`;

      await runDocumentStage(
        state,
        document,
        this.name,
        artifactSlot,
        "page index ready",
        async () => {
          // Capture expected materialization_generation BEFORE reading source/artifacts so any
          // concurrent revocation (retention/review) is rejected under the document lock on commit.
          const expectedMaterializationGeneration =
            state.store && typeof state.store.records?.documentMaterializationGeneration === "function"
              ? await state.store.records.documentMaterializationGeneration({
                  orgId: state.run.orgId ?? null,
                  runId: state.run.id,
                  documentId: document.id,
                })
              : null;

          const markdown = state.artifactLedger.readDocument(document.id, "markdown");
          const canonical = state.artifactLedger.readDocument(document.id, "canonical-document");
          const nativeOnly = !qualityAllowsPageReading(documentLadderPolicy(state.run.pipeline, Math.max(1, document.pageCount)).quality);
          // Fastest indexes its extraction output. Missing extraction must not cause a second read of the source.
          const extracted = await extractTextForEmbedding(document, this.runner, this.storage, markdown, signal, canonical, !nativeOnly);
          // Page rows only when the text says where each page is (or, for a text-rule file, the rule's virtual pages):
          // misaligned PDF or Office text is never filed under another page's number (the document's chunks still index it).
          const format = state.artifactLedger.readDocument(document.id, "normalizedFormat");
          const alignedPages = pageIndexTexts(extracted.text, document.pageCount, format);
          const pageTexts = alignedPages?.pages ?? [];

          const pageRows: Array<{
            id: string;
            documentId: string;
            runId: string;
            userId: string;
            pageNumber: number;
            text: string;
            tokenEstimate: number;
          }> = pageTexts.map((text, i) => ({
            id: `${document.id}-page-${(i + 1).toString().padStart(4, "0")}`,
            documentId: document.id,
            runId: state.run.id,
            userId: document.userId,
            pageNumber: i + 1,
            text,
            tokenEstimate: estimateTokens(text),
          }));

          // Unbound states (unit tests) persist no page rows; every stage activity's state is bound (loadRunState).
          if (state.store) {
            const resolvedPiiPolicy = resolvePolicy(state.run.pipeline);
            const policyFingerprint = runBriefPiiPolicyFingerprint(resolvedPiiPolicy);
            let briefCandidate: DocumentRowScope["briefCandidate"];
            if (!resolvedPiiPolicy.enabled) {
              briefCandidate = {
                policyFingerprint,
                piiProof: {
                  mode: "none",
                  scanToken: null,
                  coverageType: "no_policy",
                  clearedAt: new Date().toISOString(),
                },
              };
            } else {
              const piiStage = state.documentStages.get(document.id)?.get("pii-detect");
              const piiStats = (piiStage?.stats ?? null) as {
                blocked?: unknown;
                redacted?: unknown;
                reviewRequired?: unknown;
                withholding?: unknown;
                withheldPages?: unknown;
              } | null;
              const scanToken = state.stageAttemptToken(document.id, "pii-detect");
              const validWithholding =
                piiStats !== null &&
                piiStats.blocked === false &&
                piiStats.redacted === false &&
                piiStats.reviewRequired === false &&
                (piiStats.withholding === "none" ||
                  (piiStats.withholding === "pages" &&
                    Array.isArray(piiStats.withheldPages) &&
                    piiStats.withheldPages.every((p): p is number => Number.isSafeInteger(p) && p >= 1)));
              if (piiStage?.status === "completed" && validWithholding && typeof scanToken === "string" && scanToken.length > 0) {
                const excludedPages = new Set<number>(
                  piiStats.withholding === "pages" ? (piiStats.withheldPages as number[]) : [],
                );
                // Verify the exact page text bytes being persisted against the run's live PII scanner
                // so bytes that diverged from an earlier scan can never be admitted as brief candidates.
                if (resolvedPiiPolicy.patterns.length > 0) {
                  const scanner = createPiiTextScanner(resolvedPiiPolicy.patterns, resolvedPiiPolicy.allowlistPatterns);
                  for (const row of pageRows) {
                    if (excludedPages.has(row.pageNumber) || row.text.trim().length === 0) continue;
                    if (scanner(row.text, row.pageNumber).matches.length > 0) {
                      excludedPages.add(row.pageNumber);
                    }
                  }
                }
                briefCandidate = {
                  policyFingerprint,
                  piiProof: {
                    mode: "pii-detect",
                    scanToken,
                    coverageType: "full_scan",
                    clearedAt: new Date().toISOString(),
                  },
                  excludePageNumbers: excludedPages.size > 0 ? excludedPages : undefined,
                };
              }
            }
            const scope: DocumentRowScope = {
              orgId: state.run.orgId ?? null,
              runId: state.run.id,
              documentId: document.id,
              expectedExecutionGeneration: state.executionGeneration ?? null,
              ...(expectedMaterializationGeneration !== null ? { expectedMaterializationGeneration } : {}),
              stageName: this.name,
              attemptToken: state.stageAttemptToken(document.id, this.name),
              ...(briefCandidate ? { briefCandidate } : {}),
            };
            await state.store.content.insertPages(scope, pageRows);
            await state.store.content.linkChunksToPages(scope);
          }

          if (this.sql && deferredProfilesEnabled()) {
            const ingestedPages = alignedPages === null ? document.pageCount : pageRows.length;
            await markPagesIngestedIfDeferred(this.sql(), document.id, ingestedPages, state.run.kind === "full-index" ? "full-index" : "ingest");
          }

          const key = `${runArtifactRoot(state.run, document.userId)}/page-index/${document.id}.json`;
          const search = buildPageIndexSearchMetadata(pageRows.length);
          await this.storage.putJson(key, {
            documentId: document.id,
            pages: pageRows.length,
            search
          });

          return {
            artifactUri: this.storage.uri(key),
            stats: {
              pages: pageRows.length,
              pageAlignment: alignedPages?.alignment ?? "unknown",
              search
            },
          };
        },
        signal
      );
    });
  }
}

/**
 * Ledger rows exist only for documents that defer indexing (`indexing_mode <> 'full'`): readers treat a
 * `full` document as hot without consulting the ledger, so full-index runs of deferred documents
 * (which produce new `full` versions) and ordinary uploads write nothing here.
 */
export async function markPagesIngestedIfDeferred(sql: Sql<Record<string, unknown>>, documentId: string, pageCount: number, materializedBy: "ingest" | "full-index" = "ingest"): Promise<boolean> {
  const [row] = await sql<{ deferred: boolean }[]>`select indexing_mode <> 'full' as deferred from documents where id = ${documentId}`;
  if (!row?.deferred) return false;
  await markPagesIngested(sql, documentId, pageCount, materializedBy);
  return true;
}

/**
 * Pages written by the ingest pipeline are searchable, so the deferred-indexing
 * ledger records them as `indexed` and a query never re-materializes them.
 * `materialized_by` follows the run kind: 'full-index' for full-index runs, else 'ingest'.
 * Never touches `blocked-pii` pages or pages under a live claim.
 */
export async function markPagesIngested(sql: Sql<Record<string, unknown>>, documentId: string, pageCount: number, materializedBy: "ingest" | "full-index" = "ingest"): Promise<void> {
  await ensurePageRows(sql, documentId, pageCount);
  await sql`
    update document_page_states
    set state = 'indexed', materialized_by = ${materializedBy},
        claimed_by_run = null, claim_expires_at = null, failure_reason = null, read_text = null, updated_at = now()
    where document_id = ${documentId} and page_number <= ${pageCount}
      and (state in ('unseen', 'failed', 'parsed')
           or (state in ('claimed', 'pii-checked') and (claim_expires_at is null or claim_expires_at <= now())))
  `;
}

