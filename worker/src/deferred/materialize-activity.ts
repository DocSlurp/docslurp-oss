import { formatLogError } from "@docslurp/shared/error-details";
import { ApplicationFailure } from "@temporalio/common";
import { DOCUMENT_FAILURE_MARKERS, PAGE_CHARGE_METRICS, pipelinePolicyCovers, projectPolicyReadable, QUALITY_RANK, raisePipelinePolicy, retiredGoodQualitySql, runLegacyQualitySql } from "@docslurp/shared";
import { runWithPerfContext } from "../lib/perf-context.js";
import { settleSandboxSession } from "../sandbox/session-context.js";
import type { Sql } from "postgres";
import { applyDefaultVisionOverride, applyPrivateModelMode, runModelModeStamp, applyKillSwitchesToPipeline, applyLadderLimits, normalizeStoredPipelineFeatures, clampRunLadder, qualityModeSchema, type PipelineFeatures, parseManagedPipelineOverrides, resolveManagedPipeline, type MaterializePagesInput } from "@docslurp/shared";

import { DocumentNotFoundError, DocumentOutOfScopeError, isMissingDocumentError } from "../db/missing-document.js";
import { StaleExecutionError, staleIfRunNotLive } from "../db/execution-ownership.js";
import { assertRunPolicyCoversProject, RUN_POLICY_UNRANKABLE_FAILURE, RunPolicyRefusedError, RunPolicyUnrankableError } from "../db/run-policy.js";
import { recordMaterializedPageFee, staleStampSql } from "../db/page-base-fee.js";
import { runWithProviderRateScope } from "../lib/provider-rate-limit.js";
import type { Store } from "../db/store.js";
import { pinMaterializingRunOptionPageClass } from "../pipeline/option-page-class.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { coerceIndexingModeForFlag, coerceMarkdownExtractionForVmFloor } from "../pipeline/stage-execution.js";
import type { MaterializeResult } from "../temporal/materialize-ranges.js";
import { claimPages, ensurePageRows } from "./page-ledger.js";
import { materializePageRange, type PageMaterializerDeps } from "./materialize-pages.js";

/** Claim lifetime; longer than the activity's 5 minute startToClose so a live attempt never loses its pages. */
export const MATERIALIZE_CLAIM_TTL_SECONDS = 6 * 60;
/** Failure reason for pages whose document was deleted mid-run; not an error worth failing the run for. */
export const DOCUMENT_DELETED_REASON = "document-deleted";
/** Lease a heartbeat grants a materialize run: longer than the activity's 5 minute startToClose. */
export const MATERIALIZE_LEASE_SECONDS = 10 * 60;
const AWAIT_POLL_MS = [250, 500, 1000, 2000, 3000];

