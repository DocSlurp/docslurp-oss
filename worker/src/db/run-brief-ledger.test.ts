import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBriefPiiPolicyFingerprint } from "@docslurp/shared";

import { reconcileRoleGrants } from "../../../server/db/roles.mjs";
import {
  invalidateRunBriefForRun,
  invalidateRunBriefsForDocument,
  markRunBriefCompleted,
  recordRunBriefCandidates,
} from "./run-brief-ledger.js";
import { PostgresDocumentContent } from "./document-content.js";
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
    insert into "user"(id, name, email) values ('u1', 'MVIDIA Ops', 'ops@example.com');
    insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'MVIDIA', 'mvidia', 'u1');
    insert into projects(id, org_id, user_id, name) values ('p1', 'o1', 'u1', 'Export Compliance');
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation) values
      (100, 'r1', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}', 2, 'gen-1'),
      (100, 'r_unenrolled', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}', 1, 'gen-u');
    insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count) values
      ('d1', 'o1', 'u1', 'p1', 'r1', 'mvidia-handbook.pdf', 'application/pdf', 'k1', 'processing', 3),
      ('d2', 'o1', 'u1', 'p1', 'r_unenrolled', 'jackets.pdf', 'application/pdf', 'k2', 'processing', 1);
    insert into project_run_briefs(run_id, org_id, project_id, execution_generation, enrolled) values
      ('r1', 'o1', 'p1', 'gen-1', true),
      ('r_unenrolled', 'o1', 'p1', 'gen-u', false);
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

describe("run-brief-ledger & worker RBAC", () => {
  const fp = runBriefPiiPolicyFingerprint({ enabled: false });

  it("executes all allowed worker operations under SET ROLE docslurp_worker and denies attempts & sequence nextval", async () => {
    await sql.begin(async (tx) => {
      const workerTx = tx as unknown as typeof sql;
      await workerTx`set local role docslurp_worker`;

      // Unenrolled run is a no-op.
      const skipped = await recordRunBriefCandidates(workerTx, {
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
        runId: "r1",
        executionGeneration: "gen-stale",
        documentId: "d1",
        pages: [{ pageId: "d1-page-0001", pageNumber: 1, text: "MVIDIA bulk GPU export policy clause." }],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      });
      expect(wrongGen).toBe(false);

      // Enrolled run caps at 2 candidate slots per document.
      const inserted = await recordRunBriefCandidates(workerTx, {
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

      // Denied: worker cannot read project_run_brief_attempts.
      await expect(
        tx.savepoint((sp) => sp`select * from project_run_brief_attempts`),
      ).rejects.toMatchObject({ code: "42501" });

      // Denied: worker cannot read candidate_seq.
      await expect(
        tx.savepoint((sp) => sp`select candidate_seq from project_run_brief_candidates`),
      ).rejects.toMatchObject({ code: "42501" });

      // Denied: worker cannot call nextval on the identity sequence.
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

    const [{ n }] = await sql<{ n: number }[]>`
      select count(*)::int as n from project_run_brief_candidates where run_id = 'r1'
    `;
    expect(n).toBe(0);
  }, 60_000);

  it("withdraws briefs on in-place page text replacement and run-level invalidation", async () => {
    await sql`
      update project_run_briefs
      set work_status = 'idle', brief = '{"title":"Old"}'::jsonb, pending_dirty = false
      where run_id = 'r1'
    `;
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
      [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Initial MVIDIA clause text for page one.", tokenEstimate: 8 }],
    );

    const [{ beforeCount }] = await sql<{ beforeCount: number }[]>`
      select count(*)::int as "beforeCount" from project_run_brief_candidates where run_id = 'r1'
    `;
    expect(beforeCount).toBe(1);

    // Same-ID in-place replacement triggers transactional withdrawal.
    await content.insertPages(
      { orgId: "o1", runId: "r1", documentId: "d1" },
      [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Corrected MVIDIA clause text replacing prior bytes.", tokenEstimate: 8 }],
    );

    const [briefAfterReplace] = await sql<{ work_status: string; brief: unknown }[]>`
      select work_status, brief from project_run_briefs where run_id = 'r1'
    `;
    expect(briefAfterReplace?.work_status).toBe("withdrawn");
    expect(briefAfterReplace?.brief).toBeNull();

    // Run-level invalidation (maintenance retention path) also withdraws cleanly.
    await sql`update project_run_briefs set work_status = 'idle', brief = '{"title":"Retained"}'::jsonb where run_id = 'r1'`;
    const count = await invalidateRunBriefForRun(sql, "r1");
    expect(count).toBe(1);
    const [briefAfterRunInvalid] = await sql<{ work_status: string; brief: unknown }[]>`
      select work_status, brief from project_run_briefs where run_id = 'r1'
    `;
    expect(briefAfterRunInvalid?.work_status).toBe("withdrawn");
    expect(briefAfterRunInvalid?.brief).toBeNull();
  }, 60_000);

  it("preserves unsettled project_run_brief_attempts across project and run deletion", async () => {
    await sql`
      insert into project_run_brief_attempts (
        attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
        user_id, api_key_id, estimated_max_provider_cents, status
      ) values (
        '11111111-1111-4111-8111-111111111111', 'r1', 'o1', 'p1', 'gen-1', 'initial',
        'u1', null, 0.2500, 'ambiguous'
      )
    `;
    await sql`delete from projects where id = 'p1'`;
    const [{ surviving }] = await sql<{ surviving: number }[]>`
      select count(*)::int as surviving from project_run_brief_attempts
      where attempt_id = '11111111-1111-4111-8111-111111111111'
    `;
    expect(surviving).toBe(1);
  }, 60_000);
});
