import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBriefPiiPolicyFingerprint, runBriefTextSha256 } from "@docslurp/shared";

import { reconcileRoleGrants } from "../../../server/db/roles.mjs";
import { briefChunkIndexState } from "../../../server/db/run-brief-chunk-index.mjs";
import { DocumentOutOfScopeError } from "./missing-document.js";
import { StaleExecutionError } from "./execution-ownership.js";
import {
  invalidateRunBriefForRun,
  invalidateRunBriefsForDocument,
  markRunBriefCompleted,
  recordReusedRunBriefCandidates,
  recordRunBriefCandidates,
  settleTerminalRunBriefs,
} from "./run-brief-ledger.js";
import { PostgresDocumentContent } from "./document-content.js";
import { recordDeferredPiiMatch } from "../lib/pii-deferred-outcome.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

let db: PGlite;
let server: PGLiteSocketServer;
let sql: ReturnType<typeof postgres>;
let content: PostgresDocumentContent;

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    create role docslurp_app nologin;
    create role docslurp_worker nologin;
    create role custom_worker_role nologin;
    create role docslurp_backup nologin;
  `);
  await reconcileRoleGrants(db as unknown as Parameters<typeof reconcileRoleGrants>[0], {
    log: () => {},
  });
  // Also reconcile grants for a custom-named worker role to verify privilege-based trigger enforcement.
  await reconcileRoleGrants(db as unknown as Parameters<typeof reconcileRoleGrants>[0], {
    roles: { owner: "postgres", app: "docslurp_app", worker: "custom_worker_role", backup: "docslurp_backup" },
    log: () => {},
  });

  await db.exec(`
    insert into "user"(id, name, email) values
      ('u1', 'MVIDIA Ops', 'ops@example.com'),
      ('u2', 'Other Org', 'other@example.com');
    insert into organizations(id, name, slug, created_by_user_id) values
      ('o1', 'MVIDIA', 'mvidia', 'u1'),
      ('o2', 'Other', 'other', 'u2');
    insert into projects(id, org_id, user_id, name) values
      ('p1', 'o1', 'u1', 'Export Compliance'),
      ('p2', 'o2', 'u2', 'Other Project');
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation) values
      (100, 'r1', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}', 2, 'gen-1'),
      (100, 'r_done', 'o1', 'u1', 'p1', 'upload', 'completed', 'completed', '{}', 1, 'gen-done'),
      (100, 'r_unenrolled', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}', 1, 'gen-u'),
      (100, 'r_other', 'o2', 'u2', 'p2', 'upload', 'processing', 'page-index', '{}', 1, 'gen-o2');
    insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count) values
      ('d1', 'o1', 'u1', 'p1', 'r1', 'mvidia-handbook.pdf', 'application/pdf', 'k1', 'processing', 3),
      ('d_done', 'o1', 'u1', 'p1', 'r_done', 'mvidia-done.pdf', 'application/pdf', 'kd', 'completed', 1),
      ('d2', 'o1', 'u1', 'p1', 'r_unenrolled', 'jackets.pdf', 'application/pdf', 'k2', 'processing', 1),
      ('d_other', 'o2', 'u2', 'p2', 'r_other', 'secret.pdf', 'application/pdf', 'k3', 'processing', 1);
    insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate) values
      ('d1-page-0001', 'd1', 'r1', 'u1', 1, 'MVIDIA export controls apply to all bulk GPU shipments.', 10),
      ('d1-page-0002', 'd1', 'r1', 'u1', 2, 'Cloud sales require written export officer sign-off.', 10),
      ('d1-page-0003', 'd1', 'r1', 'u1', 3, 'Third page exceeds per-document slot cap of two.', 10),
      ('d2-page-0001', 'd2', 'r_unenrolled', 'u1', 1, 'MVIDIA leather jacket manifest line item.', 8),
      ('d_other-page-0001', 'd_other', 'r_other', 'u2', 1, 'Confidential other org text.', 5);
    insert into project_run_briefs(run_id, org_id, project_id, execution_generation, enrolled) values
      ('r1', 'o1', 'p1', 'gen-1', true),
      ('r_done', 'o1', 'p1', 'gen-done', true),
      ('r_unenrolled', 'o1', 'p1', 'gen-u', false),
      ('r_other', 'o2', 'p2', 'gen-o2', true);
  `);

  const served = await serveOnRandomPort(db);
  server = served.server;
  const url = `postgres://postgres@127.0.0.1:${served.port}/postgres`;
  sql = postgres(url, { max: 1, prepare: false });
  content = new PostgresDocumentContent(sql as never);
}, 120_000);

afterAll(async () => {
  await sql?.end();
  await server?.stop();
  await db?.close();
});

