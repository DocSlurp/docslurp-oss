import { RUN_BRIEF_NOTIFY_CHANNEL } from "@docslurp/shared";
import type { JSONValue, Sql } from "postgres";

export interface RunBriefPiiProof {
  mode: "none" | "pii-detect" | "deferred-map";
  scanToken: string | null;
  coverageType: "no_policy" | "full_scan" | "scanned_pages";
  clearedAt: string;
}

export interface RunBriefCandidatePageInput {
  pageId: string;
  pageNumber: number;
  text: string;
}

export interface RecordRunBriefCandidatesInput {
  orgId: string | null;
  runId: string;
  executionGeneration: string | null | undefined;
  documentId: string;
  pages: readonly RunBriefCandidatePageInput[];
  policyFingerprint: string;
  piiProof: RunBriefPiiProof;
  /** Optional cached capability flag from pool probe. */
  tablesPresent?: boolean;
}

const MIN_CANDIDATE_NONSPACE_CHARS = 24;
const TABLE_ABSENT_RECHECK_MS = 5_000;
const NOTIFY_COALESCE_MS = 25;

type SqlClient = Sql<Record<string, unknown>>;

const tableProbeCache = new WeakMap<object, { present: boolean; checkedAt: number }>();
const tableProbeInFlight = new WeakMap<object, Promise<boolean>>();

/**
 * Checks whether the run-brief tables exist, cached per SQL client/pool.
 * Caches `true` permanently on a pool; rechecks `false` every 5s so online rollouts
 * pick up newly applied migrations without per-statement catalog queries.
 */
export async function runBriefTablesPresent(client: SqlClient): Promise<boolean> {
  const cached = tableProbeCache.get(client);
  if (cached) {
    if (cached.present || Date.now() - cached.checkedAt < TABLE_ABSENT_RECHECK_MS) {
      return cached.present;
    }
  }
  const existing = tableProbeInFlight.get(client);
  if (existing) return existing;

  const probe = (async () => {
    const [row] = await client<{ present: boolean }[]>`
      select to_regclass('public.project_run_briefs') is not null
        and to_regclass('public.project_run_brief_candidates') is not null as present
    `;
    const present = row?.present === true;
    tableProbeCache.set(client, { present, checkedAt: Date.now() });
    return present;
  })().finally(() => {
    tableProbeInFlight.delete(client);
  });

  tableProbeInFlight.set(client, probe);
  return probe;
}

/**
 * Single-pass bounded selector picking up to 2 earliest substantive cleared pages
 * (falling back to the earliest 2 non-empty pages). Avoids sorting or copying large
 * 20,000-page arrays in memory.
 */
export function selectBriefCandidatePages(
  pages: readonly RunBriefCandidatePageInput[],
): RunBriefCandidatePageInput[] {
  const substantive: RunBriefCandidatePageInput[] = [];
  const fallback: RunBriefCandidatePageInput[] = [];

  const insertTop2 = (bucket: RunBriefCandidatePageInput[], candidate: RunBriefCandidatePageInput) => {
    if (bucket.some((item) => item.pageId === candidate.pageId || item.pageNumber === candidate.pageNumber)) {
      return;
    }
    if (bucket.length === 0) {
      bucket.push(candidate);
      return;
    }
    if (bucket.length === 1) {
      if (candidate.pageNumber < bucket[0]!.pageNumber) {
        bucket.unshift(candidate);
      } else {
        bucket.push(candidate);
      }
      return;
    }
    if (candidate.pageNumber < bucket[0]!.pageNumber) {
      bucket[1] = bucket[0]!;
      bucket[0] = candidate;
    } else if (candidate.pageNumber < bucket[1]!.pageNumber) {
      bucket[1] = candidate;
    }
  };

  for (const page of pages) {
    if (!Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1) continue;
    const trimmed = page.text.trim();
    if (trimmed.length === 0) continue;
    let nonSpace = 0;
    for (let i = 0; i < page.text.length && nonSpace < MIN_CANDIDATE_NONSPACE_CHARS; i += 1) {
      const ch = page.text.charCodeAt(i);
      if (ch > 32 && ch !== 160) nonSpace += 1;
    }
    if (nonSpace >= MIN_CANDIDATE_NONSPACE_CHARS) {
      insertTop2(substantive, page);
    } else if (substantive.length < 2) {
      insertTop2(fallback, page);
    }
  }

  return substantive.length > 0 ? substantive : fallback;
}

