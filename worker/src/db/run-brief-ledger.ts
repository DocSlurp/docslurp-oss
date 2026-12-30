import {
  RUN_BRIEF_NOTIFY_CHANNEL,
  runBriefPiiPolicyFingerprint,
  type PiiPolicy,
} from "@docslurp/shared";
import type { JSONValue, Sql } from "postgres";
import { createPiiTextScanner } from "../lib/pii-redaction.js";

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

export interface RecordRunBriefCandidatesResult {
  inserted: boolean;
  /** True when the run's brief cannot accept any further candidates in this execution (unenrolled/withdrawn/settled/paused). */
  stopTrying: boolean;
}

const MIN_CANDIDATE_NONSPACE_CHARS = 24;
const TABLE_ABSENT_RECHECK_MS = 5_000;
const NOTIFY_COALESCE_MS = 25;

type SqlClient = Sql<Record<string, unknown>>;

const tableProbeCache = new WeakMap<object, { present: boolean; checkedAt: number }>();
const tableProbeInFlight = new WeakMap<object, Promise<boolean>>();

/**
 * Checks whether the run-brief tables exist, cached per SQL client/pool.
 * Caches `true` permanently on a pool; for optional candidate writes rechecks `false` every 5s.
 * Mandatory invalidations pass `bypassNegativeCache: true` so a newly migrated table is never missed.
 */
export async function runBriefTablesPresent(
  client: SqlClient,
  options?: { bypassNegativeCache?: boolean },
): Promise<boolean> {
  const cached = tableProbeCache.get(client);
  if (cached) {
    if (cached.present) return true;
    if (!options?.bypassNegativeCache && Date.now() - cached.checkedAt < TABLE_ABSENT_RECHECK_MS) {
      return false;
    }
  }
  if (!options?.bypassNegativeCache) {
    const existing = tableProbeInFlight.get(client);
    if (existing) return existing;
  }

  const probe = (async () => {
    const [row] = await client<{ present: boolean }[]>`
      select to_regclass('public.project_run_briefs') is not null
        and to_regclass('public.project_run_brief_candidates') is not null as present
    `;
    const present = row?.present === true;
    tableProbeCache.set(client, { present, checkedAt: Date.now() });
    return present;
  })().finally(() => {
    if (tableProbeInFlight.get(client) === probe) {
      tableProbeInFlight.delete(client);
    }
  });

  if (!options?.bypassNegativeCache) {
    tableProbeInFlight.set(client, probe);
  }
  return probe;
}

/**
 * Single-pass bounded selector picking up to 2 earliest substantive cleared pages
 * and up to 2 earliest non-empty fallback pages. Avoids sorting or copying large
 * 20,000-page arrays in memory.
 */
export function selectBriefCandidatePagesDetailed(
  pages: readonly RunBriefCandidatePageInput[],
): { substantive: RunBriefCandidatePageInput[]; fallback: RunBriefCandidatePageInput[] } {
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

  return { substantive, fallback };
}

export function selectBriefCandidatePages(
  pages: readonly RunBriefCandidatePageInput[],
): RunBriefCandidatePageInput[] {
  const { substantive, fallback } = selectBriefCandidatePagesDetailed(pages);
  return substantive.length > 0 ? substantive : fallback;
}

/**
 * Inserts up to 2 cleared page pointers (slot 1..2) for a document inside the caller's
 * page-commit transaction. Locks parent `project_run_briefs` with `FOR KEY SHARE` (compatible
 * with ordinary `FOR NO KEY UPDATE` claims, serialized against `FOR UPDATE` withdrawal/rotation),
 * verifies live owning `documents`, `document_pages`, PII clearance, and policy fingerprint
 * inside PostgreSQL, computes SHA-256 from persisted `document_pages.text`, and returns whether
 * subsequent batches in the same execution can stop trying.
 */