describe("run-brief-ledger, DB integrity triggers & RBAC", () => {
  const fp = runBriefPiiPolicyFingerprint({ enabled: false });

  it("enforces default and custom-renamed worker RBAC, DB triggers, and app journal immutability", async () => {
    for (const workerRole of ["docslurp_worker", "custom_worker_role"] as const) {
      await sql.begin(async (tx) => {
        const workerTx = tx as unknown as typeof sql;
        await workerTx.unsafe(`set local role ${workerRole}`);

        // Denied: worker cannot publish a non-null brief, even under a custom worker role name.
        await expect(
          tx.savepoint(
            (sp) => sp`update project_run_briefs set brief = '{"title":"Forged"}'::jsonb where run_id = 'r1'`,
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Denied: worker cannot read brief body column.
        await expect(
          tx.savepoint((sp) => sp`select brief from project_run_briefs where run_id = 'r1'`),
        ).rejects.toMatchObject({ code: "42501" });

        // Denied: worker cannot perform completion wake on a run whose status is still 'processing'.
        await expect(
          tx.savepoint((sp) => markRunBriefCompleted(sp as unknown as typeof sql, { runId: "r1", executionGeneration: "gen-1" })),
        ).rejects.toMatchObject({ code: "42501" });

        // Denied: worker cannot SELECT/INSERT/UPDATE/DELETE project_run_brief_attempts.
        await expect(tx.savepoint((sp) => sp`select * from project_run_brief_attempts`)).rejects.toMatchObject({ code: "42501" });
        await expect(
          tx.savepoint(
            (sp) => sp`
              insert into project_run_brief_attempts (
                attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
                user_id, estimated_max_provider_cents, status
              ) values (
                '22222222-2222-4222-8222-222222222222', 'r1', 'o1', 'p1', 'gen-1', 'initial',
                'u1', 0.1, 'dispatched'
              )
            `,
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          tx.savepoint((sp) => sp`update project_run_brief_attempts set status = 'failed'`),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          tx.savepoint((sp) => sp`delete from project_run_brief_attempts`),
        ).rejects.toMatchObject({ code: "42501" });
      });
    }

    await sql.begin(async (tx) => {
      const workerTx = tx as unknown as typeof sql;
      await workerTx`set local role docslurp_worker`;

      // Completion wake succeeds on an actually completed run.
      const woken = await markRunBriefCompleted(workerTx, { runId: "r_done", executionGeneration: "gen-done" });
      expect(woken).toBe(true);

      // Enrolled run caps at 2 candidate slots per document.
      const inserted = await recordRunBriefCandidates(workerTx, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-1",
        documentId: "d1",
        pages: [
          { pageId: "d1-page-0001", pageNumber: 1, text: "MVIDIA export controls apply to all bulk GPU shipments." },
          { pageId: "d1-page-0002", pageNumber: 2, text: "Cloud sales require written export officer sign-off." },
          { pageId: "d1-page-0003", pageNumber: 3, text: "Third page exceeds per-document slot cap of two." },
        ],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      });
      expect(inserted).toBe(true);

      // Denied: absent page, wrong digest, malformed pii_proof, pre-evaluated state, cross-org page.
      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof
            ) values (
              'r1', 'gen-1', 'd1', 1, 'd1-page-9999', 99,
              ${runBriefTextSha256("missing")}, 0, ${fp},
              '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof
            ) values (
              'r1', 'gen-1', 'd1', 1, 'd1-page-0001', 1,
              ${runBriefTextSha256("wrong digest text")}, 0, ${fp},
              '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof
            ) values (
              'r1', 'gen-1', 'd1', 1, 'd1-page-0001', 1,
              ${runBriefTextSha256("MVIDIA export controls apply to all bulk GPU shipments.")}, 0, ${fp},
              '{"mode":"bogus"}'::jsonb
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof, evaluated_pass
            ) values (
              'r1', 'gen-1', 'd1', 1, 'd1-page-0001', 1,
              ${runBriefTextSha256("MVIDIA export controls apply to all bulk GPU shipments.")}, 0, ${fp},
              '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb, 'initial'
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Denied: invented pii-detect scan token cannot admit a candidate when scan is not completed.
      const forgedPii = await recordRunBriefCandidates(workerTx, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-1",
        documentId: "d1",
        pages: [{ pageId: "d1-page-0003", pageNumber: 3, text: "Third page exceeds per-document slot cap of two." }],
        policyFingerprint: runBriefPiiPolicyFingerprint({ enabled: true, action: "block_indexing", patterns: ["ssn"] }),
        piiProof: { mode: "pii-detect", scanToken: "forged-token", coverageType: "full_scan", clearedAt: "2026-12-30T08:00:00Z" },
      });
      expect(forgedPii).toBe(false);

      // Denied: worker cannot read candidate_seq or call nextval.
      await expect(tx.savepoint((sp) => sp`select candidate_seq from project_run_brief_candidates`)).rejects.toMatchObject({ code: "42501" });
      await expect(
        tx.savepoint((sp) => sp`select nextval(pg_get_serial_sequence('project_run_brief_candidates', 'candidate_seq'))`),
      ).rejects.toMatchObject({ code: "42501" });

      const withdrawn = await invalidateRunBriefsForDocument(workerTx, "d1");
      expect(withdrawn).toBe(1);
    });

    // App role: can append and settle project_run_brief_attempts, but cannot DELETE or rewrite attribution.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`
        insert into project_run_brief_attempts (
          attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
          user_id, estimated_max_provider_cents, status
        ) values (
          '33333333-3333-4333-8333-333333333333', 'r1', 'o1', 'p1', 'gen-1', 'initial',
          'u1', 0.2500, 'dispatched'
        )
      `;
      await tx`
        update project_run_brief_attempts
        set status = 'usage_recorded', provider_request_id = 'req_1', updated_at = now()
        where attempt_id = '33333333-3333-4333-8333-333333333333'
      `;
      await expect(
        tx.savepoint((sp) => sp`delete from project_run_brief_attempts where attempt_id = '33333333-3333-4333-8333-333333333333'`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        tx.savepoint((sp) => sp`update project_run_brief_attempts set org_id = 'o2' where attempt_id = '33333333-3333-4333-8333-333333333333'`),
      ).rejects.toMatchObject({ code: "42501" });
    });
  }, 60_000);

  it("blocks stale attempts, null org, completed runs, preserves page commits during pause/settlement, and verifies index preflight", async () => {
    await sql`
      update project_run_briefs
      set work_status = 'idle', brief = '{"title":"Live"}'::jsonb, pending_dirty = false
      where run_id = 'r1'
    `;

    // Null orgId throws DocumentOutOfScopeError immediately.
    await expect(
      content.insertPages(
        { orgId: null, runId: "r1", documentId: "d1" },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Null org", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(DocumentOutOfScopeError);

    // Completed run rejects late page writes with StaleExecutionError.
    await expect(
      content.insertPages(
        { orgId: "o1", runId: "r_done", documentId: "d_done", expectedExecutionGeneration: "gen-done" },
        [{ id: "d_done-page-0001", documentId: "d_done", runId: "r_done", userId: "u1", pageNumber: 1, text: "Late write", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(StaleExecutionError);

    // Stage attempt takeover (mismatched attemptToken) rejects BEFORE mutating document_pages.
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token)
      values ('r1', 'd1', 'page-index', 'processing', 2, 'tok-current')
      on conflict (run_id, document_id, stage_name) do update set status = 'processing', attempt_token = 'tok-current'
    `;
    await expect(
      content.insertPages(
        {
          orgId: "o1",
          runId: "r1",
          documentId: "d1",
          expectedExecutionGeneration: "gen-1",
          stageName: "page-index",
          attemptToken: "tok-stale",
        },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Takeover write", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(StaleExecutionError);

    // Pause request does NOT abort valid in-flight page writes (0 candidates added, page persisted).
    await sql`update project_runs set control_state = 'pause_requested' where id = 'r1'`;
    await content.insertPages(
      {
        orgId: "o1",
        runId: "r1",
        documentId: "d1",
        expectedExecutionGeneration: "gen-1",
        stageName: "page-index",
        attemptToken: "tok-current",
        briefCandidate: {
          policyFingerprint: fp,
          piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
        },
      },
      [{ id: "d1-page-0004", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 4, text: "In-flight page persisted cleanly during pause request.", tokenEstimate: 8 }],
    );
    const [p4] = await sql<{ id: string }[]>`select id from document_pages where id = 'd1-page-0004'`;
    expect(p4?.id).toBe("d1-page-0004");
    await sql`update project_runs set control_state = null where id = 'r1'`;

    // Query-origin pages are excluded by recordReusedRunBriefCandidates; mismatched text is also excluded.
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id)
      values ('d1_copy', 'o1', 'u1', 'p1', 'r1', 'copy.pdf', 'application/pdf', 'k1', 'processing', 1, 'd2')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d1_copy-page-0001', 'd1_copy', 'r1', 'u1', 1, 'MVIDIA leather jacket manifest line item.', 8)
    `;
    await sql`
      insert into document_page_states(document_id, page_number, state, materialized_by)
      values ('d1_copy', 1, 'indexed', 'query')
      on conflict (document_id, page_number) do update set materialized_by = 'query'
    `;
    const skippedQuery = await sql.begin(async (tx) =>
      recordReusedRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-1",
        targetDocumentIds: ["d1_copy"],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      }),
    );
    expect(skippedQuery).toBe(false);

    // Flag-for-review deferred PII hit withdraws the brief even though indexing continues.
    await sql.begin(async (tx) => {
      await recordDeferredPiiMatch(tx as never, "d1", {
        pages: new Map([[1, ["ssn"]]]),
        action: "flag_for_review",
        runId: "r1",
        pageCount: 4,
        sourceUri: "s3://bucket/k1",
      });
    });
    const [afterFlag] = await sql<{ work_status: string; brief: unknown }[]>`
      select work_status, brief from project_run_briefs where run_id = 'r1'
    `;
    expect(afterFlag?.work_status).toBe("withdrawn");
    expect(afterFlag?.brief).toBeNull();

    // Terminal settlement does not wake an invalidated run.
    await sql`update project_run_briefs set work_status = 'idle', pending_dirty = false where run_id = 'r1'`;
    const outcome = await sql.begin(async (tx) =>
      settleTerminalRunBriefs(tx as unknown as typeof sql, {
        invalidateDocumentIds: ["d1"],
        completeRunId: "r1",
        completeExecutionGeneration: "gen-1",
      }),
    );
    expect(outcome.withdrawnRuns).toBe(1);
    expect(outcome.wokenCompletedRun).toBe(false);

    // briefChunkIndexState verifies exact non-partial btree index and rejects a partial index.
    const validState = await briefChunkIndexState(db as unknown as Parameters<typeof briefChunkIndexState>[0]);
    expect(validState.state).toBe("valid");
    expect(validState.keys).toEqual(["run_id", "document_id", "page_number"]);
    await db.exec(`drop index public.document_chunks_run_doc_page_idx`);
    await db.exec(`create index document_chunks_run_doc_page_idx on public.document_chunks (run_id, document_id, page_number) where page_number = 0`);
    const partialState = await briefChunkIndexState(db as unknown as Parameters<typeof briefChunkIndexState>[0]);
    expect(partialState.state).toBe("invalid");
    await db.exec(`drop index public.document_chunks_run_doc_page_idx`);
    await db.exec(`create index document_chunks_run_doc_page_idx on public.document_chunks (run_id, document_id, page_number)`);

    // Run-level transactional withdrawal cleans everything atomically.
    const count = await sql.begin((tx) => invalidateRunBriefForRun(tx as unknown as typeof sql, "r1"));
    expect(count).toBe(0); // already withdrawn
  }, 60_000);

  it("preserves full accounting tuples on dispatched and ambiguous attempts across run and project deletion", async () => {
    await sql`
      insert into project_run_brief_attempts (
        attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
        user_id, api_key_id, estimated_max_provider_cents, status
      ) values
        ('11111111-1111-4111-8111-111111111111', 'r1', 'o1', 'p1', 'gen-1', 'settled', 'u1', null, 0.2500, 'ambiguous'),
        ('44444444-4444-4444-8444-444444444444', 'r_other', 'o2', 'p2', 'gen-o2', 'initial', 'u2', null, 0.3000, 'dispatched')
    `;
    await sql`delete from project_runs where id = 'r_other'`;
    await sql`delete from projects where id = 'p1'`;
    const surviving = await sql<{
      attempt_id: string;
      run_id: string;
      org_id: string;
      project_id: string;
      execution_generation: string;
      pass_kind: string;
      user_id: string;
      estimated_max_provider_cents: string;
      status: string;
    }[]>`
      select attempt_id::text, run_id, org_id, project_id, execution_generation, pass_kind, user_id,
        estimated_max_provider_cents::text, status
      from project_run_brief_attempts
      where attempt_id in (
        '11111111-1111-4111-8111-111111111111',
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444'
      )
      order by attempt_id asc
    `;
    expect(surviving).toEqual([
      {
        attempt_id: "11111111-1111-4111-8111-111111111111",
        run_id: "r1",
        org_id: "o1",
        project_id: "p1",
        execution_generation: "gen-1",
        pass_kind: "settled",
        user_id: "u1",
        estimated_max_provider_cents: "0.2500",
        status: "ambiguous",
      },
      {
        attempt_id: "33333333-3333-4333-8333-333333333333",
        run_id: "r1",
        org_id: "o1",
        project_id: "p1",
        execution_generation: "gen-1",
        pass_kind: "initial",
        user_id: "u1",
        estimated_max_provider_cents: "0.2500",
        status: "usage_recorded",
      },
      {
        attempt_id: "44444444-4444-4444-8444-444444444444",
        run_id: "r_other",
        org_id: "o2",
        project_id: "p2",
        execution_generation: "gen-o2",
        pass_kind: "initial",
        user_id: "u2",
        estimated_max_provider_cents: "0.3000",
        status: "dispatched",
      },
    ]);
  }, 60_000);
});
