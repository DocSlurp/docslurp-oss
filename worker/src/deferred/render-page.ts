import { ApplicationFailure } from "@temporalio/common";
import { runWithPerfContext } from "../lib/perf-context.js";
import { recordUnrecordedUsageTelemetry } from "@docslurp/shared/observability";
import type { UsageEvent } from "../models.js";
import { settleSandboxSession } from "../sandbox/session-context.js";
import { createHash } from "node:crypto";
import type { RenderDocumentPageInput } from "@docslurp/shared";
import { isPageImageWithheld, piiScanIncomplete, pageImagesOnSql, pageRenderSlot, pageRenderDpi, pageRenderWorkflowId, piiWithholding, isBillingEnforced } from "@docslurp/shared";
import type { Store } from "../db/store.js";
import { persistScopedUsageEvents } from "../db/usage-event-store.js";
import { orgSpendBlock } from "../db/spend-check.js";
import { PdfRasterCache, PdfSourceCache, publishedPageWebpEffort } from "../pipeline/pdf-asset-cache.js";
import { PipelineUsageEventLedger } from "../pipeline/usage-ledger.js";
import { attributeAfterWork, buildAllocatedResourceObservation, buildLocalComputeUsageEvent, resolveWorkerDeploymentProfile } from "../pipeline/local-compute-cost.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { assertParseSourceDecided } from "../lib/parse-source.js";

/**
 * A page is never rasterized from the source when the PII policy withholds it. Page-scoped withholding refuses only
 * the withheld pages; any other withholding with withheld artifacts (redaction, unpaged sections, a malformed outcome)
 * refuses every page, since its page attribution is unknown.
 */
export function pageRenderWithheld(row: { status: string | null; metadata: unknown; withheld: boolean; indexing_mode?: string | null }, pageNumber: number): boolean {
  const withholding = piiWithholding({ status: row.status, metadata: row.metadata, indexingMode: row.indexing_mode });
  // Page scope, or a redaction that recorded its pages: a page renders only when its pixels are known clean (a redacted
  // page's image still shows the value it redacted).
  // A scan in progress (deferred modes) never renders a page it has not scanned.
  if (piiScanIncomplete(withholding) && isPageImageWithheld(withholding, pageNumber)) return true;
  if (withholding.scope === "pages" || (withholding.scope === "none" && withholding.redactedPages)) return isPageImageWithheld(withholding, pageNumber);
  return withholding.scope === "document" || row.withheld;
}

/** Revalidate the live document before rendering and under the final write lock. */
let artifactWriterFound = false;
let artifactWriterCheckedAt = 0;

/** write_run_artifacts exists (migration 20261217T2101): found once, never asked again; absent, asked again after a minute. */
async function artifactWriterPresent(client: Store["stageSql"]): Promise<boolean> {
  if (artifactWriterFound || Date.now() - artifactWriterCheckedAt < 60_000) return artifactWriterFound;
  const [row] = await client<{ present: boolean }[]>`select to_regprocedure('public.write_run_artifacts(text,jsonb,boolean,boolean,text)') is not null as present`;
  artifactWriterCheckedAt = Date.now();
  artifactWriterFound = row?.present === true;
  return artifactWriterFound;
}