/**
 * Inserts up to 2 cleared page pointers (slot 1..2) for a document inside the caller's
 * page-commit transaction. Locks parent `project_run_briefs` with `FOR KEY SHARE` (compatible
 * with ordinary `FOR NO KEY UPDATE` claims, serialized against `FOR UPDATE` withdrawal/rotation),
 * verifies live owning `documents` and `document_pages` rows inside PostgreSQL, computes SHA-256
 * from the persisted `document_pages.text`, and never reads or returns `candidate_seq`.
 */
export async function recordRunBriefCandidates(
  tx: SqlClient,
  input: RecordRunBriefCandidatesInput,
): Promise<boolean> {
  if (!input.orgId || !input.executionGeneration) return false;
  const chosen = selectBriefCandidatePages(input.pages);
  if (chosen.length === 0) return false;
  const present = input.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return false;

  // FOR KEY SHARE is compatible with ordinary claim locks (FOR NO KEY UPDATE)
  // and conflicts with FOR UPDATE withdrawal/generation rotation.
  // Also require r.control_state IS NULL so paused/held runs skip optional delta production cleanly.
  const [brief] = await tx<{ run_id: string }[]>`
    select b.run_id
    from project_run_briefs b
    join project_runs r
      on r.id = b.run_id
     and r.org_id = ${input.orgId}
     and r.execution_generation = ${input.executionGeneration}
     and r.control_state is null
     and r.status in ('queued', 'processing', 'completed')
    where b.run_id = ${input.runId}
      and b.org_id = ${input.orgId}
      and b.enrolled = true
      and b.execution_generation = ${input.executionGeneration}
      and b.work_status not in ('withdrawn', 'settled')
    for key share of b
  `;
  if (!brief) return false;

  const pageIds = chosen.map((p) => p.pageId);
  const pageNumbers = chosen.map((p) => p.pageNumber);
  const slots = chosen.map((_, i) => i + 1);
  const requireCompletedPiiScan = input.piiProof.mode === "pii-detect";
  const scanToken = input.piiProof.scanToken;
  if (requireCompletedPiiScan && (!scanToken || scanToken.length === 0)) {
    return false;
  }

  const inserted = await tx<{ page_id: string }[]>`
    insert into project_run_brief_candidates (
      run_id,
      execution_generation,
      document_id,
      slot,
      page_id,
      page_number,
      text_sha256,
      materialization_generation,
      policy_fingerprint,
      pii_proof
    )
    select
      ${input.runId},
      ${input.executionGeneration},
      d.id,
      v.slot::smallint,
      p.id,
      p.page_number,
      encode(pg_catalog.sha256(convert_to(p.text, 'UTF8')), 'hex'),
      d.materialization_generation,
      ${input.policyFingerprint},
      ${tx.json(input.piiProof as unknown as JSONValue)}::jsonb
    from unnest(${slots}::int[], ${pageIds}::text[], ${pageNumbers}::int[]) as v(slot, page_id, page_number)
    join documents d
      on d.id = ${input.documentId}
     and d.run_id = ${input.runId}
     and d.org_id = ${input.orgId}
     and d.superseded_at is null
     and d.purged_at is null
     and coalesce(d.source_materialization_blocked, false) = false
     and d.status not in ('failed', 'cancelled', 'pii_blocked')
     and coalesce((d.metadata->'pii'->>'blocked')::boolean, false) = false
     and coalesce((d.metadata->'pii'->>'redacted')::boolean, false) = false
     and coalesce((d.metadata->'pii'->>'reviewRequired')::boolean, false) = false
     and coalesce(d.metadata->'pii'->>'scope', 'none') in ('none', 'pages')
    join document_pages p
      on p.id = v.page_id
     and p.document_id = d.id
     and p.run_id = ${input.runId}
     and p.page_number = v.page_number
    where length(btrim(p.text)) > 0
      and not (
        jsonb_typeof(d.metadata->'pii'->'withheldPages') = 'array'
        and exists (
          select 1
          from jsonb_array_elements_text(d.metadata->'pii'->'withheldPages') as wp(val)
          where wp.val = p.page_number::text
        )
      )
      and (
        ${!requireCompletedPiiScan}
        or exists (
          select 1
          from document_run_stage_states s
          where s.run_id = ${input.runId}
            and s.document_id = d.id
            and s.stage_name = 'pii-detect'
            and s.status = 'completed'
            and s.attempt_token = ${scanToken}::text
            and (s.stats->>'blocked')::boolean = false
            and (s.stats->>'redacted')::boolean = false
            and (s.stats->>'reviewRequired')::boolean = false
            and s.stats->>'withholding' in ('none', 'pages')
        )
      )
    on conflict do nothing
    returning page_id
  `;
  return inserted.length > 0;
}

