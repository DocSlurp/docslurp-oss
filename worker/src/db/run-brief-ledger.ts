import {
  RUN_BRIEF_NOTIFY_CHANNEL,
  runBriefTextSha256,
} from "@docslurp/shared";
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
  runId: string;
  executionGeneration: string | null | undefined;
  documentId: string;
  pages: readonly RunBriefCandidatePageInput[];
  materializationGeneration?: number;
  policyFingerprint: string;
  piiProof: RunBriefPiiProof;
}

const MIN_CANDIDATE_NONSPACE_CHARS = 24;

type SqlClient = Sql<Record<string, unknown>>;

/** Whether the run-brief tables exist in this database (allows safe N-1 rollout). */
export async function runBriefTablesPresent(client: SqlClient): Promise<boolean> {
  const [row] = await client<{ present: boolean }[]>`
    select to_regclass('public.project_run_briefs') is not null
      and to_regclass('public.project_run_brief_candidates') is not null as present
  `;
  return row?.present === true;
}

/**
 * Picks up to 2 substantive cleared pages from a document, sorted by page number.
 * Falls back to the earliest non-empty pages if none exceed the substantive threshold.
 */
export function selectBriefCandidatePages(
  pages: readonly RunBriefCandidatePageInput[],
): RunBriefCandidatePageInput[] {
  const nonEmpty = [...pages]
    .filter((p) => Number.isSafeInteger(p.pageNumber) && p.pageNumber >= 1 && p.text.trim().length > 0)
    .sort((a, b) => a.pageNumber - b.pageNumber);
  if (nonEmpty.length === 0) return [];
  const substantive = nonEmpty.filter((p) => p.text.replace(/\s+/g, "").length >= MIN_CANDIDATE_NONSPACE_CHARS);
  return (substantive.length > 0 ? substantive : nonEmpty).slice(0, 2);
}

/**
 * Inserts up to 2 cleared page pointers (slot 1..2) for a document inside the caller's
 * page-commit transaction. Only runs when `project_run_briefs` is enrolled for the matching
 * `execution_generation` and not withdrawn/settled. Never selects or returns `candidate_seq`.
 */
export async function recordRunBriefCandidates(
  tx: SqlClient,
  input: RecordRunBriefCandidatesInput,
): Promise<boolean> {
  if (!input.executionGeneration) return false;
  const chosen = selectBriefCandidatePages(input.pages);
  if (chosen.length === 0) return false;
  if (!(await runBriefTablesPresent(tx))) return false;

  // Read only columns granted to docslurp_worker.
  const [brief] = await tx<{ run_id: string }[]>`
    select run_id
    from project_run_briefs
    where run_id = ${input.runId}
      and enrolled = true
      and execution_generation = ${input.executionGeneration}
      and work_status not in ('withdrawn', 'settled')
    limit 1
  `;
  if (!brief) return false;

  let matGen = input.materializationGeneration;
  if (matGen === undefined) {
    const [doc] = await tx<{ materialization_generation: number | null }[]>`
      select materialization_generation from documents where id = ${input.documentId} limit 1
    `;
    matGen = Number(doc?.materialization_generation ?? 0);
  }

  let inserted = 0;
  for (let i = 0; i < chosen.length; i += 1) {
    const page = chosen[i]!;
    const slot = i + 1;
    const sha = runBriefTextSha256(page.text);
    const rows = await tx<{ page_id: string }[]>`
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
      values (
        ${input.runId},
        ${input.executionGeneration},
        ${input.documentId},
        ${slot},
        ${page.pageId},
        ${page.pageNumber},
        ${sha},
        ${matGen},
        ${input.policyFingerprint},
        ${tx.json(input.piiProof as unknown as JSONValue)}::jsonb
      )
      on conflict do nothing
      returning page_id
    `;
    inserted += rows.length;
  }
  return inserted > 0;
}

/**
 * Durable terminal completion wake called inside `completeRun`'s transaction.
 * Never overwrites `work_status = 'claimed'` and uses only columns granted to `docslurp_worker`.
 */
export async function markRunBriefCompleted(
  tx: SqlClient,
  input: { runId: string; executionGeneration: string | null | undefined },
): Promise<boolean> {
  if (!input.executionGeneration) return false;
  if (!(await runBriefTablesPresent(tx))) return false;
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
 * Canonical lock order: locks parent `project_run_briefs` rows FIRST (`ORDER BY run_id ASC
 * FOR NO KEY UPDATE`), atomically withdraws briefs (even before first publication), and THEN
 * deletes `project_run_brief_candidates` rows for those documents. Touches only columns
 * granted to `docslurp_worker`.
 */
export async function invalidateRunBriefsForDocuments(
  tx: SqlClient,
  documentIds: readonly string[],
): Promise<number> {
  const uniqueIds = [...new Set(documentIds.filter((id) => typeof id === "string" && id.length > 0))].sort();
  if (uniqueIds.length === 0) return 0;
  if (!(await runBriefTablesPresent(tx))) return 0;

  const locked = await tx<{ run_id: string }[]>`
    select b.run_id
    from project_run_briefs b
    where b.run_id in (
      select d.run_id from documents d where d.id = any(${uniqueIds}::text[])
      union
      select c.run_id from project_run_brief_candidates c where c.document_id = any(${uniqueIds}::text[])
    )
    order by b.run_id asc
    for no key update
  `;

  if (locked.length > 0) {
    const runIds = locked.map((row) => row.run_id);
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
      where run_id = any(${runIds}::text[])
    `;
  }

  await tx`
    delete from project_run_brief_candidates
    where document_id = any(${uniqueIds}::text[])
  `;

  return locked.length;
}

/** Single-document convenience wrapper around {@link invalidateRunBriefsForDocuments}. */
export async function invalidateRunBriefsForDocument(
  tx: SqlClient,
  documentId: string,
): Promise<number> {
  return invalidateRunBriefsForDocuments(tx, [documentId]);
}

/**
 * Transactional withdrawal by run ID (used by artifact/page retention sweeps in maintenance.ts).
 * Preserves parent-first lock order (`project_run_briefs` -> `project_run_brief_candidates`).
 */
export async function invalidateRunBriefForRun(
  tx: SqlClient,
  runId: string,
): Promise<number> {
  if (!runId) return 0;
  if (!(await runBriefTablesPresent(tx))) return 0;

  const locked = await tx<{ run_id: string }[]>`
    select run_id
    from project_run_briefs
    where run_id = ${runId}
    for no key update
  `;

  if (locked.length > 0) {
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
  }

  await tx`
    delete from project_run_brief_candidates
    where run_id = ${runId}
  `;

  return locked.length;
}

/** Best-effort post-commit coalesced queue wake. Never throws or fails ingestion. */
export async function notifyBriefQueue(sql: SqlClient): Promise<void> {
  try {
    await sql`select pg_notify(${RUN_BRIEF_NOTIFY_CHANNEL}, '')`;
  } catch {
    // Best-effort wake: the synthesizer's jittered sweep recovers any missed NOTIFY.
  }
}