export async function renderDocumentPage(deps: { store: Store; storage: ArtifactStore; runner: CommandRunner }, input: RenderDocumentPageInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { store } = deps;
  const quality = input.quality ?? "reader";
  if (quality !== "reader" && quality !== "export") throw new Error("Invalid page quality");
  const sql = store.stageSql;
  const document = await store.loadDocument(input.documentId, { runId: input.runId });
  if (document.runId !== input.runId || document.status !== "completed" || document.mimeType !== "application/pdf" || !Number.isInteger(input.pageNumber) || input.pageNumber < 1 || input.pageNumber > document.pageCount) throw new Error("Document page is not renderable");
  // Fail closed (council R7-H1): a document with no parse decision from this build's quarantine (one quarantined before it)
  // is never rasterized from its upload. Final: a retry cannot decide it; a reprocess re-quarantines it.
  try {
    assertParseSourceDecided(document);
  } catch (error) {
    throw ApplicationFailure.nonRetryable("Document page needs a fresh scan: reprocess the document", "ParseSourceUnscanned", error instanceof Error ? error.name : "refused");
  }
  const [row] = await sql<{ org_id: string; project_id: string; withheld: boolean; status: string | null; metadata: unknown; page_images: boolean; run_retention_days: number | null; low: string | null; high: string | null }[]>`
    select d.org_id, d.project_id, d.status, d.metadata, d.indexing_mode,
      coalesce(jsonb_array_length(d.metadata->'pii'->'withheldArtifactUris'), 0) > 0 as withheld,
      ${sql.unsafe(pageImagesOnSql("p"))} as page_images,
      case when p.org_id = d.org_id then p.run_retention_days end as run_retention_days,
      r.artifacts->>${pageRenderSlot(input.documentId, input.pageNumber, quality, 120)} as low,
      r.artifacts->>${pageRenderSlot(input.documentId, input.pageNumber, quality, 250)} as high
    from documents d join project_runs r on r.id=d.run_id left join projects p on p.id=d.project_id
    where d.id=${document.id} and r.id=${input.runId}
  `;
  if (!row || pageRenderWithheld(row, input.pageNumber)) throw new Error("Document page is unavailable");
  // Page images off for the project (pipeline.pageImages: false): no viewer page image is rendered (fail closed).
  if (row.page_images === false) throw ApplicationFailure.nonRetryable("Page images are turned off for this project", "PageImagesDisabled");
  const dpi = input.dpi ?? pageRenderDpi(quality);
  if ((dpi !== 120 && dpi !== 250) || (dpi === 250 && quality !== "export")) throw ApplicationFailure.nonRetryable("Page render policy changed; request again", "PageRenderPolicyChanged");
  const slot = pageRenderSlot(input.documentId, input.pageNumber, quality, dpi);
  if (dpi === 250 ? row.high : row.low) {
    await sql`delete from document_page_renders where document_id=${document.id} and run_id=${input.runId} and page_number=${input.pageNumber} and quality=${quality} and dpi=${dpi}`;
    return;
  }
  if (isBillingEnforced()) {
    if (await orgSpendBlock(sql, { orgId: row.org_id, projectId: row.project_id })) throw new Error("Page rendering spend is blocked");
  }
  const started = Date.now();
  const sources = new PdfSourceCache(deps.storage);
  const cache = new PdfRasterCache(deps.runner, deps.storage, sources);
  // The render's parser commands carry this organization's run (one pooled VM for its commands, usage in its ledger).
  // Their VM time is provider cost (not billable) and goes in this render's ledger; settling the session before the
  // checkpoint delivers the VM's idle tail there too, instead of after the activity ends with no ledger to hold it.
  const ledger = new PipelineUsageEventLedger();
  const usage = renderUsageSink(ledger, input.runId);
  let page: Awaited<ReturnType<typeof cache.renderSelectedPages>>[number] | undefined;
  try {
    [page] = await runWithPerfContext({ runId: input.runId, orgId: row.org_id, projectId: row.project_id, documentId: document.id,
      scope: "document", stageName: "page-render", pushPerformance: () => {}, pushUsage: usage.push },
    () => cache.renderSelectedPages({ document, runId: input.runId, pageNumbers: [input.pageNumber], dpi,
      webpEffort: quality === "reader" ? publishedPageWebpEffort(row.run_retention_days) : undefined, signal })).finally(() => sources.clear());
    await settleSandboxSession();
  } catch (error) {
    usage.abandon("page-render-failed");
    throw error;
  }
  if (!page) {
    usage.abandon("page-render-failed");
    throw new Error("Requested page was not rendered");
  }
  // The page is rendered: a failure to price it is logged and skipped, never a failed (and replayed) render.
  attributeAfterWork("worker-page-render", () => {
    const profile = resolveWorkerDeploymentProfile();
    const event = buildLocalComputeUsageEvent({ metric: "worker-page-render", profile,
      observation: buildAllocatedResourceObservation({ profile, wallTimeMs: Date.now() - started, pages: 1 }),
      costRollup: "authoritative", metadata: { documentId: document.id, pageNumber: input.pageNumber, runId: input.runId, quality, rasterVersion: 3, widthPx: page.widthPx ?? null, heightPx: page.heightPx ?? null, requestedDpi: dpi, cacheHit: page.cacheHit },
    });
    // UUID-shaped deterministic receipt: replaying a completed raster never debits twice.
    const hash = createHash("sha256").update(pageRenderWorkflowId({ ...input, quality, dpi })).digest("hex");
    event.id = `${hash.slice(0,8)}-${hash.slice(8,12)}-${hash.slice(12,16)}-${hash.slice(16,20)}-${hash.slice(20,32)}`;
    ledger.enqueue(event);
  });
  const batch = ledger.checkpoint();
  usage.close();
  try {
    signal?.throwIfAborted();
    await sql.begin(async tx => {
      const client = tx as unknown as typeof sql;
      // The run row first, then the document: the order checkpoints and stage completions take them in (run-ledger.ts),
      // so a render never holds the document while it waits for a checkpoint that waits for the document.
      const [run] = await client<{ execution_generation: string | null }[]>`select execution_generation from project_runs where id=${input.runId} for no key update`;
      if (!run) throw new Error("Document page is unavailable");
      const live = await client<{ status: string | null; metadata: unknown; withheld: boolean; indexing_mode: string | null }[]>`select d.status, d.metadata, d.indexing_mode,
        coalesce(jsonb_array_length(d.metadata->'pii'->'withheldArtifactUris'),0) > 0 as withheld
        from documents d
        where d.id=${document.id} and d.run_id=${input.runId} and d.status='completed' for update of d`;
      // Rechecked under the lock: a rescan that withheld this page between the read and the write wins.
      if (!live[0] || pageRenderWithheld(live[0], input.pageNumber)) throw new Error("Document page is unavailable");
      signal?.throwIfAborted();
      const slots = { [slot]: page.artifactUri, ...(quality === "reader" ? { [`${document.id}:page-${input.pageNumber}`]: page.artifactUri } : {}) };
      // The new slots go through the artifact writer (write_run_artifacts), which records their file references from
      // the slots themselves, not by the fallback trigger comparing the run's whole map. A completed run takes them
      // (live_only off: rendering is for finished documents). A render belongs to no execution of the run: it is a fresh
      // render of a completed document, rechecked against the document's withheld pages under the document's lock above,
      // never a superseded attempt's snapshot. So it passes the run's current execution generation, read under the run
      // row's lock taken at the head of this transaction (the writer's fence then always matches). A database still before that migration
      // gets the plain update and leaves it to the trigger.
      if (await artifactWriterPresent(client)) {
        await client`select write_run_artifacts(${input.runId}, ${client.json(slots)}::jsonb, false, false, ${run.execution_generation}::text)`;
      } else {
        await client`update project_runs set artifacts=coalesce(artifacts,'{}'::jsonb) || ${client.json(slots)}::jsonb where id=${input.runId}`;
      }
      await client`delete from document_page_renders where document_id=${document.id} and run_id=${input.runId} and page_number=${input.pageNumber} and quality=${quality} and dpi=${dpi}`;
      await persistScopedUsageEvents({ client, userId: document.userId, scope: { orgId: row.org_id, projectId: row.project_id }, usageEvents: batch.events });
    });
  } catch (error) {
    // Nothing was persisted: the VM time this render spent is reported, not lost with the ledger (a retry meters its own).
    usage.abandon("page-render-failed");
    throw error;
  }
  batch.commit();
}