/**
 * Single set-based SQL insertion of up to 2 cleared candidates per newly copied target document
 * during `seedReusedStageOutputs` (zero page text transferred over the wire, O(1) round trips
 * regardless of whether 1 or 10,000 files are copied). Excludes source documents with any PII
 * withholding/redaction/review outcome and excludes query-materialized pages.
 */
export async function recordReusedRunBriefCandidates(
  tx: SqlClient,
  input: {
    orgId: string | null;
    runId: string;
    executionGeneration: string | null | undefined;
    targetDocumentIds: readonly string[];
    policyFingerprint: string;
    piiProof: RunBriefPiiProof;
    tablesPresent?: boolean;
  },
): Promise<boolean> {
  if (!input.orgId || !input.executionGeneration || input.targetDocumentIds.length === 0) return false;
  const present = input.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return false;

  const [brief] = await tx<{ run_id: string }[]>`
    select b.run_id
    from project_run_briefs b
    join project_runs r
      on r.id = b.run_id
     and r.org_id = ${input.orgId}
     and r.execution_generation = ${input.executionGeneration}
     and r.control_state is null
     and r.status in ('queued', 'processing', 'completed')
    where b.run_id = ${input.runId}
      and b.org_id = ${input.orgId}
      and b.enrolled = true
      and b.execution_generation = ${input.executionGeneration}
      and b.work_status not in ('withdrawn', 'settled')
    for key share of b
  `;
  if (!brief) return false;

  const targetIds = [...new Set(input.targetDocumentIds)];
  const [result] = await tx<{ inserted: boolean }[]>`
    with eligible_keys as (
      select
        d.id as document_id,
        d.materialization_generation,
        p.id as page_id,
        p.page_number,
        row_number() over (
          partition by d.id
          order by
            (length(regexp_replace(p.text, '[[:space:]]+', '', 'g')) >= ${MIN_CANDIDATE_NONSPACE_CHARS}) desc,
            p.page_number asc
        ) as slot
      from documents d
      join documents src
        on src.id = d.reused_from_document_id
       and src.org_id = d.org_id
       and src.purged_at is null
       and src.status not in ('failed', 'cancelled', 'pii_blocked')
       and coalesce((src.metadata->'pii'->>'blocked')::boolean, false) = false
       and coalesce((src.metadata->'pii'->>'redacted')::boolean, false) = false
       and coalesce((src.metadata->'pii'->>'reviewRequired')::boolean, false) = false
       and coalesce(src.metadata->'pii'->>'scope', 'none') = 'none'
      join document_pages p
        on p.document_id = d.id
       and p.run_id = ${input.runId}
      join document_pages src_p
        on src_p.document_id = src.id
       and src_p.page_number = p.page_number
       and src_p.text = p.text
      where d.id = any(${targetIds}::text[])
        and d.run_id = ${input.runId}
        and d.org_id = ${input.orgId}
        and d.superseded_at is null
        and d.purged_at is null
        and coalesce(d.source_materialization_blocked, false) = false
        and d.status not in ('failed', 'cancelled', 'pii_blocked')
        and length(btrim(p.text)) > 0
        and not exists (
          select 1
          from document_page_states ps
          where ps.document_id in (src.id, d.id)
            and ps.page_number = p.page_number
            and (ps.materialized_by = 'query' or ps.state = 'blocked-pii')
        )
    ),
    winners as (
      select ek.document_id, ek.materialization_generation, ek.page_id, ek.page_number, ek.slot, p.text
      from eligible_keys ek
      join document_pages p on p.id = ek.page_id
      where ek.slot <= 2
    ),
    inserted as (
      insert into project_run_brief_candidates (
        run_id,
        execution_generation,
        document_id,
        slot,
        page_id,
        page_number,
        text_sha256,
        materialization_generation,
        policy_fingerprint,
        pii_proof
      )
      select
        ${input.runId},
        ${input.executionGeneration},
        w.document_id,
        w.slot::smallint,
        w.page_id,
        w.page_number,
        encode(pg_catalog.sha256(convert_to(w.text, 'UTF8')), 'hex'),
        w.materialization_generation,
        ${input.policyFingerprint},
        ${tx.json(input.piiProof as unknown as JSONValue)}::jsonb
      from winners w
      on conflict do nothing
      returning 1
    )
    select exists (select 1 from inserted) as inserted
  `;
  return result?.inserted === true;
}