export interface MaterializeActivityDeps {
  store: Store;
  sql: Sql<Record<string, unknown>>;
  materializer: Omit<PageMaterializerDeps, "sql" | "store" | "usage">;
  /** Max time spent waiting on pages another run holds. */
  awaitTimeoutMs?: number;
  heartbeat?: () => void;
  /** Heartbeat cadence while a range materializes (must stay under the activity heartbeatTimeout). */
  heartbeatIntervalMs?: number;
  /** The activity's startToCloseTimeout; the wait budget never outlives it. */
  startToCloseMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Final refusal of a materialize range: the run row records why (completeMaterializeRun then fails the run instead of
 * marking it completed, as the workflow only sees a failed range), and the activity is not retried.
 */
async function refuseMaterializePolicy(sql: Sql<Record<string, unknown>>, runId: string, documentId: string): Promise<never> {
  const message = `materialize for document ${documentId} was ${DOCUMENT_FAILURE_MARKERS.policyRefusedRun}. Reprocess its documents in full.`;
  // Replaces an earlier error (a transient range failure): the refusal is what completeMaterializeRun must see.
  await sql`update project_runs set error = case when coalesce(error, '') like ${`%${DOCUMENT_FAILURE_MARKERS.policyRefusedRun}%`} then error else ${message} end,
    updated_at = now() where id = ${runId}`;
  throw ApplicationFailure.nonRetryable(message, "RunPolicyRefused");
}

/** The run's stored policy against its project's (run-policy.ts), mapped to a materialize refusal. */
async function assertMaterializeRunPolicy(sql: Sql<Record<string, unknown>>, runId: string, documentId: string): Promise<void> {
  try {
    await assertRunPolicyCoversProject(sql, runId);
  } catch (error) {
    if (error instanceof RunPolicyRefusedError) await refuseMaterializePolicy(sql, runId, documentId);
    throw error;
  }
}

/**
 * A materialize run must apply the pipeline the document was ingested with (PII policy, privacy mode,
 * embedding model). The app copies it into the run row; if that row carries none (an empty pipeline would
 * silently become the defaults and write vectors to the wrong table or leak OCR to hosted providers),
 * load the source document's ingest run pipeline, then the project's, and refuse to run on defaults.
 */
export async function withSourcePipeline<R extends { id: string; kind?: string; pipeline: unknown; projectId?: string | null }>(
  sql: Sql<Record<string, unknown>>,
  run: R,
  documentId: string,
): Promise<R> {
  // Query-time reads follow the project's Auto ladder as it is now, never looser: a materialize run carries an older
  // snapshot of the pipeline (pipeline.ladder), so the project's current limits tighten it.
  // Quality is capped at the project's while it has a limit (clampRunLadder), so a source run at Good cannot read past it.
  const [row] = await sql<{ ladder: unknown; quality: string | null; retired_good: boolean; project_pipeline: unknown; project_id: string; org_id: string }[]>`
    select w.pipeline -> 'ladder' as ladder, ${sql.unsafe(runLegacyQualitySql("w"))} as quality,
      ${sql.unsafe(retiredGoodQualitySql("w"))} as retired_good, w.pipeline as project_pipeline, d.project_id, d.org_id
    from documents d join projects w on w.id = d.project_id and w.org_id = d.org_id where d.id = ${documentId}
  `;
  const [own] = await sql<{ empty: boolean; pipeline: unknown; project_id: string | null; org_id: string | null }[]>`
    select (pipeline = '{}'::jsonb) as empty, pipeline, project_id, org_id from project_runs where id = ${run.id}
  `;
  // Fail closed, for every run kind: a document with no project in its organization (or gone) is never read under a
  // guessed policy, and a run reads only its own project's documents (its policy is checked against that project).
  if (!row) {
    const [exists] = await sql<{ id: string }[]>`select id from documents where id = ${documentId}`;
    if (!exists) throw new DocumentNotFoundError(documentId);
    throw new DocumentOutOfScopeError(documentId, "org");
  }
  if (!own) throw new Error(`materialize run ${run.id} not found`);
  if (own.org_id !== row.org_id || own.project_id !== row.project_id) {
    throw new DocumentOutOfScopeError(documentId, own.org_id !== row.org_id ? "org" : "run");
  }
  // Every kind that reads through here (query, backfill and full-index runs carry their own stored pipeline): checked
  // against the project's policy as it is now, at every range.
  if (run.kind !== "materialize") {
    await assertMaterializeRunPolicy(sql, run.id, documentId);
    return run;
  }
  // The point of effect: whatever path created or resumed this run (a materialize run is inserted already processing,
  // so the admission fence's runnable trigger never sees it), it reads nothing under a policy weaker than the
  // project's as it is now. A project policy this build cannot rank is retried (an older worker during a rollout), never
  // read under.
  if (!projectPolicyReadable(row.project_pipeline)) throw new RunPolicyUnrankableError(run.id);
  // A project row still on the retired `good` (before migration 0199 moved it) is Smartest: the intelligent rung.
  const project = row.retired_good
    ? { ...row, ladder: { ...(row.ladder && typeof row.ladder === "object" ? row.ladder : {}), maxRung: "intelligent" } }
    : row;
  const projectQuality = qualityModeSchema.safeParse(project?.quality ?? "auto");
  const tighten = <T extends { pipeline: unknown }>(value: T): T => {
    const pipeline = value.pipeline as PipelineFeatures;
    if (!pipeline || typeof pipeline !== "object") return value;
    const clamped = clampRunLadder(pipeline, {
      // An unreadable project quality is treated as the tightest (fail closed).
      quality: projectQuality.success ? projectQuality.data : "fast",
      ladder: (project?.ladder ?? null) as never,
    }, false);
    // A materialize run replays its source run's quality: never above the project's as it is now (extraction-config.ts,
    // replays are capped at the current project), whether or not the project has a ladder limit.
    const cap = projectQuality.success ? projectQuality.data : "fast";
    const capped = QUALITY_RANK[clamped.quality] > QUALITY_RANK[cap]
      ? { ...clamped, quality: cap, ...(cap === "auto" ? { visionFallback: true } : {}) }
      : clamped;
    return { ...value, pipeline: applyKillSwitchesToPipeline(applyLadderLimits(capped), process.env) };
  };
  if (!own.empty) {
    await assertMaterializeRunPolicy(sql, run.id, documentId);
    return tighten(run);
  }
  const [source] = await sql<{ pipeline: Record<string, unknown> | null; managed: unknown; project_pipeline: unknown }[]>`
    select coalesce(nullif(r.pipeline, '{}'::jsonb), nullif(w.pipeline, '{}'::jsonb)) as pipeline,
      w.managed_models -> 'pipeline' as managed, w.pipeline as project_pipeline
    from documents d
    left join project_runs r on r.id = d.run_id and r.org_id = d.org_id
    left join projects w on w.id = d.project_id and w.org_id = d.org_id
    where d.id = ${documentId}
  `;
  if (!source?.pipeline) {
    throw new Error(`materialize run ${run.id} has no pipeline and document ${documentId} has no source pipeline; refusing to run on defaults`);
  }
  // The source run's own policy as stored: one naming an action, privacy mode or detector this build cannot rank (a
  // newer build's per-run override) is never read under a narrower one, whatever the project's says.
  if (!projectPolicyReadable(source.pipeline)) throw new RunPolicyUnrankableError(run.id);
  // Like every run the app creates (run-creation.ts), model values in the source snapshot are history, not
  // configuration: they are dropped, and only the project's explicit admin overrides and current defaults apply.
  const label = `document ${documentId} source pipeline`;
  const managed = resolveManagedPipeline(
    normalizeStoredPipelineFeatures(source.pipeline as never, label),
    parseManagedPipelineOverrides(source.managed, `project of document ${documentId}`),
    label,
  );
  // The Auto ladder's limits apply to query-time reads as to ingest (db/run-ledger.ts).
  // The source run may predate a stricter project privacy or PII policy: run under the stricter of the two.
  const raised = raisePipelinePolicy(managed.pipeline, source.project_pipeline);
  const pipeline = applyPrivateModelMode({ ...applyDefaultVisionOverride(raised), ...runModelModeStamp(source.pipeline) });
  // Re-read since the check above: a policy that became unrankable meanwhile is retried, not refused.
  if (!projectPolicyReadable(source.project_pipeline)) throw new RunPolicyUnrankableError(run.id);
  // An unknown project policy cannot be raised to: refuse rather than read under a weaker one.
  if (!pipelinePolicyCovers(pipeline, source.project_pipeline)) await refuseMaterializePolicy(sql, run.id, documentId);
  return tighten({ ...run, pipeline });
}

/**
 * One contiguous range: claim, materialize what this run owns, wait for pages
 * other runs are materializing, bill the pages this run indexed.
 */
export async function runMaterializeRange(deps: MaterializeActivityDeps, input: MaterializePagesInput): Promise<MaterializeResult> {
  const result: MaterializeResult = { indexed: [], blocked: [], failed: [], costCredits: 0 };
  try {
    // Parser commands carry this organization's run (scanner sessions and usage attribution need it).
    const owner = await deps.store.loadRun(input.runId);
    return await runWithPerfContext({
      runId: input.runId, orgId: owner.orgId, ...(owner.projectId ? { projectId: owner.projectId } : {}), documentId: input.documentId,
      scope: "document", stageName: "materialize-pages", pushPerformance: () => {},
    }, () => materializeRange(deps, input, result));
  } catch (error) {
    // A project policy this build cannot rank: the workflow waits and calls again for about a worker drain.
    if (error instanceof RunPolicyUnrankableError) throw ApplicationFailure.nonRetryable(error.message, RUN_POLICY_UNRANKABLE_FAILURE);
    // The run ended (cancelled, blocked, failed or deleted): nothing more is written for it, and retrying cannot change that.
    const stale = staleIfRunNotLive(error);
    if (stale instanceof StaleExecutionError) throw ApplicationFailure.nonRetryable(`materialize run ${input.runId} is no longer running`, "StaleExecution");
    // The document was deleted while (or before) its pages were materialized: stop cleanly. Retrying would
    // only repeat the foreign-key error; pages already written were billed as they finished, the rest are not.
    // A document outside the run's organization is not a deletion: fail the run loudly, and do not retry.
    if (error instanceof DocumentOutOfScopeError) {
      throw ApplicationFailure.nonRetryable(error.message, "DocumentOutOfScope");
    }
    if (!isMissingDocumentError(error)) throw error;
    console.warn(`[materialize] document ${input.documentId} was deleted; stopping run=${input.runId}`, formatLogError(error));
    const settled = new Set([...result.indexed, ...result.blocked, ...result.failed.map((f) => f.page)]);
    for (const page of input.pages) if (!settled.has(page)) result.failed.push({ page, reason: DOCUMENT_DELETED_REASON });
    result.indexed.sort((a, b) => a - b);
    result.failed.sort((a, b) => a.page - b.page);
    return result;
  }
}

async function materializeRange(deps: MaterializeActivityDeps, input: MaterializePagesInput, result: MaterializeResult): Promise<MaterializeResult> {
  const { store, sql } = deps;
  const startedAt = Date.now();
  // The run row carries a lease so alerts flag it only when this worker stops heartbeating.
  const pendingRenewals = new Set<Promise<unknown>>();
  const renewLease = (): Promise<unknown> => {
    // Ranges of one run renew concurrently: greatest() keeps one from shortening another's (or the app's) lease.
    const renewal: Promise<unknown> = sql`
      update project_runs
      set last_heartbeat_at = now(),
          lease_expires_at = greatest(coalesce(lease_expires_at, now()), now() + (${MATERIALIZE_LEASE_SECONDS} * interval '1 second'))
      where id = ${input.runId} and status = 'processing' and coalesce(control_state, '') not in ('cancel_requested', 'cancelled', 'dead-letter')
    `
      .catch((error) => { console.warn(`[materialize] lease renewal failed run=${input.runId}: ${formatLogError(error)}`); })
      .finally(() => pendingRenewals.delete(renewal));
    pendingRenewals.add(renewal);
    return renewal;
  };
  const heartbeat = deps.heartbeat ? () => { deps.heartbeat!(); void renewLease(); } : undefined;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const loaded = await store.loadRun(input.runId);
  // The run may read another run's document (a query or backfill run): scoped to the run's organization.
  const document = await store.loadDocument(input.documentId, { orgId: loaded.orgId ?? null });
  const run = coerceMarkdownExtractionForVmFloor(coerceIndexingModeForFlag(await withSourcePipeline(sql, loaded, document.id)));
  const state = WorkflowState.create(run, [document]);
  // A materialize range is not a Temporal execution of the run (it has no generation of its own): it adopts the run's
  // current one explicitly, so a run superseded meanwhile fences its stage writes (run-ledger.ts), and the liveness check
  // below refuses a run that ended.
  state.executionGeneration = run.executionGeneration ?? null;
  // Full-index runs label their pages 'full-index'; query/backfill keep the requested reason.
  const reason = run.kind === "full-index" ? "full-index" : input.reason;

  await ensurePageRows(sql, input.documentId, document.pageCount);
  // A lease renewal that also checks the run is still live (migration 0205): a cancelled, blocked, failed or deleted run,
  // or one with a cancel requested, claims, reads, bills and publishes nothing. Every claim here is new work, never a
  // stage in flight that a requested cancel lets finish, so docslurp_assert_stage_write(run, true) (the check for
  // starting work) decides, not the run-only check that lets in-flight pipeline stages complete. Run before the first
  // claim and before every claim and bill of the wait for peer runs' pages below. Same statement as the plain renewal,
  // now required to find its row.
  const leaseLive = async (): Promise<void> => {
    const [leased] = await sql<{ id: string }[]>`
      update project_runs
      set last_heartbeat_at = now(),
          lease_expires_at = greatest(coalesce(lease_expires_at, now()), now() + (${MATERIALIZE_LEASE_SECONDS} * interval '1 second'))
      where id = ${input.runId} and docslurp_assert_stage_write(id, true) = 1
      returning id
    `.catch((error: unknown) => { throw staleIfRunNotLive(error); });
    if (!leased) throw new StaleExecutionError();
  };
  await leaseLive();
  // Flat per-option pricing: a query or backfill run is pinned here, on its first range (a full-index run was pinned at
  // its start), once the check above found the run live: a run that ended pins nothing. First writer wins, so every
  // range of the run prices alike (pipeline/option-page-class.ts).
  // A full-index run pays page charges through the run path and was pinned (or not) by the release that started it.
  if (run.kind !== "full-index") {
    await pinMaterializingRunOptionPageClass(sql, state, async () => (await store.fleetAdvertisesOrThrow("billing.option-page-class")) === true, PAGE_CHARGE_METRICS);
  }

  /** Materializes pages this run owns, heartbeating while it works, and bills what it indexed. */
  const materializeClaimed = async (pages: number[]): Promise<void> => {
    if (pages.length === 0) return;
    const beat = heartbeat ? setInterval(heartbeat, deps.heartbeatIntervalMs ?? 20_000) : null;
    heartbeat?.();
    let rangeFailed = false;
    try {
      // Provider calls carry the run's org for fair share and its China-provider policy (org AND project).
      // Remote compute recorded through the stage context (an image fit's VM before a vision read, a parser command) lands
      // in this run's usage ledger, persisted below with the model receipts, on success, refusal or abort alike.
      const own = await runWithPerfContext({
        runId: input.runId, ...(state.run.orgId ? { orgId: state.run.orgId } : {}), ...(state.run.projectId ? { projectId: state.run.projectId } : {}),
        documentId: input.documentId, scope: "document", stageName: "materialize-pages", pushPerformance: () => {},
        pushUsage: (event) => state.usageLedger.enqueue(event),
      }, () => runWithProviderRateScope({ orgId: state.run.orgId, allowChinaProviders: state.run.allowChinaProviders, speedBoost: state.run.pipeline.speedBoost }, () => materializePageRange(
        { ...deps.materializer, sql, store, usage: state.usageLedger },
        { ...input, reason, pages, document, pipeline: run.pipeline, run: state.run },
      )));
      result.indexed.push(...own.indexed);
      result.blocked.push(...own.blocked);
      result.failed.push(...own.failed);
      result.costCredits += own.costCredits;
      // materializePageRange billed the pages it indexed in the same transaction (Rich reads, Fast pages and
      // stamps); full-index runs pay page charges through the normal run path.
    } catch (error) {
      rangeFailed = true;
      throw error;
    } finally {
      // Idle pooled VMs stop now, so their remaining time reaches this run's ledger before the flush below rather than
      // after the activity ends, when no ledger is left to record it. The heartbeat keeps beating through a slow terminate.
      await settleSandboxSession();
      if (beat) clearInterval(beat);
      // Persists buffered AI usage even when materialization threw. After a failure the flush is best-effort, so its own
      // error (a run deleted meanwhile has no row for the usage) never masks why the range stopped.
      const flushed = store.updateProgress(state);
      if (rangeFailed) {
        await flushed.catch((flushError: unknown) => console.warn(`[materialize] usage flush after a failed range failed run=${input.runId}: ` +
          `${formatLogError(flushError)}`));
      } else {
        await flushed;
      }
    }
  };

  /**
   * Pages another run indexed: charge any that carry no billing decision. A query page turns indexed in the
   * same transaction that writes its charges and stamp (materialize-pages.ts), so this normally finds nothing.
   * It covers unstamped pages and stale stamps: a stamping run with no Fast or Rich charge for the page that can
   * no longer commit one (terminal, or its lease expired) loses the page to this run (staleStampSql). A retry of this
   * run finishes its own (ids are idempotent, and a page with a recorded Rich read gets no Fast charge).
   */
  const billUnbilled = async (pages: number[]): Promise<void> => {
    if (pages.length === 0) return;
    const rows = await sql<{ page_number: number }[]>`
      select s.page_number from document_page_states s
      where s.document_id = ${input.documentId} and s.page_number = any(${pages}::int[])
        and s.state = 'indexed' and s.materialized_by in ('query', 'backfill')
        and (s.fee_billed_run is null or s.fee_billed_run = ${input.runId} or ${staleStampSql(sql)})
    `;
    await recordMaterializedPageFee(sql, input.runId, input.documentId, rows.map((r) => r.page_number), { ledger: state.usageLedger });
  };

  const claim = await claimPages(sql, {
    documentId: input.documentId, pages: input.pages, runId: input.runId,
    ttlSeconds: MATERIALIZE_CLAIM_TTL_SECONDS, reason,
  });
  result.indexed.push(...claim.ready);
  await billUnbilled(claim.ready);
  await materializeClaimed(claim.claimed);

  // One deadline per attempt: never outlive the activity's startToClose.
  const budgetMs = Math.max(0, Math.min(
    deps.awaitTimeoutMs ?? 4 * 60_000,
    (deps.startToCloseMs ?? 5 * 60_000) - (Date.now() - startedAt) - 30_000,
  ));
  const deadline = Date.now() + budgetMs;
  let waiting = claim.awaiting;
  for (let attempt = 0; waiting.length > 0 && Date.now() < deadline && !deps.signal?.aborted; attempt += 1) {
    deps.heartbeat?.();
    await sleep(AWAIT_POLL_MS[Math.min(attempt, AWAIT_POLL_MS.length - 1)]!);
    // A run cancelled, blocked or failed during the wait neither bills peers' pages nor claims expired ones.
    await leaseLive();
    // Re-claim: pages whose holder died (expired claim) become ours; finished pages come back as ready.
    const again = await claimPages(sql, {
      documentId: input.documentId, pages: waiting, runId: input.runId,
      ttlSeconds: MATERIALIZE_CLAIM_TTL_SECONDS, reason,
    });
    result.indexed.push(...again.ready);
    await billUnbilled(again.ready);
    await materializeClaimed(again.claimed);
    const settled = new Set([...again.ready, ...again.claimed]);
    const rest = waiting.filter((p) => !settled.has(p) && !again.awaiting.includes(p));
    if (rest.length > 0) {
      // In no list: blocked-pii or failed with attempts exhausted.
      const rows = await sql<{ page_number: number; state: string; failure_reason: string | null }[]>`
        select page_number, state, failure_reason from document_page_states
        where document_id = ${input.documentId} and page_number = any(${rest}::int[])
      `;
      for (const row of rows) {
        if (row.state === "blocked-pii") result.blocked.push(row.page_number);
        else result.failed.push({ page: row.page_number, reason: row.failure_reason ?? "peer-run-failed" });
      }
    }
    waiting = again.awaiting;
  }
  for (const page of waiting) result.failed.push({ page, reason: "await-timeout" });

  result.indexed.sort((a, b) => a - b);
  result.blocked.sort((a, b) => a - b);
  result.failed.sort((a, b) => a.page - b.page);
  await Promise.all(pendingRenewals);
  return result;
}

/** Marks the materialize run row terminal; the app inserted it with kind 'materialize'. */
export async function completeMaterializeRun(
  sql: Sql<Record<string, unknown>>,
  runId: string,
  result: MaterializeResult,
): Promise<void> {
  const realFailures = result.failed.filter((f) => f.reason !== DOCUMENT_DELETED_REASON);
  const status = result.indexed.length === 0 && realFailures.length > 0 ? "failed" : "completed";
  // A range refused under the project's policy recorded it on the run (refuseMaterializePolicy): the run failed, whatever
  // other ranges indexed, and keeps that error.
  const refused = `%${DOCUMENT_FAILURE_MARKERS.policyRefusedRun}%`;
  // The workflow also reports a refused range's pages as failed with the refusal as their reason, and a range whose policy
  // stayed unrankable after the workflow's wait with that reason: either fails the run.
  const refusedRange = result.failed.find((failure) => failure.reason.includes(DOCUMENT_FAILURE_MARKERS.policyRefusedRun)
    || failure.reason.includes(DOCUMENT_FAILURE_MARKERS.policyUnrankable));
  // A cancel requested while the ranges ran ends the run cancelled (nothing more was claimed, published or billed once
  // it landed): the workflow is keyed by document, so no cancel signal reaches it, and this is where the cancel lands.
  await sql`
    update project_runs
    set status = 'failed', stage = 'failed', control_state = 'cancelled', error = coalesce(error, 'Cancelled by operator'),
        lease_expires_at = null, updated_at = now()
    where id = ${runId} and kind = 'materialize' and status in ('queued', 'processing') and control_state = 'cancel_requested'
  `;
  await sql`
    update project_runs
    set status = case when ${refusedRange !== undefined} or coalesce(error, '') like ${refused} then 'failed' else ${status} end,
        stage = case when ${refusedRange !== undefined} or coalesce(error, '') like ${refused} then 'failed' else ${status} end,
        error = case when ${refusedRange !== undefined} and coalesce(error, '') not like ${refused} then ${refusedRange?.reason ?? null}
          -- A run that indexed nothing says why: the first failed range's reason, unless a range already recorded one.
          when error is null and ${status === "failed"} then ${realFailures[0]?.reason.slice(0, 500) ?? null}
          else error end,
        pages_total = ${result.indexed.length + result.blocked.length + result.failed.length},
        pages_processed = ${result.indexed.length},
        processed_documents = total_documents,
        lease_expires_at = null, updated_at = now()
    where id = ${runId}
      -- A run that already ended (cancelled, blocked, failed by another path) keeps its status: never revived to completed.
      -- A cancel requested after the statement above is left for the next completion, never completed over.
      and status in ('queued', 'processing') and coalesce(control_state, '') not in ('cancel_requested', 'cancelled', 'dead-letter')
  `;
}