/**
 * The render's usage sink: events go in its ledger until the ledger is checkpointed (or the render failed). Anything
 * after that (a VM tail delivered late) has no ledger to reach, so it is logged and counted as unrecorded usage rather
 * than dropped without a trace.
 */
export function renderUsageSink(ledger: PipelineUsageEventLedger, runId: string): {
  push: (event: UsageEvent) => void;
  close: () => void;
  /** The render failed before its ledger persisted: report every buffered provider event, then close. */
  abandon: (reason: string) => void;
} {
  let closed = false;
  const report = (event: UsageEvent, reason: string, why: string) => {
    const cents = Number(event.costCents) || Number(event.metadata?.providerCostCents) || 0;
    console.error(`[usage-unrecorded] provider=${event.provider} model=${event.model} metric=${event.metric} costCents=${cents} run=${runId}: ${why}`);
    recordUnrecordedUsageTelemetry({ provider: event.provider, model: event.model, metric: event.metric, costCents: cents, reason });
  };
  return {
    push: (event) => {
      if (!closed) ledger.enqueue(event);
      else report(event, "page-render-late", "page render usage after its ledger closed");
    },
    close: () => { closed = true; },
    abandon: (reason) => {
      closed = true;
      // The render's own receipt has a deterministic id and is written again by the retry; only provider meters are lost.
      for (const event of ledger.snapshot()) if (event.metric !== "worker-page-render") report(event, reason, "page render failed before its usage persisted");
    },
  };
}