/**
 * Durable terminal completion wake called inside `completeRun`'s transaction.
 * Never overwrites `work_status = 'claimed'` and uses only columns granted to `docslurp_worker`.
 */
export async function markRunBriefCompleted(
  tx: SqlClient,
  input: { runId: string; executionGeneration: string | null | undefined; tablesPresent?: boolean },
): Promise<boolean> {
  if (!input.executionGeneration) return false;
  const present = input.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return false;
  const rows = await tx<{ run_id: string }[]>`
    update project_run_briefs
    set run_completed_at = clock_timestamp(),
        next_due_at = clock_timestamp(),
        pending_dirty = true,
        updated_at = clock_timestamp()
    where run_id = ${input.runId}
      and enrolled = true
      and execution_generation = ${input.executionGeneration}
      and work_status not in ('withdrawn', 'settled')
    returning run_id
  `;
  return rows.length > 0;
}

/**
 * Shared transactional withdrawal helper for one or more documents.
 *
 * Canonical lock order: locks ALL affected parent `project_run_briefs` rows ONCE in
 * `ORDER BY run_id ASC FOR UPDATE` (serializing strictly against concurrent candidate
 * producers taking `FOR KEY SHARE`), withdraws non-withdrawn briefs atomically, and THEN
 * deletes `project_run_brief_candidates` rows for those documents.
 */
export async function invalidateRunBriefsForDocuments(
  tx: SqlClient,
  documentIds: readonly string[],
  options?: { tablesPresent?: boolean },
): Promise<number> {
  const uniqueIds = [...new Set(documentIds.filter((id) => typeof id === "string" && id.length > 0))].sort();
  if (uniqueIds.length === 0) return 0;
  const present = options?.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return 0;

  const locked = await tx<{ run_id: string; work_status: string; pending_dirty: boolean }[]>`
    select b.run_id, b.work_status, b.pending_dirty
    from project_run_briefs b
    where b.run_id in (
      select d.run_id from documents d where d.id = any(${uniqueIds}::text[])
      union
      select c.run_id from project_run_brief_candidates c where c.document_id = any(${uniqueIds}::text[])
    )
    order by b.run_id asc
    for update
  `;

  const toWithdraw = locked
    .filter((row) => row.work_status !== "withdrawn" || row.pending_dirty)
    .map((row) => row.run_id);

  if (toWithdraw.length > 0) {
    await tx`
      update project_run_briefs
      set source_version = source_version + 1,
          delivery_revision = delivery_revision + 1,
          work_status = 'withdrawn',
          pending_dirty = false,
          brief = null,
          contributing_sources = '[]'::jsonb,
          scan_telemetry = '{}'::jsonb,
          claim_token = null,
          claimed_until = null,
          updated_at = clock_timestamp()
      where run_id = any(${toWithdraw}::text[])
    `;
  }

  await tx`
    delete from project_run_brief_candidates
    where document_id = any(${uniqueIds}::text[])
  `;

  return toWithdraw.length;
}