export async function recordRunBriefCandidatesWithStatus(
  tx: SqlClient,
  input: RecordRunBriefCandidatesInput,
): Promise<RecordRunBriefCandidatesResult> {
  if (!input.orgId || !input.executionGeneration) return { inserted: false, stopTrying: true };
  const chosen = selectBriefCandidatePages(input.pages);
  if (chosen.length === 0) return { inserted: false, stopTrying: false };
  const present = input.tablesPresent ?? (await runBriefTablesPresent(tx));
  if (!present) return { inserted: false, stopTrying: true };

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
  if (!brief) return { inserted: false, stopTrying: true };

  const pageIds = chosen.map((p) => p.pageId);
  const pageNumbers = chosen.map((p) => p.pageNumber);
  const slots = chosen.map((_, i) => i + 1);
  const requireCompletedPiiScan = input.piiProof.mode === "pii-detect";
  const requireDeferredMap = input.piiProof.mode === "deferred-map";
  const scanToken = input.piiProof.scanToken;
  if (requireCompletedPiiScan && (!scanToken || scanToken.length === 0)) {
    return { inserted: false, stopTrying: true };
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
    join project_runs r
      on r.id = ${input.runId}
     and r.org_id = ${input.orgId}
     and r.execution_generation = ${input.executionGeneration}
     and r.control_state is null
     and public.docslurp_run_brief_pii_policy_fingerprint(r.pipeline) = ${input.policyFingerprint}
    join documents d
      on d.id = ${input.documentId}
     and d.run_id = r.id
     and d.org_id = r.org_id
     and d.superseded_at is null
     and d.purged_at is null
     and coalesce(d.source_materialization_blocked, false) = false
     and d.status not in ('failed', 'cancelled', 'pii_blocked')
    join document_pages p
      on p.id = v.page_id
     and p.document_id = d.id
     and p.run_id = r.id
     and p.page_number = v.page_number
    where length(btrim(p.text)) > 0
      and public.docslurp_doc_pii_page_clear(d.status, d.metadata, d.indexing_mode, p.page_number)
      and not exists (
        select 1
        from document_page_states ps
        where ps.document_id = d.id
          and ps.page_number = p.page_number
          and (ps.materialized_by = 'query' or ps.state = 'blocked-pii')
      )
      and (
        ${!requireDeferredMap}
        or (
          coalesce(d.indexing_mode, 'full') <> 'full'
          and exists (
            select 1 from document_maps m
            where m.document_id = d.id and m.run_id = r.id
          )
          and exists (
            select 1 from document_page_states ps
            where ps.document_id = d.id
              and ps.page_number = p.page_number
              and ps.state in ('parsed', 'indexed')
              and coalesce(ps.materialized_by, 'ingest') <> 'query'
          )
        )
      )
      and (
        ${!requireCompletedPiiScan}
        or (
          coalesce(d.pii_epoch, '') = ${scanToken}::text
          and exists (
            select 1
            from document_run_stage_states s
            where s.run_id = r.id
              and s.document_id = d.id
              and s.stage_name = 'pii-detect'
              and s.status = 'completed'
              and s.attempt_token = ${scanToken}::text
              and s.stats->'blocked' = 'false'::jsonb
              and s.stats->'redacted' = 'false'::jsonb
              and s.stats->'reviewRequired' = 'false'::jsonb
              and s.stats->>'withholding' in ('none', 'pages')
          )
          and not exists (
            select 1
            from document_run_stage_states pi
            where pi.run_id = r.id
              and pi.document_id = d.id
              and pi.stage_name = 'page-index'
              and pi.status = 'processing'
              and coalesce(pi.stats->'reused', 'false'::jsonb) is distinct from 'true'::jsonb
              and pi.pii_basis is distinct from ${scanToken}::text
          )
        )
      )
    on conflict do nothing
    returning page_id
  `;
  if (inserted.length > 0) {
    return { inserted: true, stopTrying: true };
  }
  // If this document already filled both slots in a prior batch/replay, stop probing on later batches.
  const [slotCheck] = await tx<{ filled: boolean }[]>`
    select count(*) >= 2 as filled
    from project_run_brief_candidates
    where run_id = ${input.runId}
      and execution_generation = ${input.executionGeneration}
      and document_id = ${input.documentId}
  `;
  return { inserted: false, stopTrying: slotCheck?.filled === true };
}

export async function recordRunBriefCandidates(
  tx: SqlClient,
  input: RecordRunBriefCandidatesInput,
): Promise<boolean> {
  const res = await recordRunBriefCandidatesWithStatus(tx, input);
  return res.inserted;
}

/**
 * Post-scan bounded candidate admission for a document whose `pii-detect` stage just completed
 * cleanly while persisted `document_pages` already exist (e.g. reused `page-index` checkpoint).
 * Scans the exact persisted page text with `createPiiTextScanner` under the run's live policy
 * before inserting up to 2 candidates; never reopens a withdrawn/settled brief.
 */
export async function recordPostScanRunBriefCandidates(
  tx: SqlClient,
  input: {
    orgId: string | null;
    runId: string;
    executionGeneration: string | null | undefined;
    documentId: string;
    scanToken: string | null | undefined;
    policy: PiiPolicy;
    tablesPresent?: boolean;
  },
): Promise<boolean> {
  if (!input.orgId || !input.executionGeneration || !input.policy.enabled || !input.scanToken) return false;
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

  // Skip immediately if this document already has candidate slots in this generation.
  const [existing] = await tx<{ has_any: boolean }[]>`
    select exists (
      select 1
      from project_run_brief_candidates
      where run_id = ${input.runId}
        and execution_generation = ${input.executionGeneration}
        and document_id = ${input.documentId}
    ) as has_any
  `;
  if (existing?.has_any) return false;

  // Fetch a small bounded sample of earliest non-query, non-blocked, metadata-cleared persisted pages.
  // When the document reused `page-index` (or carries a `reused_from_document_id` link), enforce the
  // full recursive reuse-ancestry provenance check (cycle/depth/missing-parent fail-closed, exact source
  // text equality, source & ancestor PII clearance, query-origin & blocked-pii exclusion, and affirmative
  // deferred-source origin) BEFORE applying LIMIT 16.
  const rows = await tx<{ page_id: string; page_number: number; text: string }[]>`
    with recursive reuse_ancestry as (
      select
        d.id as target_id,
        d.id as ancestor_id,
        d.reused_from_document_id as next_id,
        d.org_id,
        0 as depth,
        array[d.id]::text[] as visited,
        false as hit_cycle
      from documents d
      where d.id = ${input.documentId}
        and d.run_id = ${input.runId}
        and d.org_id = ${input.orgId}
      union all
      select
        ra.target_id,
        parent.id as ancestor_id,
        case when parent.id = any(ra.visited) then null else parent.reused_from_document_id end as next_id,
        parent.org_id,
        ra.depth + 1,
        ra.visited || parent.id,
        (parent.id = any(ra.visited)) as hit_cycle
      from reuse_ancestry ra
      join documents parent
        on parent.id = ra.next_id
       and parent.org_id = ra.org_id
      where ra.next_id is not null
        and not ra.hit_cycle
        and ra.depth < 32
    ),
    doc_is_reused as (
      select
        d.id as document_id,
        (d.reused_from_document_id is not null
          or exists (
            select 1 from document_run_stage_states st
            where st.run_id = d.run_id
              and st.document_id = d.id
              and st.stage_name = 'page-index'
              and st.stats->'reused' = 'true'::jsonb
          )) as is_reused
      from documents d
      where d.id = ${input.documentId}
        and d.run_id = ${input.runId}
        and d.org_id = ${input.orgId}
    ),
    broken_chain as (
      select distinct ra.target_id
      from reuse_ancestry ra
      left join reuse_ancestry child
        on child.target_id = ra.target_id
       and child.ancestor_id = ra.next_id
      left join document_run_stage_states st
        on ra.depth >= 1
       and ra.next_id is null
       and st.document_id = ra.ancestor_id
       and st.stage_name = 'page-index'
       and st.stats->'reused' = 'true'::jsonb
      where ra.hit_cycle
         or (ra.depth >= 32 and ra.next_id is not null)
         or (ra.next_id is not null and child.ancestor_id is null)
         or (ra.depth >= 1 and ra.next_id is null and st.document_id is not null)
    ),
    disallowed_pages as (
      select distinct ps.page_number
      from reuse_ancestry ra
      join document_page_states ps on ps.document_id = ra.ancestor_id
      where ps.materialized_by = 'query' or ps.state = 'blocked-pii'
    ),
    ancestor_docs as (
      select distinct
        ra.ancestor_id,
        anc.status as anc_status,
        anc.metadata as anc_metadata,
        anc.indexing_mode as anc_indexing_mode,
        anc.pii_epoch as anc_pii_epoch,
        anc.superseded_at as anc_superseded_at,
        anc.purged_at as anc_purged_at,
        coalesce(anc.source_materialization_blocked, false) as anc_blocked,
        anc_run.id as anc_run_id,
        (
          jsonb_typeof(anc.metadata) = 'object'
          and jsonb_typeof(anc.metadata->'pii') = 'object'
          and anc.metadata->'pii'->'scanPending' = 'true'::jsonb
        ) as anc_pii_scan_pending,
        (
          anc_run.id is not null
          and jsonb_typeof(anc_run.pipeline) = 'object'
          and jsonb_typeof(anc_run.pipeline->'piiPolicy') = 'object'
          and (anc_run.pipeline->'piiPolicy'->'enabled') = 'true'::jsonb
          and coalesce(anc_run.pipeline->'piiPolicy'->>'action', 'block_document') <> 'flag_for_review'
          and (anc_run.pipeline->'piiPolicy'->'patterns') is distinct from '[]'::jsonb
        ) as anc_withholding_policy
      from reuse_ancestry ra
      join documents anc on anc.id = ra.ancestor_id
      left join project_runs anc_run
        on anc_run.id = anc.run_id
       and anc_run.org_id = anc.org_id
      where ra.depth >= 1
    ),
    -- Evaluate each ancestor's pii-detect stage ONCE per ancestor (O(W), never per candidate page).
    -- Requires an explicitly true, internally consistent classification so missing fields, NULLs,
    -- non-empty withheldPages under withholding='none', or pii_epoch mismatch all fail closed.
    ancestor_stage_eval as (
      select
        ad.ancestor_id,
        count(ps.run_id) as stage_count,
        bool_or(
          ps.run_id is not null
          and (
            ps.status is distinct from 'completed'
            or jsonb_typeof(ps.stats) is distinct from 'object'
            or ps.stats->'blocked' is distinct from 'false'::jsonb
            or ps.stats->'redacted' is distinct from 'false'::jsonb
            or ps.stats->'reviewRequired' is distinct from 'false'::jsonb
            or (ad.anc_pii_epoch is not null and ps.attempt_token is distinct from ad.anc_pii_epoch)
            or not coalesce(
              (
                ps.stats->>'withholding' = 'none'
                and (
                  not (ps.stats ? 'withheldPages')
                  or ps.stats->'withheldPages' is null
                  or jsonb_typeof(ps.stats->'withheldPages') = 'null'
                  or (jsonb_typeof(ps.stats->'withheldPages') = 'array' and jsonb_array_length(ps.stats->'withheldPages') = 0)
                )
              )
              or (
                ps.stats->>'withholding' = 'pages'
                and jsonb_typeof(ad.anc_metadata) = 'object'
                and jsonb_typeof(ad.anc_metadata->'pii') = 'object'
                and ad.anc_metadata->'pii'->>'scope' = 'pages'
                and jsonb_typeof(ps.stats->'withheldPages') = 'array'
                and jsonb_array_length(ps.stats->'withheldPages') > 0
                and not exists (
                  select 1
                  from jsonb_array_elements(ps.stats->'withheldPages') as wp
                  where jsonb_typeof(wp) is distinct from 'number'
                     or wp::text !~ '^[1-9][0-9]{0,8}$'
                )
              ),
              false
            )
          )
        ) as has_invalid_stage
      from ancestor_docs ad
      left join document_run_stage_states ps
        on ps.run_id = ad.anc_run_id
       and ps.document_id = ad.ancestor_id
       and ps.stage_name = 'pii-detect'
      group by ad.ancestor_id
    ),
    disallowed_ancestor_docs as (
      select distinct ad.ancestor_id
      from ancestor_docs ad
      left join ancestor_stage_eval ase on ase.ancestor_id = ad.ancestor_id
      where ad.anc_run_id is null
         or ad.anc_superseded_at is not null
         or ad.anc_purged_at is not null
         or ad.anc_blocked = true
         or ad.anc_status in ('failed', 'cancelled', 'pii_blocked')
         or coalesce(ase.has_invalid_stage, false) = true
         or (
           ad.anc_withholding_policy
           and coalesce(ad.anc_indexing_mode, 'full') = 'full'
           and coalesce(ase.stage_count, 0) = 0
         )
         or (
           ad.anc_withholding_policy
           and coalesce(ad.anc_indexing_mode, 'full') <> 'full'
           and (ad.anc_metadata is null or not (ad.anc_metadata ? 'pii') or ad.anc_metadata->'pii' is null or jsonb_typeof(ad.anc_metadata->'pii') = 'null')
           and coalesce(ase.stage_count, 0) = 0
         )
         or (
           ad.anc_metadata is not null
           and jsonb_typeof(ad.anc_metadata) is distinct from 'object'
         )
         or (
           ad.anc_metadata is not null
           and ad.anc_metadata ? 'pii'
           and ad.anc_metadata->'pii' is not null
           and jsonb_typeof(ad.anc_metadata->'pii') <> 'null'
           and (
             jsonb_typeof(ad.anc_metadata) is distinct from 'object'
             or jsonb_typeof(ad.anc_metadata->'pii') is distinct from 'object'
             or ((ad.anc_metadata->'pii' ? 'blocked') and ad.anc_metadata->'pii'->'blocked' is distinct from 'false'::jsonb and ad.anc_metadata->'pii'->'blocked' is distinct from 'null'::jsonb)
             or ((ad.anc_metadata->'pii' ? 'redacted') and ad.anc_metadata->'pii'->'redacted' is distinct from 'false'::jsonb and ad.anc_metadata->'pii'->'redacted' is distinct from 'null'::jsonb)
             or ((ad.anc_metadata->'pii' ? 'reviewRequired') and ad.anc_metadata->'pii'->'reviewRequired' is distinct from 'false'::jsonb and ad.anc_metadata->'pii'->'reviewRequired' is distinct from 'null'::jsonb)
             or ((ad.anc_metadata->'pii' ? 'scope') and jsonb_typeof(ad.anc_metadata->'pii'->'scope') not in ('null', 'string'))
             or coalesce(ad.anc_metadata->'pii'->>'scope', 'none') not in ('none', 'pages')
             -- Exact parity with docslurp_doc_pii_page_clear / piiWithholding: ANY presence of withheldPages under scope='none' (even [] or null) rejects.
             or (
               coalesce(ad.anc_metadata->'pii'->>'scope', 'none') = 'none'
               and (ad.anc_metadata->'pii' ? 'withheldPages')
             )
             or (
               coalesce(ad.anc_metadata->'pii'->>'scope', 'none') = 'pages'
               and (
                 not (ad.anc_metadata->'pii' ? 'withheldPages')
                 or jsonb_typeof(ad.anc_metadata->'pii'->'withheldPages') is distinct from 'array'
                 or jsonb_array_length(ad.anc_metadata->'pii'->'withheldPages') = 0
                 or exists (
                   select 1
                   from jsonb_array_elements(ad.anc_metadata->'pii'->'withheldPages') as wp
                   where jsonb_typeof(wp) is distinct from 'number'
                      or wp::text !~ '^[1-9][0-9]{0,8}$'
                 )
               )
             )
             or ((ad.anc_metadata->'pii' ? 'scanPending') and jsonb_typeof(ad.anc_metadata->'pii'->'scanPending') not in ('boolean', 'null'))
             or ((ad.anc_metadata->'pii' ? 'scanComplete') and jsonb_typeof(ad.anc_metadata->'pii'->'scanComplete') not in ('boolean', 'null'))
             -- Unmarked deferred outcome (neither scanPending=true nor scanComplete=true) withholds all pages.
             or (
               coalesce(ad.anc_indexing_mode, 'full') <> 'full'
               and ad.anc_metadata->'pii'->'scanPending' is distinct from 'true'::jsonb
               and ad.anc_metadata->'pii'->'scanComplete' is distinct from 'true'::jsonb
             )
             -- Across ALL indexing modes (full and deferred), scanPending=true requires a scannedPages array.
             or (
               ad.anc_metadata->'pii'->'scanPending' = 'true'::jsonb
               and (
                 not (ad.anc_metadata->'pii' ? 'scannedPages')
                 or jsonb_typeof(ad.anc_metadata->'pii'->'scannedPages') is distinct from 'array'
               )
             )
           )
         )
    ),
    ancestor_withheld_pages as (
      select ad.ancestor_id, (wp::text)::integer as page_number
      from ancestor_docs ad
      cross join lateral jsonb_array_elements(ad.anc_metadata->'pii'->'withheldPages') as wp
      where not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and jsonb_typeof(ad.anc_metadata) = 'object'
        and jsonb_typeof(ad.anc_metadata->'pii') = 'object'
        and ad.anc_metadata->'pii'->>'scope' = 'pages'
        and jsonb_typeof(ad.anc_metadata->'pii'->'withheldPages') = 'array'
        and jsonb_typeof(wp) = 'number'
        and wp::text ~ '^[1-9][0-9]{0,8}$'
      union
      select ad.ancestor_id, (wp::text)::integer as page_number
      from ancestor_docs ad
      join document_run_stage_states ps
        on ps.run_id = ad.anc_run_id
       and ps.document_id = ad.ancestor_id
       and ps.stage_name = 'pii-detect'
      cross join lateral jsonb_array_elements(ps.stats->'withheldPages') as wp
      where not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and ps.status = 'completed'
        and jsonb_typeof(ps.stats) = 'object'
        and ps.stats->>'withholding' = 'pages'
        and jsonb_typeof(ps.stats->'withheldPages') = 'array'
        and jsonb_typeof(wp) = 'number'
        and wp::text ~ '^[1-9][0-9]{0,8}$'
    ),
    ancestor_deferred_scanned_pages as (
      select ad.ancestor_id, (sp::text)::integer as page_number
      from ancestor_docs ad
      cross join lateral jsonb_array_elements(ad.anc_metadata->'pii'->'scannedPages') as sp
      where not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and ad.anc_pii_scan_pending
        and jsonb_typeof(ad.anc_metadata->'pii'->'scannedPages') = 'array'
        and jsonb_typeof(sp) = 'number'
        and sp::text ~ '^[1-9][0-9]{0,8}$'
    ),
    disallowed_ancestor_pii as (
      select distinct p.page_number
      from reuse_ancestry ra
      join disallowed_ancestor_docs dad on dad.ancestor_id = ra.ancestor_id
      join document_pages p on p.document_id = ra.target_id and p.run_id = ${input.runId}
      where ra.depth >= 1
      union
      select distinct awp.page_number
      from reuse_ancestry ra
      join ancestor_withheld_pages awp on awp.ancestor_id = ra.ancestor_id
      where ra.depth >= 1
      union
      select distinct p.page_number
      from reuse_ancestry ra
      join ancestor_docs ad on ad.ancestor_id = ra.ancestor_id
      join document_pages p on p.document_id = ra.target_id and p.run_id = ${input.runId}
      where ra.depth >= 1
        and (ad.anc_pii_scan_pending or coalesce(ad.anc_indexing_mode, 'full') <> 'full')
        and not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and (
          (
            ad.anc_pii_scan_pending
            and not exists (
              select 1
              from ancestor_deferred_scanned_pages adsp
              where adsp.ancestor_id = ad.ancestor_id
                and adsp.page_number = p.page_number
            )
          )
          or (
            coalesce(ad.anc_indexing_mode, 'full') <> 'full'
            and not exists (
              select 1
              from document_page_states ps_def
              where ps_def.document_id = ad.ancestor_id
                and ps_def.page_number = p.page_number
                and ps_def.materialized_by in ('ingest', 'full-index')
                and ps_def.state in ('parsed', 'indexed')
            )
          )
        )
    )
    select p.id as page_id, p.page_number, p.text
    from documents d
    join doc_is_reused dir on dir.document_id = d.id
    join document_pages p
      on p.document_id = d.id
     and p.run_id = ${input.runId}
    left join documents src
      on src.id = d.reused_from_document_id
     and src.org_id = d.org_id
    left join document_pages src_p
      on src_p.document_id = src.id
     and src_p.page_number = p.page_number
     and src_p.text = p.text
    left join broken_chain bc on bc.target_id = d.id
    where d.id = ${input.documentId}
      and d.run_id = ${input.runId}
      and d.org_id = ${input.orgId}
      and d.superseded_at is null
      and d.purged_at is null
      and coalesce(d.source_materialization_blocked, false) = false
      and d.status not in ('failed', 'cancelled', 'pii_blocked')
      and length(btrim(p.text)) > 0
      and public.docslurp_doc_pii_page_clear(d.status, d.metadata, d.indexing_mode, p.page_number)
      and p.page_number not in (
        select dp.page_number
        from disallowed_pages dp
        where dp.page_number is not null
      )
      and (
        not dir.is_reused
        or (
          bc.target_id is null
          and p.page_number not in (
            select dap.page_number
            from disallowed_ancestor_pii dap
            where dap.page_number is not null
          )
          and src.id is not null
          and src_p.id is not null
          and (
            coalesce(src.indexing_mode, 'full') = 'full'
            or exists (
              select 1
              from document_page_states ps
              where ps.document_id = src.id
                and ps.page_number = p.page_number
                and ps.materialized_by in ('ingest', 'full-index')
                and ps.state in ('parsed', 'indexed')
            )
          )
        )
      )
    order by p.page_number asc
    limit 16
  `;
  if (rows.length === 0) return false;

  // Scan the exact persisted page text bytes directly under the run's live PII policy before admission.
  const scanner = input.policy.patterns.length > 0
    ? createPiiTextScanner(input.policy.patterns, input.policy.allowlistPatterns)
    : null;
  const clearedPages: RunBriefCandidatePageInput[] = [];
  for (const row of rows) {
    if (scanner && scanner(row.text, row.page_number).matches.length > 0) continue;
    clearedPages.push({ pageId: row.page_id, pageNumber: row.page_number, text: row.text });
  }
  if (clearedPages.length === 0) return false;

  return recordRunBriefCandidates(tx, {
    orgId: input.orgId,
    runId: input.runId,
    executionGeneration: input.executionGeneration,
    documentId: input.documentId,
    pages: clearedPages,
    policyFingerprint: runBriefPiiPolicyFingerprint(input.policy),
    piiProof: {
      mode: "pii-detect",
      scanToken: input.scanToken,
      coverageType: "full_scan",
      clearedAt: new Date().toISOString(),
    },
    tablesPresent: present,
  });
}

/**
 * Single set-based SQL insertion of up to 2 cleared candidates per newly copied target document
 * during `seedReusedStageOutputs` (zero page text transferred over the wire, O(1) round trips).
 * Verifies BOTH source and target PII clearance, non-blocked/non-superseded status, exact page
 * text equality, and full recursive `reused_from_document_id` ancestry for query-origin / blocked
 * exclusion (declining broken-chain or unverified deferred reuse).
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
    with recursive reuse_ancestry as (
      select
        d.id as target_id,
        d.id as ancestor_id,
        d.reused_from_document_id as next_id,
        d.org_id,
        0 as depth,
        array[d.id]::text[] as visited,
        false as hit_cycle
      from documents d
      where d.id = any(${targetIds}::text[])
        and d.run_id = ${input.runId}
        and d.org_id = ${input.orgId}
      union all
      select
        ra.target_id,
        parent.id as ancestor_id,
        case when parent.id = any(ra.visited) then null else parent.reused_from_document_id end as next_id,
        parent.org_id,
        ra.depth + 1,
        ra.visited || parent.id,
        (parent.id = any(ra.visited)) as hit_cycle
      from reuse_ancestry ra
      join documents parent
        on parent.id = ra.next_id
       and parent.org_id = ra.org_id
      where ra.next_id is not null
        and not ra.hit_cycle
        and ra.depth < 32
    ),
    -- Fail closed if any chain hits a cycle, exceeds depth 32 without reaching a root,
    -- points to a missing/cross-org parent, or terminates at an ancestor whose page-index was itself reused.
    broken_chain as (
      select distinct ra.target_id
      from reuse_ancestry ra
      left join reuse_ancestry child
        on child.target_id = ra.target_id
       and child.ancestor_id = ra.next_id
      left join document_run_stage_states st
        on ra.depth >= 1
       and ra.next_id is null
       and st.document_id = ra.ancestor_id
       and st.stage_name = 'page-index'
       and st.stats->'reused' = 'true'::jsonb
      where ra.hit_cycle
         or (ra.depth >= 32 and ra.next_id is not null)
         or (ra.next_id is not null and child.ancestor_id is null)
         or (ra.depth >= 1 and ra.next_id is null and st.document_id is not null)
    ),
    -- Compute all disallowed (target_id, page_number) pairs ONCE via hash join instead of correlated scans.
    disallowed_pages as (
      select distinct ra.target_id, ps.page_number
      from reuse_ancestry ra
      join document_page_states ps
        on ps.document_id = ra.ancestor_id
      where ps.materialized_by = 'query' or ps.state = 'blocked-pii'
    ),
    ancestor_docs as (
      select distinct
        ra.ancestor_id,
        anc.status as anc_status,
        anc.metadata as anc_metadata,
        anc.indexing_mode as anc_indexing_mode,
        anc.pii_epoch as anc_pii_epoch,
        anc.superseded_at as anc_superseded_at,
        anc.purged_at as anc_purged_at,
        coalesce(anc.source_materialization_blocked, false) as anc_blocked,
        anc_run.id as anc_run_id,
        (
          jsonb_typeof(anc.metadata) = 'object'
          and jsonb_typeof(anc.metadata->'pii') = 'object'
          and anc.metadata->'pii'->'scanPending' = 'true'::jsonb
        ) as anc_pii_scan_pending,
        (
          anc_run.id is not null
          and jsonb_typeof(anc_run.pipeline) = 'object'
          and jsonb_typeof(anc_run.pipeline->'piiPolicy') = 'object'
          and (anc_run.pipeline->'piiPolicy'->'enabled') = 'true'::jsonb
          and coalesce(anc_run.pipeline->'piiPolicy'->>'action', 'block_document') <> 'flag_for_review'
          and (anc_run.pipeline->'piiPolicy'->'patterns') is distinct from '[]'::jsonb
        ) as anc_withholding_policy
      from reuse_ancestry ra
      join documents anc on anc.id = ra.ancestor_id
      left join project_runs anc_run
        on anc_run.id = anc.run_id
       and anc_run.org_id = anc.org_id
      where ra.depth >= 1
    ),
    ancestor_stage_eval as (
      select
        ad.ancestor_id,
        count(ps.run_id) as stage_count,
        bool_or(
          ps.run_id is not null
          and (
            ps.status is distinct from 'completed'
            or jsonb_typeof(ps.stats) is distinct from 'object'
            or ps.stats->'blocked' is distinct from 'false'::jsonb
            or ps.stats->'redacted' is distinct from 'false'::jsonb
            or ps.stats->'reviewRequired' is distinct from 'false'::jsonb
            or (ad.anc_pii_epoch is not null and ps.attempt_token is distinct from ad.anc_pii_epoch)
            or not coalesce(
              (
                ps.stats->>'withholding' = 'none'
                and (
                  not (ps.stats ? 'withheldPages')
                  or ps.stats->'withheldPages' is null
                  or jsonb_typeof(ps.stats->'withheldPages') = 'null'
                  or (jsonb_typeof(ps.stats->'withheldPages') = 'array' and jsonb_array_length(ps.stats->'withheldPages') = 0)
                )
              )
              or (
                ps.stats->>'withholding' = 'pages'
                and jsonb_typeof(ad.anc_metadata) = 'object'
                and jsonb_typeof(ad.anc_metadata->'pii') = 'object'
                and ad.anc_metadata->'pii'->>'scope' = 'pages'
                and jsonb_typeof(ps.stats->'withheldPages') = 'array'
                and jsonb_array_length(ps.stats->'withheldPages') > 0
                and not exists (
                  select 1
                  from jsonb_array_elements(ps.stats->'withheldPages') as wp
                  where jsonb_typeof(wp) is distinct from 'number'
                     or wp::text !~ '^[1-9][0-9]{0,8}$'
                )
              ),
              false
            )
          )
        ) as has_invalid_stage
      from ancestor_docs ad
      left join document_run_stage_states ps
        on ps.run_id = ad.anc_run_id
       and ps.document_id = ad.ancestor_id
       and ps.stage_name = 'pii-detect'
      group by ad.ancestor_id
    ),
    disallowed_ancestor_docs as (
      select distinct ad.ancestor_id
      from ancestor_docs ad
      left join ancestor_stage_eval ase on ase.ancestor_id = ad.ancestor_id
      where ad.anc_run_id is null
         or ad.anc_superseded_at is not null
         or ad.anc_purged_at is not null
         or ad.anc_blocked = true
         or ad.anc_status in ('failed', 'cancelled', 'pii_blocked')
         or coalesce(ase.has_invalid_stage, false) = true
         or (
           ad.anc_withholding_policy
           and coalesce(ad.anc_indexing_mode, 'full') = 'full'
           and coalesce(ase.stage_count, 0) = 0
         )
         or (
           ad.anc_withholding_policy
           and coalesce(ad.anc_indexing_mode, 'full') <> 'full'
           and (ad.anc_metadata is null or not (ad.anc_metadata ? 'pii') or ad.anc_metadata->'pii' is null or jsonb_typeof(ad.anc_metadata->'pii') = 'null')
           and coalesce(ase.stage_count, 0) = 0
         )
         or (
           ad.anc_metadata is not null
           and jsonb_typeof(ad.anc_metadata) is distinct from 'object'
         )
         or (
           ad.anc_metadata is not null
           and ad.anc_metadata ? 'pii'
           and ad.anc_metadata->'pii' is not null
           and jsonb_typeof(ad.anc_metadata->'pii') <> 'null'
           and (
             jsonb_typeof(ad.anc_metadata) is distinct from 'object'
             or jsonb_typeof(ad.anc_metadata->'pii') is distinct from 'object'
             or ((ad.anc_metadata->'pii' ? 'blocked') and ad.anc_metadata->'pii'->'blocked' is distinct from 'false'::jsonb and ad.anc_metadata->'pii'->'blocked' is distinct from 'null'::jsonb)
             or ((ad.anc_metadata->'pii' ? 'redacted') and ad.anc_metadata->'pii'->'redacted' is distinct from 'false'::jsonb and ad.anc_metadata->'pii'->'redacted' is distinct from 'null'::jsonb)
             or ((ad.anc_metadata->'pii' ? 'reviewRequired') and ad.anc_metadata->'pii'->'reviewRequired' is distinct from 'false'::jsonb and ad.anc_metadata->'pii'->'reviewRequired' is distinct from 'null'::jsonb)
             or ((ad.anc_metadata->'pii' ? 'scope') and jsonb_typeof(ad.anc_metadata->'pii'->'scope') not in ('null', 'string'))
             or coalesce(ad.anc_metadata->'pii'->>'scope', 'none') not in ('none', 'pages')
             -- Exact parity with docslurp_doc_pii_page_clear / piiWithholding: ANY presence of withheldPages under scope='none' (even [] or null) rejects.
             or (
               coalesce(ad.anc_metadata->'pii'->>'scope', 'none') = 'none'
               and (ad.anc_metadata->'pii' ? 'withheldPages')
             )
             or (
               coalesce(ad.anc_metadata->'pii'->>'scope', 'none') = 'pages'
               and (
                 not (ad.anc_metadata->'pii' ? 'withheldPages')
                 or jsonb_typeof(ad.anc_metadata->'pii'->'withheldPages') is distinct from 'array'
                 or jsonb_array_length(ad.anc_metadata->'pii'->'withheldPages') = 0
                 or exists (
                   select 1
                   from jsonb_array_elements(ad.anc_metadata->'pii'->'withheldPages') as wp
                   where jsonb_typeof(wp) is distinct from 'number'
                      or wp::text !~ '^[1-9][0-9]{0,8}$'
                 )
               )
             )
             or ((ad.anc_metadata->'pii' ? 'scanPending') and jsonb_typeof(ad.anc_metadata->'pii'->'scanPending') not in ('boolean', 'null'))
             or ((ad.anc_metadata->'pii' ? 'scanComplete') and jsonb_typeof(ad.anc_metadata->'pii'->'scanComplete') not in ('boolean', 'null'))
             -- Unmarked deferred outcome (neither scanPending=true nor scanComplete=true) withholds all pages.
             or (
               coalesce(ad.anc_indexing_mode, 'full') <> 'full'
               and ad.anc_metadata->'pii'->'scanPending' is distinct from 'true'::jsonb
               and ad.anc_metadata->'pii'->'scanComplete' is distinct from 'true'::jsonb
             )
             -- Across ALL indexing modes (full and deferred), scanPending=true requires a scannedPages array.
             or (
               ad.anc_metadata->'pii'->'scanPending' = 'true'::jsonb
               and (
                 not (ad.anc_metadata->'pii' ? 'scannedPages')
                 or jsonb_typeof(ad.anc_metadata->'pii'->'scannedPages') is distinct from 'array'
               )
             )
           )
         )
    ),
    ancestor_withheld_pages as (
      select ad.ancestor_id, (wp::text)::integer as page_number
      from ancestor_docs ad
      cross join lateral jsonb_array_elements(ad.anc_metadata->'pii'->'withheldPages') as wp
      where not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and jsonb_typeof(ad.anc_metadata) = 'object'
        and jsonb_typeof(ad.anc_metadata->'pii') = 'object'
        and ad.anc_metadata->'pii'->>'scope' = 'pages'
        and jsonb_typeof(ad.anc_metadata->'pii'->'withheldPages') = 'array'
        and jsonb_typeof(wp) = 'number'
        and wp::text ~ '^[1-9][0-9]{0,8}$'
      union
      select ad.ancestor_id, (wp::text)::integer as page_number
      from ancestor_docs ad
      join document_run_stage_states ps
        on ps.run_id = ad.anc_run_id
       and ps.document_id = ad.ancestor_id
       and ps.stage_name = 'pii-detect'
      cross join lateral jsonb_array_elements(ps.stats->'withheldPages') as wp
      where not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and ps.status = 'completed'
        and jsonb_typeof(ps.stats) = 'object'
        and ps.stats->>'withholding' = 'pages'
        and jsonb_typeof(ps.stats->'withheldPages') = 'array'
        and jsonb_typeof(wp) = 'number'
        and wp::text ~ '^[1-9][0-9]{0,8}$'
    ),
    ancestor_deferred_scanned_pages as (
      select ad.ancestor_id, (sp::text)::integer as page_number
      from ancestor_docs ad
      cross join lateral jsonb_array_elements(ad.anc_metadata->'pii'->'scannedPages') as sp
      where not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and ad.anc_pii_scan_pending
        and jsonb_typeof(ad.anc_metadata->'pii'->'scannedPages') = 'array'
        and jsonb_typeof(sp) = 'number'
        and sp::text ~ '^[1-9][0-9]{0,8}$'
    ),
    disallowed_ancestor_pii as (
      select distinct ra.target_id, p.page_number
      from reuse_ancestry ra
      join disallowed_ancestor_docs dad on dad.ancestor_id = ra.ancestor_id
      join document_pages p on p.document_id = ra.target_id and p.run_id = ${input.runId}
      where ra.depth >= 1
      union
      select distinct ra.target_id, awp.page_number
      from reuse_ancestry ra
      join ancestor_withheld_pages awp on awp.ancestor_id = ra.ancestor_id
      where ra.depth >= 1
      union
      select distinct ra.target_id, p.page_number
      from reuse_ancestry ra
      join ancestor_docs ad on ad.ancestor_id = ra.ancestor_id
      join document_pages p on p.document_id = ra.target_id and p.run_id = ${input.runId}
      where ra.depth >= 1
        and (ad.anc_pii_scan_pending or coalesce(ad.anc_indexing_mode, 'full') <> 'full')
        and not exists (select 1 from disallowed_ancestor_docs dad where dad.ancestor_id = ad.ancestor_id)
        and (
          (
            ad.anc_pii_scan_pending
            and not exists (
              select 1
              from ancestor_deferred_scanned_pages adsp
              where adsp.ancestor_id = ad.ancestor_id
                and adsp.page_number = p.page_number
            )
          )
          or (
            coalesce(ad.anc_indexing_mode, 'full') <> 'full'
            and not exists (
              select 1
              from document_page_states ps_def
              where ps_def.document_id = ad.ancestor_id
                and ps_def.page_number = p.page_number
                and ps_def.materialized_by in ('ingest', 'full-index')
                and ps_def.state in ('parsed', 'indexed')
            )
          )
        )
    ),
    deferred_verified_pages as (
      select distinct d.id as document_id, ps.page_number
      from documents d
      join documents src on src.id = d.reused_from_document_id and src.org_id = d.org_id
      join document_page_states ps on ps.document_id = src.id
      where d.id = any(${targetIds}::text[])
        and d.run_id = ${input.runId}
        and d.org_id = ${input.orgId}
        and coalesce(src.indexing_mode, 'full') <> 'full'
        and ps.materialized_by in ('ingest', 'full-index')
        and ps.state in ('parsed', 'indexed')
    ),
    eligible_raw as (
      select
        d.id as document_id,
        d.materialization_generation,
        p.id as page_id,
        p.page_number,
        (length(regexp_replace(p.text, '[[:space:]]+', '', 'g')) >= ${MIN_CANDIDATE_NONSPACE_CHARS}) as is_substantive
      from documents d
      join project_runs r
        on r.id = d.run_id
       and r.org_id = d.org_id
       and r.execution_generation = ${input.executionGeneration}
       and public.docslurp_run_brief_pii_policy_fingerprint(r.pipeline) = ${input.policyFingerprint}
      join documents src
        on src.id = d.reused_from_document_id
       and src.org_id = d.org_id
       and src.superseded_at is null
       and src.purged_at is null
       and coalesce(src.source_materialization_blocked, false) = false
       and src.status not in ('failed', 'cancelled', 'pii_blocked')
      join document_pages p
        on p.document_id = d.id
       and p.run_id = ${input.runId}
      join document_pages src_p
        on src_p.document_id = src.id
       and src_p.page_number = p.page_number
       and src_p.text = p.text
      left join broken_chain bc on bc.target_id = d.id
      left join deferred_verified_pages dvp on dvp.document_id = d.id and dvp.page_number = p.page_number
      where d.id = any(${targetIds}::text[])
        and d.run_id = ${input.runId}
        and d.org_id = ${input.orgId}
        and d.superseded_at is null
        and d.purged_at is null
        and coalesce(d.source_materialization_blocked, false) = false
        and d.status not in ('failed', 'cancelled', 'pii_blocked')
        and bc.target_id is null
        -- Composite NOT IN (with explicit IS NOT NULL guards) forces a 2-key lookup on
        -- (target_id, page_number) instead of a target_id-only Merge Anti Join with quadratic filter.
        and (d.id, p.page_number) not in (
          select dp.target_id, dp.page_number
          from disallowed_pages dp
          where dp.target_id is not null and dp.page_number is not null
        )
        and (d.id, p.page_number) not in (
          select dap.target_id, dap.page_number
          from disallowed_ancestor_pii dap
          where dap.target_id is not null and dap.page_number is not null
        )
        and length(btrim(p.text)) > 0
        and public.docslurp_doc_pii_page_clear(d.status, d.metadata, d.indexing_mode, p.page_number)
        and (coalesce(src.indexing_mode, 'full') = 'full' or dvp.document_id is not null)
    ),
    eligible_marked as (
      select
        er.document_id,
        er.materialization_generation,
        er.page_id,
        er.page_number,
        er.is_substantive,
        bool_or(er.is_substantive) over (partition by er.document_id) as has_substantive
      from eligible_raw er
    ),
    eligible_keys as (
      select
        em.document_id,
        em.materialization_generation,
        em.page_id,
        em.page_number,
        row_number() over (
          partition by em.document_id
          order by em.page_number asc
        ) as slot
      from eligible_marked em
      where (not em.has_substantive) or em.is_substantive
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
  const present = input.tablesPresent ?? (await runBriefTablesPresent(tx, { bypassNegativeCache: true }));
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
 * Always bypasses negative table-presence caching so mandatory withdrawals never skip newly migrated tables.
 */
export async function invalidateRunBriefsForDocuments(
  tx: SqlClient,
  documentIds: readonly string[],
  options?: { tablesPresent?: boolean; orgId?: string | null; nowait?: boolean },
): Promise<number> {
  const uniqueIds = [...new Set(documentIds.filter((id) => typeof id === "string" && id.length > 0))].sort();
  if (uniqueIds.length === 0) return 0;
  const present =
    options?.tablesPresent === true
      ? true
      : await runBriefTablesPresent(tx, { bypassNegativeCache: true });
  if (!present) return 0;

  const orgScope = options?.orgId ?? null;
  const lockClause = options?.nowait ? tx`for update nowait` : tx`for update`;

  const locked = orgScope
    ? await tx<{ run_id: string; work_status: string; pending_dirty: boolean }[]>`
        select b.run_id, b.work_status, b.pending_dirty
        from project_run_briefs b
        where b.org_id = ${orgScope}
          and b.run_id in (
            select d.run_id from documents d where d.id = any(${uniqueIds}::text[]) and d.org_id = ${orgScope}
            union
            select c.run_id from project_run_brief_candidates c where c.document_id = any(${uniqueIds}::text[])
          )
        order by b.run_id asc
        ${lockClause}
      `
    : await tx<{ run_id: string; work_status: string; pending_dirty: boolean }[]>`
        select b.run_id, b.work_status, b.pending_dirty
        from project_run_briefs b
        where b.run_id in (
          select d.run_id from documents d where d.id = any(${uniqueIds}::text[])
          union
          select c.run_id from project_run_brief_candidates c where c.document_id = any(${uniqueIds}::text[])
        )
        order by b.run_id asc
        ${lockClause}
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

  if (orgScope) {
    await tx`
      delete from project_run_brief_candidates c
      using project_run_briefs b
      where c.run_id = b.run_id
        and b.org_id = ${orgScope}
        and c.document_id = any(${uniqueIds}::text[])
    `;
  } else {
    await tx`
      delete from project_run_brief_candidates
      where document_id = any(${uniqueIds}::text[])
    `;
  }

  return toWithdraw.length;
}

/** Single-document convenience wrapper around {@link invalidateRunBriefsForDocuments}. */
export async function invalidateRunBriefsForDocument(
  tx: SqlClient,
  documentId: string,
  options?: { tablesPresent?: boolean; orgId?: string | null; nowait?: boolean },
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
    orgId?: string | null;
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
  const present =
    input.tablesPresent === true
      ? true
      : await runBriefTablesPresent(tx, { bypassNegativeCache: true });
  if (!present) return { withdrawnRuns: 0, wokenCompletedRun: false };

  const orgScope = input.orgId ?? null;
  const affectedRuns = uniqueDocIds.length > 0
    ? orgScope
      ? await tx<{ run_id: string }[]>`
          select distinct run_id from (
            select d.run_id from documents d where d.id = any(${uniqueDocIds}::text[]) and d.org_id = ${orgScope}
            union
            select c.run_id from project_run_brief_candidates c
            join project_run_briefs b on b.run_id = c.run_id and b.org_id = ${orgScope}
            where c.document_id = any(${uniqueDocIds}::text[])
          ) s
        `
      : await tx<{ run_id: string }[]>`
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
    const locked = orgScope
      ? await tx<{
          run_id: string;
          enrolled: boolean;
          execution_generation: string;
          work_status: string;
          pending_dirty: boolean;
        }[]>`
          select run_id, enrolled, execution_generation, work_status, pending_dirty
          from project_run_briefs
          where run_id = any(${allTargetRunIds}::text[])
            and org_id = ${orgScope}
          order by run_id asc
          for update
        `
      : await tx<{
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
      if (orgScope) {
        await tx`
          delete from project_run_brief_candidates c
          using project_run_briefs b
          where c.run_id = b.run_id
            and b.org_id = ${orgScope}
            and c.document_id = any(${uniqueDocIds}::text[])
        `;
      } else {
        await tx`
          delete from project_run_brief_candidates
          where document_id = any(${uniqueDocIds}::text[])
        `;
      }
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
 * Takes `FOR UPDATE` (or `FOR UPDATE NOWAIT` when `nowait: true`) on `project_run_briefs`
 * before deleting candidates so concurrent candidate producers and drains serialize cleanly.
 */
export async function invalidateRunBriefForRun(
  tx: SqlClient,
  runId: string,
  options?: { tablesPresent?: boolean; orgId?: string | null; nowait?: boolean },
): Promise<number> {
  if (!runId) return 0;
  const present =
    options?.tablesPresent === true
      ? true
      : await runBriefTablesPresent(tx, { bypassNegativeCache: true });
  if (!present) return 0;

  const orgScope = options?.orgId ?? null;
  const lockClause = options?.nowait ? tx`for update nowait` : tx`for update`;
  const locked = orgScope
    ? await tx<{ run_id: string; work_status: string; pending_dirty: boolean }[]>`
        select run_id, work_status, pending_dirty
        from project_run_briefs
        where run_id = ${runId}
          and org_id = ${orgScope}
        ${lockClause}
      `
    : await tx<{ run_id: string; work_status: string; pending_dirty: boolean }[]>`
        select run_id, work_status, pending_dirty
        from project_run_briefs
        where run_id = ${runId}
        ${lockClause}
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

  if (orgScope) {
    await tx`
      delete from project_run_brief_candidates c
      using project_run_briefs b
      where c.run_id = b.run_id
        and b.org_id = ${orgScope}
        and c.run_id = ${runId}
    `;
  } else {
    await tx`
      delete from project_run_brief_candidates
      where run_id = ${runId}
    `;
  }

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
