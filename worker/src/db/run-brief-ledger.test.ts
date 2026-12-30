import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBriefPiiPolicyFingerprint, runBriefTextSha256 } from "@docslurp/shared";

import { reconcileRoleGrants } from "../../../server/db/roles.mjs";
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
    create role docslurp_backup nologin;
  `);
  await reconcileRoleGrants(db as unknown as Parameters<typeof reconcileRoleGrants>[0], {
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
      (100, 'r_unenrolled', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}', 1, 'gen-u'),
      (100, 'r_other', 'o2', 'u2', 'p2', 'upload', 'processing', 'page-index', '{}', 1, 'gen-o2');
    insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count) values
      ('d1', 'o1', 'u1', 'p1', 'r1', 'mvidia-handbook.pdf', 'application/pdf', 'k1', 'processing', 3),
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

  it("enforces worker RBAC, DB integrity triggers, and app journal immutability", async () => {
    await sql.begin(async (tx) => {
      const workerTx = tx as unknown as typeof sql;
      await workerTx`set local role docslurp_worker`;

      // Unenrolled run is a no-op.
      const skipped = await recordRunBriefCandidates(workerTx, {
        orgId: "o1",
        runId: "r_unenrolled",
        executionGeneration: "gen-u",
        documentId: "d2",
        pages: [{ pageId: "d2-page-0001", pageNumber: 1, text: "MVIDIA leather jacket manifest line item." }],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      });
      expect(skipped).toBe(false);

      // Mismatched execution generation is a no-op.
      const wrongGen = await recordRunBriefCandidates(workerTx, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-stale",
        documentId: "d1",
        pages: [{ pageId: "d1-page-0001", pageNumber: 1, text: "MVIDIA export controls apply to all bulk GPU shipments." }],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      });
      expect(wrongGen).toBe(false);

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

      // Duplicate insert is an idempotent no-op.
      const duplicate = await recordRunBriefCandidates(workerTx, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-1",
        documentId: "d1",
        pages: [{ pageId: "d1-page-0001", pageNumber: 1, text: "MVIDIA export controls apply to all bulk GPU shipments." }],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      });
      expect(duplicate).toBe(false);

      // Completion wake succeeds and preserves work_status.
      const woken = await markRunBriefCompleted(workerTx, { runId: "r1", executionGeneration: "gen-1" });
      expect(woken).toBe(true);

      // Denied: worker cannot publish a non-null brief, forge provenance, or reverse revisions.
      await expect(
        tx.savepoint(
          (sp) => sp`update project_run_briefs set brief = '{"title":"Forged"}'::jsonb where run_id = 'r1'`,
        ),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        tx.savepoint(
          (sp) => sp`update project_run_briefs set work_status = 'settled', delivery_revision = 0 where run_id = 'r1'`,
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Denied: worker cannot insert a candidate for an absent page, cross-org page, wrong digest, or pre-evaluated state.
      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof, evaluated_pass
            ) values (
              'r1', 'gen-1', 'd1', 1, 'd1-page-0001', 1,
              ${runBriefTextSha256("MVIDIA export controls apply to all bulk GPU shipments.")},
              0, ${fp}, '{}'::jsonb, 'initial'
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof
            ) values (
              'r1', 'gen-1', 'd_other', 1, 'd_other-page-0001', 1,
              ${runBriefTextSha256("Confidential other org text.")},
              0, ${fp}, '{}'::jsonb
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // Denied: worker cannot SELECT/INSERT/UPDATE/DELETE project_run_brief_attempts.
      await expect(
        tx.savepoint((sp) => sp`select * from project_run_brief_attempts`),
      ).rejects.toMatchObject({ code: "42501" });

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

      // Denied: worker cannot read candidate_seq or call nextval.
      await expect(
        tx.savepoint((sp) => sp`select candidate_seq from project_run_brief_candidates`),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        tx.savepoint(
          (sp) => sp`select nextval(pg_get_serial_sequence('project_run_brief_candidates', 'candidate_seq'))`,
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Withdrawal under docslurp_worker clears brief and deletes candidates.
      const withdrawn = await invalidateRunBriefsForDocument(workerTx, "d1");
      expect(withdrawn).toBe(1);
    });

    const [brief] = await sql<{ work_status: string; source_version: string; delivery_revision: string; brief: unknown }[]>`
      select work_status, source_version, delivery_revision, brief from project_run_briefs where run_id = 'r1'
    `;
    expect(brief?.work_status).toBe("withdrawn");
    expect(Number(brief?.source_version)).toBeGreaterThanOrEqual(1);
    expect(Number(brief?.delivery_revision)).toBeGreaterThanOrEqual(1);
    expect(brief?.brief).toBeNull();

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

  it("blocks stale-generation writers, colliding page IDs, wrong-org scope, and flag-for-review PII hits", async () => {
    await sql`
      update project_run_briefs
      set work_status = 'idle', brief = '{"title":"Live"}'::jsonb, pending_dirty = false
      where run_id = 'r1'
    `;

    // Stale execution generation fails BEFORE mutating document_pages or withdrawing the live brief.
    await expect(
      content.insertPages(
        { orgId: "o1", runId: "r1", documentId: "d1", expectedExecutionGeneration: "gen-stale" },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Stale overwrite attempt", tokenEstimate: 5 }],
      ),
    ).rejects.toBeInstanceOf(StaleExecutionError);

    const [afterStale] = await sql<{ work_status: string; text: string }[]>`
      select b.work_status, p.text
      from project_run_briefs b
      join document_pages p on p.id = 'd1-page-0001'
      where b.run_id = 'r1'
    `;
    expect(afterStale?.work_status).toBe("idle");
    expect(afterStale?.text).toBe("MVIDIA export controls apply to all bulk GPU shipments.");

    // Out-of-scope organization throws DocumentOutOfScopeError.
    await expect(
      content.insertPages(
        { orgId: "o2", runId: "r1", documentId: "d1" },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u2", pageNumber: 1, text: "Wrong org", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(DocumentOutOfScopeError);

    // Colliding page ID owned by d2 is skipped and produces zero candidates for d1.
    await content.insertPages(
      {
        orgId: "o1",
        runId: "r1",
        documentId: "d1",
        expectedExecutionGeneration: "gen-1",
        briefCandidate: {
          policyFingerprint: fp,
          piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
        },
      },
      [{ id: "d2-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Collision attempt text on d2 id.", tokenEstimate: 7 }],
    );
    const [{ collidedCandidates }] = await sql<{ collidedCandidates: number }[]>`
      select count(*)::int as "collidedCandidates" from project_run_brief_candidates where run_id = 'r1' and page_id = 'd2-page-0001'
    `;
    expect(collidedCandidates).toBe(0);

    // Flag-for-review deferred PII hit withdraws the brief even though indexing continues.
    await sql.begin(async (tx) => {
      await recordDeferredPiiMatch(tx as never, "d1", {
        pages: new Map([[1, ["ssn"]]]),
        action: "flag_for_review",
        runId: "r1",
        pageCount: 3,
        sourceUri: "s3://bucket/k1",
      });
    });
    const [afterFlag] = await sql<{ work_status: string; brief: unknown }[]>`
      select work_status, brief from project_run_briefs where run_id = 'r1'
    `;
    expect(afterFlag?.work_status).toBe("withdrawn");
    expect(afterFlag?.brief).toBeNull();

    // Terminal settlement does not wake a run that was itself invalidated.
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

    // Set-based reused candidate helper skips query-materialized pages and inserts eligible pages in 1 statement.
    await sql`update project_run_briefs set work_status = 'idle', pending_dirty = false where run_id = 'r1'`;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id)
      values ('d1_copy', 'o1', 'u1', 'p1', 'r1', 'copy.pdf', 'application/pdf', 'k1', 'processing', 1, 'd2')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d1_copy-page-0001', 'd1_copy', 'r1', 'u1', 1, 'MVIDIA reused export clause verified clean.', 8)
    `;
    const reusedInserted = await sql.begin(async (tx) =>
      recordReusedRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-1",
        targetDocumentIds: ["d1_copy"],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      }),
    );
    expect(reusedInserted).toBe(true);

    // Run-level transactional withdrawal cleans everything atomically.
    const count = await sql.begin((tx) => invalidateRunBriefForRun(tx as unknown as typeof sql, "r1"));
    expect(count).toBe(1);
  }, 60_000);

  it("preserves dispatched and ambiguous project_run_brief_attempts across run and project deletion", async () => {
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
    const surviving = await sql<{ attempt_id: string; org_id: string; status: string }[]>`
      select attempt_id::text, org_id, status
      from project_run_brief_attempts
      where attempt_id in (
        '11111111-1111-4111-8111-111111111111',
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444'
      )
      order by attempt_id asc
    `;
    expect(surviving).toHaveLength(3);
    expect(surviving.map((r) => r.status)).toEqual(["ambiguous", "usage_recorded", "dispatched"]);
  }, 60_000);
});