/** Single-document convenience wrapper around {@link invalidateRunBriefsForDocuments}. */
export async function invalidateRunBriefsForDocument(
  tx: SqlClient,
  documentId: string,
  options?: { tablesPresent?: boolean },
): Promise<number> {
  return invalidateRunBriefsForDocuments(tx, [documentId], options);
}

/**
 * Single ordered lock phase for terminal run transitions (`completeRun`, `failRun`):
 * collects every brief parent affected by `invalidateDocumentIds` plus `completeRunId`,
 * acquires ALL parent `FOR UPDATE` locks in one `ORDER BY run_id ASC` pass (preventing
 * opposite-order deadlocks across concurrent backfills/supersessions), withdraws and deletes
 * candidates for invalidated runs, and conditionally wakes `completeRunId` if not withdrawn.
 */
export async function settleTerminalRunBriefs(
  tx: SqlClient,
  input: {
    invalidateDocumentIds: readonly string[];
    completeRunId?: string | null;
    completeExecutionGeneration?: string | null;
    tablesPresent?: boolean;
  },
): Promise<{ withdrawnRuns: number; wokenCompletedRun: boolean }> {
  const uniqueDocIds = [
    ...new Set(input.invalidateDocumentIds.filter((id) => typeof id === "string" && id.length > 0)),
  ].sort();
  const completeRunId = input.completeRunId ?? null;
  if (uniqueDocIds.length === 0 && !completeRunId) {
    return { withdrawnRuns: 0, wokenCompletedRun: false };
  }
  const present = input.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return { withdrawnRuns: 0, wokenCompletedRun: false };

  const affectedRuns = uniqueDocIds.length > 0
    ? await tx<{ run_id: string }[]>`
        select distinct run_id from (
          select d.run_id from documents d where d.id = any(${uniqueDocIds}::text[])
          union
          select c.run_id from project_run_brief_candidates c where c.document_id = any(${uniqueDocIds}::text[])
        ) s
      `
    : [];
  const invalidateRunSet = new Set(affectedRuns.map((row) => row.run_id));
  const allTargetRunIds = [
    ...new Set([...invalidateRunSet, ...(completeRunId ? [completeRunId] : [])]),
  ].sort();

  let withdrawnRuns = 0;
  let wokenCompletedRun = false;

  if (allTargetRunIds.length > 0) {
    const locked = await tx<{
      run_id: string;
      enrolled: boolean;
      execution_generation: string;
      work_status: string;
      pending_dirty: boolean;
    }[]>`
      select run_id, enrolled, execution_generation, work_status, pending_dirty
      from project_run_briefs
      where run_id = any(${allTargetRunIds}::text[])
      order by run_id asc
      for update
    `;

    const toWithdraw = locked
      .filter((row) => invalidateRunSet.has(row.run_id) && (row.work_status !== "withdrawn" || row.pending_dirty))
      .map((row) => row.run_id);

    if (toWithdraw.length > 0) {
      await tx`
        update project_run_briefs
        set source_version = source_version + 1,
            delivery_revision = delivery_revision + 1,
            work_status = 'withdrawn',
            pending_dirty = false,
            brief = null,
            contributing_sources = '[]'::jsonb,
            scan_telemetry = '{}'::jsonb,
            claim_token = null,
            claimed_until = null,
            updated_at = clock_timestamp()
        where run_id = any(${toWithdraw}::text[])
      `;
      withdrawnRuns = toWithdraw.length;
    }

    if (uniqueDocIds.length > 0) {
      await tx`
        delete from project_run_brief_candidates
        where document_id = any(${uniqueDocIds}::text[])
      `;
    }

    if (completeRunId && input.completeExecutionGeneration && !invalidateRunSet.has(completeRunId)) {
      const target = locked.find((row) => row.run_id === completeRunId);
      if (
        target &&
        target.enrolled &&
        target.execution_generation === input.completeExecutionGeneration &&
        target.work_status !== "withdrawn" &&
        target.work_status !== "settled"
      ) {
        const woken = await tx<{ run_id: string }[]>`
          update project_run_briefs
          set run_completed_at = clock_timestamp(),
              next_due_at = clock_timestamp(),
              pending_dirty = true,
              updated_at = clock_timestamp()
          where run_id = ${completeRunId}
            and enrolled = true
            and execution_generation = ${input.completeExecutionGeneration}
            and work_status not in ('withdrawn', 'settled')
          returning run_id
        `;
        wokenCompletedRun = woken.length > 0;
      }
    }
  }

  return { withdrawnRuns, wokenCompletedRun };
}

/**
 * Transactional withdrawal by run ID (MUST be called inside an active transaction!).
 * Takes `FOR UPDATE` on `project_run_briefs` before deleting candidates so concurrent
 * candidate producers and drains serialize cleanly.
 */
export async function invalidateRunBriefForRun(
  tx: SqlClient,
  runId: string,
  options?: { tablesPresent?: boolean },
): Promise<number> {
  if (!runId) return 0;
  const present = options?.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return 0;

  const locked = await tx<{ run_id: string; work_status: string; pending_dirty: boolean }[]>`
    select run_id, work_status, pending_dirty
    from project_run_briefs
    where run_id = ${runId}
    for update
  `;

  let withdrawn = 0;
  if (locked.length > 0 && (locked[0]!.work_status !== "withdrawn" || locked[0]!.pending_dirty)) {
    await tx`
      update project_run_briefs
      set source_version = source_version + 1,
          delivery_revision = delivery_revision + 1,
          work_status = 'withdrawn',
          pending_dirty = false,
          brief = null,
          contributing_sources = '[]'::jsonb,
          scan_telemetry = '{}'::jsonb,
          claim_token = null,
          claimed_until = null,
          updated_at = clock_timestamp()
      where run_id = ${runId}
    `;
    withdrawn = 1;
  }

  await tx`
    delete from project_run_brief_candidates
    where run_id = ${runId}
  `;

  return withdrawn;
}

type NotifierState = {
  inFlight: boolean;
  pending: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};
const notifierStates = new WeakMap<object, NotifierState>();

/**
 * Per-pool coalesced best-effort `NOTIFY brief_queue` wake.
 * Bounds pool load to at most one in-flight notification + one pending coalesced bit
 * per 25ms window, preventing 10,000-file bursts from queueing 10,000 extra pool queries.
 */
export function notifyBriefQueue(sql: SqlClient): void {
  let state = notifierStates.get(sql);
  if (!state) {
    state = { inFlight: false, pending: false, timer: null };
    notifierStates.set(sql, state);
  }
  state.pending = true;
  if (state.inFlight || state.timer !== null) return;

  const flush = () => {
    if (!state) return;
    state.timer = null;
    if (!state.pending || state.inFlight) return;
    state.pending = false;
    state.inFlight = true;
    void sql`select pg_notify(${RUN_BRIEF_NOTIFY_CHANNEL}, '')`
      .catch(() => {
        // Best-effort wake; the synthesizer's durable sweep recovers missed notifications.
      })
      .finally(() => {
        if (!state) return;
        state.inFlight = false;
        if (state.pending && state.timer === null) {
          state.timer = setTimeout(flush, NOTIFY_COALESCE_MS);
          state.timer.unref?.();
        }
      });
  };

  state.timer = setTimeout(flush, NOTIFY_COALESCE_MS);
  state.timer.unref?.();
}
