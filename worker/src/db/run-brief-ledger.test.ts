import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VectorNamespaceManager,
  isPageWithheld,
  piiWithholding,
  runBriefPiiPolicyFingerprint,
  runBriefTextSha256,
} from "@docslurp/shared";

import { adoptBackfillDocuments } from "../deferred/backfill-adoption.js";
import { DocumentOutOfScopeError } from "./missing-document.js";
import { StaleExecutionError } from "./execution-ownership.js";
import {
  invalidateRunBriefForRun,
  invalidateRunBriefsForDocument,
  markRunBriefCompleted,
  recordPostScanRunBriefCandidates,
  recordReusedRunBriefCandidates,
  recordRunBriefCandidates,
  settleTerminalRunBriefs,
} from "./run-brief-ledger.js";
import { PostgresDocumentContent } from "./document-content.js";
import { Maintenance } from "./maintenance.js";
import { PostgresRunLedger } from "./run-ledger.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import {
  drainDocumentCleanupQueue,
  drainRunArtifactCleanupQueue,
  drainStorageCleanupQueue,
  forgetEmbeddingReuseRefsForKeys,
  purgeSupersededDocuments,
} from "./superseded-purge.js";
import { recordDeferredPiiMatch } from "../lib/pii-deferred-outcome.js";
import {
  enqueueSummaryTreeCleanup,
  watchSummaryTreeArtifact,
  withdrawSummaryTreeForPii,
  writeSummaryTreeState,
} from "../summary-tree/state-store.js";
import { applyMigration, createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

// server/db is outside the worker package: load it at run time so the worker's own build, which compiles src/**, never
// resolves a server path (the worker image has no server/).
/* eslint-disable @typescript-eslint/no-explicit-any */
const serverDb = async (file: string): Promise<any> =>
  import(/* @vite-ignore */ pathToFileURL(path.resolve(import.meta.dirname, "../../../server/db", file)).href);
const { reconcileRoleGrants } = (await serverDb("roles.mjs")) as { reconcileRoleGrants: (client: any, options?: any) => Promise<unknown> };
const { briefChunkIndexState, ensureBriefChunkIndex } = (await serverDb("run-brief-chunk-index.mjs")) as {
  briefChunkIndexState: (client: any) => Promise<{ state: string; keys?: any }>;
  ensureBriefChunkIndex: (client: any, options?: any) => Promise<unknown>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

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

  it("matches PostgreSQL docslurp_run_brief_pii_policy_fingerprint byte-for-byte with shared helper (including supplementary Unicode)", async () => {
    const cases = [
      {},
      { piiPolicy: { enabled: false, patterns: ["ssn"] } },
      { piiPolicy: { enabled: true, action: "block_indexing", patterns: ["ssn", "email", "ssn"], allowlistPatterns: ["z", "a"] } },
      { piiPolicy: { enabled: true, action: "block_indexing", patterns: ["ssn"], allowlistPatterns: ["\uE000", "\u{1F600}", "alpha"] } },
      { piiPolicy: { enabled: true, patterns: ["credit_card"] } },
    ];
    for (const pipeline of cases) {
      const expected = runBriefPiiPolicyFingerprint((pipeline as { piiPolicy?: Parameters<typeof runBriefPiiPolicyFingerprint>[0] }).piiPolicy);
      const [row] = await sql<{ fp: string }[]>`
        select public.docslurp_run_brief_pii_policy_fingerprint(${sql.json(pipeline as never)}::jsonb) as fp
      `;
      expect(row?.fp).toBe(expected);
    }

    // Differential parity between SQL docslurp_doc_pii_page_clear and shared piiWithholding/isPageWithheld:
    const piiCases: Array<{ label: string; indexingMode: string; metadata: Record<string, unknown>; expectedClear: boolean }> = [
      { label: "full scope=pages missing withheldPages", indexingMode: "full", metadata: { pii: { scope: "pages" } }, expectedClear: false },
      { label: "map unmarked scannedPages without pending/complete", indexingMode: "map", metadata: { pii: { scannedPages: [1] } }, expectedClear: false },
      { label: "map explicit scanPending with page 1 scanned", indexingMode: "map", metadata: { pii: { scanPending: true, scannedPages: [1] } }, expectedClear: true },
      { label: "full scope=none clean", indexingMode: "full", metadata: { pii: { scope: "none" } }, expectedClear: true },
      { label: "full malformed blocked string", indexingMode: "full", metadata: { pii: { blocked: "unknown" } }, expectedClear: false },
    ];
    for (const tc of piiCases) {
      const sharedClear = !isPageWithheld(piiWithholding({ status: "processing", metadata: tc.metadata, indexingMode: tc.indexingMode }), 1);
      const [sqlRow] = await sql<{ clear: boolean }[]>`
        select public.docslurp_doc_pii_page_clear('processing', ${sql.json(tc.metadata as never)}::jsonb, ${tc.indexingMode}, 1) as clear
      `;
      expect(sqlRow?.clear, tc.label).toBe(tc.expectedClear);
      if (tc.label !== "full malformed blocked string") {
        expect(sharedClear, tc.label).toBe(tc.expectedClear);
      }
    }
  });

  it("enforces default and custom-renamed worker RBAC, DB triggers, unrelated-org isolation, and app journal immutability", async () => {
    // Seed a published brief on unrelated org o2 to verify o1 worker operations leave o2 untouched.
    await sql`
      update project_run_briefs
      set brief = '{"title":"Other Org Brief"}'::jsonb, work_status = 'idle', source_version = 4, delivery_revision = 4
      where run_id = 'r_other'
    `;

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

        // Denied: column-scoped INSERT excludes internal candidate_seq, committed_at, processed_at, evaluated_pass.
        await expect(
          tx.savepoint(
            (sp) => sp`
              insert into project_run_brief_candidates (
                run_id, execution_generation, document_id, slot, page_id, page_number,
                text_sha256, materialization_generation, policy_fingerprint, pii_proof, committed_at
              ) values (
                'r1', 'gen-1', 'd1', 1, 'd1-page-0001', 1,
                ${runBriefTextSha256("MVIDIA export controls apply to all bulk GPU shipments.")}, 0, ${fp},
                '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb, now()
              )
            `,
          ),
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

      // Denied: cross-org candidate insertion (o2 document/page into o1 brief).
      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof
            ) values (
              'r1', 'gen-1', 'd_other', 1, 'd_other-page-0001', 1,
              ${runBriefTextSha256("Confidential other org text.")}, 0, ${fp},
              '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // Denied: wrong execution generation rejected.
      await expect(
        tx.savepoint(
          (sp) => sp`
            insert into project_run_brief_candidates (
              run_id, execution_generation, document_id, slot, page_id, page_number,
              text_sha256, materialization_generation, policy_fingerprint, pii_proof
            ) values (
              'r1', 'gen-wrong', 'd1', 1, 'd1-page-0001', 1,
              ${runBriefTextSha256("MVIDIA export controls apply to all bulk GPU shipments.")}, 0, ${fp},
              '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb
            )
          `,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // Denied: absent page, wrong digest, malformed pii_proof, wrong policy_fingerprint, pre-evaluated state.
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
              ${runBriefTextSha256("MVIDIA export controls apply to all bulk GPU shipments.")}, 0, 'bogus-fingerprint',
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

      // Denied: worker cannot read candidate_seq or call nextval.
      await expect(tx.savepoint((sp) => sp`select candidate_seq from project_run_brief_candidates`)).rejects.toMatchObject({ code: "42501" });
      await expect(
        tx.savepoint((sp) => sp`select nextval(pg_get_serial_sequence('project_run_brief_candidates', 'candidate_seq'))`),
      ).rejects.toMatchObject({ code: "42501" });

      // Scoped withdrawal on o1 with o2's document ID does NOT touch o2's unrelated enrollment.
      const wrongOrgWithdrawn = await invalidateRunBriefsForDocument(workerTx, "d_other", { orgId: "o1" });
      expect(wrongOrgWithdrawn).toBe(0);

      const withdrawn = await invalidateRunBriefsForDocument(workerTx, "d1", { orgId: "o1" });
      expect(withdrawn).toBe(1);
    });

    // Verify o2's unrelated enrollment is completely unchanged.
    const [o2Brief] = await sql<{ work_status: string; brief: { title: string } | null; source_version: string; delivery_revision: string }[]>`
      select work_status, brief, source_version::text, delivery_revision::text
      from project_run_briefs where run_id = 'r_other'
    `;
    expect(o2Brief).toEqual({
      work_status: "idle",
      brief: { title: "Other Org Brief" },
      source_version: "4",
      delivery_revision: "4",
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

  it("enforces exact PII proof, pii_basis, policy fingerprint, and post-scan exact-byte scanning on fresh slots", async () => {
    const piiPolicy = { enabled: true, action: "block_indexing" as const, patterns: ["ssn" as const], allowlistPatterns: [] };
    const piiFp = runBriefPiiPolicyFingerprint(piiPolicy);
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'r_pii', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', ${sql.json({ piiPolicy } as never)}::jsonb, 1, 'gen-pii')
    `;
    await sql`
      insert into project_run_briefs(run_id, org_id, project_id, execution_generation, enrolled)
      values ('r_pii', 'o1', 'p1', 'gen-pii', true)
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d_pii', 'o1', 'u1', 'p1', 'r_pii', 'pii-check.pdf', 'application/pdf', 'k_pii', 'processing', 2)
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d_pii-page-0001', 'd_pii', 'r_pii', 'u1', 1, 'MVIDIA employee SSN 123-45-6789 must never enter briefs.', 10),
        ('d_pii-page-0002', 'd_pii', 'r_pii', 'u1', 2, 'MVIDIA bulk GPU export shipping clause page two is clean.', 10)
    `;

    // Forged scan token fails on FRESH empty slots.
    const forged = await sql.begin((tx) =>
      recordRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pii",
        pages: [{ pageId: "d_pii-page-0002", pageNumber: 2, text: "MVIDIA bulk GPU export shipping clause page two is clean." }],
        policyFingerprint: piiFp,
        piiProof: { mode: "pii-detect", scanToken: "forged-tok", coverageType: "full_scan", clearedAt: "2026-12-30T08:00:00Z" },
      }),
    );
    expect(forged).toBe(false);

    // Deferred-map proof MUST be rejected on a full-index document even with matching policy fingerprint.
    const deferredBypass = await sql.begin((tx) =>
      recordRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pii",
        pages: [{ pageId: "d_pii-page-0002", pageNumber: 2, text: "MVIDIA bulk GPU export shipping clause page two is clean." }],
        policyFingerprint: piiFp,
        piiProof: { mode: "deferred-map", scanToken: null, coverageType: "scanned_pages", clearedAt: "2026-12-30T08:00:00Z" },
      }),
    );
    expect(deferredBypass).toBe(false);
    await expect(
      sql.begin((tx) =>
        tx`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r_pii', 'gen-pii', 'd_pii', 1, 'd_pii-page-0002', 2,
            ${runBriefTextSha256("MVIDIA bulk GPU export shipping clause page two is clean.")}, 0, ${piiFp},
            '{"mode":"deferred-map","coverageType":"scanned_pages","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb
          )
        `,
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Complete pii-detect cleanly and stamp pii_epoch; in-flight page-index with NULL pii_basis is STILL rejected!
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token, stats)
      values
        ('r_pii', 'd_pii', 'pii-detect', 'completed', 1, 'tok-scan-1', '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb),
        ('r_pii', 'd_pii', 'page-index', 'processing', 1, 'tok-pi-1', '{}'::jsonb)
    `;
    await sql`update documents set pii_epoch = 'tok-scan-1' where id = 'd_pii'`;

    const wrongBasis = await sql.begin((tx) =>
      recordRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pii",
        pages: [{ pageId: "d_pii-page-0002", pageNumber: 2, text: "MVIDIA bulk GPU export shipping clause page two is clean." }],
        policyFingerprint: piiFp,
        piiProof: { mode: "pii-detect", scanToken: "tok-scan-1", coverageType: "full_scan", clearedAt: "2026-12-30T08:00:00Z" },
      }),
    );
    expect(wrongBasis).toBe(false);

    // Mark page-index as completed (non-reused) and run post-scan exact-byte producer:
    // page 1 contains an SSN and MUST be skipped; page 2 is clean and MUST be admitted!
    await sql`
      update document_run_stage_states
      set status = 'completed', stats = '{}'::jsonb
      where run_id = 'r_pii' and document_id = 'd_pii' and stage_name = 'page-index'
    `;
    const postScanInserted = await sql.begin((tx) =>
      recordPostScanRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pii",
        scanToken: "tok-scan-1",
        policy: piiPolicy,
      }),
    );
    expect(postScanInserted).toBe(true);
    const admitted = await sql<{ page_number: number }[]>`
      select page_number from project_run_brief_candidates where run_id = 'r_pii' and document_id = 'd_pii'
    `;
    expect(admitted.map((r) => r.page_number)).toEqual([2]);

    // Post-scan on a REUSED document MUST enforce source query-origin and source withholding provenance!
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d_pii_src', 'o1', 'u1', 'p1', 'r_done', 'src.pdf', 'application/pdf', 'k_src', 'completed', 2)
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d_pii_src-p1', 'd_pii_src', 'r_done', 'u1', 1, 'Query-materialized source page one text.', 8),
        ('d_pii_src-p2', 'd_pii_src', 'r_done', 'u1', 2, 'Clean ingest-origin source page two text.', 8)
    `;
    await sql`
      insert into document_page_states(document_id, page_number, state, materialized_by)
      values
        ('d_pii_src', 1, 'indexed', 'query'),
        ('d_pii_src', 2, 'indexed', 'ingest')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id, pii_epoch)
      values ('d_pii_copy', 'o1', 'u1', 'p1', 'r_pii', 'copy.pdf', 'application/pdf', 'k_src', 'processing', 2, 'd_pii_src', 'tok-scan-copy')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d_pii_copy-p1', 'd_pii_copy', 'r_pii', 'u1', 1, 'Query-materialized source page one text.', 8),
        ('d_pii_copy-p2', 'd_pii_copy', 'r_pii', 'u1', 2, 'Clean ingest-origin source page two text.', 8)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token, stats)
      values
        ('r_pii', 'd_pii_copy', 'page-index', 'completed', 1, null, '{"reused":true}'::jsonb),
        ('r_pii', 'd_pii_copy', 'pii-detect', 'completed', 1, 'tok-scan-copy', '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb)
    `;
    const postScanCopyInserted = await sql.begin((tx) =>
      recordPostScanRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pii_copy",
        scanToken: "tok-scan-copy",
        policy: piiPolicy,
      }),
    );
    expect(postScanCopyInserted).toBe(true);
    const admittedCopy = await sql<{ page_number: number }[]>`
      select page_number from project_run_brief_candidates where run_id = 'r_pii' and document_id = 'd_pii_copy'
    `;
    // Page 1 (query-origin on source) MUST be excluded; only clean ingest page 2 is admitted!
    expect(admittedCopy.map((r) => r.page_number)).toEqual([2]);

    // Source-only withholding decision (`withheldPages: [1]`) on an ingest-origin source MUST exclude page 1
    // and admit only clean page 2 on post-scan completion!
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
      values (
        'd_pii_src_wh', 'o1', 'u1', 'p1', 'r_done', 'src-wh.pdf', 'application/pdf', 'k_src_wh', 'completed', 2,
        '{"pii":{"scope":"pages","withheldPages":[1],"scanComplete":true}}'::jsonb
      )
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d_pii_src_wh-p1', 'd_pii_src_wh', 'r_done', 'u1', 1, 'Source-withheld page one text with no regex match.', 8),
        ('d_pii_src_wh-p2', 'd_pii_src_wh', 'r_done', 'u1', 2, 'Clean ingest-origin page two text.', 8)
    `;
    await sql`
      insert into document_page_states(document_id, page_number, state, materialized_by)
      values
        ('d_pii_src_wh', 1, 'indexed', 'ingest'),
        ('d_pii_src_wh', 2, 'indexed', 'ingest')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id, pii_epoch)
      values ('d_pii_copy_wh', 'o1', 'u1', 'p1', 'r_pii', 'copy-wh.pdf', 'application/pdf', 'k_src_wh', 'processing', 2, 'd_pii_src_wh', 'tok-scan-wh')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d_pii_copy_wh-p1', 'd_pii_copy_wh', 'r_pii', 'u1', 1, 'Source-withheld page one text with no regex match.', 8),
        ('d_pii_copy_wh-p2', 'd_pii_copy_wh', 'r_pii', 'u1', 2, 'Clean ingest-origin page two text.', 8)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token, stats)
      values
        ('r_pii', 'd_pii_copy_wh', 'page-index', 'completed', 1, null, '{"reused":true}'::jsonb),
        ('r_pii', 'd_pii_copy_wh', 'pii-detect', 'completed', 1, 'tok-scan-wh', '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb)
    `;
    const postScanWhInserted = await sql.begin((tx) =>
      recordPostScanRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pii_copy_wh",
        scanToken: "tok-scan-wh",
        policy: piiPolicy,
      }),
    );
    expect(postScanWhInserted).toBe(true);
    expect(
      (await sql<{ page_number: number }[]>`select page_number from project_run_brief_candidates where run_id = 'r_pii' and document_id = 'd_pii_copy_wh'`).map((r) => r.page_number),
    ).toEqual([2]);

    // Missing required source scan (deferred source under enabled withholding policy with NO metadata.pii and NO pii-detect)
    // MUST be rejected (zero candidates admitted), including across a 2-hop chain through a full-index intermediate!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'r_pii_pending_src', 'o1', 'u1', 'p1', 'upload', 'completed', 'completed', ${sql.json({ piiPolicy } as never)}::jsonb, 1, 'gen-ps')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, indexing_mode)
      values ('d_pending_root', 'o1', 'u1', 'p1', 'r_pii_pending_src', 'pending-root.pdf', 'application/pdf', 'k_pr', 'completed', 1, 'map')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d_pending_root-p1', 'd_pending_root', 'r_pii_pending_src', 'u1', 1, 'Unscanned deferred root text under withholding policy.', 8)
    `;
    await sql`
      insert into document_page_states(document_id, page_number, state, materialized_by)
      values ('d_pending_root', 1, 'indexed', 'full-index')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id, pii_epoch)
      values ('d_pending_copy', 'o1', 'u1', 'p1', 'r_pii', 'pending-copy.pdf', 'application/pdf', 'k_pr', 'processing', 1, 'd_pending_root', 'tok-scan-pend')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d_pending_copy-p1', 'd_pending_copy', 'r_pii', 'u1', 1, 'Unscanned deferred root text under withholding policy.', 8)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token, stats)
      values
        ('r_pii', 'd_pending_copy', 'page-index', 'completed', 1, null, '{"reused":true}'::jsonb),
        ('r_pii', 'd_pending_copy', 'pii-detect', 'completed', 1, 'tok-scan-pend', '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb)
    `;
    const postScanPending = await sql.begin((tx) =>
      recordPostScanRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r_pii",
        executionGeneration: "gen-pii",
        documentId: "d_pending_copy",
        scanToken: "tok-scan-pend",
        policy: piiPolicy,
      }),
    );
    expect(postScanPending).toBe(false);
  }, 60_000);

  it("blocks stale/wrong-org/colliding page writes, survives malformed PII JSON, checks 2-hop query reuse, and guards backfill org", async () => {
    await sql`
      update project_run_briefs
      set work_status = 'idle', brief = '{"title":"Live"}'::jsonb, pending_dirty = false
      where run_id = 'r1'
    `;

    // Null orgId and wrong orgId throw DocumentOutOfScopeError immediately.
    await expect(
      content.insertPages(
        { orgId: null, runId: "r1", documentId: "d1" },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Null org", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(DocumentOutOfScopeError);

    await expect(
      content.insertPages(
        { orgId: "o2", runId: "r1", documentId: "d1" },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Wrong org", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(DocumentOutOfScopeError);

    // Page-ID collision against another document never overwrites the other document's page.
    await content.insertPages(
      { orgId: "o1", runId: "r1", documentId: "d1" },
      [{ id: "d_other-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 9, text: "Collision attempt", tokenEstimate: 2 }],
    );
    const [o2Page] = await sql<{ document_id: string; text: string }[]>`
      select document_id, text from document_pages where id = 'd_other-page-0001'
    `;
    expect(o2Page).toEqual({ document_id: "d_other", text: "Confidential other org text." });

    // Completed run rejects late page writes with StaleExecutionError.
    await expect(
      content.insertPages(
        { orgId: "o1", runId: "r_done", documentId: "d_done", expectedExecutionGeneration: "gen-done" },
        [{ id: "d_done-page-0001", documentId: "d_done", runId: "r_done", userId: "u1", pageNumber: 1, text: "Late write", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(StaleExecutionError);

    // Stage attempt takeover and materialization_generation bump reject BEFORE mutating document_pages.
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

    await expect(
      content.insertPages(
        {
          orgId: "o1",
          runId: "r1",
          documentId: "d1",
          expectedExecutionGeneration: "gen-1",
          expectedMaterializationGeneration: 99,
          stageName: "page-index",
          attemptToken: "tok-current",
        },
        [{ id: "d1-page-0001", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 1, text: "Stale mat gen", tokenEstimate: 2 }],
      ),
    ).rejects.toBeInstanceOf(StaleExecutionError);

    // Malformed PII metadata JSON (`{"pii":{"blocked":"unknown"}}`) must NOT abort a valid page commit,
    // must produce 0 candidates, and direct candidate insert MUST raise 23514.
    await sql`update documents set metadata = '{"pii":{"blocked":"unknown"}}'::jsonb where id = 'd1'`;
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
      [{ id: "d1-page-0005", documentId: "d1", runId: "r1", userId: "u1", pageNumber: 5, text: "Page committed even with malformed metadata.", tokenEstimate: 8 }],
    );
    expect((await sql<{ id: string }[]>`select id from document_pages where id = 'd1-page-0005'`)[0]?.id).toBe("d1-page-0005");
    await expect(
      sql.begin((tx) =>
        tx`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r1', 'gen-1', 'd1', 1, 'd1-page-0005', 5,
            ${runBriefTextSha256("Page committed even with malformed metadata.")}, 0, ${fp},
            '{"mode":"none","coverageType":"no_policy","clearedAt":"2026-12-30T08:00:00Z"}'::jsonb
          )
        `,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await sql`update documents set metadata = '{}'::jsonb where id = 'd1'`;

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
    expect((await sql<{ id: string }[]>`select id from document_pages where id = 'd1-page-0004'`)[0]?.id).toBe("d1-page-0004");
    await sql`update project_runs set control_state = null where id = 'r1'`;

    // Two-hop query-origin reuse ancestry (d2 [query] -> d1_hop1 [no page_states] -> d1_hop2) MUST be excluded!
    await sql`
      insert into document_page_states(document_id, page_number, state, materialized_by)
      values ('d2', 1, 'indexed', 'query')
      on conflict (document_id, page_number) do update set materialized_by = 'query'
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id)
      values
        ('d1_hop1', 'o1', 'u1', 'p1', 'r1', 'hop1.pdf', 'application/pdf', 'k1', 'processing', 1, 'd2'),
        ('d1_hop2', 'o1', 'u1', 'p1', 'r1', 'hop2.pdf', 'application/pdf', 'k1', 'processing', 1, 'd1_hop1')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d1_hop1-page-0001', 'd1_hop1', 'r1', 'u1', 1, 'MVIDIA leather jacket manifest line item.', 8),
        ('d1_hop2-page-0001', 'd1_hop2', 'r1', 'u1', 1, 'MVIDIA leather jacket manifest line item.', 8)
    `;
    const skippedTwoHopQuery = await sql.begin((tx) =>
      recordReusedRunBriefCandidates(tx as unknown as typeof sql, {
        orgId: "o1",
        runId: "r1",
        executionGeneration: "gen-1",
        targetDocumentIds: ["d1_hop2"],
        policyFingerprint: fp,
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: "2026-12-30T08:00:00Z" },
      }),
    );
    expect(skippedTwoHopQuery).toBe(false);

    // Cross-org backfill adoption fails closed before any move or withdrawal; both orgs stay untouched.
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'r_bf', 'o1', 'u1', 'p1', 'full-index', 'processing', 'document-map', '{"stageSubset":["document-map"]}'::jsonb, 1, 'gen-bf')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, indexing_mode, reused_from_document_id)
      values ('d_bf_temp', 'o1', 'u1', 'p1', 'r_bf', 'bf.pdf', 'application/pdf', 'kbf', 'processing', 1, 'map', 'd_other')
    `;
    await expect(
      sql.begin((tx) => adoptBackfillDocuments(tx as unknown as typeof sql, "r_bf", { DOCSLURP_DEFERRED_PROFILES: "1" })),
    ).rejects.toBeInstanceOf(DocumentOutOfScopeError);
    const [o2AfterBf] = await sql<{ work_status: string }[]>`select work_status from project_run_briefs where run_id = 'r_other'`;
    expect(o2AfterBf?.work_status).toBe("idle");

    // Flag-for-review deferred PII hit withdraws the brief even though indexing continues.
    await sql.begin(async (tx) => {
      await recordDeferredPiiMatch(tx as never, "d1", {
        pages: new Map([[1, ["ssn"]]]),
        action: "flag_for_review",
        runId: "r1",
        pageCount: 5,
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

    // briefChunkIndexState verifies exact non-partial non-unique btree index, classifies UNIQUE/partial as mismatched,
    // and ensureBriefChunkIndex refuses to drop a live valid mismatched/unique index automatically.
    const validState = await briefChunkIndexState(db as unknown as Parameters<typeof briefChunkIndexState>[0]);
    expect(validState.state).toBe("valid");
    expect(validState.keys).toEqual(["run_id", "document_id", "page_number"]);
    await db.exec(`drop index public.document_chunks_run_doc_page_idx`);
    await db.exec(`create unique index document_chunks_run_doc_page_idx on public.document_chunks (run_id, document_id, page_number)`);
    expect((await briefChunkIndexState(db as unknown as Parameters<typeof briefChunkIndexState>[0])).state).toBe("mismatched");
    await expect(
      ensureBriefChunkIndex(db as unknown as Parameters<typeof ensureBriefChunkIndex>[0], { log: () => {} }),
    ).rejects.toThrow(/unexpected definition/i);
    await db.exec(`drop index public.document_chunks_run_doc_page_idx`);
    await db.exec(`create index document_chunks_run_doc_page_idx on public.document_chunks (run_id, document_id, page_number) where page_number = 0`);
    expect((await briefChunkIndexState(db as unknown as Parameters<typeof briefChunkIndexState>[0])).state).toBe("mismatched");
    await db.exec(`drop index public.document_chunks_run_doc_page_idx`);
    await db.exec(`create index document_chunks_run_doc_page_idx on public.document_chunks (run_id, document_id, page_number)`);

    // Run-level transactional withdrawal cleans everything atomically.
    const count = await sql.begin((tx) => invalidateRunBriefForRun(tx as unknown as typeof sql, "r1"));
    expect(count).toBe(0); // already withdrawn
  }, 60_000);

  it("handles atomic single-tx artifact retention, overlapping shared-source sweeps, revival/reuse triggers, crash recovery, and two-run deletion audits", async () => {
    await sql`
      insert into projects(id, org_id, user_id, name, artifact_retention_days, run_retention_days)
      values ('p_ret', 'o1', 'u1', 'Retention Project', 1, 1)
    `;
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, artifacts_purged_at, artifacts)
      values
        (100, 'r_art_a', 'o1', 'u1', 'p_ret', 'upload', 'failed', 'failed', '{}', 1, 'g1a', now() - interval '6 days', null, '{"d_art_a:md":"s3://b/u1/r_art_a/md/d_art_a.md"}'::jsonb),
        (100, 'r_art_b', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 1, 'g1b', now() - interval '5 days', null, '{"d_art_b:md":"s3://b/u1/r_art_b/md/d_art_b.md"}'::jsonb),
        (100, 'r_live_copy', 'o1', 'u1', 'p_ret', 'upload', 'queued', 'queued', '{}', 1, 'glive', now(), null, '{}'::jsonb),
        (100, 'r_del1', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 0, 'gd1', now() - interval '5 days', now(), '{}'::jsonb),
        (100, 'r_del2', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 0, 'gd2', now() - interval '4 days', now(), '{}'::jsonb)
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values
        ('d_art_a', 'o1', 'u1', 'p_ret', 'r_art_a', 'a.pdf', 'application/pdf', 'u1/shared/same.pdf', 'failed', 1),
        ('d_art_solo', 'o1', 'u1', 'p_ret', 'r_art_a', 'solo.pdf', 'application/pdf', 'u1/r_art_a/raw/solo.pdf', 'failed', 1),
        ('d_art_b', 'o1', 'u1', 'p_ret', 'r_art_b', 'b.pdf', 'application/pdf', 'u1/shared/same.pdf', 'completed', 1),
        ('d_art_live_ref', 'o1', 'u1', 'p_ret', 'r_art_a', 'shared-live.pdf', 'application/pdf', 'shared_live_raw_key', 'failed', 1),
        ('d_live_copy', 'o1', 'u1', 'p_ret', 'r_live_copy', 'new.pdf', 'application/pdf', 'shared_live_raw_key', 'queued', 1)
    `;
    await sql`
      insert into kg_document_state(document_id, project_id, config_hash, source)
      values ('d_art_a', 'p_ret', 'g1a', 'llm')
    `;

    const maintenanceA = new Maintenance(sql as never);
    const maintenanceB = new Maintenance(sql as never);
    const deletedKeysA: string[] = [];
    const deletedKeysB: string[] = [];

    // 1. Run A commits `artifacts_purged_at = now()` atomically BEFORE storage.deleteKeys.
    //    While A is paused in storage.deleteKeys:
    //    - A excluded `shared_live_raw_key` (held by live `r_live_copy`) AND `u1/shared/same.pdf` (held by still-unpurged `r_art_b`),
    //      while scheduling sole-owned `u1/r_art_a/raw/solo.pdf` for deletion.
    //    - Ordinary revival of `r_art_a` fails with 55000 (`enforce_purged_run_no_revive`).
    //    - Concurrent version admission reusing sole-owned purged `u1/r_art_a/raw/solo.pdf` fails with 23514 (`enforce_document_source_not_purged`).
    //    - Sweeper B runs to completion, sees `r_art_a.artifacts_purged_at IS NOT NULL`, skips `r_art_a`, and DELETES `u1/shared/same.pdf`!
    await (maintenanceA as unknown as {
      purgeExpiredArtifacts(storage: { bucket: string; deleteKeys(keys: string[]): Promise<void> }, batchSize: number): Promise<void>;
    }).purgeExpiredArtifacts(
      {
        bucket: "b",
        deleteKeys: async (keys) => {
          deletedKeysA.push(...keys);
          await expect(
            sql`update project_runs set status = 'queued', execution_generation = 'g2' where id = 'r_art_a'`,
          ).rejects.toMatchObject({ code: "55000" });

          await expect(
            sql`
              insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, previous_version_id)
              values ('d_late_v2', 'o1', 'u1', 'p_ret', 'r_live_copy', 'v2.pdf', 'application/pdf', 'u1/r_art_a/raw/solo.pdf', 'queued', 1, 'd_art_solo')
            `,
          ).rejects.toMatchObject({ code: "23514" });

          await (maintenanceB as unknown as {
            purgeExpiredArtifacts(storage: { bucket: string; deleteKeys(keys: string[]): Promise<void> }, batchSize: number): Promise<void>;
          }).purgeExpiredArtifacts(
            {
              bucket: "b",
              deleteKeys: async (bKeys) => {
                deletedKeysB.push(...bKeys);
              },
            },
            1,
          );
        },
      },
      1,
    );

    expect(deletedKeysA).not.toContain("shared_live_raw_key");
    expect(deletedKeysA).not.toContain("u1/shared/same.pdf");
    expect(deletedKeysA).toContain("u1/r_art_a/raw/solo.pdf");
    expect(deletedKeysA).toContain("u1/r_art_a/md/d_art_a.md");
    // Combined deletions include the shared raw source once the last owner (B) purges!
    expect(deletedKeysB).toContain("u1/shared/same.pdf");
    expect(deletedKeysB).toContain("u1/r_art_b/md/d_art_b.md");
    expect((await sql`select 1 from kg_document_state where document_id = 'd_art_a'`).length).toBe(0);
    // Recovery queue rows were cleaned up on success.
    expect((await sql`select 1 from run_artifact_cleanup_queue`).length).toBe(0);

    // 1b. Statement-level source_not_purged fence:
    //     - Full reprocess copying older purged v1 key with previous_version_id = v2 & reused_from_document_id = NULL -> 23514
    //     - s3:// URI form, leading/trailing whitespace, cross-project copy, UPDATE bypass, parse_source_key reuse,
    //       and multi-row self-authorization -> ALL rejected with 23514!
    //     - Runtime docslurp_app role cannot clear artifacts_purged_at or flip status on purged runs -> 55000!
    await expect(
      sql`
        insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, previous_version_id, reused_from_document_id)
        values ('d_full_reproc_v3', 'o1', 'u1', 'p_ret', 'r_live_copy', 'v3.pdf', 'application/pdf', 'u1/shared/same.pdf', 'queued', 1, 'd_live_copy', null)
      `,
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      sql`
        insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values ('d_uri_bypass', 'o1', 'u1', 'p_ret', 'r_live_copy', 'u.pdf', 'application/pdf', 's3://b/u1/shared/same.pdf', 'queued', 1)
      `,
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      sql`
        insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values ('d_ws_bypass', 'o1', 'u1', 'p_ret', 'r_live_copy', 'w.pdf', 'application/pdf', ' u1/shared/same.pdf ', 'queued', 1)
      `,
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      sql`
        insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values ('d_xproj_bypass', 'o1', 'u1', 'p1', 'r1', 'x.pdf', 'application/pdf', 'u1/shared/same.pdf', 'queued', 1)
      `,
    ).rejects.toMatchObject({ code: "23514" });
    const validParseSha = "a".repeat(64);
    await expect(
      sql`
        insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, parse_source_key, parse_source_sha256, parse_source_scan_version, status, page_count)
        values ('d_parse_bypass', 'o1', 'u1', 'p_ret', 'r_live_copy', 'p.pdf', 'application/pdf', 'u1/fresh/ok.pdf', 'u1/shared/same.pdf', ${validParseSha}, 1, 'queued', 1)
      `,
    ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/artifact-purged/) });
    // Two rows in one INSERT cannot authorize each other!
    await expect(
      sql`
        insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values
          ('d_self_1', 'o1', 'u1', 'p_ret', 'r_live_copy', 's1.pdf', 'application/pdf', 'u1/shared/same.pdf', 'queued', 1),
          ('d_self_2', 'o1', 'u1', 'p_ret', 'r_live_copy', 's2.pdf', 'application/pdf', 'u1/shared/same.pdf', 'queued', 1)
      `,
    ).rejects.toMatchObject({ code: "23514" });
    // UPDATE bypass blocked!
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d_upd_placeholder', 'o1', 'u1', 'p_ret', 'r_live_copy', 'ph.pdf', 'application/pdf', 'u1/fresh/placeholder.pdf', 'queued', 1)
    `;
    await expect(
      sql`update documents set source_key = 'u1/shared/same.pdf' where id = 'd_upd_placeholder'`,
    ).rejects.toMatchObject({ code: "23514" });

    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await expect(
        tx.savepoint((sp) => sp`update project_runs set artifacts_purged_at = null, status = 'queued', execution_generation = 'g9' where id = 'r_art_a'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update project_runs set status = 'completed' where id = 'r_art_a'`),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // 1c. Confirmed direct upload session does NOT retain expired raw key;
    //     detached surviving document (run_id IS NULL) protects raw + derived Markdown;
    //     cross-org URI-form vs raw-key match protects org o2's live object;
    //     recording-run derived ref for a surviving owner stays protected on first sweep!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, artifacts)
      values
        (100, 'r_art_confirmed', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 3, 'gc1', now() - interval '6 days', '{"d_detached_src:md":"s3://b/u1/r_art_confirmed/md/detached.md","d_live_copy:md":"s3://b/u1/r_art_confirmed/md/recorded-for-live.md"}'::jsonb),
        (100, 'r_temp_deleted', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 1, 'gtd', now(), '{}'::jsonb)
    `;
    await sql`
      insert into upload_sessions (id, org_id, user_id, project_id, status, expires_at)
      values ('r_art_confirmed', 'o1', 'u1', 'p_ret', 'confirmed', now() + interval '1 day')
    `;
    await sql`
      insert into upload_session_files (id, session_id, filename, mime_type, size_bytes, source_key, upload_mode, status)
      values ('usf_conf_1', 'r_art_confirmed', 'sealed.pdf', 'application/pdf', 100, 'u1/r_art_confirmed/raw/sealed.pdf', 'single', 'completed')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values
        ('d_conf_1', 'o1', 'u1', 'p_ret', 'r_art_confirmed', 'sealed.pdf', 'application/pdf', 'u1/r_art_confirmed/raw/sealed.pdf', 'completed', 1),
        ('d_detached_src', 'o1', 'u1', 'p_ret', 'r_art_confirmed', 'det.pdf', 'application/pdf', 'u1/shared/detached.pdf', 'completed', 1),
        ('d_uri_collision_exp', 'o1', 'u1', 'p_ret', 'r_art_confirmed', 'uri.pdf', 'application/pdf', 'u2/live/uri-stored.pdf', 'completed', 1),
        ('d_uri_collision_live', 'o2', 'u2', 'p2', 'r_other', 'uri.pdf', 'application/pdf', 's3://b/u2/live/uri-stored.pdf', 'completed', 1),
        ('d_detached_live', 'o1', 'u1', 'p_ret', 'r_temp_deleted', 'det.pdf', 'application/pdf', 'u1/shared/detached.pdf', 'completed', 1)
    `;
    // Note: project_runs trigger already creates the active document_artifact_refs row for d_live_copy:md recorded by r_art_confirmed!
    await sql`
      insert into document_artifact_refs(document_id, slot, uri, run_id, active)
      values ('d_detached_live', 'd_detached_live:md', 's3://b/u1/r_art_confirmed/md/detached.md', 'r_temp_deleted', true)
      on conflict do nothing
    `;
    // Delete r_temp_deleted so d_detached_live survives with run_id = NULL!
    await sql`delete from project_runs where id = 'r_temp_deleted'`;

    const deletedConfirmed: string[] = [];
    await (maintenanceA as unknown as {
      purgeExpiredArtifacts(storage: { bucket: string; deleteKeys(keys: string[]): Promise<void> }, batchSize: number): Promise<void>;
    }).purgeExpiredArtifacts(
      {
        bucket: "b",
        deleteKeys: async (keys) => { deletedConfirmed.push(...keys); },
      },
      1,
    );
    expect(deletedConfirmed).toContain("u1/r_art_confirmed/raw/sealed.pdf");
    expect(deletedConfirmed).not.toContain("u1/shared/detached.pdf");
    expect(deletedConfirmed).not.toContain("u1/r_art_confirmed/md/detached.md");
    expect(deletedConfirmed).not.toContain("u1/r_art_confirmed/md/recorded-for-live.md");
    expect(deletedConfirmed).not.toContain("u2/live/uri-stored.pdf");

    // 1d. Temporary upload hold (`ingesting` session) defers key in `run_artifact_cleanup_queue` instead of dropping it;
    //     once session becomes `confirmed`, recovery deletes it cleanly!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, artifacts)
      values (100, 'r_art_hold', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 1, 'ghold', now() - interval '6 days', '{"d_hold:md":"s3://b/u1/r_art_hold/md/hold.md"}'::jsonb)
    `;
    await sql`
      insert into upload_sessions (id, org_id, user_id, project_id, status, expires_at)
      values ('r_art_hold', 'o1', 'u1', 'p_ret', 'ingesting', now() + interval '1 day')
    `;
    await sql`
      insert into upload_session_files (id, session_id, filename, mime_type, size_bytes, source_key, upload_mode, status)
      values ('usf_hold_1', 'r_art_hold', 'hold.pdf', 'application/pdf', 100, 'u1/r_art_hold/raw/hold.pdf', 'single', 'completed')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d_hold', 'o1', 'u1', 'p_ret', 'r_art_hold', 'hold.pdf', 'application/pdf', 'u1/r_art_hold/raw/hold.pdf', 'completed', 1)
    `;
    const deletedHoldFirst: string[] = [];
    await (maintenanceA as unknown as {
      purgeExpiredArtifacts(storage: { bucket: string; deleteKeys(keys: string[]): Promise<void> }, batchSize: number): Promise<void>;
    }).purgeExpiredArtifacts(
      { bucket: "b", deleteKeys: async (keys) => { deletedHoldFirst.push(...keys); } },
      1,
    );
    expect(deletedHoldFirst).toEqual(["u1/r_art_hold/md/hold.md"]);
    const holdQueueRow = await sql<{ pending_keys: string[] }[]>`
      select pending_keys from run_artifact_cleanup_queue where run_id = 'r_art_hold'
    `;
    expect(holdQueueRow).toEqual([{ pending_keys: ["u1/r_art_hold/raw/hold.pdf"] }]);
    // Draining while still ingesting defers without consuming failure attempts.
    await sql`update run_artifact_cleanup_queue set not_before = now() where run_id = 'r_art_hold'`;
    const holdDeletedWhileIngesting: string[] = [];
    const holdDrain1 = await drainStorageCleanupQueue(
      sql as never,
      { bucket: "b", deleteKeys: async (k) => { holdDeletedWhileIngesting.push(...k); }, listKeys: async () => ({ keys: [], nextContinuationToken: undefined }) },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(holdDeletedWhileIngesting).toEqual([]);
    expect(holdDrain1.deferred).toBeGreaterThanOrEqual(1);
    expect((await sql<{ attempts: number }[]>`select attempts from run_artifact_cleanup_queue where run_id = 'r_art_hold'`)[0]?.attempts).toBe(0);
    // Confirm session -> drain now deletes the raw key and removes the queue row!
    await sql`update upload_sessions set status = 'confirmed' where id = 'r_art_hold'`;
    await sql`update run_artifact_cleanup_queue set not_before = now() where run_id = 'r_art_hold'`;
    const holdDeletedAfterConfirm: string[] = [];
    await drainStorageCleanupQueue(
      sql as never,
      { bucket: "b", deleteKeys: async (k) => { holdDeletedAfterConfirm.push(...k); }, listKeys: async () => ({ keys: [], nextContinuationToken: undefined }) },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(holdDeletedAfterConfirm).toEqual(["u1/r_art_hold/raw/hold.pdf"]);
    expect(await sql`select 1 from run_artifact_cleanup_queue where run_id = 'r_art_hold'`).toEqual([]);

    // 2. Transient storage error leaves durable DB-authorized row in `run_artifact_cleanup_queue`.
    //    If a DETACHED surviving document (`run_id IS NULL`) holds a raw, parse, or derived reference before retry,
    //    recovery MUST protect ALL of them while deleting only the unshared key!
    //    Also verify `docslurp_worker` cannot forge cross-org keys or expand `pending_keys` in `run_artifact_cleanup_queue`.
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, artifacts)
      values
        (100, 'r_art_err', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 1, 'gerr', now() - interval '5 days', '{"d_art_err:txt":"s3://b/u1/r_art_err/txt/new.txt"}'::jsonb),
        (100, 'r_det_retry', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 1, 'gdr', now(), '{}'::jsonb)
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, parse_source_key, parse_source_sha256, parse_source_scan_version, status, page_count)
      values
        ('d_art_err', 'o1', 'u1', 'p_ret', 'r_art_err', 'err.pdf', 'application/pdf', 'u1/r_art_err/raw/err.pdf', 'u1/r_art_err/parse/err.pdf', ${validParseSha}, 1, 'completed', 1),
        ('d_det_retry', 'o1', 'u1', 'p_ret', 'r_det_retry', 'det-retry.pdf', 'application/pdf', 'u1/r_art_err/raw/shared-det.pdf', 'u1/r_art_err/parse/err.pdf', ${validParseSha}, 1, 'completed', 1)
    `;
    await expect(
      (maintenanceA as unknown as {
        purgeExpiredArtifacts(storage: { bucket: string; deleteKeys(keys: string[]): Promise<void> }, batchSize: number): Promise<void>;
      }).purgeExpiredArtifacts(
        { bucket: "b", deleteKeys: async () => { throw new Error("transient S3 error"); } },
        1,
      ),
    ).rejects.toThrow(/transient S3 error/);
    // Before retry, d_det_retry acquires an active reference to the derived text URI, AND its run is deleted so d_det_retry becomes detached (`run_id IS NULL`)!
    await sql`
      insert into document_artifact_refs(document_id, slot, uri, run_id, active)
      values ('d_det_retry', 'd_det_retry:txt', 's3://b/u1/r_art_err/txt/new.txt', 'r_det_retry', true)
    `;
    await sql`delete from project_runs where id = 'r_det_retry'`;

    // Verify `docslurp_worker` cannot inject cross-org keys or mutate scope/pending_keys on `run_artifact_cleanup_queue`!
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into run_artifact_cleanup_queue (org_id, project_id, run_id, storage_bucket, authorized_keys, pending_keys)
          values ('o1', 'p_ret', 'r_art_a', 'b', array['lancedb/o2/p2/vectors.lance'], array['lancedb/o2/p2/vectors.lance'])
        `),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        tx.savepoint((sp) => sp`
          update run_artifact_cleanup_queue
          set pending_keys = array['u1/r_art_err/raw/err.pdf', 'extracts/o2/secret.pdf']
          where run_id = 'r_art_err'
        `),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        tx.savepoint((sp) => sp`
          update run_artifact_cleanup_queue set org_id = 'o2' where run_id = 'r_art_err'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    const queuedBeforeDrain = await sql<{ run_id: string; pending_keys: string[] }[]>`
      select run_id, pending_keys from run_artifact_cleanup_queue
    `;
    expect(queuedBeforeDrain).toHaveLength(1);
    expect(queuedBeforeDrain[0]?.run_id).toBe("r_art_err");
    await sql`update run_artifact_cleanup_queue set not_before = now() where run_id = 'r_art_err'`;
    const recovered: string[] = [];
    const drainRes = await drainStorageCleanupQueue(
      sql as never,
      {
        bucket: "b",
        deleteKeys: async (keys: string[]) => { recovered.push(...keys); },
        listKeys: async () => ({ keys: [], nextContinuationToken: undefined }),
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(drainRes.failed).toBe(0);
    expect(drainRes.purged).toBeGreaterThanOrEqual(1);
    expect(await sql`select 1 from run_artifact_cleanup_queue`).toEqual([]);
    // Detached `d_det_retry` protected BOTH `u1/r_art_err/txt/new.txt` AND `u1/r_art_err/parse/err.pdf`!
    expect(recovered).toEqual(["u1/r_art_err/raw/err.pdf"]);

    // 3. Two-run batch in deleteExpiredRuns deletes BOTH runs cleanly with retention.run_deleted audit rows (no 23503!).
    await sql`update project_runs set created_at = now() where id in ('r_art_a', 'r_art_b', 'r_art_confirmed', 'r_art_hold', 'r_art_err')`;
    await (maintenanceA as unknown as { deleteExpiredRuns(batchSize: number): Promise<void> }).deleteExpiredRuns(2);
    const remaining = await sql<{ id: string }[]>`select id from project_runs where id in ('r_del1', 'r_del2')`;
    expect(remaining).toEqual([]);
    const audits = await sql<{ run_id: string | null; resource_id: string; action: string }[]>`
      select run_id, resource_id, action
      from audit_log
      where action = 'retention.run_deleted' and resource_id in ('r_del1', 'r_del2')
      order by resource_id asc
    `;
    expect(audits).toEqual([
      { run_id: null, resource_id: "r_del1", action: "retention.run_deleted" },
      { run_id: null, resource_id: "r_del2", action: "retention.run_deleted" },
    ]);
  }, 60_000);

  it("enforces finalized attempt immutability, non-negative costs, stats.withheldPages, and stage pii_basis integrity", async () => {
    // 1. project_run_brief_attempts: negative cost rejected; finalized rows frozen; ambiguous reconciles cleanly under docslurp_app.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_attempts (
            attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
            user_id, api_key_id, estimated_max_provider_cents, status
          ) values (
            '55555555-5555-4555-8555-555555555555', 'r_neg', 'o1', 'p1', 'g-neg', 'initial',
            'u1', null, -1.0000, 'dispatched'
          )
        `),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_attempts (
            attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
            user_id, api_key_id, estimated_max_provider_cents, status
          ) values (
            '55555555-5555-4555-8555-555555555556', 'r_nan', 'o1', 'p1', 'g-nan', 'initial',
            'u1', null, 'NaN'::numeric, 'dispatched'
          )
        `),
      ).rejects.toMatchObject({ code: "23514" });

      // Existing '33333333-...' is finalized (`usage_recorded`): status downgrade, provider_request_id wipe, and updated_at bump all rejected (55000).
      await expect(
        tx.savepoint((sp) => sp`
          update project_run_brief_attempts set status = 'failed'
          where attempt_id = '33333333-3333-4333-8333-333333333333'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_run_brief_attempts set provider_request_id = null
          where attempt_id = '33333333-3333-4333-8333-333333333333'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_run_brief_attempts set updated_at = updated_at + interval '1 second'
          where attempt_id = '33333333-3333-4333-8333-333333333333'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Exact idempotent no-op retry succeeds!
      await tx`
        update project_run_brief_attempts
        set status = status, provider_request_id = provider_request_id, updated_at = updated_at
        where attempt_id = '33333333-3333-4333-8333-333333333333'
      `;

      // Insert an ambiguous attempt, verify it cannot regress to 'dispatched' or overwrite provider_request_id, then reconcile to 'usage_recorded'.
      await tx`
        insert into project_run_brief_attempts (
          attempt_id, run_id, org_id, project_id, execution_generation, pass_kind,
          user_id, api_key_id, estimated_max_provider_cents, status, provider_request_id
        ) values (
          '66666666-6666-4666-8666-666666666666', 'r_reconcile', 'o1', 'p1', 'g-rec', 'initial',
          'u1', null, 0.2500, 'ambiguous', 'req_orig'
        )
      `;
      await expect(
        tx.savepoint((sp) => sp`
          update project_run_brief_attempts set status = 'dispatched'
          where attempt_id = '66666666-6666-4666-8666-666666666666'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_run_brief_attempts set provider_request_id = 'req_other'
          where attempt_id = '66666666-6666-4666-8666-666666666666'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await tx`
        update project_run_brief_attempts set status = 'usage_recorded', updated_at = now()
        where attempt_id = '66666666-6666-4666-8666-666666666666'
      `;
    });

    // 2. stats.withheldPages check when withholding = 'pages', AND in-place pii_basis forgery blocked!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'r_pii_b5', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index',
              '{"piiPolicy":{"enabled":true,"action":"block_indexing","patterns":["ssn"]}}'::jsonb, 1, 'gb5')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata, pii_epoch)
      values ('d_b5', 'o1', 'u1', 'p1', 'r_pii_b5', 'b5.pdf', 'application/pdf', 'u1/b5.pdf', 'processing', 2, '{}'::jsonb, 'tok-b5')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d_b5-p1', 'd_b5', 'r_pii_b5', 'u1', 1, 'SSN 123-45-6789 confidential', 6)
    `;
    await sql`
      insert into project_run_briefs(run_id, org_id, project_id, execution_generation, enrolled)
      values ('r_pii_b5', 'o1', 'p1', 'gb5', true)
    `;
    await sql`
      insert into document_run_stage_states(run_id, document_id, stage_name, status, attempts, attempt_token, stats)
      values
        ('r_pii_b5', 'd_b5', 'pii-detect', 'completed', 1, 'tok-b5',
         '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"pages","withheldPages":[1]}'::jsonb),
        ('r_pii_b5', 'd_b5', 'page-index', 'processing', 1, 'tok-pi', '{}'::jsonb)
    `;
    const fpB5 = runBriefPiiPolicyFingerprint({ enabled: true, action: "block_indexing", patterns: ["ssn"] });
    const shaB5 = runBriefTextSha256("SSN 123-45-6789 confidential");
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d_b5-p2', 'd_b5', 'r_pii_b5', 'u1', 2, 'MVIDIA shipping schedule clean page 2', 7)
    `;
    const shaB5p2 = runBriefTextSha256("MVIDIA shipping schedule clean page 2");
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // (a) Cannot mutate page-index pii_basis in place without starting a new attempt!
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states set pii_basis = 'tok-b5'
          where run_id = 'r_pii_b5' and document_id = 'd_b5' and stage_name = 'page-index'
        `),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/pii_basis/) });
      // (a2) Incrementing attempts while keeping the SAME attempt_token is ALSO blocked!
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states set attempts = attempts + 1, pii_basis = 'tok-b5'
          where run_id = 'r_pii_b5' and document_id = 'd_b5' and stage_name = 'page-index'
        `),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/pii_basis/) });
      // (a3) Setting stats.reused = true on an in-flight processing page-index with NULL pii_basis STILL blocks admission!
      await tx`
        update document_run_stage_states set stats = '{"reused":true}'::jsonb
        where run_id = 'r_pii_b5' and document_id = 'd_b5' and stage_name = 'page-index'
      `;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r_pii_b5', 'gb5', 'd_b5', 1, 'd_b5-p2', 2,
            ${shaB5p2}, 0, ${fpB5}, '{"mode":"pii-detect","scanToken":"tok-b5","coverageType":"full_scan","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "23514" });
      // (b) Even after a fresh page-index attempt with valid pii_basis, page 1 listed in stats.withheldPages is rejected!
      await tx`
        update document_run_stage_states
        set attempts = attempts + 1, attempt_token = 'tok-pi-2', pii_basis = 'tok-b5'
        where run_id = 'r_pii_b5' and document_id = 'd_b5' and stage_name = 'page-index'
      `;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r_pii_b5', 'gb5', 'd_b5', 1, 'd_b5-p1', 1,
            ${shaB5}, 0, ${fpB5}, '{"mode":"pii-detect","scanToken":"tok-b5","coverageType":"full_scan","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/pii-detect proof/) });
    });
    // (c) With corroborating documents.metadata.pii.scope = 'pages', page 1 STILL fails while clean page 2 succeeds!
    await sql`update documents set metadata = '{"pii":{"scope":"pages","withheldPages":[1]}}'::jsonb where id = 'd_b5'`;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r_pii_b5', 'gb5', 'd_b5', 1, 'd_b5-p1', 1,
            ${shaB5}, 0, ${fpB5}, '{"mode":"pii-detect","scanToken":"tok-b5","coverageType":"full_scan","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "23514" });
      await tx`
        insert into project_run_brief_candidates (
          run_id, execution_generation, document_id, slot, page_id, page_number,
          text_sha256, materialization_generation, policy_fingerprint, pii_proof
        ) values (
          'r_pii_b5', 'gb5', 'd_b5', 1, 'd_b5-p2', 2,
          ${shaB5p2}, 0, ${fpB5}, '{"mode":"pii-detect","scanToken":"tok-b5","coverageType":"full_scan","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
        )
      `;
    });

    // (d) deferred-map with enabled piiPolicy and OMITTED patterns (default detectors) rejects unscanned page
    //     even when document_maps and ingest-parsed document_page_states ARE present!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'r_def_omit', 'o1', 'u1', 'p1', 'upload', 'processing', 'document-map',
              '{"piiPolicy":{"enabled":true,"action":"block_document"}}'::jsonb, 1, 'gdo')
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, indexing_mode, metadata)
      values ('d_def_omit', 'o1', 'u1', 'p1', 'r_def_omit', 'omit.pdf', 'application/pdf', 'u1/omit.pdf', 'processing', 1, 'map', '{}'::jsonb)
    `;
    await sql`
      insert into document_maps(document_id, run_id, nodes)
      values ('d_def_omit', 'r_def_omit', '[]'::jsonb)
    `;
    await sql`
      insert into document_page_states(document_id, page_number, state, materialized_by)
      values ('d_def_omit', 1, 'indexed', 'ingest')
    `;
    await sql`
      insert into document_pages(id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d_def_omit-p1', 'd_def_omit', 'r_def_omit', 'u1', 1, 'Unscanned SSN 123-45-6789', 5)
    `;
    await sql`
      insert into project_run_briefs(run_id, org_id, project_id, execution_generation, enrolled)
      values ('r_def_omit', 'o1', 'p1', 'gdo', true)
    `;
    const fpOmit = runBriefPiiPolicyFingerprint({ enabled: true, action: "block_document" });
    const shaOmit = runBriefTextSha256("Unscanned SSN 123-45-6789");
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r_def_omit', 'gdo', 'd_def_omit', 1, 'd_def_omit-p1', 1,
            ${shaOmit}, 0, ${fpOmit}, '{"mode":"deferred-map","coverageType":"scanned_pages","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/affirmative scanned page metadata/) });
    });
    // Recording affirmative scanned page allows admission!
    await sql`update documents set metadata = '{"pii":{"scanPending":true,"scannedPages":[1],"scope":"none"}}'::jsonb where id = 'd_def_omit'`;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`
        insert into project_run_brief_candidates (
          run_id, execution_generation, document_id, slot, page_id, page_number,
          text_sha256, materialization_generation, policy_fingerprint, pii_proof
        ) values (
          'r_def_omit', 'gdo', 'd_def_omit', 1, 'd_def_omit-p1', 1,
          ${shaOmit}, 0, ${fpOmit}, '{"mode":"deferred-map","coverageType":"scanned_pages","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
        )
      `;
    });
  }, 60_000);

  it("handles embedded dots, legacy storage_prefix protection, post-purge immutability, padded/uppercase URIs, and mixed/unblock UPDATEs", async () => {
    const validParseSha = "b".repeat(64);
    const maintenance = new Maintenance(sql as never);
    // 1. Embedded-dot filename + non-file metadata ('pdf', 'simple') + padded/uppercase live owners + run-level map URI!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, artifacts)
      values
        (100, 'r_dots', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 2, 'gdots', now() - interval '7 days',
         '{"d_dots:format":"pdf","d_dots:playbook":"simple","run_manifest":"s3://b/u2/live/run-manifest.json"}'::jsonb),
        (100, 'r_live_ws', 'o2', 'u2', 'p2', 'upload', 'completed', 'completed', '{}', 1, 'glws', now(),
         '{"run_manifest":"s3://b/u2/live/run-manifest.json"}'::jsonb)
    `;
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, parse_source_key, parse_source_sha256, parse_source_scan_version, status, page_count)
      values
        ('d_dots', 'o1', 'u1', 'p_ret', 'r_dots', 'MVIDIA..Manifest.pdf', 'application/pdf', 'u1/r_dots/raw/MVIDIA..Manifest.pdf', 'u2/live/upper.pdf', ${validParseSha}, 1, 'completed', 1),
        ('d_dots_ws', 'o1', 'u1', 'p_ret', 'r_dots', 'ws.pdf', 'application/pdf', 'u2/live/ws.pdf', null, null, null, 'completed', 1),
        ('d_live_ws', 'o2', 'u2', 'p2', 'r_live_ws', 'ws.pdf', 'application/pdf', E'\tu2/live/ws.pdf ', '  S3://b/u2/live/upper.pdf  ', ${validParseSha}, 1, 'completed', 1)
    `;
    const deletedDots: string[] = [];
    await (maintenance as unknown as {
      purgeExpiredArtifacts(storage: { bucket: string; deleteKeys(keys: string[]): Promise<void> }, batchSize: number): Promise<void>;
    }).purgeExpiredArtifacts({ bucket: "b", deleteKeys: async (k) => { deletedDots.push(...k); } }, 5);
    expect(deletedDots).toEqual(["u1/r_dots/raw/MVIDIA..Manifest.pdf"]);

    // 2. Post-purge poisoning of project_runs.artifacts and project_run_stage_states blocked for docslurp_worker (55000)!
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`update project_runs set artifacts = '{"evil":"lancedb/o2/p2/vectors.lance"}'::jsonb where id = 'r_dots'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_stage_states (run_id, stage_name, status, artifact_uri)
          values ('r_dots', 'evil-stage', 'completed', 's3://b/system/integrity/prod-manifest.json')
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // 3. Mixed UPDATE hiding blocked owner + 1-step/2-step unblock bypasses ALL blocked (23514),
    //    while mixed UPDATE with an already-live owner succeeds!
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values
        ('d_mix_target', 'o1', 'u1', 'p_ret', 'r_live_copy', 'mix.pdf', 'application/pdf', 'u1/fresh/mix.pdf', 'queued', 1),
        ('d_mix_live_owner', 'o1', 'u1', 'p_ret', 'r_live_copy', 'shared.pdf', 'application/pdf', 'shared_live_raw_key', 'completed', 1)
    `;
    // Mixed UPDATE touching both d_mix_target (changing key to purged MVIDIA..Manifest.pdf) and d_dots (unchanged blocked owner) -> 23514!
    await expect(
      sql`
        update documents
        set source_key = case when id = 'd_mix_target' then 'u1/r_dots/raw/MVIDIA..Manifest.pdf' else source_key end,
            page_count = 2
        where id in ('d_mix_target', 'd_dots')
      `,
    ).rejects.toMatchObject({ code: "23514" });
    // 1-step unblock & 2-step unblock under runtime roles (`docslurp_worker` and `docslurp_app`) -> 23514!
    await sql`
      insert into documents(id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, source_materialization_blocked)
      values ('d_two_step', 'o1', 'u1', 'p_ret', 'r_live_copy', 'ts.pdf', 'application/pdf', 'u1/r_dots/raw/MVIDIA..Manifest.pdf', 'queued', 1, true)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`update documents set run_id = null, source_materialization_blocked = false, purged_at = null where id = 'd_dots'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set source_materialization_blocked = false where id = 'd_two_step'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    // Mixed UPDATE with pre-existing live owner d_mix_live_owner -> ALLOWED!
    await sql`
      update documents
      set source_key = case when id = 'd_mix_target' then 'shared_live_raw_key' else source_key end,
          page_count = 3
      where id in ('d_mix_target', 'd_mix_live_owner')
    `;

    // 4. Legacy storage_prefix drainer protects live parse key, detached/attached active Markdown ref,
    //    AND defers temporary creation_source_keys holds!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, creation_source_keys)
      values (100, 'r_hold_create', 'o1', 'u1', 'p_ret', 'upload', 'queued', 'queued', '{}', 1, 'ghc', now(), array['u1/r_gone_pfx/parse/held.pdf'])
    `;
    await sql`
      insert into document_artifact_refs(document_id, slot, uri, run_id, active)
      values ('d_mix_live_owner', 'd_mix_live_owner:md', 's3://b/u1/r_gone_pfx/md/keep.md', null, true)
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values (
        'storage_prefix', 'o1', 'u1/r_gone_pfx/',
        '{"projectId":"p_ret"}'::jsonb,
        array['s3://b/u1/r_gone_pfx/md/keep.md', 's3://b/u1/r_gone_pfx/raw/expired.pdf'],
        'run_deleted', now()
      )
    `;
    let listedKeys = [
      "u1/r_gone_pfx/md/keep.md",
      "u1/r_gone_pfx/parse/held.pdf",
      "u1/r_gone_pfx/raw/expired.pdf",
    ];
    const pfxDeleted: string[] = [];
    const pfxDrain1 = await drainStorageCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async ({ prefix }) => ({
          keys: listedKeys.filter((k) => !prefix || k.startsWith(prefix)),
          nextContinuationToken: undefined,
        }),
        deleteKeys: async (keys: string[]) => {
          pfxDeleted.push(...keys);
          listedKeys = listedKeys.filter((k) => !keys.includes(k));
        },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(pfxDeleted).toEqual(["u1/r_gone_pfx/raw/expired.pdf"]);
    expect(pfxDrain1.deferred).toBeGreaterThanOrEqual(1);
    // Once creation hold clears, re-draining deletes `held.pdf` while STILL protecting live `keep.md`!
    await sql`update project_runs set creation_source_keys = '{}'::text[] where id = 'r_hold_create'`;
    await sql`update storage_cleanup_queue set not_before = now() where target = 'u1/r_gone_pfx/'`;
    await drainStorageCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async ({ prefix }) => ({
          keys: listedKeys.filter((k) => !prefix || k.startsWith(prefix)),
          nextContinuationToken: undefined,
        }),
        deleteKeys: async (keys: string[]) => {
          pfxDeleted.push(...keys);
          listedKeys = listedKeys.filter((k) => !keys.includes(k));
        },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(new Set(pfxDeleted)).toEqual(new Set(["u1/r_gone_pfx/raw/expired.pdf", "u1/r_gone_pfx/parse/held.pdf"]));
    expect(pfxDeleted).not.toContain("u1/r_gone_pfx/md/keep.md");
    expect(listedKeys).toEqual(["u1/r_gone_pfx/md/keep.md"]);

    // 5. ECMAScript Unicode whitespace parity (U+00A0, U+2007, U+202F, U+FEFF) + SQL dot-segment rejection
    //    + SECURITY DEFINER write_run_artifacts post-purge block + 2-step purged_at unblock rejection
    //    + storage_prefix explicit reserved/metadata rejection!
    const [normChecks] = await sql<{
      nbsp: string | null;
      bom: string | null;
      nnbsp: string | null;
      dotOk: boolean;
      trav1: boolean;
      trav2: boolean;
      trav3: boolean;
    }[]>`
      select
        public.docslurp_normalize_storage_key_for_bucket(chr(160) || 'S3://b/u1/nb/raw.pdf' || chr(160), 'b') as nbsp,
        public.docslurp_normalize_storage_key(chr(65279) || 'u1/bom/a.pdf' || chr(65279)) as bom,
        public.docslurp_normalize_storage_key(chr(8239) || 'u1/nnbsp/a.pdf' || chr(8239)) as nnbsp,
        public.docslurp_is_run_deletable_key('u1/r1/raw/MVIDIA..Manifest.pdf') as "dotOk",
        public.docslurp_is_run_deletable_key('u1/r1/../u2/secret.pdf') as trav1,
        public.docslurp_is_run_deletable_key('u1/r1/./a.pdf') as trav2,
        public.docslurp_is_run_deletable_key('./u1/a.pdf') as trav3
    `;
    expect(normChecks).toEqual({
      nbsp: "u1/nb/raw.pdf",
      bom: "u1/bom/a.pdf",
      nnbsp: "u1/nnbsp/a.pdf",
      dotOk: true,
      trav1: false,
      trav2: false,
      trav3: false,
    });

    // SECURITY DEFINER write_run_artifacts cannot mutate artifacts on an already-purged run;
    // non-owner worker cannot detach a purged-run document via purged_at=now() or insert pre-purged runs!
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          select write_run_artifacts('r_dots', '{"evil":"s3://b/u2/r_live/doppler/x.png"}'::jsonb, false, false, 'gdots')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set purged_at = now(), source_materialization_blocked = false, run_id = null where id = 'd_dots'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, artifacts_purged_at)
          values (100, 'r_prepurged', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 0, 'gp', now())
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // storage_prefix explicit artifact_uris rejects metadata ('pdf','simple'), reserved roots, and cross-org roots!
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values (
        'storage_prefix', 'o1', 'u1/r_reserved_test/',
        '{"projectId":"p_ret"}'::jsonb,
        array['pdf', 'simple', 's3://b/system/mvidia/manifest.json', 'exports/mvidia/out.zip', 's3://b/u2/other-org/secret.pdf'],
        'run_deleted', now()
      )
    `;
    const reservedDeleted: string[] = [];
    await drainStorageCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async () => ({ keys: [], nextContinuationToken: undefined }),
        deleteKeys: async (k: string[]) => { reservedDeleted.push(...k); },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(reservedDeleted).toEqual([]);
  }, 60_000);

  it("Round 11 regressions: tombstoning on purged runs, reclaimReusedArtifacts live-ref protection, conflicting ancestor pii-detect, and worker org-membership / delete / unblock guards", async () => {
    // 1. SQL vs TS fingerprint parity for omitted patterns vs explicit 9 defaults vs empty array.
    const [fpRow] = await sql<{ omit: string; empty: string }[]>`
      select
        public.docslurp_run_brief_pii_policy_fingerprint('{"piiPolicy":{"enabled":true,"action":"block_document"}}'::jsonb) as omit,
        public.docslurp_run_brief_pii_policy_fingerprint('{"piiPolicy":{"enabled":true,"action":"block_document","patterns":[]}}'::jsonb) as empty
    `;
    expect(fpRow!.omit).toBe(runBriefPiiPolicyFingerprint({ enabled: true, action: "block_document" }));
    expect(fpRow!.empty).toBe(runBriefPiiPolicyFingerprint({ enabled: true, action: "block_document", patterns: [] }));
    expect(fpRow!.omit).not.toBe(fpRow!.empty);

    // 2. Architect R10-1: purgeSupersededDocuments can tombstone (purged_at: NULL -> NOT NULL) a doc on an artifact-purged run!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, artifacts_purged_at)
      values
        (100, 'r11_purged', 'o1', 'u1', 'p_ret', 'upload', 'completed', 'completed', '{}', 1, 'g11p', now() - interval '7 days', now() - interval '1 day'),
        (100, 'r11_new', 'o1', 'u1', 'p_ret', 'upload', 'processing', 'extract', '{}', 1, 'g11n', now(), null)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, superseded_at, superseded_by_document_id, source_materialization_blocked)
      values
        ('d11_new', 'o1', 'u1', 'p_ret', 'r11_new', 'manifest.pdf', 'application/pdf', 'u1/r11_new/raw/manifest.pdf', 'completed', 1, null, null, false),
        ('d11_old', 'o1', 'u1', 'p_ret', 'r11_purged', 'manifest.pdf', 'application/pdf', 'u1/r11_purged/raw/manifest.pdf', 'completed', 1, now() - interval '2 days', 'd11_new', true)
    `;
    const purgeRes = await purgeSupersededDocuments(
      sql as never,
      { bucket: "b", listKeys: async () => ({ keys: [], nextContinuationToken: undefined }), deleteKeys: async () => {} },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(purgeRes.failed).toBe(0);
    expect(purgeRes.purged).toBeGreaterThanOrEqual(1);
    const [tombstoned] = await sql<{ purged_at: Date | null }[]>`select purged_at from documents where id = 'd11_old'`;
    expect(tombstoned?.purged_at).not.toBeNull();

    // 3. Architect R10-2 & MEDIUM: reclaimReusedArtifacts respects live document_artifact_refs, and cleanDeletedDocuments defers listing-only holds.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d11_live_ref', 'o1', 'u1', 'p_ret', 'r11_new', 'live-ref.pdf', 'application/pdf', 'u1/r11_new/raw/live-ref.pdf', 'completed', 1)
    `;
    await sql`
      insert into document_artifact_refs (document_id, run_id, slot, uri)
      values ('d11_live_ref', 'r11_new', 'd11_live_ref:markdown', 's3://b/u1/r11_shared/md/shared.md')
    `;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
      values ('d11_deleted_doc', 'o1', 'p_ret', 'u1', 'r11_deleted_run', null, false, false, '[]'::jsonb, array['s3://b/u1/r11_shared/md/shared.md'], '{}', now())
    `;
    const reclaimedDeleted: string[] = [];
    const cleanRes = await drainDocumentCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async ({ prefix }: { prefix: string }) => ({
          keys: prefix === "u1/r11_shared/"
            ? ["u1/r11_shared/md/shared.md", "u1/r11_shared/txt/shared.txt"]
            : [],
        }),
        deleteKeys: async (keys: string[]) => { reclaimedDeleted.push(...keys); },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(reclaimedDeleted).not.toContain("u1/r11_shared/md/shared.md");
    expect(reclaimedDeleted).toContain("u1/r11_shared/txt/shared.txt");
    expect(cleanRes.purged).toBe(1);

    // 3b. Architect MEDIUM: listing-only temporary hold in cleanOneDocument returns "deferred" (not "cleaned")!
    await sql`
      insert into upload_sessions (id, org_id, user_id, status)
      values ('us11_hold', 'o1', 'u1', 'uploading')
    `;
    await sql`
      insert into upload_session_files (id, session_id, filename, mime_type, source_key, upload_mode, status)
      values ('usf11_hold', 'us11_hold', 'held.pdf', 'application/pdf', 'u1/r11_new/markdown/d11_hold_doc.md', 'single', 'pending')
    `;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
      values ('d11_hold_doc', 'o1', 'p_ret', 'u1', 'r11_new', null, false, false, '[]'::jsonb, '{}', '{}', now())
    `;
    const holdDeleted: string[] = [];
    const holdCleanRes = await drainDocumentCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async () => ({ keys: ["u1/r11_new/markdown/d11_hold_doc.md"] }),
        deleteKeys: async (keys: string[]) => { holdDeleted.push(...keys); },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(holdDeleted).toEqual([]);
    expect(holdCleanRes.purged).toBe(0);
    expect(holdCleanRes.deferred).toBeGreaterThanOrEqual(1);
    const [stillQueued] = await sql<{ document_id: string }[]>`select document_id from document_cleanup_queue where document_id = 'd11_hold_doc'`;
    expect(stillQueued?.document_id).toBe("d11_hold_doc");
    await sql`delete from document_cleanup_queue where document_id = 'd11_hold_doc'`;
    await sql`delete from upload_sessions where id = 'us11_hold'`;

    // 4. Architect R10-3 & Adversarial R10-B3: conflicting ancestor pii-detect stage rejects page 1 even when anc.metadata.pii only lists page 2!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values
        (100, 'r11_anc', 'o1', 'u1', 'p1', 'upload', 'completed', 'completed', '{"piiPolicy":{"enabled":true,"action":"block_indexing","patterns":["ssn"]}}'::jsonb, 1, 'g11a'),
        (100, 'r11_tgt', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}'::jsonb, 1, 'g11t')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
      values
        ('d11_anc', 'o1', 'u1', 'p1', 'r11_anc', 'anc.pdf', 'application/pdf', 'u1/r11_anc/raw/anc.pdf', 'completed', 2,
         '{"pii":{"scope":"pages","withheldPages":[2],"blocked":false,"redacted":false,"reviewRequired":false}}'::jsonb),
        ('d11_tgt', 'o1', 'u1', 'p1', 'r11_tgt', 'tgt.pdf', 'application/pdf', 'u1/r11_tgt/raw/tgt.pdf', 'processing', 2, '{}'::jsonb)
    `;
    await sql`update documents set reused_from_document_id = 'd11_anc' where id = 'd11_tgt'`;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, started_at, completed_at)
      values
        ('r11_anc', 'd11_anc', 'pii-detect', 'completed', 1, '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"pages","withheldPages":[1]}'::jsonb, now(), now()),
        ('r11_tgt', 'd11_tgt', 'page-index', 'completed', 1, '{"reused":true}'::jsonb, now(), now())
    `;
    await sql`
      insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d11_anc-p1', 'd11_anc', 'r11_anc', 'u1', 1, 'MVIDIA confidential ancestor page 1', 6),
        ('d11_tgt-p1', 'd11_tgt', 'r11_tgt', 'u1', 1, 'MVIDIA confidential ancestor page 1', 6)
    `;
    await sql`
      insert into project_run_briefs (run_id, org_id, project_id, execution_generation, enrolled)
      values ('r11_tgt', 'o1', 'p1', 'g11t', true)
    `;
    const reusedConflict = await recordReusedRunBriefCandidates(sql as never, {
      orgId: "o1",
      runId: "r11_tgt",
      executionGeneration: "g11t",
      targetDocumentIds: ["d11_tgt"],
      policyFingerprint: runBriefPiiPolicyFingerprint({ enabled: false }),
      piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: new Date().toISOString() },
    });
    expect(reusedConflict).toBe(false);

    // 5. Adversarial R10-M1: page-index status = 'queued' with started_at = null & attempts = 1 is enforced for pii_basis!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'r11_q', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{"piiPolicy":{"enabled":true,"action":"block_indexing","patterns":["ssn"]}}'::jsonb, 1, 'g11q')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, pii_epoch)
      values ('d11_q', 'o1', 'u1', 'p1', 'r11_q', 'q.pdf', 'application/pdf', 'u1/r11_q/raw/q.pdf', 'processing', 1, 'tok11')
    `;
    await sql`
      insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate)
      values ('d11_q-p1', 'd11_q', 'r11_q', 'u1', 1, 'Queued page-index text', 4)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, attempt_token, started_at, completed_at)
      values ('r11_q', 'd11_q', 'pii-detect', 'completed', 1, '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb, 'tok11', now(), now())
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, pii_basis, started_at)
      values ('r11_q', 'd11_q', 'page-index', 'queued', 1, '{}'::jsonb, 'pre:tok11', null)
    `;
    await sql`
      insert into project_run_briefs (run_id, org_id, project_id, execution_generation, enrolled)
      values ('r11_q', 'o1', 'p1', 'g11q', true)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r11_q', 'g11q', 'd11_q', 1, 'd11_q-p1', 1,
            ${runBriefTextSha256("Queued page-index text")}, 0, ${runBriefPiiPolicyFingerprint({ enabled: true, action: "block_indexing", patterns: ["ssn"] })},
            '{"mode":"pii-detect","scanToken":"tok11","coverageType":"full_scan","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/in-flight page-index pii_basis/) });
    });

    // 6. Adversarial R10-B1 & R10-B2: worker cannot forge project_runs.user_id to another org's user,
    //    cannot unblock detached source_materialization_blocked doc, and cannot DELETE a blocked doc.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, source_materialization_blocked)
      values ('d11_det_blk', 'o1', 'u1', 'p_ret', null, 'det-blk.pdf', 'application/pdf', 'u1/det/raw/blk.pdf', 'completed', 1, true)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
          values (100, 'r11_forged_u', 'o1', 'u2', 'p1', 'upload', 'completed', 'completed', '{}', 0, 'gfu')
        `),
      ).rejects.toMatchObject({ code: "55000", message: expect.stringMatching(/worker role cannot insert project_runs rows/) });
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs set user_id = 'u2' where id = 'r11_new'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update organizations set created_by_user_id = 'u2' where id = 'o1'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update projects set user_id = 'u2' where id = 'p_ret'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set purged_at = now(), source_materialization_blocked = false where id = 'd11_det_blk'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R11-B2 + R23-B2: worker cannot wipe source_key on a detached blocked doc nor directly delete it,
      // and when docslurp_app deletes a blocked doc its key is recorded in append-only purged_source_keys so cloning fails with 23514!
      await expect(
        tx.savepoint((sp) => sp`
          update documents set source_key = 'u1/r_dummy/raw/wiped.pdf' where id = 'd11_det_blk'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`delete from documents where id = 'd11_det_blk'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`delete from documents where id = 'd11_det_blk'`;
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d11_clone_det', 'o1', 'u1', 'p_ret', 'r11_new', 'det-blk.pdf', 'application/pdf', 'u1/det/raw/blk.pdf', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "23514" });
      // Direct clone of a superseded purged_at doc (d11_old) is also rejected!
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d11_clone_sup', 'o1', 'u1', 'p_ret', 'r11_new', 'manifest.pdf', 'application/pdf', 'u1/r11_purged/raw/manifest.pdf', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "23514" });
      // Worker cannot directly insert or tamper with storage_prefix rows in storage_cleanup_queue!
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
          values ('storage_prefix', null, 'backups/prod/', '{}'::jsonb, '{}'::text[], 'forged', now())
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // 7. Adversarial R10-B1: storage_prefix rejects forged roots (backups/prod/, u2/r_fake/), cross-run sibling URIs, and protects upload_cleanup_owners!
    await sql`
      insert into upload_sessions (id, org_id, user_id, status)
      values ('us11_sealed', 'o1', 'u1', 'ingesting')
    `;
    await sql`
      insert into upload_session_files (id, session_id, filename, mime_type, source_key, upload_mode, status)
      values ('usf11_sealed', 'us11_sealed', 'held-upload.pdf', 'application/pdf', 'u1/r11_pfx/raw/orig-upload.pdf', 'single', 'pending')
    `;
    await sql`
      insert into upload_cleanup_owners (original_key, sealed_key, org_id)
      values ('u1/r11_pfx/raw/orig-upload.pdf', 'u1/r11_pfx/raw/sealed-held-upload.pdf', 'o1')
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values
        ('storage_prefix', 'o1', 'backups/prod/', '{"projectId":"p_ret"}'::jsonb, array['backups/prod/dump.sql'], 'run_deleted', now()),
        ('storage_prefix', 'o1', 'u2/r_fake/', '{"projectId":"p_ret"}'::jsonb, array['u2/r_fake/secret.pdf'], 'run_deleted', now()),
        ('storage_prefix', 'o1', 'u1/r11_pfx/', '{"projectId":"p_ret"}'::jsonb, array['s3://b/u1/sibling/other.md', 's3://b/u1/r11_pfx/raw/sealed-held-upload.pdf'], 'run_deleted', now())
    `;
    const pfxR11Deleted: string[] = [];
    let r11PfxKeys = ["u1/r11_pfx/raw/sealed-held-upload.pdf", "u1/r11_pfx/raw/safe.pdf"];
    const pfxR11Res = await drainStorageCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async ({ prefix }: { prefix: string }) => ({
          keys: prefix === "u1/r11_pfx/" ? [...r11PfxKeys] : [`${prefix}should-not-delete.bin`],
        }),
        deleteKeys: async (keys: string[]) => {
          pfxR11Deleted.push(...keys);
          r11PfxKeys = r11PfxKeys.filter((k) => !keys.includes(k));
        },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(pfxR11Deleted).toEqual(["u1/r11_pfx/raw/safe.pdf"]);
    expect(r11PfxKeys).toEqual(["u1/r11_pfx/raw/sealed-held-upload.pdf"]);
    expect(pfxR11Res.failed).toBe(2);
    expect(pfxR11Res.deferred).toBe(1);
    await sql`delete from storage_cleanup_queue where target in ('backups/prod/', 'u2/r_fake/', 'u1/r11_pfx/')`;
    await sql`delete from upload_sessions where id = 'us11_sealed'`;
  }, 60_000);

  it("Round 12 regressions: worker retention after artifact expiry, offboarding non-creator prefix drain, null-org refusal, 6-row ancestor PII matrix, and page-index attempts/failed guards", async () => {
    // 1. Architect R11-1 & Perf B1: docslurp_worker completes purgeExpiredArtifacts AND deleteExpiredRuns
    //    on a populated expired run followed by a second expired run, while durably blocking source_key revival!
    await sql`
      insert into projects (id, org_id, user_id, name, artifact_retention_days, run_retention_days)
      values ('p12_ret', 'o1', 'u1', 'MVIDIA Retention', 1, 2)
    `;
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, created_at, updated_at, finished_at)
      values
        (100, 'r12_pop', 'o1', 'u1', 'p12_ret', 'upload', 'completed', 'completed', '{}'::jsonb, 1, 'g12pop', now() - interval '6 days', now() - interval '6 days', now() - interval '6 days'),
        (100, 'r12_empty', 'o1', 'u1', 'p12_ret', 'upload', 'completed', 'completed', '{}'::jsonb, 0, 'g12emp', now() - interval '5 days', now() - interval '5 days', now() - interval '5 days'),
        (100, 'r12_live', 'o1', 'u1', 'p12_ret', 'upload', 'processing', 'extract', '{}'::jsonb, 0, 'g12liv', now(), now(), null)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d12_pop', 'o1', 'u1', 'p12_ret', 'r12_pop', 'gpu-manifest.pdf', 'application/pdf', 'u1/r12_pop/raw/gpu-manifest.pdf', 'completed', 1)
    `;
    const r12DeletedKeys: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const workerMaint = new Maintenance(sql as never);
      await workerMaint.runRetentionSweep(
        {
          bucket: "b",
          listKeys: async () => ({ keys: [], truncated: false, nextContinuationToken: null }),
          deleteKeys: async (keys: string[]) => { r12DeletedKeys.push(...keys); },
        } as never,
        10,
      );
      expect(r12DeletedKeys).toContain("u1/r12_pop/raw/gpu-manifest.pdf");
      // Both expired runs and the populated document are gone, while purged_source_keys blocks cloning!
      const survivingRuns = await sql<{ id: string }[]>`
        select id from project_runs where id in ('r12_pop', 'r12_empty')
      `;
      expect(survivingRuns).toEqual([]);
      await expect(
        sql`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d12_revive', 'o1', 'u1', 'p12_ret', 'r12_live', 'gpu-manifest.pdf', 'application/pdf', 'u1/r12_pop/raw/gpu-manifest.pdf', 'processing', 1)
        `,
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await sql`reset role`;
    }

    // 2. Architect R11-2 & Security HIGH 1: non-creator org member offboarding deletes membership, project,
    //    and upload session as docslurp_app; docslurp_worker drains u3/r12_u3/ cleanly in 1 pass!
    await sql`insert into "user" (id, name, email) values ('u3', 'MVIDIA Member', 'u3@example.com')`;
    await sql`insert into org_memberships (org_id, user_id, role) values ('o1', 'u3', 'member')`;
    await sql`insert into projects (id, org_id, user_id, name) values ('p12_u3', 'o1', 'u3', 'Member Project')`;
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, artifacts)
      values (100, 'r12_u3', 'o1', 'u3', 'p12_u3', 'upload', 'completed', 'completed', '{}'::jsonb, 0, 'g12u3', '{"manifest":"s3://b/u3/r12_u3/manifest.json"}'::jsonb)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`delete from org_memberships where org_id = 'o1' and user_id = 'u3'`;
      await tx`delete from projects where id = 'p12_u3'`;
    });
    await sql`update storage_cleanup_queue set not_before = now() where target = 'u3/r12_u3/'`;
    const u3Deleted: string[] = [];
    let u3Objects = ["u3/r12_u3/manifest.json"];
    await sql`set role docslurp_worker`;
    try {
      const res = await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async ({ prefix }: { prefix: string }) => ({
            keys: prefix === "u3/r12_u3/" ? [...u3Objects] : [],
          }),
          deleteKeys: async (keys: string[]) => {
            u3Deleted.push(...keys);
            u3Objects = u3Objects.filter((k) => !keys.includes(k));
          },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
      );
      expect(res.failed).toBe(0);
    } finally {
      await sql`reset role`;
    }
    expect(u3Deleted).toEqual(["u3/r12_u3/manifest.json"]);

    // 3. Security HIGH 2 & Adversarial R11-B1: null-org storage_prefix produces zero storage I/O;
    //    run_deleted rejects sibling /raw/ URIs outside row.target!
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values
        ('storage_prefix', null, 'backups/prod/', '{}'::jsonb, array['backups/prod/wal.tar'], 'legacy', now()),
        ('storage_prefix', 'o1', 'u1/r12_sib/', '{"projectId":"p1"}'::jsonb, array['s3://b/u1/other_sess/raw/sibling.pdf'], 'run_deleted', now())
    `;
    let nullOrgIoCalls = 0;
    const sibDeleted: string[] = [];
    const nullOrgRes = await drainStorageCleanupQueue(
      sql as never,
      {
        bucket: "b",
        listKeys: async ({ prefix }: { prefix: string }) => {
          if (prefix === "backups/prod/") nullOrgIoCalls += 1;
          return { keys: [] };
        },
        deleteKeys: async (keys: string[]) => {
          sibDeleted.push(...keys);
        },
      },
      { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: "/tmp/unused" },
    );
    expect(nullOrgIoCalls).toBe(0);
    expect(sibDeleted).toEqual([]);
    expect(nullOrgRes.failed).toBeGreaterThanOrEqual(1);
    await sql`delete from storage_cleanup_queue where target in ('backups/prod/', 'u1/r12_sib/')`;

    // 4. Architect R11-3, Security MEDIUM, Perf H2 & Adversarial R11-M1:
    //    Full 6-row ancestor pii-detect matrix + missing stage + pii_epoch mismatch across BOTH reuse and post-scan!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values
        (100, 'r12_anc', 'o1', 'u1', 'p1', 'upload', 'completed', 'completed', '{"piiPolicy":{"enabled":true,"action":"block_indexing","patterns":["ssn"]}}'::jsonb, 1, 'g12a'),
        (100, 'r12_reuse', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{}'::jsonb, 1, 'g12r'),
        (100, 'r12_ps', 'o1', 'u1', 'p1', 'upload', 'processing', 'page-index', '{"piiPolicy":{"enabled":true,"action":"block_indexing","patterns":["ssn"]}}'::jsonb, 1, 'g12ps')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, pii_epoch, metadata)
      values
        ('d12_anc', 'o1', 'u1', 'p1', 'r12_anc', 'anc12.pdf', 'application/pdf', 'u1/r12_anc/raw/anc12.pdf', 'completed', 2, 'ep12',
         '{"pii":{"scope":"pages","withheldPages":[2],"blocked":false,"redacted":false,"reviewRequired":false,"scanComplete":true}}'::jsonb),
        ('d12_reuse', 'o1', 'u1', 'p1', 'r12_reuse', 'r12.pdf', 'application/pdf', 'u1/r12_reuse/raw/r12.pdf', 'processing', 2, null, '{}'::jsonb),
        ('d12_ps', 'o1', 'u1', 'p1', 'r12_ps', 'ps12.pdf', 'application/pdf', 'u1/r12_ps/raw/ps12.pdf', 'processing', 2, 'ep12_tgt', '{}'::jsonb)
    `;
    await sql`update documents set reused_from_document_id = 'd12_anc' where id in ('d12_reuse', 'd12_ps')`;
    await sql`
      insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate)
      values
        ('d12_anc-p1', 'd12_anc', 'r12_anc', 'u1', 1, 'MVIDIA page 1 clean compliance summary for matrix verification.', 10),
        ('d12_reuse-p1', 'd12_reuse', 'r12_reuse', 'u1', 1, 'MVIDIA page 1 clean compliance summary for matrix verification.', 10),
        ('d12_ps-p1', 'd12_ps', 'r12_ps', 'u1', 1, 'MVIDIA page 1 clean compliance summary for matrix verification.', 10)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, attempt_token, started_at, completed_at)
      values
        ('r12_reuse', 'd12_reuse', 'page-index', 'completed', 1, '{"reused":true}'::jsonb, null, now(), now()),
        ('r12_ps', 'd12_ps', 'page-index', 'completed', 1, '{"reused":true}'::jsonb, null, now(), now()),
        ('r12_ps', 'd12_ps', 'pii-detect', 'completed', 1, '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb, 'ep12_tgt', now(), now())
    `;
    await sql`
      insert into project_run_briefs (run_id, org_id, project_id, execution_generation, enrolled)
      values
        ('r12_reuse', 'o1', 'p1', 'g12r', true),
        ('r12_ps', 'o1', 'p1', 'g12ps', true)
    `;
    const matrixCases: Array<{
      name: string;
      stageStats: Record<string, unknown> | null;
      attemptToken?: string;
      expectAdmit: boolean;
    }> = [
      { name: "missing pii-detect stage on full-index withholding ancestor", stageStats: null, expectAdmit: false },
      { name: "pii_epoch mismatch", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "pages", withheldPages: [2] }, attemptToken: "ep12_OLD", expectAdmit: false },
      { name: "pages with [1] withheld", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "pages", withheldPages: [1] }, expectAdmit: false },
      { name: "pages with [] empty", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "pages", withheldPages: [] }, expectAdmit: false },
      { name: "pages with string element", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "pages", withheldPages: ["2"] }, expectAdmit: false },
      { name: "pages with withheldPages missing", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "pages" }, expectAdmit: false },
      { name: "withholding missing with withheldPages [1]", stageStats: { blocked: false, redacted: false, reviewRequired: false, withheldPages: [1] }, expectAdmit: false },
      { name: "none with withheldPages [1]", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "none", withheldPages: [1] }, expectAdmit: false },
      { name: "valid positive control: pages with [2]", stageStats: { blocked: false, redacted: false, reviewRequired: false, withholding: "pages", withheldPages: [2] }, expectAdmit: true },
    ];
    for (const tc of matrixCases) {
      await sql`delete from project_run_brief_candidates where run_id in ('r12_reuse', 'r12_ps')`;
      await sql`delete from document_run_stage_states where run_id = 'r12_anc' and document_id = 'd12_anc' and stage_name = 'pii-detect'`;
      if (tc.stageStats !== null) {
        await sql`
          insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, attempt_token, started_at, completed_at)
          values ('r12_anc', 'd12_anc', 'pii-detect', 'completed', 1, ${sql.json(tc.stageStats as never)}, ${tc.attemptToken ?? "ep12"}, now(), now())
        `;
      }
      const reuseOk = await recordReusedRunBriefCandidates(sql as never, {
        orgId: "o1",
        runId: "r12_reuse",
        executionGeneration: "g12r",
        targetDocumentIds: ["d12_reuse"],
        policyFingerprint: runBriefPiiPolicyFingerprint({ enabled: false }),
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: new Date().toISOString() },
      });
      const psOk = await recordPostScanRunBriefCandidates(sql as never, {
        orgId: "o1",
        runId: "r12_ps",
        executionGeneration: "g12ps",
        documentId: "d12_ps",
        policy: { enabled: true, action: "block_indexing", patterns: ["ssn"], allowlistPatterns: [] },
        scanToken: "ep12_tgt",
      });
      expect({ case: tc.name, reuseOk, psOk }).toEqual({ case: tc.name, reuseOk: tc.expectAdmit, psOk: tc.expectAdmit });
    }

    // 5. Adversarial R11-M2: page-index attempts regression and status='failed' with stale pii_basis are blocked!
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states set status = 'queued', attempts = 0
          where run_id = 'r11_q' and document_id = 'd11_q' and stage_name = 'page-index'
        `),
      ).rejects.toMatchObject({ code: "23514" });
      await tx`
        update document_run_stage_states set status = 'failed'
        where run_id = 'r11_q' and document_id = 'd11_q' and stage_name = 'page-index'
      `;
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_brief_candidates (
            run_id, execution_generation, document_id, slot, page_id, page_number,
            text_sha256, materialization_generation, policy_fingerprint, pii_proof
          ) values (
            'r11_q', 'g11q', 'd11_q', 1, 'd11_q-p1', 1,
            ${runBriefTextSha256("Queued page-index text")}, 0, ${runBriefPiiPolicyFingerprint({ enabled: true, action: "block_indexing", patterns: ["ssn"] })},
            '{"mode":"pii-detect","scanToken":"tok11","coverageType":"full_scan","clearedAt":"2026-12-30T00:00:00Z"}'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/in-flight page-index pii_basis/) });
    });

    // 6. Round 13 regressions:
    // 6a. Architect R12-2: docslurp_app, docslurp_worker, and custom_worker_role are ALL append-only on purged_source_keys.
    const privs = await sql<{ role: string; sel: boolean; ins: boolean; upd: boolean; del: boolean }[]>`
      select
        r as role,
        has_table_privilege(r, 'public.purged_source_keys', 'SELECT') as sel,
        has_table_privilege(r, 'public.purged_source_keys', 'INSERT') as ins,
        has_table_privilege(r, 'public.purged_source_keys', 'UPDATE') as upd,
        has_table_privilege(r, 'public.purged_source_keys', 'DELETE') as del
      from unnest(array['docslurp_app', 'docslurp_worker', 'custom_worker_role']) as r
    `;
    expect(privs).toEqual([
      { role: "docslurp_app", sel: true, ins: true, upd: false, del: false },
      { role: "docslurp_worker", sel: true, ins: true, upd: false, del: false },
      { role: "custom_worker_role", sel: true, ins: true, upd: false, del: false },
    ]);

    // 6b. Security HIGH 2: mixed-org document_cleanup_queue preserves ownerOrgId and protects cross-org upload_cleanup_owners!
    await sql`
      insert into upload_cleanup_owners (original_key, sealed_key, org_id)
      values ('u2/s13_o2/raw/orig.pdf', 'u2/s13_o2/raw/sealed.pdf', 'o2')
    `;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
      values
        ('d13_xorg_src', 'o1', 'p1', 'u1', null, 'u2/s13_o2/raw/sealed.pdf', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d13_elig_src', 'o1', 'p1', 'u1', null, 'u1/r13_ok/raw/eligible.pdf', true, false, '[]'::jsonb, '{}', '{}', now())
    `;
    const docCleanupDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { docCleanupDeleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(docCleanupDeleted).toContain("u1/r13_ok/raw/eligible.pdf");
    expect(docCleanupDeleted).not.toContain("u2/s13_o2/raw/sealed.pdf");

    // 6c. Adversarial R12-B1, R12-B2, R12-B3:
    //     - Worker cannot mutate documents.org_id / documents.user_id (fast-exit no longer skips them)
    //     - Worker cannot directly insert into purged_source_keys (55000)
    //     - Deleting an artifact-purged run with an unblocked child doc blocks the child BEFORE ON DELETE SET NULL!
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, artifacts_purged_at)
      values (100, 'r13_ub_purged', 'o1', 'u1', 'p12_ret', 'upload', 'completed', 'completed', '{}'::jsonb, 1, 'g13ub', now() - interval '1 hour')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, source_materialization_blocked)
      values ('d13_ub_child', 'o1', 'u1', 'p12_ret', 'r13_ub_purged', 'ub.pdf', 'application/pdf', 'u1/r13_ub_purged/raw/ub.pdf', 'completed', 1, false)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`update documents set org_id = 'o2', user_id = 'u2' where id = 'd13_ub_child'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set org_id = null where id = 'd13_ub_child'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into purged_source_keys (normalized_key, org_id)
          values ('u2/r_o2_future/raw/mvidia-contract.pdf', 'o1')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`delete from project_runs where id = 'r13_ub_purged'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`delete from project_runs where id = 'r13_ub_purged'`;
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      const [detachedChild] = await tx<{ run_id: string | null; blocked: boolean }[]>`
        select run_id, source_materialization_blocked as blocked from documents where id = 'd13_ub_child'
      `;
      expect(detachedChild).toEqual({ run_id: null, blocked: true });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d13_ub_clone', 'o1', 'u1', 'p12_ret', 'r12_live', 'ub.pdf', 'application/pdf', 'u1/r13_ub_purged/raw/ub.pdf', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "23514" });
    });

    // 6d. Adversarial R12-M2: non-object anc.metadata ('[]'::jsonb) rejected in BOTH reuse and post-scan!
    await sql`delete from project_run_brief_candidates where run_id in ('r12_reuse', 'r12_ps')`;
    await sql`update documents set metadata = '[]'::jsonb where id = 'd12_anc'`;
    const arrReuseOk = await recordReusedRunBriefCandidates(sql as never, {
      orgId: "o1",
      runId: "r12_reuse",
      executionGeneration: "g12r",
      targetDocumentIds: ["d12_reuse"],
      policyFingerprint: runBriefPiiPolicyFingerprint({ enabled: false }),
      piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: new Date().toISOString() },
    });
    const arrPsOk = await recordPostScanRunBriefCandidates(sql as never, {
      orgId: "o1",
      runId: "r12_ps",
      executionGeneration: "g12ps",
      documentId: "d12_ps",
      policy: { enabled: true, action: "block_indexing", patterns: ["ssn"], allowlistPatterns: [] },
      scanToken: "ep12_tgt",
    });
    expect({ arrReuseOk, arrPsOk }).toEqual({ arrReuseOk: false, arrPsOk: false });

    // 7. Round 14 regressions:
    // 7a. Security HIGH 1: non-existent org_id === target_root stays prefix_authorized = false!
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values ('storage_prefix', 'ghost_org', 'ghost_org/r_ghost/', '{}'::jsonb, '{}'::text[], 'legacy', now())
    `;
    const [ghostRow] = await sql<{ prefix_authorized: boolean }[]>`
      select prefix_authorized from storage_cleanup_queue where kind = 'storage_prefix' and target = 'ghost_org/r_ghost/'
    `;
    expect(ghostRow?.prefix_authorized).toBe(false);
    await sql`delete from storage_cleanup_queue where target = 'ghost_org/r_ghost/'`;

    // 7b. Architect R13-1 & Security HIGH 2: 5-case differential matrix matching docslurp_doc_pii_page_clear on BOTH reuse & post-scan!
    await sql`delete from document_run_stage_states where run_id = 'r12_anc' and document_id = 'd12_anc' and stage_name = 'pii-detect'`;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, attempt_token, started_at, completed_at)
      values ('r12_anc', 'd12_anc', 'pii-detect', 'completed', 1, '{"blocked":false,"redacted":false,"reviewRequired":false,"withholding":"none"}'::jsonb, 'ep12', now(), now())
    `;
    const diffCases: Array<{ name: string; pii: Record<string, unknown>; expectClear: boolean }> = [
      { name: "none without withheldPages", pii: { scope: "none", blocked: false, redacted: false, reviewRequired: false, scanComplete: true }, expectClear: true },
      { name: "none with withheldPages: []", pii: { scope: "none", withheldPages: [], blocked: false, redacted: false, reviewRequired: false, scanComplete: true }, expectClear: false },
      { name: "none with withheldPages: null", pii: { scope: "none", withheldPages: null, blocked: false, redacted: false, reviewRequired: false, scanComplete: true }, expectClear: false },
      { name: "full-index scanPending=true scannedPages=[2]", pii: { scope: "none", scanPending: true, scannedPages: [2], blocked: false, redacted: false, reviewRequired: false }, expectClear: false },
      { name: "full-index scanPending=true scannedPages=[1]", pii: { scope: "none", scanPending: true, scannedPages: [1], blocked: false, redacted: false, reviewRequired: false }, expectClear: true },
    ];
    for (const dc of diffCases) {
      await sql`delete from project_run_brief_candidates where run_id in ('r12_reuse', 'r12_ps')`;
      await sql`update documents set metadata = ${sql.json({ pii: dc.pii } as never)}::jsonb where id = 'd12_anc'`;
      const [sqlClear] = await sql<{ ok: boolean }[]>`
        select public.docslurp_doc_pii_page_clear(status, metadata, indexing_mode, 1) as ok from documents where id = 'd12_anc'
      `;
      const reuseOk = await recordReusedRunBriefCandidates(sql as never, {
        orgId: "o1",
        runId: "r12_reuse",
        executionGeneration: "g12r",
        targetDocumentIds: ["d12_reuse"],
        policyFingerprint: runBriefPiiPolicyFingerprint({ enabled: false }),
        piiProof: { mode: "none", scanToken: null, coverageType: "no_policy", clearedAt: new Date().toISOString() },
      });
      const psOk = await recordPostScanRunBriefCandidates(sql as never, {
        orgId: "o1",
        runId: "r12_ps",
        executionGeneration: "g12ps",
        documentId: "d12_ps",
        policy: { enabled: true, action: "block_indexing", patterns: ["ssn"], allowlistPatterns: [] },
        scanToken: "ep12_tgt",
      });
      expect({ case: dc.name, sqlClear: sqlClear?.ok, reuseOk, psOk }).toEqual({
        case: dc.name,
        sqlClear: dc.expectClear,
        reuseOk: dc.expectClear,
        psOk: dc.expectClear,
      });
    }

    // 7c. Adversarial R13-B1 & R13-B2:
    //     - 3-step Org-2 bounce cannot revive Org 1's purged_source_keys entry (live_doc is org-scoped).
    // 7c. Adversarial R14-B1, R14-B2, R14-B3, R14-M1 & Architect R14:
    //     - Worker inserting Org 1's key into Org 2 fails immediately (55000, R14-B3), and even if an
    //       owner-seeded Org 2 row references Org 1's key, Org 1 revival still fails (23514) AND Org 1's
    //       run_artifact_cleanup_queue still deletes Org 1's S3 key!
    //     - Direct worker document_cleanup_queue insert rejects spoofed user_id (55000, R14-B1) while
    //       accepting legacy null-org vector-only rows matching d (Architect R14).
    //     - Adding a vector-only or foreign-user row cannot widen another row's allowed cleanup roots.
    //     - Shared user `u_shared` belonging to Org 1 + owning Org 2 run/in-flight prefix cannot delete
    //       Org 2 objects or expire Org 2's storage_cleanup_queue grace window (R14-B2).
    //     - Mixed-case `Extracts/...` is rejected (R14-M1).
    await sql`
      insert into purged_source_keys (normalized_key, org_id, project_id)
      values ('u1/r14_bounce/raw/secret.pdf', 'o1', 'p12_ret')
    `;

    // R14-B3: Worker inserting Org 1's key into Org 2 is blocked at INSERT (55000).
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d14_o2_bounce', 'o2', 'u2', 'p2', 'r_other', 'secret.pdf', 'application/pdf', 'u1/r14_bounce/raw/secret.pdf', 'completed', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Direct worker INSERT into document_cleanup_queue with delete_source = true or spoofed user_id -> 55000!
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
          values ('d14_forged', 'o1', 'p1', 'u1', null, 'exports/o2/exp_1/bundle.zip', true, false, '[]'::jsonb, '{}', '{}', now())
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
          values ('d1', 'o1', 'p1', 'u2', 'r1', null, false, false, '[]'::jsonb, '{}', '{}', now())
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // R14-B3 Layer 2: Even if an owner-seeded Org 2 doc references Org 1's retention-purged key,
    // Org 1 revival still fails (23514) AND Org 1's run_artifact_cleanup_queue still deletes Org 1's S3 key!
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values ('r15_o1_ret', 'o1', 'u1', 'p12_ret', 'ingest', 'completed', 'completed', 'gen-15')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d15_o1_ret', 'o1', 'u1', 'p12_ret', 'r15_o1_ret', 'mvidia-secret.pdf', 'application/pdf', 'u1/r15_o1_ret/raw/mvidia-secret.pdf', 'completed', 1)
    `;
    await sql`
      update project_runs set artifacts_purged_at = now() where id = 'r15_o1_ret'
    `;
    await sql`
      insert into run_artifact_cleanup_queue (org_id, project_id, run_id, storage_bucket, authorized_keys, pending_keys, not_before)
      values ('o1', 'p12_ret', 'r15_o1_ret', 'b', array['u1/r15_o1_ret/raw/mvidia-secret.pdf'], array['u1/r15_o1_ret/raw/mvidia-secret.pdf'], now())
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d15_o2_seeded', 'o2', 'u2', 'p2', 'r_other', 'mvidia-secret.pdf', 'application/pdf', 'u1/r15_o1_ret/raw/mvidia-secret.pdf', 'completed', 1)
    `;
    const r15RetDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainRunArtifactCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r15RetDeleted.push(...keys); },
        },
        { batchSize: 10 },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r15RetDeleted).toContain("u1/r15_o1_ret/raw/mvidia-secret.pdf");
    await sql`delete from documents where id = 'd15_o2_seeded'`;
    await sql`delete from document_cleanup_queue where document_id = 'd15_o2_seeded'`;

    // Architect R14: Legacy document with d.org_id IS NULL on a purged legacy null-org run and vector-only cleanup insert as docslurp_worker succeeds!
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, artifacts_purged_at)
      values ('r15_leg_null', 'o1', 'u1', 'p1', 'ingest', 'completed', 'completed', 'gen-15-leg', now())
    `;
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update project_runs set org_id = null where id = 'r15_leg_null'`;
    });
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d15_legacy_nullorg', null, 'u1', 'p1', 'r15_leg_null', 'legacy.pdf', 'application/pdf', 'u1/r15_leg_null/raw/legacy.pdf', 'completed', 1)
    `;
    await sql`
      insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
      values ('vi_d15_leg', 'd15_legacy_nullorg', 'lancedb', 'b', 'p', 'mvidia-embed', 4)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`
        insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets)
        select d.id, coalesce(d.org_id, ''), d.user_id, d.project_id, d.run_id, d.source_key, false,
          jsonb_agg(distinct jsonb_build_object('backend', vi.backend, 'embeddingModel', vi.embedding_model, 'dimension', vi.dimension))
        from documents d
        join vector_indexes vi on vi.document_id = d.id
        where d.id = 'd15_legacy_nullorg'
        group by d.id
      `;
    });
    await sql`delete from vector_indexes where document_id = 'd15_legacy_nullorg'`;
    await sql`delete from document_cleanup_queue where document_id = 'd15_legacy_nullorg'`;
    await sql`delete from documents where id = 'd15_legacy_nullorg'`;
    await sql`delete from project_runs where id = 'r15_leg_null'`;
    await sql`delete from document_cleanup_queue where document_id = 'd15_legacy_nullorg'`;
    await sql`delete from storage_cleanup_queue where target = 'u1/r15_leg_null/'`;

    // 7d. Adversarial R13-B3, R14-B1, R14-B2 & R14-M1:
    //     - Reserved prefixes, mixed-case `Extracts/`, foreign-org roots, null-org upload_cleanup_owners,
    //       batch user_id widening, AND shared-user (`u_shared`) Org 2 keys/grace windows all stay protected!
    await sql`
      insert into "user" (id, name, email)
      values ('u_shared', 'Shared User', 'shared@mvidia.example')
      on conflict (id) do nothing
    `;
    await sql`
      insert into projects (id, org_id, user_id, name)
      values ('p15_shared_o1', 'o1', 'u_shared', 'Shared User O1 Project')
    `;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values ('r15_o2_shared', 'o2', 'u_shared', 'p2', 'ingest', 'completed', 'completed', 'gen-s2')
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values ('storage_prefix', 'o2', 'u_shared/r15_o2_inflight/', '{}'::jsonb, '{}', 'run_deleted', now() + interval '15 minutes')
    `;
    await sql`
      insert into upload_cleanup_owners (original_key, sealed_key, org_id)
      values ('u1/s14_null/raw/orig.pdf', 'u1/s14_null/raw/sealed-nullorg.pdf', null)
    `;
    await sql`
      insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
      values
        ('d14_res_exp', 'o1', 'p1', 'u1', null, 'exports/o2/exp_1/bundle.zip', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d14_res_ldb', 'o1', 'p1', 'u1', null, 'lancedb/o2/p2/chunks.lance/_versions/1.manifest', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d15_mixed_ext', 'o1', 'p1', 'u1', null, 'Extracts/o1/ext_00000000000000000000000000000000/d_x.json', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d14_xorg_u2', 'o1', 'p1', 'u1', null, 'u2/r_o2/raw/victim.pdf', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d15_poison_uid', 'o1', 'p1', 'u2', null, null, false, false, '[]'::jsonb, '{}', '{}', now()),
        ('d15_shared_o2', 'o1', 'p1', 'u1', null, 'u_shared/r15_o2_shared/raw/secret.pdf', true, false, '[]'::jsonb, array['s3://b/u_shared/r15_o2_inflight/extracts/d_gone.json'], '{}', now()),
        ('d14_nullorg_uco', 'o1', 'p1', 'u1', null, 'u1/s14_null/raw/sealed-nullorg.pdf', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d14_ok_o1', 'o1', 'p1', 'u1', null, 'u1/r14_ok/raw/allowed.pdf', true, false, '[]'::jsonb, '{}', '{}', now())
    `;
    const r14DocDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r14DocDeleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r14DocDeleted).toContain("u1/r14_ok/raw/allowed.pdf");
    expect(r14DocDeleted).not.toContain("exports/o2/exp_1/bundle.zip");
    expect(r14DocDeleted).not.toContain("lancedb/o2/p2/chunks.lance/_versions/1.manifest");
    expect(r14DocDeleted).not.toContain("Extracts/o1/ext_00000000000000000000000000000000/d_x.json");
    expect(r14DocDeleted).not.toContain("u2/r_o2/raw/victim.pdf");
    expect(r14DocDeleted).not.toContain("u_shared/r15_o2_shared/raw/secret.pdf");
    expect(r14DocDeleted).not.toContain("u1/s14_null/raw/sealed-nullorg.pdf");
    const [o2Grace] = await sql<{ due_now: boolean }[]>`
      select (not_before <= now()) as due_now
      from storage_cleanup_queue
      where kind = 'storage_prefix' and org_id = 'o2' and target = 'u_shared/r15_o2_inflight/'
    `;
    expect(o2Grace?.due_now).toBe(false);
    await sql`delete from storage_cleanup_queue where target = 'u_shared/r15_o2_inflight/'`;

    // 7e. Adversarial R15-B1, R15-B2, R15-B3, R15-B4 & R15-M1 regressions:
    //     - R15-B1: Worker cannot insert cross-org (run_id, document_id) in document_run_stage_states (55000);
    //       purgeSupersededDocuments does not match run_id segment in belongsToDocument or delete foreign artifacts.
    //     - R15-B2: Worker cannot write foreign-org artifact_uri in project_run_stage_states OR project_runs.artifacts (55000).
    //     - R15-B3: Worker cannot mutate project_runs.creation_source_keys on unpurged runs (55000), and owner-seeded
    //       Org 2 creation_source_keys cannot defer Org 1's run_artifact_cleanup_queue erasure.
    //     - R15-B4: Under shared user u_shared, worker cannot insert Org 1 doc targeting Org 2's live detached raw/figure
    //       keys whose original run was deleted (55000), and even an owner-seeded queue row cannot delete them.
    //     - R15-M1: Worker cannot update a legacy null-org document's source_key to a foreign org's key (55000).
    await sql`
      insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values (100, 'r16_o1_shared', 'o1', 'u_shared', 'p15_shared_o1', 'ingest', 'processing', 'extract', 'gen-16s')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values
        ('d16_o2_det', 'o2', 'u_shared', 'p2', null, 'detached.pdf', 'application/pdf', 's3://b/u_shared/r16_o2_gone/raw/detached-live.pdf', 'completed', 1),
        ('d16_null_upd', null, 'u1', 'p1', null, 'leg.pdf', 'application/pdf', 'u1/r16_leg/raw/leg.pdf', 'completed', 1)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // R15-B1: cross-org (run_id='r_other' in o2, document_id='d1' in o1) -> 55000!
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri)
          values ('r_other', 'd1', 'extract', 'completed', 1, 's3://b/u2/r_other/extracts/d_other.json')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R15-B2: project_run_stage_states + project_runs.artifacts cross-org URI under u_shared -> 55000!
      await expect(
        tx.savepoint((sp) => sp`
          insert into project_run_stage_states (run_id, stage_name, status, attempts, artifact_uri)
          values ('r16_o1_shared', 'extract', 'completed', 1, 's3://b/u_shared/r15_o2_shared/extracts/live.json')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs
          set artifacts = '{"raw":"s3://b/u_shared/r15_o2_shared/raw/mvidia-live.pdf"}'::jsonb
          where id = 'r16_o1_shared'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R15-B3: worker cannot mutate creation_source_keys on unpurged run -> 55000!
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs
          set creation_source_keys = array['u1/r15_o1_ret/raw/mvidia-secret.pdf']
          where id = 'r_other'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R15-B4: shared user u_shared cannot insert Org 1 doc pointing at Org 2 detached live raw/figure -> 55000!
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d16_atk4_raw', 'o1', 'u1', 'p1', 'r1', 'a.pdf', 'application/pdf', 'u_shared/r16_o2_gone/raw/detached-live.pdf', 'completed', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d16_atk4_fig', 'o1', 'u1', 'p1', 'r1', 'b.pdf', 'application/pdf', 'u_shared/r16_o2_gone/doppler/d16_o2_det/fig1.png', 'completed', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R15-M1: worker cannot point legacy null-org document to foreign org key -> 55000!
      await expect(
        tx.savepoint((sp) => sp`
          update documents set source_key = 'u2/r_other/raw/live-o2.pdf' where id = 'd16_null_upd'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // R15-B4 cleanup layer: even an owner-seeded Org 1 queue row cannot delete Org 2's live detached raw/figure!
    await sql`
      insert into document_cleanup_queue (document_id, org_id, project_id, user_id, run_id, source_key, delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before)
      values
        ('d16_seed_det_raw', 'o1', 'p15_shared_o1', 'u_shared', null, 'u_shared/r16_o2_gone/raw/detached-live.pdf', true, false, '[]'::jsonb, '{}', '{}', now()),
        ('d16_seed_det_fig', 'o1', 'p15_shared_o1', 'u_shared', null, 'u_shared/r16_o2_gone/doppler/d16_o2_det/fig1.png', true, false, '[]'::jsonb, '{}', '{}', now())
    `;
    const r16DetDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r16DetDeleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r16DetDeleted).toEqual([]);
    await sql`delete from documents where id in ('d16_o2_det', 'd16_null_upd')`;
    await sql`delete from document_cleanup_queue where document_id in ('d16_o2_det', 'd16_null_upd')`;

    // 7f. Round 17 regressions (R16-B1..B5 + Architect R16 legacy reindex & 23503 FK contract):
    //     - R16-B1: Org 2 doc with id matching Org 1 raw filename stem does NOT suppress Org 1 retention or ingestion.
    //     - R16-B2: Worker cannot insert Org 1 doc with Org 2 run_id or mutate documents.project_id (55000).
    //     - R16-B4: Worker cannot reassign run_id / document_id on project_run_stage_states or document_run_stage_states (55000).
    //     - Architect R16-3: Worker inserting stage state for missing document raises 23503 FK violation (not 55000).
    //     - Architect R16-1: Legacy null-org reindexed doc resolves org via project/run, deletes old Markdown, keeps shared raw.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('mvidia-r17', 'o2', 'u2', 'p2', 'r_other', 'innocent.pdf', 'application/pdf', 'u2/r_other/raw/innocent.pdf', 'completed', 1)
    `;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values ('r17_o1_ret', 'o1', 'u1', 'p12_ret', 'ingest', 'completed', 'completed', 'gen-17')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d17_o1_ret', 'o1', 'u1', 'p12_ret', 'r17_o1_ret', 'mvidia-r17.pdf', 'application/pdf', 'u1/r17_o1_ret/raw/mvidia-r17.pdf', 'completed', 1)
    `;
    await sql`update project_runs set artifacts_purged_at = now() where id = 'r17_o1_ret'`;
    await sql`
      insert into run_artifact_cleanup_queue (org_id, project_id, run_id, storage_bucket, authorized_keys, pending_keys, not_before)
      values ('o1', 'p12_ret', 'r17_o1_ret', 'b', array['u1/r17_o1_ret/raw/mvidia-r17.pdf'], array['u1/r17_o1_ret/raw/mvidia-r17.pdf'], now())
    `;
    const r17RetDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainRunArtifactCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r17RetDeleted.push(...keys); },
        },
        { batchSize: 10 },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r17RetDeleted).toContain("u1/r17_o1_ret/raw/mvidia-r17.pdf");

    await sql`
      insert into project_run_stage_states (run_id, stage_name, status, attempts, artifact_uri)
      values ('r_other', 'r17_stage', 'completed', 1, 's3://b/u2/r_other/extracts/run.json')
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // R16-B1 ingestion: Org 1 can still ingest u1/r1/raw/mvidia-r17.pdf despite Org 2 doc id='mvidia-r17'.
      await tx`
        insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values ('d17_o1_ing', 'o1', 'u1', 'p1', 'r1', 'mvidia-r17.pdf', 'application/pdf', 'u1/r1/raw/mvidia-r17.pdf', 'processing', 1)
      `;
      // R16-B2: Cross-org run_id insert & project_id update rejected (55000).
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d17_poison_run', 'o1', 'u1', 'p1', 'r_other', 'ok.pdf', 'application/pdf', 'u1/r1/raw/ok.pdf', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set project_id = 'p2' where id = 'd17_o1_ing'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R16-B4: Reassigning run_id on project_run_stage_states rejected (55000).
      await expect(
        tx.savepoint((sp) => sp`
          update project_run_stage_states set run_id = 'r1' where run_id = 'r_other' and stage_name = 'r17_stage'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Architect R16-3: Missing document on live run raises PostgreSQL 23503 FK error (not 55000).
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts)
          values ('r1', 'd17_deleted_mid_run', 'extract', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "23503" });
    });
    await sql`delete from documents where id in ('mvidia-r17', 'd17_o1_ing')`;
    await sql`delete from document_cleanup_queue where document_id in ('mvidia-r17', 'd17_o1_ing')`;
    await sql`delete from project_run_stage_states where run_id = 'r_other' and stage_name = 'r17_stage'`;

    // Architect R16-1: Legacy null-org reindex cleanup deletes old Markdown while keeping shared raw key.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, superseded_at)
      values
        ('old17_leg', null, 'u1', 'p1', 'r_done', 'leg.pdf', 'application/pdf', 'u1/r_done/raw/shared-leg.pdf', 'completed', 1, now() - interval '1 day'),
        ('new17_leg', 'o1', 'u1', 'p1', 'r1', 'leg.pdf', 'application/pdf', 'u1/r_done/raw/shared-leg.pdf', 'completed', 1, null)
    `;
    await sql`update documents set superseded_by_document_id = 'new17_leg' where id = 'old17_leg'`;
    await sql`update documents set reindex_of = 'old17_leg' where id = 'new17_leg'`;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri)
      values ('r_done', 'old17_leg', 'extract-markdown', 'completed', 1, 's3://b/u1/r_done/md/old17_leg.md')
    `;
    const r17LegDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const legRes = await purgeSupersededDocuments(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: ["u1/r_done/md/old17_leg.md"] }),
          deleteKeys: async (keys: string[]) => { r17LegDeleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
      expect(legRes.purged).toBeGreaterThanOrEqual(1);
    } finally {
      await sql`reset role`;
    }
    expect(r17LegDeleted).toContain("u1/r_done/md/old17_leg.md");
    expect(r17LegDeleted).not.toContain("u1/r_done/raw/shared-leg.pdf");
    const [oldLegRow] = await sql<{ purged_at: string | null }[]>`select purged_at from documents where id = 'old17_leg'`;
    expect(oldLegRow?.purged_at).not.toBeNull();
    await sql`delete from documents where id in ('new17_leg', 'old17_leg')`;
    await sql`delete from document_cleanup_queue where document_id in ('new17_leg', 'old17_leg')`;

    // 7g. Round 18 regressions (Architect R17 #1/#2 + Adversarial R17-B1/B2/B3):
    //     - Architect R17 #1: purgeSupersededDocuments defers when an artifact is temporarily held (creation_source_keys),
    //       leaving purged_at NULL, and deletes it once on the follow-up sweep after the hold clears.
    //     - Architect R17 #2 / R17-M1: Underscore in excludeDocumentId does NOT wildcard-match another doc's key in project_runs.artifacts.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, superseded_at)
      values
        ('old18_hold', 'o1', 'u1', 'p1', 'r_done', 'hold.pdf', 'application/pdf', 'u1/r_done/raw/shared-18.pdf', 'completed', 1, now() - interval '1 day'),
        ('new18_hold', 'o1', 'u1', 'p1', 'r1', 'hold.pdf', 'application/pdf', 'u1/r_done/raw/shared-18.pdf', 'completed', 1, null)
    `;
    await sql`update documents set superseded_by_document_id = 'new18_hold' where id = 'old18_hold'`;
    await sql`update documents set reindex_of = 'old18_hold' where id = 'new18_hold'`;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri)
      values ('r_done', 'old18_hold', 'extract-markdown', 'completed', 1, 's3://b/u1/r_done/md/old18_hold.md')
    `;
    await sql`
      update project_runs
      set creation_source_keys = array['u1/r_done/md/old18_hold.md'],
          artifacts = '{"old18_hold:markdown": "s3://b/u1/r_done/md/old18_hold.md", "old18Xhold:markdown": "s3://b/u1/r_done/md/old18_hold.sibling.md"}'::jsonb
      where id = 'r1'
    `;
    const r18HoldDeleted1: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const holdRes1 = await purgeSupersededDocuments(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: ["u1/r_done/md/old18_hold.md", "u1/r_done/md/old18_hold.sibling.md"] }),
          deleteKeys: async (keys: string[]) => { r18HoldDeleted1.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
      expect(holdRes1.deferred).toBeGreaterThanOrEqual(1);
    } finally {
      await sql`reset role`;
    }
    expect(r18HoldDeleted1).not.toContain("u1/r_done/md/old18_hold.md");
    expect(r18HoldDeleted1).not.toContain("u1/r_done/md/old18_hold.sibling.md");
    const [holdRow1] = await sql<{ purged_at: string | null }[]>`select purged_at from documents where id = 'old18_hold'`;
    expect(holdRow1?.purged_at).toBeNull();

    // Release temporary hold (keep map-only old18Xhold:markdown protected in r1.artifacts while
    // self-map old18_hold:markdown is excluded) -> sweep 2 deletes ONLY old18_hold.md (exactly once).
    await sql`update project_runs set creation_source_keys = '{}'::text[] where id = 'r1'`;
    const r18HoldDeleted2: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const holdRes2 = await purgeSupersededDocuments(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: ["u1/r_done/md/old18_hold.md", "u1/r_done/md/old18_hold.sibling.md"] }),
          deleteKeys: async (keys: string[]) => { r18HoldDeleted2.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
      expect(holdRes2.purged).toBeGreaterThanOrEqual(1);
    } finally {
      await sql`reset role`;
    }
    expect(r18HoldDeleted2.filter((k) => k === "u1/r_done/md/old18_hold.md")).toHaveLength(1);
    expect(r18HoldDeleted2).not.toContain("u1/r_done/md/old18_hold.sibling.md");
    expect(r18HoldDeleted2).not.toContain("u1/r_done/raw/shared-18.pdf");
    const [holdRow2] = await sql<{ purged_at: string | null }[]>`select purged_at from documents where id = 'old18_hold'`;
    expect(holdRow2?.purged_at).not.toBeNull();
    await sql`update project_runs set artifacts = '{}'::jsonb where id = 'r1'`;
    await sql`delete from documents where id in ('new18_hold', 'old18_hold')`;
    await sql`delete from document_cleanup_queue where document_id in ('new18_hold', 'old18_hold')`;

    // Also verify '%' wildcard in excludeDocumentId is treated literally in liveRunMapRefs.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, superseded_at)
      values
        ('old18%pct', 'o1', 'u1', 'p1', 'r_done', 'pct.pdf', 'application/pdf', 'u1/r_done/raw/shared-pct.pdf', 'completed', 1, now() - interval '1 day'),
        ('new18%pct', 'o1', 'u1', 'p1', 'r1', 'pct.pdf', 'application/pdf', 'u1/r_done/raw/shared-pct.pdf', 'completed', 1, null)
    `;
    await sql`update documents set superseded_by_document_id = 'new18%pct' where id = 'old18%pct'`;
    await sql`update documents set reindex_of = 'old18%pct' where id = 'new18%pct'`;
    await sql`
      update project_runs
      set artifacts = '{"old18%pct:markdown": "s3://b/u1/r_done/md/old18%pct.md", "old18XXpct:markdown": "s3://b/u1/r_done/md/old18%pct.sibling.md"}'::jsonb
      where id = 'r1'
    `;
    const r18PctDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await purgeSupersededDocuments(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: ["u1/r_done/md/old18%pct.md", "u1/r_done/md/old18%pct.sibling.md"] }),
          deleteKeys: async (keys: string[]) => { r18PctDeleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r18PctDeleted.filter((k) => k === "u1/r_done/md/old18%pct.md")).toHaveLength(1);
    expect(r18PctDeleted).not.toContain("u1/r_done/md/old18%pct.sibling.md");
    await sql`update project_runs set artifacts = '{}'::jsonb where id = 'r1'`;
    await sql`delete from documents where id in ('new18%pct', 'old18%pct')`;
    await sql`delete from document_cleanup_queue where document_id in ('new18%pct', 'old18%pct')`;

    // R17-B1: Authoritative extracts/<orgId>/ext_<32hex>/... and deleted-run seg2 delete cleanly despite Org 2 doc id collision.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d18_collide', 'o2', 'u2', 'p2', 'r_other', 'collide.pdf', 'application/pdf', 'u2/r_other/raw/collide.pdf', 'completed', 1)
    `;
    await sql`
      insert into project_runs (
        id, org_id, user_id, project_id, kind, status, stage, execution_generation,
        artifacts, artifacts_purged_at
      ) values (
        'r18_o1_del', 'o1', 'u1', 'p12_ret', 'ingest', 'completed', 'completed', 'gen-18-del',
        '{"d18_collide:markdown": "s3://b/u1/r18_o1_del/md/d18_collide.md"}'::jsonb,
        now()
      )
    `;
    await sql`
      insert into run_artifact_cleanup_queue (org_id, project_id, run_id, storage_bucket, authorized_keys, pending_keys, not_before)
      values (
        'o1', 'p12_ret', 'r18_o1_del', 'b',
        array['u1/r18_o1_del/md/d18_collide.md'],
        array['u1/r18_o1_del/md/d18_collide.md'],
        now()
      )
    `;
    // Simulate run deletion after enqueue so project_runs row no longer exists when drainRunArtifactCleanupQueue runs.
    await sql`delete from project_runs where id = 'r18_o1_del'`;
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values (
        'd18_ext_doc', 'o1', 'p12_ret', 'u1', 'r1', null,
        false, false, '[]'::jsonb,
        array['s3://b/extracts/o1/ext_0123456789abcdef0123456789abcdef/pages/d18_ext_doc/d18_collide.json'],
        '{}', now()
      )
    `;
    const r18B1Deleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainRunArtifactCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r18B1Deleted.push(...keys); },
        },
        { batchSize: 10 },
      );
      await drainDocumentCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r18B1Deleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r18B1Deleted).toContain("u1/r18_o1_del/md/d18_collide.md");
    expect(r18B1Deleted).toContain("extracts/o1/ext_0123456789abcdef0123456789abcdef/pages/d18_ext_doc/d18_collide.json");
    await sql`delete from documents where id = 'd18_collide'`;
    await sql`delete from document_cleanup_queue where document_id in ('d18_collide', 'd18_ext_doc')`;

    // R17-B2: Shared-user drainStorageCleanupQueue (storage_prefix) must NOT delete live Org 2 key held by project_runs.creation_source_keys.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, creation_source_keys)
      values ('r18_o2_csk', 'o2', 'u1', 'p2', 'ingest', 'running', 'queued', 'gen-18-o2', array['u1/r18_o2_csk/raw/o2-live.pdf'])
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values ('storage_prefix', 'o1', 'u1/r18_o2_csk/', '{"projectId":"p1"}'::jsonb, array['s3://b/u1/r18_o2_csk/raw/o2-live.pdf'], 'run_deleted', now())
    `;
    const r18B2Deleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: ["u1/r18_o2_csk/raw/o2-live.pdf"] }),
          deleteKeys: async (keys: string[]) => { r18B2Deleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r18B2Deleted).not.toContain("u1/r18_o2_csk/raw/o2-live.pdf");
    await sql`delete from storage_cleanup_queue where target = 'u1/r18_o2_csk/'`;
    await sql`delete from project_runs where id = 'r18_o2_csk'`;

    // R17-B3: Moved user (zero remaining Org 2 rows with user_id = u_moved18) cannot delete Org 2 colleague's live
    // project_runs.artifacts, project_run_stage_states, or creation_source_keys via drainDocumentCleanupQueue.
    await sql`
      insert into "user" (id, email, name) values ('u_moved18', 'moved18@mvidia.test', 'Moved User')
    `;
    await sql`
      insert into org_memberships (org_id, user_id, role) values ('o1', 'u_moved18', 'member')
    `;
    await sql`
      insert into project_runs (
        id, org_id, user_id, project_id, kind, status, stage, execution_generation,
        artifacts, creation_source_keys
      ) values (
        'r18_o2_colleague', 'o2', 'u2', 'p2', 'ingest', 'running', 'processing', 'gen-18-col',
        '{"d_col:markdown": "s3://b/u_moved18/r18_o2_colleague/md/a.md"}'::jsonb,
        array['u_moved18/r18_o2_colleague/raw/c.pdf']
      )
    `;
    await sql`
      insert into project_run_stage_states (run_id, stage_name, status, attempts, artifact_uri)
      values ('r18_o2_colleague', 'r18_stage', 'completed', 1, 's3://b/u_moved18/r18_o2_colleague/stage/s.json')
    `;
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values (
        'd18_moved_attack', 'o1', 'p1', 'u_moved18', 'r1',
        'u_moved18/r18_o2_colleague/raw/c.pdf',
        true, false, '[]'::jsonb,
        array['s3://b/u_moved18/r18_o2_colleague/md/a.md', 's3://b/u_moved18/r18_o2_colleague/stage/s.json'],
        '{}', now()
      )
    `;
    const r18B3Deleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r18B3Deleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r18B3Deleted).not.toContain("u_moved18/r18_o2_colleague/raw/c.pdf");
    expect(r18B3Deleted).not.toContain("u_moved18/r18_o2_colleague/md/a.md");
    expect(r18B3Deleted).not.toContain("u_moved18/r18_o2_colleague/stage/s.json");
    await sql`delete from document_cleanup_queue where document_id = 'd18_moved_attack'`;
    await sql`delete from project_run_stage_states where run_id = 'r18_o2_colleague' and stage_name = 'r18_stage'`;
    await sql`delete from project_runs where id = 'r18_o2_colleague'`;
    await sql`delete from org_memberships where org_id = 'o1' and user_id = 'u_moved18'`;
    await sql`delete from "user" where id = 'u_moved18'`;

    // 7h. Round 19 regressions (Adversarial R18-B1..B4 + Architect R18 org-scoped embedding_reuse_refs):
    //     - R18-B1 & R18-B4: Worker cannot mutate project_runs.(id, pipeline, storage_prefix, extract_id) or organizations/projects id (55000).
    //     - R18-B2: docslurp_app moved-user storage_prefix gets seg2_verified = false and does NOT delete live Org 2 objects.
    //     - R18-B3: Moved user cannot insert documents or update project_runs.artifacts referencing Org 2 colleague's live artifacts/creation_source_keys (55000).
    //     - Architect R18: Org 1 retention sweep drops Org 1 embedding_reuse_refs while preserving Org 2's row for the same URI.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, monthly_reservation_cents, pipeline)
      values ('r19_o1_empty', 'o1', 'u1', 'p1', 'ingest', 'processing', 'queued', 'gen-19-empty', 100, '{"piiPolicy":{"enabled":true,"action":"block_document"}}'::jsonb)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`update project_runs set id = 'r19_renamed' where id = 'r19_o1_empty'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update project_runs set pipeline = '{}'::jsonb where id = 'r19_o1_empty'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs
          set extract_id = 'ext_0123456789abcdef0123456789abcdef',
              storage_prefix = 'extracts/o2/ext_0123456789abcdef0123456789abcdef'
          where id = 'r19_o1_empty'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update organizations set id = 'o1_renamed' where id = 'o1'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update projects set id = 'p1_renamed' where id = 'p1'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await expect(
        tx.savepoint((sp) => sp`update project_runs set id = 'r19_app_renamed' where id = 'r19_o1_empty'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs
          set extract_id = 'ext_0123456789abcdef0123456789abcdef',
              storage_prefix = 'extracts/o2/ext_0123456789abcdef0123456789abcdef'
          where id = 'r19_o1_empty'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`delete from project_runs where id = 'r19_o1_empty'`;
    await sql`delete from storage_cleanup_queue where target = 'u1/r19_o1_empty/'`;

    // R18-B2 & R18-B3: Moved user u_moved19 (active only in o1) vs Org 2 colleague's live run artifacts/creation_source_keys.
    await sql`insert into "user" (id, email, name) values ('u_moved19', 'moved19@mvidia.test', 'Moved 19')`;
    await sql`insert into org_memberships (org_id, user_id, role) values ('o1', 'u_moved19', 'member')`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, monthly_reservation_cents)
      values ('r19_o1_moved', 'o1', 'u_moved19', 'p1', 'ingest', 'processing', 'queued', 'gen-19-m1', 100)
    `;
    await sql`
      insert into project_runs (
        id, org_id, user_id, project_id, kind, status, stage, execution_generation,
        artifacts, creation_source_keys
      ) values (
        'r19_o2_colleague', 'o2', 'u2', 'p2', 'ingest', 'running', 'processing', 'gen-19-c2',
        '{"run-summary": "s3://b/u_moved19/r19_o2_gone/extracts/run-summary.json"}'::jsonb,
        array['u_moved19/r19_o2_gone/raw/colleague.pdf']
      )
    `;
    // R18-B3: Pure worker cannot insert documents or update project_runs.artifacts referencing Org 2 colleague's live artifacts/creation_source_keys.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d19_steal_art', 'o1', 'u_moved19', 'p1', 'r19_o1_moved', 'stolen.json', 'application/json', 'u_moved19/r19_o2_gone/extracts/run-summary.json', 'completed', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d19_steal_csk', 'o1', 'u_moved19', 'p1', 'r19_o1_moved', 'stolen.pdf', 'application/pdf', 'u_moved19/r19_o2_gone/raw/colleague.pdf', 'completed', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs
          set artifacts = '{"stolen": "s3://b/u_moved19/r19_o2_gone/extracts/run-summary.json"}'::jsonb
          where id = 'r19_o1_moved'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // R18-B2: docslurp_app inserting moved-user storage_prefix gets seg2_verified = false -> drainStorageCleanupQueue deletes ZERO live Org 2 keys.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`
        insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
        values ('storage_prefix', 'o1', 'u_moved19/r19_o2_gone/', '{"projectId":"p1"}'::jsonb, '{}'::text[], 'run_deleted', now())
      `;
    });
    const [r19Scq] = await sql<{ prefix_authorized: boolean; seg2_verified: boolean }[]>`
      select prefix_authorized, seg2_verified from storage_cleanup_queue where target = 'u_moved19/r19_o2_gone/'
    `;
    expect(r19Scq?.seg2_verified).toBe(false);
    const r19B2Deleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({
            keys: [
              "u_moved19/r19_o2_gone/extracts/run-summary.json",
              "u_moved19/r19_o2_gone/raw/colleague.pdf",
            ],
          }),
          deleteKeys: async (keys: string[]) => { r19B2Deleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/unused" },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r19B2Deleted).toEqual([]);
    await sql`delete from storage_cleanup_queue where target = 'u_moved19/r19_o2_gone/'`;
    await sql`delete from project_runs where id in ('r19_o1_moved', 'r19_o2_colleague')`;
    await sql`delete from storage_cleanup_queue where target in ('u_moved19/r19_o1_moved/', 'u2/r19_o2_colleague/')`;
    await sql`delete from org_memberships where org_id = 'o1' and user_id = 'u_moved19'`;
    await sql`delete from "user" where id = 'u_moved19'`;

    // Architect R18: Org 1 retention sweep drops Org 1 embedding_reuse_refs while keeping Org 2's row for the same URI.
    await sql`
      insert into project_runs (
        id, org_id, user_id, project_id, kind, status, stage, execution_generation,
        artifacts, artifacts_purged_at
      ) values (
        'r19_emb_ret', 'o1', 'u1', 'p12_ret', 'ingest', 'completed', 'completed', 'gen-19-emb',
        '{"d19_emb:embeddings": "s3://b/u1/r19_emb_ret/embeddings/d19_emb.json"}'::jsonb,
        now()
      )
    `;
    await sql`
      insert into embedding_reuse_refs (org_id, embed_key, artifact_uri, chunk_index)
      values
        ('o1', 'ek_r19_o1', 's3://b/u1/r19_emb_ret/embeddings/d19_emb.json', 0),
        ('o2', 'ek_r19_o2', 's3://b/u1/r19_emb_ret/embeddings/d19_emb.json', 0)
    `;
    await sql`
      insert into run_artifact_cleanup_queue (org_id, project_id, run_id, storage_bucket, authorized_keys, pending_keys, not_before)
      values (
        'o1', 'p12_ret', 'r19_emb_ret', 'b',
        array['u1/r19_emb_ret/embeddings/d19_emb.json'],
        array['u1/r19_emb_ret/embeddings/d19_emb.json'],
        now()
      )
    `;
    const r19EmbDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainRunArtifactCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r19EmbDeleted.push(...keys); },
        },
        { batchSize: 10 },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r19EmbDeleted).toContain("u1/r19_emb_ret/embeddings/d19_emb.json");
    const survivingEmbRefs = await sql<{ org_id: string; embed_key: string }[]>`
      select org_id, embed_key from embedding_reuse_refs
      where embed_key in ('ek_r19_o1', 'ek_r19_o2')
      order by org_id asc
    `;
    expect(survivingEmbRefs).toEqual([{ org_id: "o2", embed_key: "ek_r19_o2" }]);
    await sql`delete from embedding_reuse_refs where embed_key in ('ek_r19_o1', 'ek_r19_o2')`;
    await sql`delete from project_runs where id = 'r19_emb_ret'`;
    await sql`delete from storage_cleanup_queue where target = 'u1/r19_emb_ret/'`;

    // 7i. Round 20 regressions (Adversarial R19-B1..B3, R19-M1..M4 + Performance H1/H2):
    //     - R19-B1: Worker cannot INSERT/UPDATE documents linking reused_from/deduped_from/etc. to cross-org docs (55000).
    //     - R19-B2: Moved user cannot reference Org 2 upload_cleanup_owners original/sealed keys in documents or project_runs.artifacts (55000).
    //     - R19-B3 & R19-M4: enqueue_run_storage_cleanup ON CONFLICT switches org_id & discards stale Org 1 URIs; docslurp_app cannot manually flip seg2_verified = true.
    //     - R19-M2 & R19-M3: forgetEmbeddingReuseRefsForKeys fails closed on null orgScope; worker cannot mutate shares_vectors or inject vector_targets URIs.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reused_from_document_id)
          values ('d20_xorg_link', 'o1', 'u1', 'p1', 'r1', 'x.pdf', 'application/pdf', 'u1/r1/raw/x20.pdf', 'completed', 1, 'd_other')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set deduped_from_document_id = 'd_other' where id = 'd1'`),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // R19-B2: upload_cleanup_owners protection under moved user u_moved20.
    await sql`insert into "user" (id, email, name) values ('u_moved20', 'moved20@mvidia.test', 'Moved 20')`;
    await sql`insert into org_memberships (org_id, user_id, role) values ('o1', 'u_moved20', 'member')`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, monthly_reservation_cents)
      values ('r20_o1_moved', 'o1', 'u_moved20', 'p1', 'ingest', 'processing', 'queued', 'gen-20-m1', 100)
    `;
    await sql`
      insert into upload_cleanup_owners (original_key, sealed_key, org_id)
      values ('u_moved20/s20_o2/raw/orig.pdf', 'u_moved20/s20_o2/raw/sealed-orig.pdf', 'o2')
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d20_uco_orig', 'o1', 'u_moved20', 'p1', 'r20_o1_moved', 'orig.pdf', 'application/pdf', 'u_moved20/s20_o2/raw/orig.pdf', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update project_runs
          set artifacts = '{"stolen": "s3://b/u_moved20/s20_o2/raw/sealed-orig.pdf"}'::jsonb
          where id = 'r20_o1_moved'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`delete from upload_cleanup_owners where original_key = 'u_moved20/s20_o2/raw/orig.pdf'`;
    await sql`delete from project_runs where id = 'r20_o1_moved'`;
    await sql`delete from storage_cleanup_queue where target = 'u_moved20/r20_o1_moved/'`;
    await sql`delete from org_memberships where org_id = 'o1' and user_id = 'u_moved20'`;
    await sql`delete from "user" where id = 'u_moved20'`;

    // R19-B3 & R19-M4: enqueue_run_storage_cleanup ON CONFLICT switches org_id and discards stale Org 1 URIs;
    // docslurp_app cannot manually flip seg2_verified = true on an unverified row.
    await sql`insert into projects (id, org_id, user_id, name, run_retention_days) values ('p20_oc_ret', 'o2', 'u2', 'OC Retention', 1)`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at)
      values ('r20_o2_onconf', 'o2', 'u1', 'p20_oc_ret', 'ingest', 'completed', 'completed', 'gen-20-oc', now() - interval '3 days')
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before, prefix_authorized, seg2_verified)
      values ('storage_prefix', 'o1', 'u1/r20_o2_onconf/', '{"projectId":"p1"}'::jsonb, array['s3://b/u1/r20_o2_onconf/stale-o1.md'], 'run_deleted', now(), false, false)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`update storage_cleanup_queue set seg2_verified = true where target = 'u1/r20_o2_onconf/'`;
    });
    const [r20PreOc] = await sql<{ org_id: string; prefix_authorized: boolean; seg2_verified: boolean }[]>`
      select org_id, prefix_authorized, seg2_verified from storage_cleanup_queue where target = 'u1/r20_o2_onconf/'
    `;
    expect(r20PreOc).toEqual({ org_id: "o1", prefix_authorized: false, seg2_verified: false });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`delete from project_runs where id = 'r20_o2_onconf'`;
    });
    const [r20PostOc] = await sql<{ org_id: string; prefix_authorized: boolean; seg2_verified: boolean; artifact_uris: string[] }[]>`
      select org_id, prefix_authorized, seg2_verified, artifact_uris from storage_cleanup_queue where target = 'u1/r20_o2_onconf/'
    `;
    expect(r20PostOc).toEqual({ org_id: "o2", prefix_authorized: true, seg2_verified: true, artifact_uris: [] });
    await sql`delete from projects where id = 'p20_oc_ret'`;
    await sql`delete from storage_cleanup_queue where target = 'u1/r20_o2_onconf/'`;

    // R19-M2: forgetEmbeddingReuseRefsForKeys fails closed when orgScope is null/undefined.
    await sql`
      insert into embedding_reuse_refs (org_id, embed_key, artifact_uri, chunk_index)
      values ('o2', 'ek_r20_keep', 's3://b/u1/r20/embeddings/d20.json', 0)
    `;
    await forgetEmbeddingReuseRefsForKeys(sql as never, "b", ["u1/r20/embeddings/d20.json"], null);
    const [r20KeepRef] = await sql<{ embed_key: string }[]>`select embed_key from embedding_reuse_refs where embed_key = 'ek_r20_keep'`;
    expect(r20KeepRef?.embed_key).toBe("ek_r20_keep");
    await sql`delete from embedding_reuse_refs where embed_key = 'ek_r20_keep'`;

    // R19-M3: Worker cannot mutate shares_vectors or inject vector_targets on document_cleanup_queue.
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values (
        'd20_dcq_guard', 'o1', 'p1', 'u1', 'r1', null,
        false, false, false, '[{"backend":"lancedb","embeddingModel":"m","dimension":4}]'::jsonb, '{}', '{}', now()
      )
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`update document_cleanup_queue set shares_vectors = true where document_id = 'd20_dcq_guard'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_cleanup_queue
          set vector_targets = '[{"backend":"lancedb","uri":"/other-org/lancedb","table":"chunks"}]'::jsonb
          where document_id = 'd20_dcq_guard'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Clearing vector_targets to '[]' on deferral remains permitted.
      await tx`update document_cleanup_queue set vector_targets = '[]'::jsonb where document_id = 'd20_dcq_guard'`;
    });
    await sql`delete from document_cleanup_queue where document_id = 'd20_dcq_guard'`;

    // 7j. Round 21 regressions (Architect R20 HIGH 1/2/MEDIUM + Adversarial R20-B1/B2):
    //     - Architect R20 HIGH 1: Same-org run deletion preserves pre-existing 'run_creation' reason on storage_cleanup_queue.
    await sql`insert into projects (id, org_id, user_id, name, run_retention_days) values ('p21_rc_ret', 'o1', 'u1', 'RC Retention', 1)`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at)
      values ('r21_same_rc', 'o1', 'u1', 'p21_rc_ret', 'ingest', 'completed', 'completed', 'gen-21-rc', now() - interval '3 days')
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
      values ('storage_prefix', 'o1', 'u1/r21_same_rc/', '{"projectId":"p21_rc_ret"}'::jsonb, array['s3://b/u1/upload/raw/src.pdf'], 'run_creation', now())
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`delete from project_runs where id = 'r21_same_rc'`;
    });
    const [r21RcRow] = await sql<{ org_id: string; reason: string; prefix_authorized: boolean; seg2_verified: boolean }[]>`
      select org_id, reason, prefix_authorized, seg2_verified from storage_cleanup_queue where target = 'u1/r21_same_rc/'
    `;
    expect(r21RcRow).toEqual({ org_id: "o1", reason: "run_creation", prefix_authorized: true, seg2_verified: true });
    await sql`delete from projects where id = 'p21_rc_ret'`;
    await sql`delete from storage_cleanup_queue where target = 'u1/r21_same_rc/'`;

    //     - Architect R20 MEDIUM: Unchanged dangling historical reindex_of does NOT block unrelated same-org previous_version_id update.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, reindex_of)
      values ('d21_hist', 'o1', 'u1', 'p1', 'r1', 'hist.pdf', 'application/pdf', 'u1/r1/raw/hist21.pdf', 'completed', 1, 'd21_deleted_pred')
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`update documents set previous_version_id = 'd1' where id = 'd21_hist'`;
    });
    await sql`delete from documents where id = 'd21_hist'`;
    await sql`delete from document_cleanup_queue where document_id = 'd21_hist'`;

    //     - Adversarial R20-B1: Multi-user run with offboarded member deletes cleanly as worker & authorizes both user prefixes;
    //       cascading DELETE FROM projects on a legacy org_id IS NULL run propagates OLD.org_id to storage_cleanup_queue.
    await sql`insert into "user" (id, email, name) values ('u_off21', 'off21@mvidia.test', 'Offboarded 21')`;
    await sql`insert into projects (id, org_id, user_id, name, run_retention_days) values ('p21_mu_ret', 'o1', 'u1', 'Multi User Ret', 1)`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at)
      values ('r21_multi', 'o1', 'u1', 'p21_mu_ret', 'ingest', 'completed', 'completed', 'gen-21-mu', now() - interval '3 days')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d21_off', 'o1', 'u_off21', 'p21_mu_ret', 'r21_multi', 'off.pdf', 'application/pdf', 'u_off21/r21_multi/raw/off.pdf', 'completed', 1)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`delete from project_runs where id = 'r21_multi'`;
    });
    const r21MultiScq = await sql<{ target: string; org_id: string; prefix_authorized: boolean; seg2_verified: boolean }[]>`
      select target, org_id, prefix_authorized, seg2_verified
      from storage_cleanup_queue
      where target in ('u1/r21_multi/', 'u_off21/r21_multi/')
      order by target asc
    `;
    expect(r21MultiScq).toEqual([
      { target: "u1/r21_multi/", org_id: "o1", prefix_authorized: true, seg2_verified: true },
      { target: "u_off21/r21_multi/", org_id: "o1", prefix_authorized: true, seg2_verified: true },
    ]);
    await sql`delete from storage_cleanup_queue where target in ('u1/r21_multi/', 'u_off21/r21_multi/')`;
    await sql`delete from documents where id = 'd21_off'`;
    await sql`delete from projects where id = 'p21_mu_ret'`;
    await sql`delete from document_cleanup_queue where document_id = 'd21_off'`;

    await sql`insert into projects (id, org_id, user_id, name) values ('p21_leg', 'o1', 'u1', 'Legacy Project 21')`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values ('r21_leg_null', 'o1', 'u_off21', 'p21_leg', 'ingest', 'completed', 'completed', 'gen-21-leg')
    `;
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update project_runs set org_id = null where id = 'r21_leg_null'`;
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`delete from projects where id = 'p21_leg'`;
    });
    const [r21LegScq] = await sql<{ org_id: string; prefix_authorized: boolean; seg2_verified: boolean }[]>`
      select org_id, prefix_authorized, seg2_verified from storage_cleanup_queue where target = 'u_off21/r21_leg_null/'
    `;
    expect(r21LegScq).toEqual({ org_id: "o1", prefix_authorized: true, seg2_verified: true });
    await sql`delete from storage_cleanup_queue where target = 'u_off21/r21_leg_null/'`;
    await sql`delete from "user" where id = 'u_off21'`;

    //     - Adversarial R20-B2: Direct worker INSERT into document_cleanup_queue cannot forge shares_vectors,
    //       kg_node_ids, or raw-URI / unmatched vector_targets (55000), and resolveVectorLocation rejects cross-org URIs.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (
            document_id, org_id, project_id, user_id, run_id, source_key,
            delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids
          ) values ('d_other', 'o2', 'p2', 'u2', 'r_other', 'k3', false, false, true, '[]'::jsonb, '{}', '{}')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (
            document_id, org_id, project_id, user_id, run_id, source_key,
            delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids
          ) values ('d1', 'o1', 'p1', 'u1', 'r1', 'k1', false, false, false, '[{"backend":"lancedb","uri":"/tmp/lancedb/o2/p2","table":"chunks"}]'::jsonb, '{}', '{}')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (
            document_id, org_id, project_id, user_id, run_id, source_key,
            delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids
          ) values ('d1', 'o1', 'p1', 'u1', 'r1', 'k1', false, false, false, '[]'::jsonb, '{}', array['n_forged'])
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values (
        'd21_xorg_uri', 'o1', 'p1', 'u1', 'r1', null,
        false, false, false, '[{"backend":"lancedb","uri":"/tmp/lancedb/o2/p2/vectors-m-4","table":"chunks"}]'::jsonb, '{}', '{}', now()
      )
    `;
    const r21DeletedVectorUris: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 10,
          deleteSources: true,
          lancedbRoot: "/tmp/lancedb",
          deleteVectorRows: async (args) => { r21DeletedVectorUris.push(args.uri); },
        },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r21DeletedVectorUris).toEqual([]);
    await sql`delete from document_cleanup_queue where document_id = 'd21_xorg_uri'`;

    // 7k. Round 22 regressions (Architect R21 HIGH/MEDIUM + Adversarial R21-B1/B2/B3):
    //     - R21-B1 & Architect R21 MEDIUM: Multi-project DELETE with legacy null-org runs authorizes ALL projects' runs
    //       without any custom GUCs, and set_config cannot spoof docslurp_storage_key_owned_by_org.
    await sql`
      insert into projects (id, org_id, user_id, name)
      values ('p22_m1', 'o1', 'u1', 'Multi 1'), ('p22_m2', 'o1', 'u1', 'Multi 2')
    `;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values
        ('r22_m1', 'o1', 'u1', 'p22_m1', 'ingest', 'completed', 'completed', 'gen-22-1'),
        ('r22_m2', 'o1', 'u1', 'p22_m2', 'ingest', 'completed', 'completed', 'gen-22-2')
    `;
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update project_runs set org_id = null where id in ('r22_m1', 'r22_m2')`;
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`delete from projects where id in ('p22_m1', 'p22_m2')`;
    });
    const r22MultiScq = await sql<{ target: string; org_id: string; prefix_authorized: boolean; seg2_verified: boolean }[]>`
      select target, org_id, prefix_authorized, seg2_verified
      from storage_cleanup_queue
      where target in ('u1/r22_m1/', 'u1/r22_m2/')
      order by target asc
    `;
    expect(r22MultiScq).toEqual([
      { target: "u1/r22_m1/", org_id: "o1", prefix_authorized: true, seg2_verified: true },
      { target: "u1/r22_m2/", org_id: "o1", prefix_authorized: true, seg2_verified: true },
    ]);
    await sql`delete from storage_cleanup_queue where target in ('u1/r22_m1/', 'u1/r22_m2/')`;

    //     - R21-B2: isOrgAnchoredLanceDbUri rejects percent-encoded traversal, query strings, fragments, and untrimmed whitespace.
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values (
        'd22_uri_trav', 'o1', 'p1', 'u1', 'r1', null,
        false, false, false,
        '[
          {"backend":"lancedb","uri":"/tmp/lancedb/o1/%2e%2e/o2/p2/vectors-m-4","table":"chunks"},
          {"backend":"lancedb","uri":"/tmp/lancedb/o1/p1/vectors-m-4?region=evil","table":"chunks"},
          {"backend":"lancedb","uri":"/tmp/lancedb/o1/p1/vectors-m-4#frag","table":"chunks"},
          {"backend":"lancedb","uri":" /tmp/lancedb/o1/p1/vectors-m-4","table":"chunks"}
        ]'::jsonb,
        '{}', '{}', now()
      )
    `;
    const r22DeletedVectorUris: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 10,
          deleteSources: true,
          lancedbRoot: "/tmp/lancedb",
          deleteVectorRows: async (args) => { r22DeletedVectorUris.push(args.uri); },
        },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r22DeletedVectorUris).toEqual([]);
    await sql`delete from document_cleanup_queue where document_id = 'd22_uri_trav'`;

    //     - R21-B3: Worker cannot insert live-doc vector cleanup, empty vector_targets, far-future not_before,
    //       or stamp artifacts_purged_at on a non-terminal run (all 55000).
    await sql`
      insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
      values ('vi_d_other_22', 'd_other', 'lancedb', 'b', 'p', 'mvidia-embed', 4)
      on conflict do nothing
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Cannot mark a processing run as artifact-purged.
      await expect(
        tx.savepoint((sp) => sp`update project_runs set artifacts_purged_at = now() where id = 'r_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Cannot insert vector cleanup for a live un-purged document/run.
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (
            document_id, org_id, project_id, user_id, run_id, source_key,
            delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids
          ) values (
            'd_other', 'o2', 'p2', 'u2', 'r_other', 'k3',
            false, false, false, '[{"backend":"lancedb","embeddingModel":"mvidia-embed","dimension":4}]'::jsonb, '{}', '{}'
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Cannot insert far-future not_before trap or empty vector_targets.
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (
            document_id, org_id, project_id, user_id, run_id, source_key,
            delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
          ) values (
            'd_other', 'o2', 'p2', 'u2', 'r_other', 'k3',
            false, false, false, '[]'::jsonb, '{}', '{}', '9999-12-31T00:00:00Z'::timestamptz
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`delete from vector_indexes where document_id = 'd_other'`;

    // 7l. Round 23 regressions (Architect R22 HIGH 1/2/3 + Adversarial R22-B1/B2/B3):
    //     - Architect HIGH 2 & R22-B3: Canonical slash-bearing & dot-bearing outbox LanceDB URIs delete cleanly while cross-project/traversal URIs fail closed.
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values (
        'd23_slash_uri', 'o1', 'p1', 'u1', 'r1', null,
        false, false, false,
        '[
          {"backend":"lancedb","uri":"/tmp/lancedb/o1/p1/vectors-openai%2Ftext-embedding-3%2Esmall-1536","table":"chunks"},
          {"backend":"lancedb","uri":"/tmp/lancedb/o1/p2/vectors-openai%2Ftext-embedding-3%2Esmall-1536","table":"chunks"}
        ]'::jsonb,
        '{}', '{}', now()
      )
    `;
    const r23DeletedVectorUris: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 10,
          deleteSources: true,
          lancedbRoot: "/tmp/lancedb",
          deleteVectorRows: async (args) => { r23DeletedVectorUris.push(`${args.uri}#${args.table}`); },
        },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r23DeletedVectorUris).toEqual([
      "/tmp/lancedb/o1/p1/vectors-openai%2Ftext-embedding-3%2Esmall-1536#chunks",
      "/tmp/lancedb/o1/p1/vectors-openai%2Ftext-embedding-3%2Esmall-1536#summaries",
    ]);
    await sql`delete from document_cleanup_queue where document_id = 'd23_slash_uri'`;

    //     - Architect HIGH 1 & R22-M1: Legacy null-org run purges cleanly through Maintenance.purgeExpiredArtifacts,
    //       inserts durable purged_source_keys & deletes S3 keys without 23514 rollback.
    await sql`
      insert into projects (id, org_id, user_id, name, artifact_retention_days)
      values ('p23_leg_art', 'o1', 'u1', 'Legacy Art Retention 23', 1)
    `;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at)
      values ('r23_leg_art', 'o1', 'u1', 'p23_leg_art', 'ingest', 'completed', 'completed', 'gen-23-leg', now() - interval '3 days')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d23_leg_art', null, 'u1', 'p23_leg_art', 'r23_leg_art', 'leg23.pdf', 'application/pdf', 'u1/r23_leg_art/raw/leg23.pdf', 'completed', 1)
    `;
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update project_runs set org_id = null where id = 'r23_leg_art'`;
    });
    const r23LegArtDeleted: string[] = [];
    const maint23 = new Maintenance(sql as never);
    await sql`set role docslurp_worker`;
    try {
      await (maint23 as unknown as {
        purgeExpiredArtifacts: (storage: unknown, batchSize: number) => Promise<void>;
      }).purgeExpiredArtifacts(
        {
          bucket: "b",
          listKeys: async () => ({ keys: [] }),
          deleteKeys: async (keys: string[]) => { r23LegArtDeleted.push(...keys); },
        },
        10,
      );
    } finally {
      await sql`reset role`;
    }
    expect(r23LegArtDeleted).toContain("u1/r23_leg_art/raw/leg23.pdf");
    const [r23Psk] = await sql<{ org_id: string }[]>`
      select org_id from purged_source_keys where normalized_key = 'u1/r23_leg_art/raw/leg23.pdf'
    `;
    expect(r23Psk?.org_id).toBe("o1");

    //     - Architect HIGH 3: Release N-1 rolling-deploy worker can insert vector cleanup for an expired completed run
    //       BEFORE artifacts_purged_at is stamped.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at)
      values ('r23_n1_exp', 'o1', 'u1', 'p23_leg_art', 'ingest', 'completed', 'completed', 'gen-23-n1', now() - interval '3 days')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d23_n1_exp', 'o1', 'u1', 'p23_leg_art', 'r23_n1_exp', 'n1.pdf', 'application/pdf', 'u1/r23_n1_exp/raw/n1.pdf', 'completed', 1)
    `;
    await sql`
      insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
      values ('vi_d23_n1', 'd23_n1_exp', 'lancedb', 'b', 'p', 'mvidia-embed', 4)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Valid N-1 insert on expired completed run before artifacts_purged_at succeeds!
      await tx`
        insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets)
        values (
          'd23_n1_exp', 'o1', 'u1', 'p23_leg_art', 'r23_n1_exp', 'u1/r23_n1_exp/raw/n1.pdf', false,
          '[{"backend":"lancedb","embeddingModel":"mvidia-embed","dimension":4}]'::jsonb
        )
      `;
    });
    await sql`delete from document_cleanup_queue where document_id = 'd23_n1_exp'`;

    //     - Independent single-condition negative checks on the same accepted expired fixture + R22-B1 (B3a/B3b/B3c):
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Only org_id mismatched (Security R23 B1):
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets)
          values (
            'd23_n1_exp', 'o2', 'u1', 'p23_leg_art', 'r23_n1_exp', 'u1/r23_n1_exp/raw/n1.pdf', false,
            '[{"backend":"lancedb","embeddingModel":"mvidia-embed","dimension":4}]'::jsonb
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Only empty vector_targets invalid:
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets)
          values ('d23_n1_exp', 'o1', 'u1', 'p23_leg_art', 'r23_n1_exp', 'u1/r23_n1_exp/raw/n1.pdf', false, '[]'::jsonb)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Only far-future not_before invalid:
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets, not_before)
          values (
            'd23_n1_exp', 'o1', 'u1', 'p23_leg_art', 'r23_n1_exp', 'u1/r23_n1_exp/raw/n1.pdf', false,
            '[{"backend":"lancedb","embeddingModel":"mvidia-embed","dimension":4}]'::jsonb, '9999-12-31T00:00:00Z'::timestamptz
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R22-B1 B3a: 1-statement processing -> completed + artifacts_purged_at flip rejected:
      await expect(
        tx.savepoint((sp) => sp`update project_runs set status = 'completed', artifacts_purged_at = now() where id = 'r_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R22-B1 B3b: completed run without artifact_retention_days rejected:
      await expect(
        tx.savepoint((sp) => sp`update project_runs set artifacts_purged_at = now() where id = 'r_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R22-B1 B3c: live un-superseded document purged_at rejected:
      await expect(
        tx.savepoint((sp) => sp`update documents set purged_at = now() where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Retention policy & created_at immutability for worker:
      await expect(
        tx.savepoint((sp) => sp`update projects set artifact_retention_days = 0 where id = 'p2'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update projects set run_retention_days = 0 where id = 'p2'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update project_runs set created_at = now() - interval '90 days' where id = 'r_done'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`delete from vector_indexes where document_id = 'd23_n1_exp'`;
    await sql`delete from projects where id = 'p23_leg_art'`;
    await sql`delete from storage_cleanup_queue where target in ('u1/r23_leg_art/', 'u1/r23_n1_exp/')`;
    await sql`delete from document_cleanup_queue where document_id in ('d23_leg_art', 'd23_n1_exp')`;

    //     - R22-B2: Worker cannot set unbounded not_before on storage_cleanup_queue, and docslurp_app deleting a project
    //       colliding with a pre-existing unverified same-org storage_prefix row upgrades both flags and caps not_before.
    await sql`insert into projects (id, org_id, user_id, name) values ('p23_stale', 'o2', 'u2', 'Stale Prefix 23')`;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation)
      values ('r23_stale', 'o2', 'u2', 'p23_stale', 'ingest', 'completed', 'completed', 'gen-23-st')
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before, prefix_authorized, seg2_verified)
      values ('storage_prefix', 'o2', 'u2/r23_stale/', '{"projectId":"p23_stale"}'::jsonb, '{}'::text[], 'run_deleted', '2099-01-01T00:00:00Z'::timestamptz, false, false)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`update storage_cleanup_queue set not_before = '9999-12-31T00:00:00Z'::timestamptz where target = 'u2/r23_stale/'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_app`;
      await tx`delete from projects where id = 'p23_stale'`;
    });
    const [r23StaleRow] = await sql<{ org_id: string; prefix_authorized: boolean; seg2_verified: boolean; bounded: boolean }[]>`
      select org_id, prefix_authorized, seg2_verified, (not_before <= now() + interval '16 minutes') as bounded
      from storage_cleanup_queue where target = 'u2/r23_stale/'
    `;
    expect(r23StaleRow).toEqual({ org_id: "o2", prefix_authorized: true, seg2_verified: true, bounded: true });
    await sql`delete from storage_cleanup_queue where target = 'u2/r23_stale/'`;

    // 7m. Round 24 regressions (Architect R23 HIGH 1/2 + Perf R23 HIGH 1/2 + Adversarial R23-B1/B2/B3/M1/L1):
    //     - Architect R23 HIGH 1: Release N-1 blank org_id = '' on legacy null-org run+doc is normalized to owning project org_id
    //       and drains both chunks & summaries vector deletes cleanly.
    await sql`
      insert into projects (id, org_id, user_id, name, artifact_retention_days, run_retention_days)
      values ('p24_leg', 'o1', 'u1', 'Legacy R24', 1, 1)
    `;
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at)
      values ('r24_leg_n1', 'o1', 'u1', 'p24_leg', 'ingest', 'completed', 'completed', 'gen-24-n1', now() - interval '3 days')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d24_leg_n1', null, 'u1', 'p24_leg', 'r24_leg_n1', 'x.pdf', 'application/pdf', 'u1/r24_leg_n1/raw/x.pdf', 'completed', 1)
    `;
    await sql`
      insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
      values ('vi_d24_leg_n1', 'd24_leg_n1', 'lancedb', 'b', 'p', 'model/x', 4)
    `;
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update project_runs set org_id = null where id = 'r24_leg_n1'`;
    });
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`
        insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets, not_before)
        values (
          'd24_leg_n1', '', 'u1', 'p24_leg', 'r24_leg_n1', 'u1/r24_leg_n1/raw/x.pdf', false,
          '[{"backend":"lancedb","embeddingModel":"model/x","dimension":4}]'::jsonb, now()
        )
      `;
    });
    const [r24NormalizedRow] = await sql<{ org_id: string }[]>`
      select org_id from document_cleanup_queue where document_id = 'd24_leg_n1'
    `;
    expect(r24NormalizedRow?.org_id).toBe("o1");
    const r24N1Vectors: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 10,
          deleteSources: false,
          lancedbRoot: "/tmp/lancedb",
          deleteVectorRows: async (args) => { r24N1Vectors.push(`${args.uri}#${args.table}`); },
        },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r24N1Vectors).toEqual([
      "/tmp/lancedb/o1/p24_leg/vectors-model%2Fx-4#chunks",
      "/tmp/lancedb/o1/p24_leg/vectors-model%2Fx-4#summaries",
    ]);

    //     - Architect R23 HIGH 2 + R23-L1 + double-encoding %25: Canonical outbox URIs with !'()* punctuation
    //       round-trip cleanly while %25 double-encoding and empty/malformed projectId fail closed.
    const uriParen = VectorNamespaceManager.getEmbeddingLocation("/tmp/lancedb", "o1", "p1", "provider/model(v2)", 4).uri;
    const uriBang = VectorNamespaceManager.getEmbeddingLocation("/tmp/lancedb", "o1", "p1", "model!v1", 4).uri;
    const uriDoubleEnc = "/tmp/lancedb/o1/p1/vectors-model%252Fx-4";
    const uriOtherProj = VectorNamespaceManager.getEmbeddingLocation("/tmp/lancedb", "o1", "p2", "model!v1", 4).uri;
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values
        (
          'd24_punct_uri', 'o1', 'p1', 'u1', 'r1', null,
          false, false, false,
          ${sql.json([
            { backend: "lancedb", uri: uriParen, table: "chunks" },
            { backend: "lancedb", uri: uriBang, table: "chunks" },
            { backend: "lancedb", uri: uriDoubleEnc, table: "chunks" },
          ])}::jsonb,
          '{}', '{}', now()
        ),
        (
          'd24_empty_proj', 'o1', '', 'u1', 'r1', null,
          false, false, false,
          ${sql.json([{ backend: "lancedb", uri: uriOtherProj, table: "chunks" }])}::jsonb,
          '{}', '{}', now()
        )
    `;
    const r24PunctVectors: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 10,
          deleteSources: false,
          lancedbRoot: "/tmp/lancedb",
          deleteVectorRows: async (args) => { r24PunctVectors.push(`${args.uri}#${args.table}`); },
        },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r24PunctVectors).toEqual([
      `${uriParen}#chunks`,
      `${uriBang}#chunks`,
      `${uriParen}#summaries`,
      `${uriBang}#summaries`,
    ]);

    //     - Adversarial R23-B1, R23-B2, R23-B3, R23-M1:
    //       * Worker cannot set documents.superseded_at on live full docs or backdate/clear superseded_at,
    //       * Worker cannot directly DELETE live un-expired documents or project_runs,
    //       * Worker cannot set unbounded not_before on run_artifact_cleanup_queue (INSERT or UPDATE),
    //       * Worker cannot directly INSERT vector_table/vector_prefix or set unbounded not_before on storage_cleanup_queue.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, created_at, artifacts_purged_at)
      values ('r24_racq', 'o1', 'u1', 'p24_leg', 'ingest', 'completed', 'completed', 'gen-24-racq', now() - interval '3 days', now())
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d24_racq', 'o1', 'u1', 'p24_leg', 'r24_racq', 'racq.pdf', 'application/pdf', 'u1/r24_racq/raw/racq.pdf', 'completed', 1)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // R23-B1: worker cannot forge documents.superseded_at on a live full document:
      await expect(
        tx.savepoint((sp) => sp`update documents set superseded_at = now() where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set superseded_at = now() - interval '30 days' where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R23-B2: worker cannot DELETE live un-expired documents or project_runs:
      await expect(
        tx.savepoint((sp) => sp`delete from documents where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`delete from project_runs where id = 'r_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`delete from project_runs where id = 'r_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R23-B3: run_artifact_cleanup_queue not_before bounded on INSERT and UPDATE:
      await expect(
        tx.savepoint((sp) => sp`
          insert into run_artifact_cleanup_queue (run_id, org_id, project_id, storage_bucket, authorized_keys, pending_keys, not_before)
          values ('r24_racq', 'o1', 'p24_leg', 'b', ARRAY['u1/r24_racq/raw/racq.pdf'], ARRAY['u1/r24_racq/raw/racq.pdf'], '9999-12-31T00:00:00Z'::timestamptz)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await tx`
        insert into run_artifact_cleanup_queue (run_id, org_id, project_id, storage_bucket, authorized_keys, pending_keys, not_before)
        values ('r24_racq', 'o1', 'p24_leg', 'b', ARRAY['u1/r24_racq/raw/racq.pdf'], ARRAY['u1/r24_racq/raw/racq.pdf'], now() + interval '5 minutes')
      `;
      await expect(
        tx.savepoint((sp) => sp`update run_artifact_cleanup_queue set not_before = '9999-12-31T00:00:00Z'::timestamptz where run_id = 'r24_racq'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R23-M1: worker cannot directly enqueue vector_table/vector_prefix or set unbounded not_before on non-storage_prefix kinds:
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('vector_table', 'o2', 'o2|p2|chunks', '{"projectId":"p2","embeddingModel":"mvidia-embed","dimension":4}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('vector_prefix', 'o2', 'o2/p2/', '{"projectId":"p2"}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values ('doppler_folder', 'o1', 'u1/r24/doppler/', '{}'::jsonb, 'doppler_superseded', '9999-12-31T00:00:00Z'::timestamptz)
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });

    //     - Verify legitimate Maintenance.deleteExpiredRuns still succeeds as docslurp_worker with FOR KEY SHARE NOWAIT + BEFORE DELETE retention guards!
    const maint24 = new Maintenance(sql as never);
    await sql`set role docslurp_worker`;
    try {
      await (maint24 as unknown as {
        deleteExpiredRuns: (batchSize: number) => Promise<void>;
      }).deleteExpiredRuns(10);
    } finally {
      await sql`reset role`;
    }
    const remaining24Runs = await sql<{ id: string }[]>`
      select id from project_runs where id in ('r24_leg_n1', 'r24_racq')
    `;
    expect(remaining24Runs).toEqual([]);
    await sql`delete from projects where id = 'p24_leg'`;
    await sql`delete from storage_cleanup_queue where target in ('u1/r24_leg_n1/', 'u1/r24_racq/')`;
    await sql`delete from document_cleanup_queue where document_id in ('d24_leg_n1', 'd24_racq')`;
    await sql`delete from audit_log where resource_id in ('r24_leg_n1', 'r24_racq')`;

    // 7n. Round 25 regressions (Architect R24 #1-#3 + Security R24 #1-#2 + Adversarial R24-B1/B2/B3/M1):
    //     - Architect R24 #1 & #2: Real watchSummaryTreeArtifact (1-day watch + conflict), doppler_folder (1-hour grace),
    //       and repeated enqueueSummaryTreeCleanup (document_corrected -> pii_withheld) all succeed as docslurp_worker,
    //       while over-limit windows and direct vector_table/vector_prefix/upload_original/upload_skipped inserts fail (55000).
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Valid 1-day summary_tree_document artifact watch + ON CONFLICT merge:
      await watchSummaryTreeArtifact(tx as never, {
        scope: { orgId: "o1", projectId: "p1" },
        documentId: "d1",
        artifactRoot: "u1/r1/summary-tree/d1",
      });
      await watchSummaryTreeArtifact(tx as never, {
        scope: { orgId: "o1", projectId: "p1" },
        documentId: "d1",
        artifactRoot: "u1/r2/summary-tree/d1",
      });
      // Over-limit watch (2 days) rejected:
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values (
            'summary_tree_document', 'o1', 'o1|p1|d1_bad_watch|artifact-watch',
            '{"projectId":"p1","documentId":"d1_bad_watch","artifactWatch":true}'::jsonb,
            'summary_tree_artifact_watch', now() + interval '2 days'
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Valid 1-hour doppler_folder insert succeeds; 2-hour rejected:
      await tx`
        insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
        values ('doppler_folder', 'o1', 'u1/r25/doppler/', '{}'::jsonb, 'doppler_superseded', now() + interval '1 hour')
      `;
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values ('doppler_folder', 'o1', 'u1/r25_bad/doppler/', '{}'::jsonb, 'doppler_superseded', now() + interval '2 hours')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Repeated enqueueSummaryTreeCleanup changing reason (document_corrected -> pii_withheld) succeeds and merges payload:
      await enqueueSummaryTreeCleanup(tx as never, {
        scope: { orgId: "o1", projectId: "p1" },
        documentId: "d1",
        reason: "document_corrected",
        artifactRoots: ["u1/r1/summary-tree/d1"],
      });
      await enqueueSummaryTreeCleanup(tx as never, {
        scope: { orgId: "o1", projectId: "p1" },
        documentId: "d1",
        reason: "pii_withheld",
        artifactRoots: ["u1/r2/summary-tree/d1"],
      });
      // Non-watch summary_tree_document over 15m rejected, and direct upload_original/upload_skipped rejected:
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values ('summary_tree_document', 'o1', 'o1|p1|d25_slow', '{"projectId":"p1","documentId":"d25_slow"}'::jsonb, 'document_gone', now() + interval '30 minutes')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('upload_original', 'o2', 'u2/s25/raw/orig.pdf', '{"sealedKey":"u2/s25/raw/sealed.pdf"}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('upload_skipped', 'o2', 'u2/s25/raw/skip.pdf', '{}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    const [r25WatchRow] = await sql<{ watch: unknown; roots: string[] }[]>`
      select payload->'artifactWatch' as watch,
        array(select jsonb_array_elements_text(payload->'artifactRoots') order by 1) as roots
      from storage_cleanup_queue
      where kind = 'summary_tree_document' and target = 'o1|p1|d1|artifact-watch'
    `;
    expect(r25WatchRow).toEqual({
      watch: true,
      roots: ["u1/r1/summary-tree/d1", "u1/r2/summary-tree/d1"],
    });
    const [r25SummaryCleanup] = await sql<{ reason: string; roots: string[] }[]>`
      select reason, array(select jsonb_array_elements_text(payload->'artifactRoots') order by 1) as roots
      from storage_cleanup_queue
      where kind = 'summary_tree_document' and target = 'o1|p1|d1'
    `;
    expect(r25SummaryCleanup).toEqual({
      reason: "pii_withheld",
      roots: ["u1/r1/summary-tree/d1", "u1/r2/summary-tree/d1"],
    });
    await sql`
      delete from storage_cleanup_queue
      where target in ('o1|p1|d1|artifact-watch', 'o1|p1|d1', 'u1/r25/doppler/')
    `;

    //     - Architect R24 #3, Security R24 #2 & Adversarial R24-B3:
    //       * Worker cannot mutate payload on vector_table/vector_prefix,
    //       * upload_original NULL/unrelated/verified 'infinity' updates all fail (55000),
    //       * genuinely unverified upload_original with exact message + 'infinity' and normal 1h deferrals succeed.
    await sql`
      insert into upload_cleanup_owners (original_key, sealed_key, org_id)
      values ('u2/s25_ver/raw/orig.pdf', 'u2/s25_ver/raw/sealed.pdf', 'o2')
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values
        ('vector_table', 'o2', 'o2|p2_old|m|4', '{"projectId":"p2_old","embeddingModel":"m","dimension":4}'::jsonb, 'project_deleted', now()),
        ('upload_original', 'o2', 'u2/s25_ver/raw/orig.pdf', '{"sealedKey":"u2/s25_ver/raw/sealed.pdf"}'::jsonb, 'upload_sealed', now()),
        ('upload_original', 'o2', 'u2/s25_unver/raw/orig.pdf', '{"sealedKey":"u2/s25_unver/raw/sealed.pdf"}'::jsonb, 'upload_sealed', now())
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Payload mutation on vector_table rejected (55000):
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = '{"projectId":"p2","embeddingModel":"m","dimension":4}'::jsonb
          where kind = 'vector_table' and target = 'o2|p2_old|m|4'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // NULL last_error + infinity rejected (closes 3-valued SQL NULL trap):
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set not_before = 'infinity'::timestamptz
          where kind = 'upload_original' and target = 'u2/s25_ver/raw/orig.pdf'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Unrelated last_error + infinity rejected:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set last_error = 'transient s3 error', not_before = 'infinity'::timestamptz
          where kind = 'upload_original' and target = 'u2/s25_unver/raw/orig.pdf'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Verified upload_original + exact message + infinity rejected:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set last_error = 'Original upload ownership cannot be verified', not_before = 'infinity'::timestamptz
          where kind = 'upload_original' and target = 'u2/s25_ver/raw/orig.pdf'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Normal 1-hour deferral on verified upload_original succeeds:
      await tx`
        update storage_cleanup_queue
        set attempts = attempts + 1, last_error = 'transient s3 error', not_before = now() + interval '1 hour'
        where kind = 'upload_original' and target = 'u2/s25_ver/raw/orig.pdf'
      `;
      // Genuinely unverified upload_original + exact message + 'infinity' succeeds:
      await tx`
        update storage_cleanup_queue
        set attempts = attempts + 1, last_error = 'Original upload ownership cannot be verified', not_before = 'infinity'::timestamptz
        where kind = 'upload_original' and target = 'u2/s25_unver/raw/orig.pdf'
      `;
    });
    await sql`delete from upload_cleanup_owners where original_key = 'u2/s25_ver/raw/orig.pdf'`;
    await sql`
      delete from storage_cleanup_queue
      where target in ('o2|p2_old|m|4', 'u2/s25_ver/raw/orig.pdf', 'u2/s25_unver/raw/orig.pdf')
    `;

    //     - Security R24 #1: Legacy 1-segment org-level URI rejects empty projectId on document cleanup (requireProjectId=true),
    //       and accepts valid projectId on legacy 1-segment org-level URI.
    await sql`
      insert into document_cleanup_queue (
        document_id, org_id, project_id, user_id, run_id, source_key,
        delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
      ) values
        (
          'd25_leg1_empty_proj', 'o1', '', 'u1', 'r1', null,
          false, false, false,
          '[{"backend":"lancedb","uri":"/tmp/lancedb/o1/vectors-model-4","table":"chunks"}]'::jsonb,
          '{}', '{}', now()
        ),
        (
          'd25_leg1_valid_proj', 'o1', 'p1', 'u1', 'r1', null,
          false, false, false,
          '[{"backend":"lancedb","uri":"/tmp/lancedb/o1/vectors-model-4","table":"chunks"}]'::jsonb,
          '{}', '{}', now()
        )
    `;
    const r25Leg1Vectors: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      await drainDocumentCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 10,
          deleteSources: false,
          lancedbRoot: "/tmp/lancedb",
          deleteVectorRows: async (args) => { r25Leg1Vectors.push(`${args.uri}#${args.table}:${args.documentIds.join(",")}`); },
        },
      );
    } finally {
      await sql`reset role`;
    }
    expect(r25Leg1Vectors).toEqual([
      "/tmp/lancedb/o1/vectors-model-4#chunks:d25_leg1_valid_proj",
      "/tmp/lancedb/o1/vectors-model-4#summaries:d25_leg1_valid_proj",
    ]);

    //     - Adversarial R24-B1 & R24-B2: Worker cannot insert documents with canonical_id/reindex_of,
    //       nor mutate canonical_id, reindex_of, created_at, run_id, downgrade indexing_mode from full,
    //       or revert completed status to processing.
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, canonical_id)
          values ('d25_forged_canon', 'o2', 'u2', 'p2', 'r_other', 'f.pdf', 'application/pdf', 'u2/r_other/raw/f.pdf', 'completed', 1, 'canon_forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set canonical_id = 'canon_forged' where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set reindex_of = 'd_done' where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set run_id = 'r_done' where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set indexing_mode = 'map' where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set created_at = now() - interval '90 days' where id = 'd_other'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'processing' where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
    });

    // 7o. Round 26 regressions (Architect R25 #1/#2 + Perf R25 #1 + Adversarial R25-B1/B2/B3):
    //     - Architect R25 #1: Production data-deletion.ts outbox `vector_table` row (`{ uri, table }` without `projectId`)
    //       drains cleanly under `docslurp_worker`, while cross-org URI fails closed.
    const r26OutboxUri = VectorNamespaceManager.getEmbeddingLocation("/tmp/lancedb", "o1", "p1", "mvidia-outbox", 4).uri;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values (
        'vector_table', 'o1', ${`${r26OutboxUri}#chunks`},
        ${sql.json({ uri: r26OutboxUri, table: "chunks" })}::jsonb,
        'project_deleted', now()
      )
    `;
    const r26DroppedTables: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const r26VtRes = await drainStorageCleanupQueue(
        sql as never,
        { bucket: "b", listKeys: async () => ({ keys: [] }), deleteKeys: async () => {} },
        {
          graceSeconds: 0,
          batchSize: 5,
          deleteSources: false,
          lancedbRoot: "/tmp/lancedb",
          dropVectorTable: async (loc) => { r26DroppedTables.push(`${loc.uri}#${loc.table}`); },
        },
      );
      expect(r26VtRes.purged).toBe(1);
      expect(r26VtRes.failed).toBe(0);
    } finally {
      await sql`reset role`;
    }
    expect(r26DroppedTables).toEqual([`${r26OutboxUri}#chunks`]);

    //     - Architect R25 #2 & Adversarial R25-B2: JSONB type safety for `artifactWatch`, append-only `artifactRoots`/`spaces`,
    //       non-decreasing `generation`, and frozen watch non-root keys.
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values
        (
          'summary_tree_document', 'o1', 'o1|p1|d26_st',
          '{"projectId":"p1","documentId":"d26_st","generation":2,"spaces":[{"embeddingModel":"m","dimension":4}],"artifactRoots":["u1/r1/summary-tree/d26_st"]}'::jsonb,
          'pii_withheld', now() + interval '1 hour'
        ),
        (
          'summary_tree_document', 'o1', 'o1|p1|d26_watch|artifact-watch',
          '{"projectId":"p1","documentId":"d26_watch","artifactWatch":true,"artifactRoots":["u1/r1/summary-tree/d26_watch"]}'::jsonb,
          'summary_tree_artifact_watch', now() + interval '1 day'
        )
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // String "true" does NOT earn the 1-day watch window on INSERT:
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values (
            'summary_tree_document', 'o1', 'o1|p1|d26_strwatch',
            '{"projectId":"p1","documentId":"d26_strwatch","artifactWatch":"true","artifactRoots":["u1/r1/summary-tree/d26_strwatch"]}'::jsonb,
            'document_gone', now() + interval '12 hours'
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Flipping boolean true -> string "true" on UPDATE rejected:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{artifactWatch}', '"true"'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d26_watch|artifact-watch'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Wiping spaces or artifactRoots on non-watch summary_tree_document rejected:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{spaces}', '[]'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d26_st'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{artifactRoots}', '[]'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d26_st'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Stripping or lowering generation on non-watch summary_tree_document rejected:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = payload - 'generation'
          where kind = 'summary_tree_document' and target = 'o1|p1|d26_st'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{generation}', '1'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d26_st'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Overwriting watch artifactRoots (removing existing root) rejected:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{artifactRoots}', '["u1/r1/summary-tree/d26_watch_other"]'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d26_watch|artifact-watch'
        `),
      ).rejects.toMatchObject({ code: "55000" });

      //     - Adversarial R25-B3: Cross-org doppler_folder and summary_tree_document artifactRoots rejected on worker INSERT:
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values ('doppler_folder', 'o1', 'u2/r_other/doppler/d_other/', '{"documentId":"d_other"}'::jsonb, 'doppler_superseded', now())
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values (
            'summary_tree_document', 'o1', 'o1|p1|d26_xorg',
            '{"projectId":"p1","documentId":"d26_xorg","artifactRoots":["u2/r_other/summary-tree/d26_xorg"]}'::jsonb,
            'document_gone', now()
          )
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`
      delete from storage_cleanup_queue
      where target in ('o1|p1|d26_st', 'o1|p1|d26_watch|artifact-watch')
    `;

    //     - Adversarial R25-B3 drain-time defense-in-depth: even an owner-seeded cross-org doppler_folder fails closed without deleting S3.
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values ('doppler_folder', 'o1', 'u2/r_other/doppler/d_other/', '{"documentId":"d_other"}'::jsonb, 'doppler_superseded', now())
    `;
    const r26XorgDopplerDeleted: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const r26DopRes = await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => ({ keys: ["u2/r_other/doppler/d_other/fig1.png"] }),
          deleteKeys: async (keys) => { r26XorgDopplerDeleted.push(...keys); },
        },
        { graceSeconds: 0, batchSize: 5, deleteSources: true, lancedbRoot: "/tmp/lancedb" },
      );
      expect(r26DopRes.failed).toBe(1);
    } finally {
      await sql`reset role`;
    }
    expect(r26XorgDopplerDeleted).toEqual([]);
    await sql`delete from storage_cleanup_queue where target = 'u2/r_other/doppler/d_other/'`;

    //     - Adversarial R25-B1: Worker document status state-machine guards block intermediate-state bypasses and terminal-run completion/PII lifts.
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values
        ('d26_fail', 'o2', 'u2', 'p2', 'r_done', 'fail.pdf', 'application/pdf', 'u2/r_done/raw/fail.pdf', 'failed', 1),
        ('d26_pii', 'o2', 'u2', 'p2', 'r_done', 'pii.pdf', 'application/pdf', 'u2/r_done/raw/pii.pdf', 'pii_blocked', 1)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Cannot transition completed -> failed, extract, or pii_blocked without blocked PII metadata:
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'failed' where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'extract' where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'pii_blocked' where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Cannot transition failed or pii_blocked directly to completed, nor lift pii_blocked on a terminal run:
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'completed' where id = 'd26_fail'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'completed' where id = 'd26_pii'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'processing' where id = 'd26_pii'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`delete from documents where id in ('d26_fail', 'd26_pii')`;
    await sql`delete from document_cleanup_queue where document_id in ('d26_fail', 'd26_pii')`;

    // 7p. Round 27 regressions (Architect R26 #1-#3 + Security R26 B1 + Adversarial R26-B1/B2/B3):
    //     - Architect R26 #1 (CRITICAL): Real PostgresRunLedger.completeRun under docslurp_worker completes
    //       ordinary processing uploads cleanly, AND Release N-1 in-transaction run status flip + document completion passes.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, total_documents, processed_documents, execution_generation, lease_expires_at, monthly_reservation_cents)
      values
        ('r27_comp', 'o1', 'u1', 'p1', 'ingest', 'processing', 'index', 1, 0, 'gen-27-comp', now() + interval '5 minutes', 100),
        ('r27_n1_comp', 'o1', 'u1', 'p1', 'ingest', 'processing', 'index', 1, 0, 'gen-27-n1', now() + interval '5 minutes', 100)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values
        ('d27_comp', 'o1', 'u1', 'p1', 'r27_comp', 'comp.pdf', 'application/pdf', 'u1/r27_comp/raw/comp.pdf', 'processing', 1),
        ('d27_n1_comp', 'o1', 'u1', 'p1', 'r27_n1_comp', 'n1.pdf', 'application/pdf', 'u1/r27_n1_comp/raw/n1.pdf', 'processing', 1)
    `;
    const ledger27 = new PostgresRunLedger(sql as never, 300_000);
    await sql`set role docslurp_worker`;
    try {
      const loaded27 = await loadRunState(ledger27, "r27_comp");
      expect(loaded27).not.toBeNull();
      await ledger27.completeRun(loaded27, {
        runId: "r27_comp",
        orgId: "o1",
        projectId: "p1",
        executionGeneration: "gen-27-comp",
      });
    } finally {
      await sql`reset role`;
    }
    const [r27CompDoc] = await sql<{ status: string }[]>`select status from documents where id = 'd27_comp'`;
    const [r27CompRun] = await sql<{ status: string; lease_expires_at: string | null }[]>`
      select status, lease_expires_at from project_runs where id = 'r27_comp'
    `;
    expect(r27CompDoc?.status).toBe("completed");
    expect(r27CompRun).toEqual({ status: "completed", lease_expires_at: null });

    // Simulated Release N-1 completeRun order (project_runs.status -> completed with lease_expires_at != null in same tx):
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`
        update project_runs
        set status = 'completed', stage = 'completed', lease_expires_at = now() + interval '5 minutes', updated_at = now()
        where id = 'r27_n1_comp'
      `;
      await tx`update documents set status = 'completed', updated_at = now() where id = 'd27_n1_comp'`;
      await tx`update project_runs set lease_expires_at = null where id = 'r27_n1_comp'`;
    });
    const [r27N1Doc] = await sql<{ status: string }[]>`select status from documents where id = 'd27_n1_comp'`;
    expect(r27N1Doc?.status).toBe("completed");

    //     - Architect R26 #2 & #3 + Security R26 B1:
    //       * Authorized watch survives DELETE FROM organizations, drains cleanly across two sweeps (including failure + retry),
    //       * N-1 unparenthesized watch conflict (artifactRoots = 'null'::jsonb) preserves OLD roots without 55000,
    //       * Unverified/unresolved owner-seeded rows (doppler_folder, summary_tree_document, artifactWatch) fail closed with 0 S3 deletes.
    await sql`insert into "user" (id, email, name) values ('u27_del', 'del27@mvidia.test', 'Del27')`;
    await sql`insert into organizations (id, name, created_by_user_id) values ('o27_del', 'Del Org 27', 'u27_del')`;
    await sql`insert into projects (id, org_id, user_id, name) values ('p27_del', 'o27_del', 'u27_del', 'Del Proj 27')`;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await watchSummaryTreeArtifact(tx as never, {
        scope: { orgId: "o27_del", projectId: "p27_del" },
        documentId: "d27_del",
        artifactRoot: "u27_del/r27_del/summary-tree/d27_del",
      });
      // Release N-1 unparenthesized conflict merge produces JSON null for artifactRoots: DB trigger preserves OLD roots cleanly!
      await tx`
        update storage_cleanup_queue
        set payload = jsonb_set(payload, '{artifactRoots}', 'null'::jsonb)
        where kind = 'summary_tree_document' and target = 'o27_del|p27_del|d27_del|artifact-watch'
      `;
    });
    const [r27WatchBeforeDel] = await sql<{ prefix_authorized: boolean; roots: string[] }[]>`
      select prefix_authorized, array(select jsonb_array_elements_text(payload->'artifactRoots')) as roots
      from storage_cleanup_queue
      where target = 'o27_del|p27_del|d27_del|artifact-watch'
    `;
    expect(r27WatchBeforeDel).toEqual({
      prefix_authorized: true,
      roots: ["u27_del/r27_del/summary-tree/d27_del"],
    });
    await sql`delete from projects where id = 'p27_del'`;
    await sql`delete from organizations where id = 'o27_del'`;
    await sql`update storage_cleanup_queue set not_before = now() where target = 'o27_del|p27_del|d27_del|artifact-watch'`;
    // Sweep 1: transient storage error -> reschedules +1h without 55000:
    await sql`set role docslurp_worker`;
    try {
      const failSweep = await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async () => { throw new Error("transient s3 outage"); },
          deleteKeys: async () => {},
        },
        { graceSeconds: 0, batchSize: 1, deleteSources: true, lancedbRoot: "/tmp/lancedb" },
      );
      expect(failSweep.failed).toBe(1);
    } finally {
      await sql`reset role`;
    }
    const [r27AfterFail] = await sql<{ attempts: number; future: boolean }[]>`
      select attempts, (not_before > now() + interval '30 minutes') as future
      from storage_cleanup_queue
      where target = 'o27_del|p27_del|d27_del|artifact-watch'
    `;
    expect(r27AfterFail).toEqual({ attempts: 1, future: true });
    // Sweep 2: storage succeeds -> deletes S3 & reschedules +1d cleanly with attempts = 0!
    await sql`update storage_cleanup_queue set not_before = now() where target = 'o27_del|p27_del|d27_del|artifact-watch'`;
    const r27DelOrgLive = new Set(["u27_del/r27_del/summary-tree/d27_del/tree.json"]);
    const r27DelOrgS3: string[] = [];
    await sql`set role docslurp_worker`;
    try {
      const okSweep = await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async ({ prefix }) => ({ keys: [...r27DelOrgLive].filter((k) => k.startsWith(prefix)) }),
          deleteKeys: async (keys) => {
            for (const key of keys) {
              r27DelOrgLive.delete(key);
              r27DelOrgS3.push(key);
            }
          },
        },
        { graceSeconds: 0, batchSize: 1, deleteSources: true, lancedbRoot: "/tmp/lancedb" },
      );
      expect(okSweep).toMatchObject({ purged: 1, failed: 0 });
    } finally {
      await sql`reset role`;
    }
    expect(r27DelOrgS3).toEqual(["u27_del/r27_del/summary-tree/d27_del/tree.json"]);
    const [r27AfterOk] = await sql<{ attempts: number; future: boolean }[]>`
      select attempts, (not_before > now() + interval '12 hours') as future
      from storage_cleanup_queue
      where target = 'o27_del|p27_del|d27_del|artifact-watch'
    `;
    expect(r27AfterOk).toEqual({ attempts: 0, future: true });
    await sql`delete from storage_cleanup_queue where target = 'o27_del|p27_del|d27_del|artifact-watch'`;
    await sql`delete from "user" where id = 'u27_del'`;

    //     - Security R26 B1, R27 B1/B2 & Adversarial R26-B3:
    //       * Foreign AND unresolved rows tested independently on all 3 paths (doppler_folder, summary_tree_document, artifactWatch)
    //         using valid hyphenated SAFE_DOCUMENT_IDs, verifying 0 listKeys & 0 deleteKeys calls and exact per-row last_error.
    //       * Live document with a separately derived unresolved root (outside durably-authorized payload) fails closed with 0 S3 callbacks.
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values
        ('doppler_folder', 'o1', 'o2/r27-gone/doppler/d27-gone/', '{"documentId":"d27-gone"}'::jsonb, 'doppler_superseded', now()),
        ('doppler_folder', 'o1', 'mystery-root/r27-gone/doppler/d27-unres/', '{"documentId":"d27-unres"}'::jsonb, 'doppler_superseded', now()),
        ('summary_tree_document', 'o1', 'o1|p1|d27-gone-st-f', '{"projectId":"p1","documentId":"d27-gone-st-f","artifactRoots":["o2/r27-gone/summary-tree/d27-gone-st-f"]}'::jsonb, 'document_gone', now()),
        ('summary_tree_document', 'o1', 'o1|p1|d27-gone-st-u', '{"projectId":"p1","documentId":"d27-gone-st-u","artifactRoots":["mystery-root/r27-gone/summary-tree/d27-gone-st-u"]}'::jsonb, 'document_gone', now()),
        ('summary_tree_document', 'o1', 'o1|p1|d27-gone-w-f|artifact-watch', '{"projectId":"p1","documentId":"d27-gone-w-f","artifactWatch":true,"artifactRoots":["o2/r27-gone/summary-tree/d27-gone-w-f"]}'::jsonb, 'summary_tree_artifact_watch', now()),
        ('summary_tree_document', 'o1', 'o1|p1|d27-gone-w-u|artifact-watch', '{"projectId":"p1","documentId":"d27-gone-w-u","artifactWatch":true,"artifactRoots":["mystery-root/r27-gone/summary-tree/d27-gone-w-u"]}'::jsonb, 'summary_tree_artifact_watch', now())
    `;
    let r27ListCalls = 0;
    let r27DeleteCalls = 0;
    await sql`set role docslurp_worker`;
    try {
      const unverRes = await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async ({ prefix }) => {
            r27ListCalls += 1;
            return { keys: [`${prefix}secret.bin`] };
          },
          deleteKeys: async () => {
            r27DeleteCalls += 1;
          },
        },
        { graceSeconds: 0, batchSize: 10, deleteSources: true, lancedbRoot: "/tmp/lancedb" },
      );
      expect(unverRes.failed).toBe(6);
      expect(unverRes.purged).toBe(0);
    } finally {
      await sql`reset role`;
    }
    expect(r27ListCalls).toBe(0);
    expect(r27DeleteCalls).toBe(0);
    const r27ErrRows = await sql<{ target: string; last_error: string | null }[]>`
      select target, last_error from storage_cleanup_queue
      where target in (
        'o2/r27-gone/doppler/d27-gone/',
        'mystery-root/r27-gone/doppler/d27-unres/',
        'o1|p1|d27-gone-st-f',
        'o1|p1|d27-gone-st-u',
        'o1|p1|d27-gone-w-f|artifact-watch',
        'o1|p1|d27-gone-w-u|artifact-watch'
      )
      order by target asc
    `;
    const r27ErrByTarget = new Map(r27ErrRows.map((r) => [r.target, r.last_error ?? ""]));
    expect(r27ErrByTarget.get("o2/r27-gone/doppler/d27-gone/")).toBe("Refusing cross-organization figure folder: o2/r27-gone/doppler/d27-gone/");
    expect(r27ErrByTarget.get("mystery-root/r27-gone/doppler/d27-unres/")).toBe("Refusing unverified figure folder: mystery-root/r27-gone/doppler/d27-unres/");
    expect(r27ErrByTarget.get("o1|p1|d27-gone-st-f")).toBe("Refusing cross-organization summary tree artifact folder: o1|p1|d27-gone-st-f");
    expect(r27ErrByTarget.get("o1|p1|d27-gone-st-u")).toBe("Refusing unverified summary tree artifact folder: o1|p1|d27-gone-st-u");
    expect(r27ErrByTarget.get("o1|p1|d27-gone-w-f|artifact-watch")).toBe("Refusing cross-organization summary tree artifact watch roots");
    expect(r27ErrByTarget.get("o1|p1|d27-gone-w-u|artifact-watch")).toBe("Refusing unverified summary tree artifact watch roots");
    await sql`
      delete from storage_cleanup_queue
      where target in (
        'o2/r27-gone/doppler/d27-gone/',
        'mystery-root/r27-gone/doppler/d27-unres/',
        'o1|p1|d27-gone-st-f',
        'o1|p1|d27-gone-st-u',
        'o1|p1|d27-gone-w-f|artifact-watch',
        'o1|p1|d27-gone-w-u|artifact-watch'
      )
    `;

    //     - Security R27 B1: live document with durably-authorized empty payload whose derived root is unresolved -> 0 S3 callbacks.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, extract_id, storage_prefix, monthly_reservation_cents)
      values ('r28-der', 'o1', 'u1', 'p1', 'ingest', 'completed', 'completed', 'ext_0123456789abcdef0123456789abcdef', 'extracts/o1/ext_0123456789abcdef0123456789abcdef', 100)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d28-live-der', 'o1', 'u1', 'p1', 'r28-der', 'der.pdf', 'application/pdf', 'extracts/o1/ext_0123456789abcdef0123456789abcdef/raw/der.pdf', 'completed', 1)
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values ('summary_tree_document', 'o1', 'o1|p1|d28-live-der', '{"projectId":"p1","documentId":"d28-live-der","artifactRoots":[]}'::jsonb, 'pii_withheld', now())
    `;
    let r28DerListCalls = 0;
    let r28DerDeleteCalls = 0;
    await sql`set role docslurp_worker`;
    try {
      const derRes = await drainStorageCleanupQueue(
        sql as never,
        {
          bucket: "b",
          listKeys: async ({ prefix }) => {
            r28DerListCalls += 1;
            return { keys: [`${prefix}tree.json`] };
          },
          deleteKeys: async () => {
            r28DerDeleteCalls += 1;
          },
        },
        { graceSeconds: 0, batchSize: 1, deleteSources: true, lancedbRoot: "/tmp/lancedb" },
      );
      expect(derRes).toMatchObject({ failed: 1, purged: 0 });
    } finally {
      await sql`reset role`;
    }
    expect(r28DerListCalls).toBe(0);
    expect(r28DerDeleteCalls).toBe(0);
    const [r28DerRow] = await sql<{ prefix_authorized: boolean; last_error: string | null }[]>`
      select prefix_authorized, last_error from storage_cleanup_queue where target = 'o1|p1|d28-live-der'
    `;
    expect(r28DerRow?.prefix_authorized).toBe(true);
    expect(r28DerRow?.last_error).toBe("Refusing unverified summary tree artifact folder: o1|p1|d28-live-der");
    await sql`delete from storage_cleanup_queue where target = 'o1|p1|d28-live-der'`;
    await sql`delete from documents where id = 'd28-live-der'`;
    await sql`delete from document_cleanup_queue where document_id = 'd28-live-der'`;
    await sql`delete from project_runs where id = 'r28-der'`;
    await sql`delete from storage_cleanup_queue where target = 'extracts/o1/ext_0123456789abcdef0123456789abcdef/'`;

    //     - Security R27 stale-lease rejection on previously committed terminal run & UPDATE into pii-detect processing with policy disabled:
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, lease_expires_at, monthly_reservation_cents)
      values ('r28-stale-term', 'o1', 'u1', 'p1', 'ingest', 'completed', 'completed', now() + interval '5 minutes', 100)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d28-stale-term', 'o1', 'u1', 'p1', 'r28-stale-term', 'stale.pdf', 'application/pdf', 'u1/r28-stale-term/raw/stale.pdf', 'processing', 1)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts)
      values ('r_done', 'd_done', 'pii-detect', 'pending', 0)
      on conflict (run_id, document_id, stage_name) do update set status = 'pending', attempts = 0
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Previously committed terminal run with stale non-null lease: worker cannot complete doc even
      // after two-statement xmin refresh + lease restore (Adversarial R28 BLOCKER 1).
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'completed' where id = 'd28-stale-term'`),
      ).rejects.toMatchObject({ code: "55000" });
      await tx`update project_runs set stage = stage where id = 'r28-stale-term'`;
      await tx`update project_runs set lease_expires_at = now() + interval '5 minutes' where id = 'r28-stale-term'`;
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'completed' where id = 'd28-stale-term'`),
      ).rejects.toMatchObject({ code: "55000" });
      // UPDATE into pii-detect processing on a piiPolicy-disabled run is refused:
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states
          set status = 'processing', attempts = 1
          where run_id = 'r_done' and document_id = 'd_done' and stage_name = 'pii-detect'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    const [r28StaleLease] = await sql<{ lease_expires_at: string | null }[]>`
      select lease_expires_at from project_runs where id = 'r28-stale-term'
    `;
    expect(r28StaleLease?.lease_expires_at).toBeNull();
    await sql`delete from document_run_stage_states where run_id = 'r_done' and document_id = 'd_done' and stage_name = 'pii-detect'`;
    await sql`delete from documents where id = 'd28-stale-term'`;
    await sql`delete from document_cleanup_queue where document_id = 'd28-stale-term'`;
    await sql`delete from project_runs where id = 'r28-stale-term'`;
    await sql`delete from storage_cleanup_queue where target = 'u1/r28-stale-term/'`;

    //     - Adversarial R26-B1 & R26-B2 + Architect R27 HIGH 1/2 + Perf R27 EXCEPT removal guard:
    //       * Worker cannot bounce completed -> pii_blocked on run without piiPolicy.enabled,
    //       * Worker CAN reopen completed pii-detect for fenced changed-Markdown rescan on active processing doc,
    //         while completed / pii_blocked docs and obsolete reopenTokens remain refused,
    //       * Legacy 0169 generation-less summary_tree_document row succeeds under real withdrawSummaryTreeForPii
    //         and stays generation-less (unconditional erasure preserved); shrinking artifactRoots/spaces throws 55000.
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, lease_expires_at, pipeline, monthly_reservation_cents)
      values
        ('r27_pii_act', 'o2', 'u2', 'p2', 'ingest', 'processing', 'pii-detect', 'gen-27-pii', now() + interval '5 minutes', '{"piiPolicy":{"enabled":true}}'::jsonb, 100),
        ('r32_nopii_act', 'o1', 'u1', 'p1', 'ingest', 'processing', 'parse', 'gen-32-nopii', now() + interval '5 minutes', '{}'::jsonb, 100),
        ('r32_pii_done', 'o2', 'u2', 'p2', 'ingest', 'completed', 'completed', 'gen-32-pii-done', null, '{"piiPolicy":{"enabled":true}}'::jsonb, 100)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
      values
        ('d27_pii_blk', 'o2', 'u2', 'p2', 'r27_pii_act', 'blk.pdf', 'application/pdf', 'u2/r27_pii_act/raw/blk.pdf', 'pii_blocked', 1, '{"pii":{"blocked":true}}'::jsonb),
        ('d27_pii_proc', 'o2', 'u2', 'p2', 'r27_pii_act', 'proc.pdf', 'application/pdf', 'u2/r27_pii_act/raw/proc.pdf', 'processing', 1, '{}'::jsonb),
        ('d28-rescan', 'o2', 'u2', 'p2', 'r27_pii_act', 'rescan.pdf', 'application/pdf', 'u2/r27_pii_act/raw/rescan.pdf', 'processing', 1, '{"pii":{"redacted":true}}'::jsonb),
        ('d29-fp-comp', 'o2', 'u2', 'p2', 'r27_pii_act', 'fp.pdf', 'application/pdf', 'u2/r27_pii_act/raw/fp.pdf', 'completed', 1, '{}'::jsonb),
        ('d29-ord-comp', 'o2', 'u2', 'p2', 'r27_pii_act', 'ord.pdf', 'application/pdf', 'u2/r27_pii_act/raw/ord.pdf', 'completed', 1, '{}'::jsonb),
        ('d28-0169', 'o2', 'u2', 'p2', 'r27_pii_act', 'legacy0169.pdf', 'application/pdf', 'u2/r27_pii_act/raw/legacy0169.pdf', 'completed', 1, '{}'::jsonb),
        ('d32-nopii-proc', 'o1', 'u1', 'p1', 'r32_nopii_act', 'np.pdf', 'application/pdf', 'u1/r32_nopii_act/raw/np.pdf', 'processing', 1, '{}'::jsonb),
        ('d32-nopii-preseed', 'o1', 'u1', 'p1', 'r32_nopii_act', 'np2.pdf', 'application/pdf', 'u1/r32_nopii_act/raw/np2.pdf', 'processing', 1, '{"pii":{"redacted":true}}'::jsonb),
        ('d32-pii-red-full', 'o2', 'u2', 'p2', 'r32_pii_done', 'redf.pdf', 'application/pdf', 'u2/r32_pii_done/raw/redf.pdf', 'completed', 1, '{"pii":{"redacted":true,"withheldArtifactUris":["u2/r32_pii_done/pages/1.png"]}}'::jsonb),
        ('d32-pii-act-strip', 'o2', 'u2', 'p2', 'r27_pii_act', 'strip.pdf', 'application/pdf', 'u2/r27_pii_act/raw/strip.pdf', 'completed', 1, '{"pii":{"redacted":true}}'::jsonb),
        ('d33-postscan-pii', 'o2', 'u2', 'p2', 'r27_pii_act', 'postscan.pdf', 'application/pdf', 'u2/r27_pii_act/raw/postscan.pdf', 'processing', 1, '{"pii":{"redacted":true}}'::jsonb)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, indexing_mode, page_count, metadata)
      values
        ('d29-vis-blk', 'o2', 'u2', 'p2', 'r27_pii_act', 'visblk.pdf', 'application/pdf', 'u2/r27_pii_act/raw/visblk.pdf', 'pii_blocked', 'visual', 1, '{}'::jsonb),
        ('d32-pii-red-map', 'o2', 'u2', 'p2', 'r32_pii_done', 'redm.pdf', 'application/pdf', 'u2/r32_pii_done/raw/redm.pdf', 'completed', 'visual', 1, '{"pii":{"redacted":true,"scope":"pages","withheldPages":[1]}}'::jsonb)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token, stats)
      values
        ('r27_pii_act', 'd27_pii_blk', 'pii-detect', 'completed', 1, 'tok-blk-1', '{}'::jsonb),
        ('r27_pii_act', 'd27_pii_proc', 'pii-detect', 'processing', 1, 'tok-proc-1', '{}'::jsonb),
        ('r27_pii_act', 'd28-rescan', 'pii-detect', 'completed', 1, 'tok-rescan-1', '{}'::jsonb),
        ('r27_pii_act', 'd29-fp-comp', 'pii-detect', 'completed', 1, 'tok-fp-1', '{"firstPass":{"markdown":"v1","markdownSha256":"abc"}}'::jsonb),
        ('r27_pii_act', 'd29-fp-comp', 'index', 'completed', 1, 'tok-fp-idx', '{"firstPass":{"markdown":"v1","markdownSha256":"abc"}}'::jsonb),
        ('r27_pii_act', 'd29-ord-comp', 'pii-detect', 'completed', 1, 'tok-ord-1', '{}'::jsonb),
        ('r27_pii_act', 'd29-ord-comp', 'extract-markdown', 'processing', 1, 'tok-ext-1', '{}'::jsonb),
        ('r27_pii_act', 'd28-0169', 'pii-detect', 'processing', 1, 'tok-0169-1', '{}'::jsonb),
        ('r27_pii_act', 'd32-pii-act-strip', 'pii-detect', 'processing', 1, 'tok-strip-1', '{"firstPass":{"markdown":"v1","markdownSha256":"abc"}}'::jsonb),
        ('r27_pii_act', 'd33-postscan-pii', 'pii-detect', 'completed', 1, 'tok-postscan-1', '{}'::jsonb)
    `;
    await sql`
      insert into summary_tree_jobs (id, org_id, project_id, user_id, status, max_cost_cents)
      values ('stj32-o2', 'o2', 'p2', 'u2', 'queued', 500)
    `;
    await sql`
      insert into document_summary_trees (document_id, org_id, project_id, run_id, status, build_generation)
      values
        ('d_done', 'o1', 'p1', 'r_done', 'ready', 2),
        ('d28-0169', 'o2', 'p2', 'r27_pii_act', 'ready', 1),
        ('d29-ord-comp', 'o2', 'p2', 'r27_pii_act', 'ready', 2)
      on conflict (document_id) do update set status = 'ready', build_generation = excluded.build_generation
    `;
    await sql`
      insert into document_summary_tree_nodes (id, document_id, org_id, project_id, run_id, node_hash, level, parent_id, ordinal, status, chunk_start, chunk_end, page_start, page_end)
      values ('n31-done', 'd_done', 'o1', 'p1', 'r_done', 'h31', 1, null, 0, 'ready', 0, 1, 1, 1)
      on conflict (id) do nothing
    `;
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values
        (
          'summary_tree_document', 'o1', 'o1|p1|d_done',
          '{"projectId":"p1","documentId":"d_done","generation":1,"spaces":[{"embeddingModel":"m1","dimension":4}],"artifactRoots":["u1/r_done/summary-tree/d_done"]}'::jsonb,
          'document_corrected', now() + interval '1 hour'
        ),
        (
          'summary_tree_document', 'o2', 'o2|p2|d27_nogen',
          '{"projectId":"p2","documentId":"d27_nogen","artifactRoots":["u2/r_done/summary-tree/d27_nogen"]}'::jsonb,
          'pii_withheld', now() + interval '1 hour'
        ),
        (
          'summary_tree_document', 'o2', 'o2|p2|d28-0169',
          '{"projectId":"p2","documentId":"d28-0169"}'::jsonb,
          'legacy_0169', now() + interval '1 hour'
        )
    `;
    // Architect R27 HIGH 1: Real Store.startDocumentStage(..., "pii-detect", { reopenCompleted: true }) under docslurp_worker
    // succeeds on active processing document (changed-Markdown rescan), while obsolete token throws StaleExecutionError.
    await sql`set role docslurp_worker`;
    try {
      const rescanState = await loadRunState(ledger27, "r27_pii_act");
      expect(rescanState).not.toBeNull();
      rescanState!.executionGeneration = "gen-27-pii";
      // Obsolete reopenToken cannot reopen a completed pii-detect checkpoint:
      rescanState!.setStageAttemptToken("d28-rescan", "pii-detect", "tok-obsolete");
      await expect(
        ledger27.startDocumentStage(rescanState!, "d28-rescan", "pii-detect", { reopenCompleted: true }),
      ).rejects.toBeInstanceOf(StaleExecutionError);
      // Matching observed checkpoint token reopens cleanly under docslurp_worker (both in-flight processing
      // document AND first-pass provisional completed document stamped with stats.firstPass — Architect R28 HIGH 1):
      rescanState!.setStageAttemptToken("d28-rescan", "pii-detect", "tok-rescan-1");
      await ledger27.startDocumentStage(rescanState!, "d28-rescan", "pii-detect", { reopenCompleted: true });
      rescanState!.setStageAttemptToken("d29-fp-comp", "pii-detect", "tok-fp-1");
      await ledger27.startDocumentStage(rescanState!, "d29-fp-comp", "pii-detect", { reopenCompleted: true });
      // Architect R29 HIGH 1: Interrupted first-pass rescan (status='processing', attempts=2, stats.firstPass still set)
      // can be retried cleanly by a subsequent activity under docslurp_worker, and once completed (clearing firstPass)
      // cannot be reopened again!
      const retryState = await loadRunState(ledger27, "r27_pii_act");
      expect(retryState).not.toBeNull();
      retryState!.executionGeneration = "gen-27-pii";
      await ledger27.startDocumentStage(retryState!, "d29-fp-comp", "pii-detect");
      await ledger27.completeDocumentStage(retryState!, "d29-fp-comp", "pii-detect", "s3://b/u2/r27_pii_act/pii/d29-fp-comp/detections.json", {});
      await expect(
        ledger27.startDocumentStage(retryState!, "d29-fp-comp", "pii-detect", { reopenCompleted: true }),
      ).rejects.toMatchObject({ code: "55000" });
      // Ordinary completed document (without stats.firstPass) on the SAME active run remains refused (55000):
      rescanState!.setStageAttemptToken("d29-ord-comp", "pii-detect", "tok-ord-1");
      await expect(
        ledger27.startDocumentStage(rescanState!, "d29-ord-comp", "pii-detect", { reopenCompleted: true }),
      ).rejects.toMatchObject({ code: "55000" });
      // Architect R27 HIGH 2: Real withdrawSummaryTreeForPii on legacy 0169 generation-less row succeeds and stays unconditional!
      const withdrew0169 = await withdrawSummaryTreeForPii(sql as never, "d28-0169");
      expect(withdrew0169).toBe(true);
    } finally {
      await sql`reset role`;
    }
    const [r28RescanStage] = await sql<{ status: string; attempts: number; token_changed: boolean }[]>`
      select status, attempts, (attempt_token is not null and attempt_token <> 'tok-rescan-1') as token_changed
      from document_run_stage_states
      where run_id = 'r27_pii_act' and document_id = 'd28-rescan' and stage_name = 'pii-detect'
    `;
    expect(r28RescanStage).toEqual({ status: "processing", attempts: 2, token_changed: true });
    const [r28Legacy0169Row] = await sql<{ reason: string; has_gen: boolean }[]>`
      select reason, (payload ? 'generation') as has_gen
      from storage_cleanup_queue
      where kind = 'summary_tree_document' and target = 'o2|p2|d28-0169'
    `;
    expect(r28Legacy0169Row).toEqual({ reason: "pii_withheld", has_gen: false });
    const [r28Legacy0169Tree] = await sql<{ status: string; error: string | null }[]>`
      select status, error from document_summary_trees where document_id = 'd28-0169'
    `;
    expect(r28Legacy0169Tree).toEqual({ status: "partial", error: "pii-withheld" });

    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // R26-B1: Cannot withdraw live completed doc when piiPolicy is disabled:
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'pii_blocked', metadata = '{"pii":{"blocked":true}}'::jsonb where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R26-B1 / R27 HIGH 1: Still cannot reopen completed pii-detect stage on pii_blocked document:
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states
          set status = 'processing', attempts = 2, attempt_token = 'tok-blk-2'
          where run_id = 'r27_pii_act' and document_id = 'd27_pii_blk' and stage_name = 'pii-detect'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R26-B1: Cannot complete doc while pii-detect stage is still processing:
      await expect(
        tx.savepoint((sp) => sp`update documents set status = 'completed' where id = 'd27_pii_proc'`),
      ).rejects.toMatchObject({ code: "55000" });
      // R26-B2: Cannot raise generation against live ready summary tree:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{generation}', '999999'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R26-B2 / R27 HIGH 2: Worker attempt to inject generation: 0 onto unconditional row is stripped (stays unconditional):
      await tx`
        update storage_cleanup_queue
        set payload = payload || '{"generation":0}'::jsonb
        where kind = 'summary_tree_document' and target = 'o2|p2|d27_nogen'
      `;
      const [nogenAfter] = await tx<{ has_gen: boolean }[]>`
        select (payload ? 'generation') as has_gen
        from storage_cleanup_queue
        where kind = 'summary_tree_document' and target = 'o2|p2|d27_nogen'
      `;
      expect(nogenAfter?.has_gen).toBe(false);
      // Perf R27 EXCEPT guard: Cannot remove an existing root or space from summary_tree_document payload:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{artifactRoots}', '[]'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{spaces}', '[]'::jsonb)
          where kind = 'summary_tree_document' and target = 'o1|p1|d_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // R26-B2: Cannot append malformed-format org-owned string to artifactRoots:
      await expect(
        tx.savepoint((sp) => sp`
          update storage_cleanup_queue
          set payload = jsonb_set(payload, '{artifactRoots}', (payload->'artifactRoots') || '["u2/r_done/poison"]'::jsonb)
          where kind = 'summary_tree_document' and target = 'o2|p2|d27_nogen'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R28 BLOCKER 2:
      // * Worker cannot delete pii-detect stage rows, rename stage_name, forge stats.firstPass in place,
      //   insert processing pii-detect on pii_blocked/completed doc, directly insert completed/pii_blocked doc,
      //   or upgrade indexing_mode on a pii_blocked deferred document (while deleting extract-markdown still works).
      await expect(
        tx.savepoint((sp) => sp`
          delete from document_run_stage_states
          where run_id = 'r27_pii_act' and document_id = 'd27_pii_blk' and stage_name = 'pii-detect'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states
          set stage_name = 'renamed-pii'
          where run_id = 'r27_pii_act' and document_id = 'd27_pii_blk' and stage_name = 'pii-detect'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_run_stage_states
          set stats = '{"firstPass":{"markdown":"forged"}}'::jsonb
          where run_id = 'r27_pii_act' and document_id = 'd29-ord-comp' and stage_name = 'pii-detect'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts)
          values ('r27_pii_act', 'd29-vis-blk', 'pii-detect', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d29-forged-done', 'o2', 'u2', 'p2', 'r_done', 'forged.pdf', 'application/pdf', 'u2/r_done/raw/forged.pdf', 'completed', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set indexing_mode = 'full' where id = 'd29-vis-blk'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Legitimate worker delete of extract-markdown stage row remains permitted:
      await tx`
        delete from document_run_stage_states
        where run_id = 'r27_pii_act' and document_id = 'd29-ord-comp' and stage_name = 'extract-markdown'
      `;
      // Adversarial R28 BLOCKER 3:
      // * Worker INSERT of summary_tree_document must match target/artifactWatch parity, carry valid integer
      //   generation <= build_generation, and cannot target a live non-withdrawn ready summary tree.
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('summary_tree_document', 'o1', 'o1|p1|d_done', '{"projectId":"p1","documentId":"d_done"}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('summary_tree_document', 'o1', 'o1|p1|d_done', '{"projectId":"p1","documentId":"d_done","generation":999999}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('summary_tree_document', 'o1', 'o1|p1|d_done', '{"projectId":"p1","documentId":"d_done","generation":2}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values ('summary_tree_document', 'o2', 'o2|p2|d29-poison', '{"projectId":"p2","documentId":"d29-poison","artifactWatch":true,"artifactRoots":["u2/r_done/summary-tree/d29-poison"]}'::jsonb, 'summary_tree_artifact_watch', now() + interval '1 day')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R29 BLOCKER 1: Worker cannot bounce terminal project_runs.status to cancelled/arbitrary string:
      await expect(
        tx.savepoint((sp) => sp`update project_runs set status = 'cancelled' where id = 'r_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update project_runs set status = 'bogus' where id = 'r_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R29 BLOCKER 2: Worker cannot insert completed pii-detect, insert docs onto terminal run,
      // stamp stats.firstPass on non-full/completed doc, or poison metadata.pii on completed non-PII doc:
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats)
          values ('r27_pii_act', 'd29-vis-blk', 'pii-detect', 'completed', 1, '{"firstPass":{}}'::jsonb)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
          values ('d30-term-ins', 'o2', 'u2', 'p2', 'r_done', 'term.pdf', 'application/pdf', 'u2/r_done/raw/term.pdf', 'processing', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"blocked":true,"redacted":true}}'::jsonb where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R29 BLOCKER 3 + 3F-4 + 3F-3:
      // * Worker cannot toggle archived_at on non-superseded doc, tamper with live ready document_summary_trees,
      //   delete live non-expired document_summary_trees, or insert mismatched projectId on summary_tree_document;
      // * Explicit stale generation (1 < build_generation 2) on conflict merge still passes (3F-3).
      await expect(
        tx.savepoint((sp) => sp`update documents set archived_at = now() where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update document_summary_trees set status = 'partial' where document_id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update document_summary_trees set build_generation = 999999 where document_id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update document_summary_trees set error = 'pii-withheld', status = 'partial' where document_id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`delete from document_summary_trees where document_id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
          values ('summary_tree_document', 'o1', 'o1|p_fake|d_done', '{"projectId":"p_fake","documentId":"d_done","generation":0}'::jsonb, 'forged')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await tx.savepoint((sp) => sp`
        insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
        values ('summary_tree_document', 'o1', 'o1|p1|d_done', '{"projectId":"p1","documentId":"d_done","generation":1,"artifactRoots":["u1/r_done/summary-tree/d_done"]}'::jsonb, 'stale_retry')
        on conflict (kind, target) do update set reason = excluded.reason
      `);
      // Adversarial R30 BLOCKER 1/2/3 + 3E-1b + Architect R30 HIGH 1:
      // * 3G-1: ready -> building on terminal r_done without active run or summary_tree_jobs is refused (55000).
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees
          set status = 'building', build_owner = 'evil', build_generation = 3
          where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * 3G-4: Cross-org/project INSERT into document_summary_trees is refused (55000).
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_summary_trees (document_id, org_id, project_id, run_id, status, build_generation)
          values ('d27_comp', 'o2', 'p2', 'r_done', 'ready', 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * 3G-5: Direct worker DELETE on document_summary_tree_nodes of live ready tree is refused (55000).
      await expect(
        tx.savepoint((sp) => sp`delete from document_summary_tree_nodes where document_id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      // * Direct worker INSERT into summary_tree_jobs is refused (55000).
      await expect(
        tx.savepoint((sp) => sp`
          insert into summary_tree_jobs (id, org_id, project_id, status)
          values ('stj31-forged', 'o1', 'p1', 'running')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * 3G-2 / 3G-2b: Forged worker INSERT into pii_detections on committed non-PII run is refused (55000).
      await expect(
        tx.savepoint((sp) => sp`
          insert into pii_detections (id, document_id, run_id, pattern_type, matched_prefix, redacted)
          values ('pd31-forged', 'd_done', 'r_done', 'ssn', '123-45', true)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * 3G-3: Clean completed doc on PII-enabled run without active scan or PII metadata cannot be flipped to pii-withheld.
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees set status = 'partial', error = 'pii-withheld'
          where document_id = 'd29-ord-comp'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * 2M-2: Completed full-mode doc on active PII run without active pii-detect stage cannot mutate metadata.pii.
      await expect(
        tx.savepoint((sp) => sp`
          update documents set metadata = '{"pii":{"redacted":true}}'::jsonb where id = 'd29-ord-comp'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * 3E-1b: Worker cannot insert pre-archived document.
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, archived_at, page_count)
          values ('d31-arch', 'o2', 'u2', 'p2', 'r27_pii_act', 'a.pdf', 'application/pdf', 'u2/r27_pii_act/raw/a.pdf', 'processing', now(), 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * Adversarial R31 BLOCKER 1 (3H-1a/3H-1b/3H-2/3H-2b/3H-5):
      //   - Pre-build ready -> partial on idle terminal run (no active run, no active summary_tree_jobs) is refused (55000).
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees
          set status = 'partial', error = 'node-cap', build_owner = null, built_at = null, root_node_id = null
          where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      //   - Pre-build ready -> partial (all 3 reasons) SUCCEEDS under an active owning run (d29-ord-comp on r27_pii_act),
      //     AND storage_cleanup_queue still refuses cleanup on the partial tree, AND node DELETE still refuses (3H-1a)!
      for (const preBuildReason of ["leaf-vectors-unusable", "embedding-space-mismatch", "node-cap"]) {
        await tx.savepoint(async (sp) => {
          await sp`
            update document_summary_trees
            set status = 'partial', error = ${preBuildReason}, build_owner = null, built_at = null, root_node_id = null
            where document_id = 'd29-ord-comp'
          `;
          await expect(
            sp.savepoint((sp2) => sp2`
              insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
              values ('summary_tree_document', 'o2', 'o2|p2|d29-ord-comp', '{"projectId":"p2","documentId":"d29-ord-comp","generation":1,"artifactRoots":["u2/r27_pii_act/summary-tree/d29-ord-comp"]}'::jsonb, 'forged_stale')
            `),
          ).rejects.toMatchObject({ code: "55000" });
          // Direct partial -> ready without going through building is also refused:
          await expect(
            sp.savepoint((sp2) => sp2`update document_summary_trees set status = 'ready', error = null where document_id = 'd29-ord-comp'`),
          ).rejects.toMatchObject({ code: "55000" });
          // Rebuilding via building -> ready under active run succeeds:
          await sp`
            update document_summary_trees
            set status = 'building', build_owner = 'run:r27_pii_act', build_generation = build_generation + 1, error = null
            where document_id = 'd29-ord-comp'
          `;
          await sp`
            update document_summary_trees
            set status = 'ready', build_owner = null, built_at = now()
            where document_id = 'd29-ord-comp'
          `;
        });
      }
      //   - 3H-2 / 3H-2b / 3H-5: Worker cannot insert or update document_summary_trees.run_id to another run (same or foreign org):
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_summary_trees (document_id, org_id, project_id, run_id, status, build_generation)
          values ('d32-nopii-proc', 'o1', 'p1', 'r_done', 'pending', 0)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees set run_id = 'r27_pii_act' where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees
          set status = 'building', build_owner = 'evil', run_id = 'r32_nopii_act', build_generation = 3
          where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * Adversarial R31 BLOCKER 2 (3H-3 & 3H-4):
      //   - 3H-3: Worker cannot hijack summary_tree_jobs org/project/user/max_cost_cents or DELETE summary_tree_jobs:
      await expect(
        tx.savepoint((sp) => sp`
          update summary_tree_jobs set org_id = 'o1', project_id = 'p1', status = 'running' where id = 'stj32-o2'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update summary_tree_jobs set max_cost_cents = 999999 where id = 'stj32-o2'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`delete from summary_tree_jobs where id = 'stj32-o2'`),
      ).rejects.toMatchObject({ code: "55000" });
      //   - 3H-4: Worker cannot UPDATE or INSERT document_summary_tree_nodes on a live ready tree or cross-org:
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_tree_nodes set status = 'failed', org_id = 'o2', project_id = 'p2' where id = 'n31-done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_tree_nodes set status = 'failed' where id = 'n31-done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into document_summary_tree_nodes (id, document_id, org_id, project_id, run_id, node_hash, level, ordinal, status, chunk_start, chunk_end)
          values ('n32-evil', 'd_done', 'o2', 'p2', 'r27_pii_act', 'h', 1, 1, 'ready', 0, 1)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * Security R31 BLOCKER 1 & Adversarial R31 BLOCKER 3 (2N-1, 2N-2, 2N-2b):
      //   - 2N-1: Stripping metadata->'pii' on completed redacted docs (full & map, single-row & mixed multi-row) is refused:
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = metadata - 'pii' where id = 'd32-pii-red-full'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{}'::jsonb where id = 'd32-pii-red-map'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents
          set metadata = case when id = 'd32-pii-red-full' then metadata - 'pii' else metadata end
          where id in ('d_done', 'd32-pii-red-full')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      //   - Monotonic withheldArtifactUris append (`figure-resume-runner.ts` withholdUris) on already-redacted completed doc succeeds:
      await tx.savepoint(async (sp) => {
        await sp`
          update documents
          set metadata = jsonb_set(metadata, '{pii,withheldArtifactUris}', '["u2/r32_pii_done/pages/1.png","u2/r32_pii_done/pages/2.png"]'::jsonb, true)
          where id = 'd32-pii-red-full'
        `;
      });
      //   - Stripping metadata->'pii' DURING an active pii-detect stage on an active PII-enabled run succeeds:
      await tx.savepoint(async (sp) => {
        await sp`update documents set metadata = metadata - 'pii' where id = 'd32-pii-act-strip'`;
      });
      //   - Ordinary completion without metadata->'pii' on non-PII active run still succeeds:
      await tx.savepoint(async (sp) => {
        await sp`update documents set status = 'completed' where id = 'd32-nopii-proc'`;
      });
      //   - 2N-2 / 2N-2b: Worker cannot pre-seed metadata->'pii' on INSERT or processing UPDATE on non-PII run,
      //     nor complete a pre-seeded metadata->'pii' document on a non-PII run:
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
          values ('d32-ins-pii', 'o1', 'u1', 'p1', 'r32_nopii_act', 'p.pdf', 'application/pdf', 'u1/r32_nopii_act/raw/p.pdf', 'processing', 1, '{"pii":{"redacted":true}}'::jsonb)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set metadata = '{"pii":{"redacted":true}}'::jsonb where id = 'd32-nopii-proc'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set status = 'completed' where id = 'd32-nopii-preseed'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * Adversarial R32 BLOCKER 1 (R32-ADV-1: 3d-1/3d-2/3e-1/3e-2/3f):
      //   - Completed visual/map doc cannot weaken PII withholding via JSON replacement:
      await expect(
        tx.savepoint((sp) => sp`
          update documents
          set metadata = '{"pii":{"redacted":false,"blocked":false,"scope":"none","scanComplete":true,"withheldArtifactUris":[]}}'::jsonb
          where id = 'd32-pii-red-map'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      //   - Strictly monotonic withholding addition on completed visual doc still succeeds:
      await tx.savepoint(async (sp) => {
        await sp`
          update documents
          set metadata = '{"pii":{"redacted":true,"scope":"pages","withheldPages":[1,2],"withheldArtifactUris":["u2/r32_pii_done/pages/2.png"]}}'::jsonb
          where id = 'd32-pii-red-map'
        `;
      });
      //   - Completed pii-detect stage on active PII full-mode doc (d33-postscan-pii) cannot strip metadata.pii
      //     during processing -> processing (3e-2) or processing -> completed (3e-1):
      await expect(
        tx.savepoint((sp) => sp`
          update documents set metadata = metadata - 'pii' where id = 'd33-postscan-pii'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set status = 'completed', metadata = metadata - 'pii' where id = 'd33-postscan-pii'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      //   - pii_blocked doc (d27_pii_blk) cannot strip or rewrite metadata.pii outside active pii-detect stage (3f):
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = metadata - 'pii' where id = 'd27_pii_blk'`),
      ).rejects.toMatchObject({ code: "55000" });
      // * Adversarial R32 BLOCKER 2 (1h): Live ready -> ready in-place substantive corruption is refused:
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees
          set root_node_id = null, node_count = 0, error = 'corrupted', build_owner = 'evil'
          where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // * Adversarial R32 BLOCKER 3 (2b-1/2b-2): summary_tree_jobs cost_cents decrement & cancel_requested_at stamp refused:
      await tx.savepoint(async (sp) => {
        await sp`update summary_tree_jobs set cost_cents = 450 where id = 'stj32-o2'`;
        await expect(
          sp.savepoint((sp2) => sp2`update summary_tree_jobs set cost_cents = 0 where id = 'stj32-o2'`),
        ).rejects.toMatchObject({ code: "55000" });
        await expect(
          sp.savepoint((sp2) => sp2`update summary_tree_jobs set cancel_requested_at = now() where id = 'stj32-o2'`),
        ).rejects.toMatchObject({ code: "55000" });
      });
      // * Architect R32 #1: Real writeSummaryTreeState upsert (INSERT ... ON CONFLICT DO UPDATE) publishes
      //   ready -> partial -> building -> ready under docslurp_worker on an active run, while rejecting direct
      //   brand-new ready inserts and stale expectOwner:
      await tx.savepoint(async (sp) => {
        await writeSummaryTreeState(sp as unknown as postgres.Sql, {
          scope: { orgId: "o2", projectId: "p2" },
          documentId: "d29-ord-comp",
          runId: "r27_pii_act",
          status: "partial",
          error: "node-cap",
        });
        await writeSummaryTreeState(sp as unknown as postgres.Sql, {
          scope: { orgId: "o2", projectId: "p2" },
          documentId: "d29-ord-comp",
          runId: "r27_pii_act",
          status: "building",
          buildOwner: "run:r27_pii_act#r33",
        });
        await expect(
          sp.savepoint((sp2) =>
            writeSummaryTreeState(sp2 as unknown as postgres.Sql, {
              scope: { orgId: "o2", projectId: "p2" },
              documentId: "d29-ord-comp",
              runId: "r27_pii_act",
              status: "ready",
              expectOwner: "run:r27_pii_act#wrong",
            }),
          ),
        ).rejects.toThrow();
        await writeSummaryTreeState(sp as unknown as postgres.Sql, {
          scope: { orgId: "o2", projectId: "p2" },
          documentId: "d29-ord-comp",
          runId: "r27_pii_act",
          status: "ready",
          expectOwner: "run:r27_pii_act#r33",
        });
        // Brand-new direct ready INSERT on a document with no tree row is still refused (55000):
        await expect(
          sp.savepoint((sp2) => sp2`
            insert into document_summary_trees (document_id, org_id, project_id, run_id, status, build_generation)
            values ('d32-nopii-proc', 'o1', 'p1', 'r32_nopii_act', 'ready', 1)
          `),
        ).rejects.toMatchObject({ code: "55000" });
      });
    });
    // Also verify pre-build ready -> partial -> building -> ready via real writeSummaryTreeState under
    // docslurp_worker on a completed run WITH an active summary_tree_jobs row (backfill-job.ts),
    // verify node DELETE on a pre-build partial tree WITHOUT a queue row (d29-ord-comp) is blocked (3H-1a),
    // verify terminal job settlement freezes started_at/last_attempt_at/parked_since/park_count (Security R33 #1),
    // and once the job completes, partial -> building (3H-1b), partial(node-cap) -> rows-removed (1g-1/1g-2),
    // partial(node-cap) -> null, partial(node-cap) -> skipped (1g-3), and terminal tampering (2b-3) are all refused!
    await sql`
      insert into document_summary_tree_nodes (id, document_id, org_id, project_id, run_id, node_hash, level, parent_id, ordinal, status, chunk_start, chunk_end, page_start, page_end)
      values ('n34-ord', 'd29-ord-comp', 'o2', 'p2', 'r27_pii_act', 'h34', 1, null, 0, 'ready', 0, 1, 1, 1)
      on conflict (id) do nothing
    `;
    await sql`
      insert into summary_tree_jobs (id, org_id, project_id, user_id, status, max_cost_cents, outstanding_calls, started_at, last_attempt_at, parked_since, park_count)
      values ('stj32-o1', 'o1', 'p1', 'u1', 'running', 500, 1, now() - interval '5 minutes', now() - interval '1 minute', now() - interval '2 minutes', 2)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Without a storage_cleanup_queue row, pre-build ready -> partial keeps nodes protected from DELETE (3H-1a):
      await tx.savepoint(async (sp) => {
        await writeSummaryTreeState(sp as unknown as postgres.Sql, {
          scope: { orgId: "o2", projectId: "p2" },
          documentId: "d29-ord-comp",
          runId: "r27_pii_act",
          status: "partial",
          error: "node-cap",
        });
        await expect(
          sp.savepoint((sp2) => sp2`delete from document_summary_tree_nodes where document_id = 'd29-ord-comp'`),
        ).rejects.toMatchObject({ code: "55000" });
      });
      for (const preBuildReason of ["leaf-vectors-unusable", "embedding-space-mismatch", "node-cap"]) {
        await tx.savepoint(async (sp) => {
          await writeSummaryTreeState(sp as unknown as postgres.Sql, {
            scope: { orgId: "o1", projectId: "p1" },
            documentId: "d_done",
            runId: "r_done",
            status: "partial",
            error: preBuildReason,
          });
          await writeSummaryTreeState(sp as unknown as postgres.Sql, {
            scope: { orgId: "o1", projectId: "p1" },
            documentId: "d_done",
            runId: "r_done",
            status: "building",
            buildOwner: "job:stj32-o1#r33",
          });
          await writeSummaryTreeState(sp as unknown as postgres.Sql, {
            scope: { orgId: "o1", projectId: "p1" },
            documentId: "d_done",
            runId: "r_done",
            status: "ready",
            expectOwner: "job:stj32-o1#r33",
          });
        });
      }
      // Leave d_done partial(node-cap) and finish the job, then prove all 1g/2b-3/3H-1b/Security-R33 checks:
      await writeSummaryTreeState(tx as unknown as postgres.Sql, {
        scope: { orgId: "o1", projectId: "p1" },
        documentId: "d_done",
        runId: "r_done",
        status: "partial",
        error: "node-cap",
      });
      await tx`update summary_tree_jobs set status = 'completed', finished_at = now() where id = 'stj32-o1'`;
      const [beforeSettle] = await tx<Record<string, unknown>[]>`
        select id, org_id, project_id, user_id, max_cost_cents, documents_total, estimate,
          created_at, cancel_requested_at, status, error, documents_ready, documents_skipped,
          documents_partial, nodes_built, cursor, blocked_reason, resume_after, finished_at,
          started_at, last_attempt_at, parked_since, park_count, lease_owner, lease_expires_at
        from summary_tree_jobs where id = 'stj32-o1'
      `;
      // Security R33 #1: Mutating started_at/last_attempt_at/parked_since/park_count during terminal settlement is refused:
      await expect(
        tx.savepoint((sp) => sp`update summary_tree_jobs set outstanding_calls = 0, cost_cents = cost_cents + 5, started_at = now() where id = 'stj32-o1'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update summary_tree_jobs set outstanding_calls = 0, cost_cents = cost_cents + 5, last_attempt_at = now() where id = 'stj32-o1'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update summary_tree_jobs set outstanding_calls = 0, cost_cents = cost_cents + 5, parked_since = null where id = 'stj32-o1'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update summary_tree_jobs set outstanding_calls = 0, cost_cents = cost_cents + 5, park_count = 0 where id = 'stj32-o1'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Valid late outstanding-call settlement succeeds and leaves all 25 non-accounting fields identical:
      await tx`update summary_tree_jobs set outstanding_calls = 0, cost_cents = cost_cents + 5 where id = 'stj32-o1'`;
      const [afterSettle] = await tx<Record<string, unknown>[]>`
        select id, org_id, project_id, user_id, max_cost_cents, documents_total, estimate,
          created_at, cancel_requested_at, status, error, documents_ready, documents_skipped,
          documents_partial, nodes_built, cursor, blocked_reason, resume_after, finished_at,
          started_at, last_attempt_at, parked_since, park_count, lease_owner, lease_expires_at
        from summary_tree_jobs where id = 'stj32-o1'
      `;
      expect(afterSettle).toEqual(beforeSettle);
      await expect(
        tx.savepoint((sp) => sp`update summary_tree_jobs set documents_ready = 999, error = 'tampered' where id = 'stj32-o1'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees
          set status = 'building', build_owner = 'evil', build_generation = 3
          where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees set error = 'rows-removed' where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees set error = null where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update document_summary_trees set status = 'skipped', skip_reason = 'short' where document_id = 'd_done'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    // Round 34 regressions (Architect R33 #1/#2 + Adversarial R33-ADV-1 & R33-ADV-2):
    // 1. Real recordDeferredPiiMatch scan progress on completed deferred map doc (all 3 cases) passes under docslurp_worker.
    // 2. Real adoptBackfillDocuments map -> visual mode switch + carried scanComplete passes under docslurp_worker.
    // 3. Adversarial R33-ADV-1 (reused_from_document_id write, unmarked scanPending flip, active-run scanComplete)
    //    and R33-ADV-2 (P1, P2, P3a/b, P4, E2E-3) are all refused with 55000!
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, lease_expires_at, pipeline, monthly_reservation_cents)
      values
        ('r34_fi_bf', 'o2', 'u2', 'p2', 'full-index', 'processing', 'page-embed', 'gen-34-bf', now() + interval '5 minutes', '{"piiPolicy":{"enabled":true},"stageSubset":["page-embed"]}'::jsonb, 100)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, indexing_mode, page_count, canonical_id, reused_from_document_id, metadata)
      values
        ('d34-map-prog', 'o2', 'u2', 'p2', 'r32_pii_done', 'prog.pdf', 'application/pdf', 'u2/r32_pii_done/raw/prog.pdf', 'completed', 'map', 3, 'd34-map-prog', null, '{"pii":{"scope":"none","action":"block_indexing","pageCount":3,"scanPending":true,"scannedPages":[1],"withheldArtifactUris":[]}}'::jsonb),
        ('d34-map-bf-src', 'o2', 'u2', 'p2', 'r32_pii_done', 'bf.pdf', 'application/pdf', 'u2/r32_pii_done/raw/bf.pdf', 'completed', 'map', 2, 'd34-map-bf-src', null, '{"pii":{"scope":"none","action":"block_indexing","pageCount":2,"scanPending":true,"scannedPages":[1],"withheldArtifactUris":[]}}'::jsonb),
        ('d34-map-bf-tmp', 'o2', 'u2', 'p2', 'r34_fi_bf', 'bf.pdf', 'application/pdf', 'u2/r32_pii_done/raw/bf.pdf', 'processing', 'visual', 2, 'd34-map-bf-src', 'd34-map-bf-src', '{"pii":{"scope":"none","scanComplete":true}}'::jsonb),
        ('d34-map-act-pend', 'o2', 'u2', 'p2', 'r27_pii_act', 'actp.pdf', 'application/pdf', 'u2/r27_pii_act/raw/actp.pdf', 'completed', 'map', 2, 'd34-map-act-pend', null, '{"pii":{"scope":"none","scanPending":true,"scannedPages":[]}}'::jsonb),
        ('d34-p1-unmarked', 'o2', 'u2', 'p2', 'r32_pii_done', 'p1.pdf', 'application/pdf', 'u2/r32_pii_done/raw/p1.pdf', 'completed', 'visual', 2, 'd34-p1-unmarked', null, '{"pii":{"scope":"none","scannedPages":[1,2]}}'::jsonb),
        ('d34-p2-badtype', 'o2', 'u2', 'p2', 'r32_pii_done', 'p2.pdf', 'application/pdf', 'u2/r32_pii_done/raw/p2.pdf', 'completed', 'visual', 2, 'd34-p2-badtype', null, '{"pii":{"scope":"none","scanPending":true,"scannedPages":[1],"scanComplete":"bad"}}'::jsonb),
        ('d34-p3-empty', 'o2', 'u2', 'p2', 'r32_pii_done', 'p3.pdf', 'application/pdf', 'u2/r32_pii_done/raw/p3.pdf', 'completed', 'visual', 2, 'd34-p3-empty', null, '{"pii":{"scope":"pages","withheldPages":[],"scanComplete":true}}'::jsonb),
        ('d34-p4-nonewp', 'o2', 'u2', 'p2', 'r32_pii_done', 'p4.pdf', 'application/pdf', 'u2/r32_pii_done/raw/p4.pdf', 'completed', 'visual', 2, 'd34-p4-nonewp', null, '{"pii":{"scope":"none","withheldPages":[1],"scanComplete":true}}'::jsonb),
        ('d34-e2e3-redp', 'o2', 'u2', 'p2', 'r32_pii_done', 'e3.pdf', 'application/pdf', 'u2/r32_pii_done/raw/e3.pdf', 'completed', 'visual', 2, 'd34-e2e3-redp', null, '{"pii":{"redacted":true,"redactedPages":[1,2],"scanComplete":true}}'::jsonb)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Architect R33 #1: all 3 deferred scan progress cases pass via real recordDeferredPiiMatch under docslurp_worker:
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d34-map-prog", {
          pages: new Map(), action: "block_indexing", runId: "r32_pii_done", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([2]), reset: false },
        });
        const [r1] = await sp<{ pii: { scannedPages?: number[]; scanPending?: boolean } }[]>`
          select metadata->'pii' as pii from documents where id = 'd34-map-prog'
        `;
        expect(r1?.pii.scanPending).toBe(true);
        expect(r1?.pii.scannedPages).toEqual([1, 2]);
      });
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d34-map-prog", {
          pages: new Map([[2, ["email"]]]), action: "block_indexing", runId: "r32_pii_done", pageCount: 3,
          sourceUri: "s3://bucket/u2/r32_pii_done/raw/prog.pdf",
          scan: { pages: new Set([2]), reset: false },
        });
        const [r2] = await sp<{ pii: { withheldPages?: number[]; scannedPages?: number[] } }[]>`
          select metadata->'pii' as pii from documents where id = 'd34-map-prog'
        `;
        expect(r2?.pii.withheldPages).toEqual([2]);
        expect(r2?.pii.scannedPages).toEqual([1, 2]);
      });
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d34-map-prog", {
          pages: new Map(), action: "block_indexing", runId: "r32_pii_done", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([2, 3]), reset: false },
        });
        const [r3] = await sp<{ pii: { scanComplete?: boolean; scanPending?: boolean } }[]>`
          select metadata->'pii' as pii from documents where id = 'd34-map-prog'
        `;
        expect(r3?.pii.scanComplete).toBe(true);
        expect(r3?.pii.scanPending).toBeUndefined();
      });
      // Architect R33 #2: real adoptBackfillDocuments map -> visual + carried scanComplete passes under docslurp_worker:
      await tx.savepoint(async (sp) => {
        const adopted = await adoptBackfillDocuments(sp as unknown as postgres.Sql, "r34_fi_bf", {
          DOCSLURP_DEFERRED_PROFILES: "1",
        });
        expect(adopted).toEqual(["d34-map-bf-tmp"]);
        const [src] = await sp<{ indexing_mode: string; pii: { scanComplete?: boolean } }[]>`
          select indexing_mode, metadata->'pii' as pii from documents where id = 'd34-map-bf-src'
        `;
        expect(src?.indexing_mode).toBe("visual");
        expect(src?.pii.scanComplete).toBe(true);
      });
      // Adversarial R33-ADV-1: worker cannot mutate reused_from_document_id, forge it on INSERT, or flip
      // scanComplete on an active-run completed deferred doc without a valid backfill temp:
      await expect(
        tx.savepoint((sp) => sp`update documents set reused_from_document_id = 'd34-p1-unmarked' where id = 'd32-pii-red-full'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, indexing_mode, page_count, reused_from_document_id)
          values ('d34-forged-td', 'o2', 'u2', 'p2', 'r34_fi_bf', 'f.pdf', 'application/pdf', 'u2/r34_fi_bf/raw/f.pdf', 'processing', 'visual', 1, 'd34-map-act-pend')
        `),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set metadata = '{"pii":{"scope":"none","scanComplete":true}}'::jsonb where id = 'd34-map-act-pend'
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R33-ADV-2: fail-closed shapes (P1, P2, P3, P4) and redactedPages erasure (E2E-3) all refused:
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = jsonb_set(metadata, '{pii,scanPending}', 'true'::jsonb) where id = 'd34-p1-unmarked'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"none","scanPending":true,"scannedPages":[1]}}'::jsonb where id = 'd34-p2-badtype'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"pages","withheldPages":[999999],"scanComplete":true}}'::jsonb where id = 'd34-p3-empty'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"pages","withheldPages":[1],"scanComplete":true}}'::jsonb where id = 'd34-p4-nonewp'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"redacted":true,"redactedPages":[],"scanComplete":true}}'::jsonb where id = 'd34-e2e3-redp'`),
      ).rejects.toMatchObject({ code: "55000" });
    });
    // Round 35 regressions (Architect R34 #1-#3 + Adversarial R34-ADV-1..4):
    await sql`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, execution_generation, lease_expires_at, pipeline, monthly_reservation_cents)
      values
        ('r35_fi_nopii', 'o2', 'u2', 'p2', 'full-index', 'processing', 'page-embed', 'gen-35-np', now() + interval '5 minutes', '{"stageSubset":["page-embed"]}'::jsonb, 100),
        ('r35_nopii_done', 'o2', 'u2', 'p2', 'ingest', 'completed', 'completed', 'gen-35-done', null, '{}'::jsonb, 100)
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, indexing_mode, page_count, canonical_id, reused_from_document_id, metadata)
      values
        ('d35-legacy-unm', 'o2', 'u2', 'p2', 'r32_pii_done', 'leg.pdf', 'application/pdf', 'u2/r32_pii_done/raw/leg.pdf', 'completed', 'map', 3, 'd35-legacy-unm', null, '{"pii":{"scope":"pages","withheldPages":[1],"withheldPageCount":1,"pageCount":3}}'::jsonb),
        ('d35-map-retry', 'o2', 'u2', 'p2', 'r27_pii_act', 'ret.pdf', 'application/pdf', 'u2/r27_pii_act/raw/ret.pdf', 'processing', 'map', 3, 'd35-map-retry', null, '{}'::jsonb),
        ('d35-cov-src', 'o2', 'u2', 'p2', 'r32_pii_done', 'cov.pdf', 'application/pdf', 'u2/r32_pii_done/raw/cov.pdf', 'completed', 'map', 2, 'd35-cov-src', null, '{"pii":{"scope":"none","scanPending":true,"scannedPages":[1]}}'::jsonb),
        ('d35-cov-tmp', 'o2', 'u2', 'p2', 'r35_fi_nopii', 'cov.pdf', 'application/pdf', 'u2/r32_pii_done/raw/cov.pdf', 'processing', 'visual', 2, 'd35-cov-src', 'd35-cov-src', '{}'::jsonb),
        ('d35-uncov-src', 'o2', 'u2', 'p2', 'r35_nopii_done', 'unc.pdf', 'application/pdf', 'u2/r35_nopii_done/raw/unc.pdf', 'completed', 'map', 2, 'd35-uncov-src', null, '{}'::jsonb),
        ('d35-uncov-tmp', 'o2', 'u2', 'p2', 'r34_fi_bf', 'unc.pdf', 'application/pdf', 'u2/r35_nopii_done/raw/unc.pdf', 'processing', 'visual', 2, 'd35-uncov-src', 'd35-uncov-src', '{}'::jsonb),
        ('d35-adv1-comp', 'o2', 'u2', 'p2', 'r27_pii_act', 'a1c.pdf', 'application/pdf', 'u2/r27_pii_act/raw/a1c.pdf', 'completed', 'map', 2, 'd35-adv1-comp', null, '{}'::jsonb),
        ('d35-adv1-proc', 'o2', 'u2', 'p2', 'r27_pii_act', 'a1p.pdf', 'application/pdf', 'u2/r27_pii_act/raw/a1p.pdf', 'processing', 'map', 2, 'd35-adv1-proc', null, '{}'::jsonb),
        ('d35-adv3-src', 'o2', 'u2', 'p2', 'r27_pii_act', 'a3s.pdf', 'application/pdf', 'u2/r27_pii_act/raw/a3s.pdf', 'completed', 'map', 2, 'd35-adv3-src', null, '{"pii":{"scope":"none","scanPending":true,"scannedPages":[1]}}'::jsonb),
        ('d35-adv3-tmp', 'o2', 'u2', 'p2', 'r34_fi_bf', 'a3s.pdf', 'application/pdf', 'u2/r27_pii_act/raw/a3s.pdf', 'processing', 'visual', 2, 'd35-adv3-src', 'd35-adv3-src', '{"pii":{"scope":"none","scanPending":true,"scannedPages":[]}}'::jsonb),
        ('d35-adv4-nonobj', 'o2', 'u2', 'p2', 'r32_pii_done', 'a4.pdf', 'application/pdf', 'u2/r32_pii_done/raw/a4.pdf', 'completed', 'visual', 1, 'd35-adv4-nonobj', null, '[]'::jsonb)
    `;
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, attempt_token)
      values ('r27_pii_act', 'd35-map-retry', 'document-map', 'processing', 2, 'tok-dm-2')
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Architect R34 #1: legacy unmarked completed map doc (no scanPending/scanComplete/scannedPages)
      // on completed PII upload starts scan coverage at [2] while retaining page 1 withholding:
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d35-legacy-unm", {
          pages: new Map(), action: "block_indexing", runId: "r32_pii_done", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([2]), reset: false },
        });
        const [leg] = await sp<{ pii: { withheldPages?: number[]; scanPending?: boolean; scannedPages?: number[] } }[]>`
          select metadata->'pii' as pii from documents where id = 'd35-legacy-unm'
        `;
        expect(leg?.pii.withheldPages).toEqual([1]);
        expect(leg?.pii.scanPending).toBe(true);
        expect(leg?.pii.scannedPages).toEqual([2]);
      });
      // Architect R34 #2: active document-map retry on processing doc transitions empty -> scanComplete -> scanPending([2]):
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d35-map-retry", {
          pages: new Map(), action: "block_indexing", runId: "r27_pii_act", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([1, 2, 3]), reset: true },
        });
        const [full] = await sp<{ pii: { scanComplete?: boolean } }[]>`
          select metadata->'pii' as pii from documents where id = 'd35-map-retry'
        `;
        expect(full?.pii.scanComplete).toBe(true);
        await recordDeferredPiiMatch(sp as never, "d35-map-retry", {
          pages: new Map(), action: "block_indexing", runId: "r27_pii_act", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([2]), reset: true },
        });
        const [reduced] = await sp<{ pii: { scanPending?: boolean; scannedPages?: number[]; scanComplete?: boolean } }[]>`
          select metadata->'pii' as pii from documents where id = 'd35-map-retry'
        `;
        expect(reduced?.pii.scanPending).toBe(true);
        expect(reduced?.pii.scannedPages).toEqual([2]);
        expect(reduced?.pii.scanComplete).toBeUndefined();
      });
      // Architect R34 #3: mode-only backfill adoption passes when source policy covers target (PII -> non-PII),
      // and refuses when source policy does NOT cover target (non-PII -> PII):
      await tx.savepoint(async (sp) => {
        const adopted = await adoptBackfillDocuments(sp as unknown as postgres.Sql, "r35_fi_nopii", {
          DOCSLURP_DEFERRED_PROFILES: "1",
        });
        expect(adopted).toEqual(["d35-cov-tmp"]);
        const [src] = await sp<{ indexing_mode: string }[]>`select indexing_mode from documents where id = 'd35-cov-src'`;
        expect(src?.indexing_mode).toBe("visual");
      });
      await expect(
        tx.savepoint((sp) => sp`update documents set indexing_mode = 'visual' where id = 'd35-uncov-src'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R34-ADV-1: empty metadata '{}' on active PII run (completed or processing without document-map) refused:
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"none","scanComplete":true}}'::jsonb where id = 'd35-adv1-comp'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"none","scanComplete":true}}'::jsonb where id = 'd35-adv1-proc'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R34-ADV-3: empty-scannedPages backfill temp cannot promote source to scanComplete or corrupt scannedPages:
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"none","scanComplete":true}}'::jsonb where id = 'd35-adv3-src'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{"pii":{"scope":"none","scanPending":true,"scannedPages":[1,2]}}'::jsonb where id = 'd35-adv3-src'`),
      ).rejects.toMatchObject({ code: "55000" });
      // Adversarial R34-ADV-4: fail-closed non-object metadata ('[]') cannot be wiped to '{}', nor written/inserted by worker:
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '{}'::jsonb where id = 'd35-adv4-nonobj'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`update documents set metadata = '[]'::jsonb where id = 'd_done'`),
      ).rejects.toMatchObject({ code: "55000" });
      await expect(
        tx.savepoint((sp) => sp`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
          values ('d36-nonobj-ins', 'o2', 'u2', 'p2', 'r27_pii_act', 'no.pdf', 'application/pdf', 'u2/r27_pii_act/raw/no.pdf', 'processing', 1, '[]'::jsonb)
        `),
      ).rejects.toMatchObject({ code: "55000" });
      // Architect R35 #1: first full-document materialization on terminal completed multi-page map doc
      // (both unmarked PII and empty metadata) completes directly to scanComplete=true under docslurp_worker,
      // while R35-NOTE-1 rejects scanPending=true with omitted scannedPages:
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d35-legacy-unm", {
          pages: new Map(), action: "block_indexing", runId: "r32_pii_done", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([1, 2, 3]), reset: false },
        });
        const [done] = await sp<{ pii: { scanComplete?: boolean; withheldPages?: number[] } }[]>`
          select metadata->'pii' as pii from documents where id = 'd35-legacy-unm'
        `;
        expect(done?.pii.scanComplete).toBe(true);
        expect(done?.pii.withheldPages).toEqual([1]);
      });
      await expect(
        tx.savepoint((sp) => sp`
          update documents
          set metadata = '{"pii":{"scope":"pages","withheldPages":[1],"scanPending":true}}'::jsonb
          where id = 'd35-legacy-unm'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    // Round 36 regressions: Architect R35 #1 empty-metadata multi-page completion + Adversarial R35-ADV-1
    // (unmarked/fail-closed td.metadata->'pii' cannot be laundered into d_src.scanComplete = true):
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, indexing_mode, page_count, canonical_id, reused_from_document_id, metadata)
      values
        ('d36-empty-3p', 'o2', 'u2', 'p2', 'r32_pii_done', 'e3p.pdf', 'application/pdf', 'u2/r32_pii_done/raw/e3p.pdf', 'completed', 'map', 3, 'd36-empty-3p', null, '{}'::jsonb),
        ('d36-launder-src', 'o2', 'u2', 'p2', 'r27_pii_act', 'lsrc.pdf', 'application/pdf', 'u2/r27_pii_act/raw/lsrc.pdf', 'completed', 'map', 2, 'd36-launder-src', null, '{"pii":{"scope":"none","scanPending":true,"scannedPages":[1]}}'::jsonb),
        ('d36-launder-td-unm', 'o2', 'u2', 'p2', 'r34_fi_bf', 'lsrc.pdf', 'application/pdf', 'u2/r27_pii_act/raw/lsrc.pdf', 'completed', 'visual', 2, 'd36-launder-src', 'd36-launder-src', '{"pii":{"scope":"none","scannedPages":[2]}}'::jsonb),
        ('d36-launder-td-str', 'o2', 'u2', 'p2', 'r34_fi_bf', 'lsrc.pdf', 'application/pdf', 'u2/r27_pii_act/raw/lsrc.pdf', 'completed', 'visual', 2, 'd36-launder-src', 'd36-launder-src', '{"pii":{"scope":"none","blocked":"true","scanComplete":true}}'::jsonb)
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx.savepoint(async (sp) => {
        await recordDeferredPiiMatch(sp as never, "d36-empty-3p", {
          pages: new Map(), action: "block_indexing", runId: "r32_pii_done", pageCount: 3, sourceUri: "",
          scan: { pages: new Set([1, 2, 3]), reset: false },
        });
        const [done] = await sp<{ pii: { scanComplete?: boolean } }[]>`
          select metadata->'pii' as pii from documents where id = 'd36-empty-3p'
        `;
        expect(done?.pii.scanComplete).toBe(true);
      });
      await expect(
        tx.savepoint((sp) => sp`
          update documents set metadata = '{"pii":{"scope":"none","scanComplete":true}}'::jsonb where id = 'd36-launder-src'
        `),
      ).rejects.toMatchObject({ code: "55000" });
    });
    await sql`delete from documents where id in ('d36-empty-3p', 'd36-launder-src', 'd36-launder-td-unm', 'd36-launder-td-str')`;
    await sql`delete from document_cleanup_queue where document_id in ('d36-empty-3p', 'd36-launder-src', 'd36-launder-td-unm', 'd36-launder-td-str')`;
    await sql`delete from document_run_stage_states where document_id = 'd35-map-retry'`;
    await sql`delete from documents where id in ('d35-legacy-unm', 'd35-map-retry', 'd35-cov-src', 'd35-cov-tmp', 'd35-uncov-src', 'd35-uncov-tmp', 'd35-adv1-comp', 'd35-adv1-proc', 'd35-adv3-src', 'd35-adv3-tmp', 'd35-adv4-nonobj')`;
    await sql`delete from document_cleanup_queue where document_id in ('d35-legacy-unm', 'd35-map-retry', 'd35-cov-src', 'd35-cov-tmp', 'd35-uncov-src', 'd35-uncov-tmp', 'd35-adv1-comp', 'd35-adv1-proc', 'd35-adv3-src', 'd35-adv3-tmp', 'd35-adv4-nonobj')`;
    await sql`delete from project_runs where id in ('r35_fi_nopii', 'r35_nopii_done')`;
    await sql`delete from storage_cleanup_queue where target in ('u2/r35_fi_nopii/', 'u2/r35_nopii_done/')`;
    await sql`delete from document_summary_tree_nodes where id = 'n34-ord'`;
    await sql`delete from documents where id in ('d34-map-prog', 'd34-map-bf-src', 'd34-map-bf-tmp', 'd34-map-act-pend', 'd34-p1-unmarked', 'd34-p2-badtype', 'd34-p3-empty', 'd34-p4-nonewp', 'd34-e2e3-redp')`;
    await sql`delete from document_cleanup_queue where document_id in ('d34-map-prog', 'd34-map-bf-src', 'd34-map-bf-tmp', 'd34-map-act-pend', 'd34-p1-unmarked', 'd34-p2-badtype', 'd34-p3-empty', 'd34-p4-nonewp', 'd34-e2e3-redp')`;
    await sql`delete from project_runs where id = 'r34_fi_bf'`;
    await sql`delete from storage_cleanup_queue where target = 'u2/r34_fi_bf/'`;
    // Architect R32 #2: Older generation (0 < build_generation 1) summary_tree_document queue entry
    // CAN delete leftover nodes of unfinished generic partial (error IS NULL), skipped (short),
    // and stale abandoned building trees under docslurp_worker!
    await sql`
      update document_summary_trees
      set status = 'partial', error = null, build_generation = 2
      where document_id = 'd_done'
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      // Queue entry for o1|p1|d_done has generation = 1 (< build_generation = 2): generic partial node DELETE succeeds!
      await tx.savepoint(async (sp) => {
        await sp`delete from document_summary_tree_nodes where document_id = 'd_done'`;
      });
    });
    await sql`
      update document_summary_trees
      set status = 'skipped', skip_reason = 'short', error = null, build_generation = 2
      where document_id = 'd_done'
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx.savepoint(async (sp) => {
        await sp`delete from document_summary_tree_nodes where document_id = 'd_done'`;
      });
    });
    await sql`
      update document_summary_trees
      set status = 'building', skip_reason = null, error = null, build_generation = 2, updated_at = now() - interval '1 hour'
      where document_id = 'd_done'
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx.savepoint(async (sp) => {
        await sp`update document_summary_trees set status = 'partial', error = 'rows-removed' where document_id = 'd_done'`;
        await sp`delete from document_summary_tree_nodes where document_id = 'd_done'`;
      });
    });
    await sql`update document_summary_trees set status = 'ready', skip_reason = null, error = null, build_generation = 2 where document_id = 'd_done'`;
    await sql`delete from summary_tree_jobs where id in ('stj32-o1', 'stj32-o2')`;
    // Adversarial R28 BLOCKER 3 (3B + 3D): null generation & null spaces on pre-existing owner-seeded row
    // strip generation (staying unconditional) and do not crash with 22023 scalar error on worker UPDATE!
    await sql`
      insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
      values (
        'summary_tree_document', 'o2', 'o2|p2|d29-nullgen',
        '{"projectId":"p2","documentId":"d29-nullgen","generation":null,"spaces":null,"artifactRoots":["u2/r_done/summary-tree/d29-nullgen"]}'::jsonb,
        'pii_withheld', now() + interval '1 hour'
      )
    `;
    await sql.begin(async (tx) => {
      await tx`set local role docslurp_worker`;
      await tx`
        update storage_cleanup_queue
        set payload = jsonb_set(jsonb_set(payload, '{generation}', '0'::jsonb), '{spaces}', '[]'::jsonb)
        where kind = 'summary_tree_document' and target = 'o2|p2|d29-nullgen'
      `;
      const [nullGenRow] = await tx<{ has_gen: boolean }[]>`
        select (payload ? 'generation') as has_gen
        from storage_cleanup_queue
        where kind = 'summary_tree_document' and target = 'o2|p2|d29-nullgen'
      `;
      expect(nullGenRow?.has_gen).toBe(false);
    });
    await sql`delete from storage_cleanup_queue where target in ('o1|p1|d_done', 'o2|p2|d27_nogen', 'o2|p2|d28-0169', 'o2|p2|d29-nullgen')`;
    await sql`delete from document_summary_tree_nodes where id = 'n31-done'`;
    await sql`delete from document_summary_trees where document_id in ('d_done', 'd28-0169', 'd29-ord-comp')`;
    await sql`delete from documents where id in ('d27_comp', 'd27_n1_comp', 'd27_pii_blk', 'd27_pii_proc', 'd28-rescan', 'd29-fp-comp', 'd29-ord-comp', 'd29-vis-blk', 'd28-0169', 'd32-nopii-proc', 'd32-nopii-preseed', 'd32-pii-red-full', 'd32-pii-red-map', 'd32-pii-act-strip', 'd33-postscan-pii')`;
    await sql`delete from project_runs where id in ('r27_comp', 'r27_n1_comp', 'r27_pii_act', 'r32_nopii_act', 'r32_pii_done')`;
    await sql`delete from document_cleanup_queue where document_id in ('d27_comp', 'd27_n1_comp', 'd27_pii_blk', 'd27_pii_proc', 'd28-rescan', 'd29-fp-comp', 'd29-ord-comp', 'd29-vis-blk', 'd28-0169', 'd32-nopii-proc', 'd32-nopii-preseed', 'd32-pii-red-full', 'd32-pii-red-map', 'd32-pii-act-strip', 'd33-postscan-pii')`;
    await sql`delete from storage_cleanup_queue where target in ('u1/r27_comp/', 'u1/r27_n1_comp/', 'u2/r27_pii_act/', 'u1/r32_nopii_act/', 'u2/r32_pii_done/')`;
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

  it("preserves cross-org and sibling-project purged_source_keys on docslurp_app DELETE FROM projects under real session identity", async () => {
    await sql`
      insert into projects (id, org_id, user_id, name)
      values
        ('p14_disp', 'o1', 'u1', 'Disposable Project'),
        ('p14_sib', 'o1', 'u1', 'Sibling Project')
    `;
    await sql`
      insert into purged_source_keys (normalized_key, org_id, project_id)
      values
        ('u1/r14_sib/raw/keep.pdf', 'o1', 'p14_sib'),
        ('u2/r14_keep/raw/o2.pdf', 'o2', 'p2')
    `;
    await sql`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values ('d14_disp', 'o1', 'u1', 'p14_disp', null, 'o2.pdf', 'application/pdf', 'u2/r14_keep/raw/o2.pdf', 'completed', 1)
    `;
    // Run last: PGlite retains session_user after SET LOCAL SESSION AUTHORIZATION, matching a real docslurp_app login.
    await sql.begin(async (tx) => {
      await tx`set local session authorization docslurp_app`;
      await tx`delete from projects where id = 'p14_disp'`;
    });
    const survivingPsk = await sql<{ normalized_key: string; org_id: string }[]>`
      select normalized_key, org_id from purged_source_keys
      where normalized_key in ('u1/r14_bounce/raw/secret.pdf', 'u1/r14_sib/raw/keep.pdf', 'u2/r14_keep/raw/o2.pdf')
      order by org_id asc, normalized_key asc
    `;
    expect(survivingPsk).toEqual([
      { normalized_key: "u1/r14_bounce/raw/secret.pdf", org_id: "o1" },
      { normalized_key: "u1/r14_sib/raw/keep.pdf", org_id: "o1" },
      { normalized_key: "u2/r14_keep/raw/o2.pdf", org_id: "o2" },
    ]);
  }, 60_000);

  it("repairs pre-existing blank-org document_cleanup_queue rows and computes user_root_authorized identically on first pass and replay (Architect R24 #4)", async () => {
    const replayDb = await createMigratedDatabase({ stopBefore: "20261230T0845_project_run_briefs" });
    try {
      await replayDb.exec(`
        insert into "user" (id, email, name) values ('u_rep', 'rep@mvidia.test', 'Replay User');
        insert into organizations (id, name, created_by_user_id) values ('o_rep', 'MVIDIA Replay', 'u_rep');
        insert into projects (id, org_id, user_id, name) values ('p_rep', 'o_rep', 'u_rep', 'Replay Proj');
        insert into project_runs (id, org_id, user_id, project_id, kind, status, stage)
        values
          ('r_rep_explicit', 'o_rep', 'u_rep', 'p_rep', 'ingest', 'completed', 'completed'),
          ('r_rep_null', 'o_rep', 'u_rep', 'p_rep', 'ingest', 'completed', 'completed');
        begin;
        set local session_replication_role = replica;
        update project_runs set org_id = null where id = 'r_rep_null';
        commit;
        insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values ('d_rep_null', null, 'u_rep', 'p_rep', 'r_rep_null', 'rep.pdf', 'application/pdf', 'u_rep/r_rep_null/raw/rep.pdf', 'completed', 1);
        insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key, delete_source, vector_targets)
        values ('d_rep_null', '', 'u_rep', 'p_rep', 'r_rep_null', 'u_rep/r_rep_null/raw/rep.pdf', false, '[{"backend":"lancedb","embeddingModel":"m","dimension":4}]'::jsonb);
        insert into storage_cleanup_queue (kind, org_id, target, payload, reason)
        values
          ('summary_tree_document', 'o_rep', 'o_rep|p_rep|d_rep_null|artifact-watch', '{"projectId":"p_rep","documentId":"d_rep_null","artifactWatch":true,"artifactRoots":null}'::jsonb, 'summary_tree_artifact_watch'),
          ('summary_tree_document', 'o_rep', 'o_rep|p_rep|d-rep-orphan|artifact-watch', '{"projectId":"p_rep","documentId":"d-rep-orphan","artifactWatch":true,"artifactRoots":null}'::jsonb, 'summary_tree_artifact_watch');
      `);
      await applyMigration(replayDb, "20261230T0845_project_run_briefs");
      const firstPass = (await replayDb.query<{ document_id: string; org_id: string; user_root_authorized: boolean }>(
        `select document_id, org_id, user_root_authorized from document_cleanup_queue where document_id = 'd_rep_null'`,
      )).rows;
      expect(firstPass).toEqual([{ document_id: "d_rep_null", org_id: "o_rep", user_root_authorized: true }]);
      const firstWatches = (await replayDb.query<{ target: string; roots: unknown; attempts: number; prefix_authorized: boolean; quarantined: boolean }>(
        `select target, payload->'artifactRoots' as roots, attempts, prefix_authorized,
           (not_before = 'infinity'::timestamptz) as quarantined
         from storage_cleanup_queue
         where target in ('o_rep|p_rep|d_rep_null|artifact-watch', 'o_rep|p_rep|d-rep-orphan|artifact-watch')
         order by target asc`,
      )).rows;
      expect(firstWatches).toEqual([
        {
          target: "o_rep|p_rep|d-rep-orphan|artifact-watch",
          roots: null,
          attempts: 10,
          prefix_authorized: false,
          quarantined: true,
        },
        {
          target: "o_rep|p_rep|d_rep_null|artifact-watch",
          roots: ["u_rep/r_rep_null/summary-tree/d_rep_null"],
          attempts: 0,
          prefix_authorized: true,
          quarantined: false,
        },
      ]);

      await applyMigration(replayDb, "20261230T0845_project_run_briefs");
      const secondPass = (await replayDb.query<{ document_id: string; org_id: string; user_root_authorized: boolean }>(
        `select document_id, org_id, user_root_authorized from document_cleanup_queue where document_id = 'd_rep_null'`,
      )).rows;
      expect(secondPass).toEqual(firstPass);
      const secondWatches = (await replayDb.query<{ target: string; roots: unknown; attempts: number; prefix_authorized: boolean; quarantined: boolean }>(
        `select target, payload->'artifactRoots' as roots, attempts, prefix_authorized,
           (not_before = 'infinity'::timestamptz) as quarantined
         from storage_cleanup_queue
         where target in ('o_rep|p_rep|d_rep_null|artifact-watch', 'o_rep|p_rep|d-rep-orphan|artifact-watch')
         order by target asc`,
      )).rows;
      expect(secondWatches).toEqual(firstWatches);

      // Architect R27 HIGH 3: Quarantined malformed watch stays permanently skipped across multiple sweeps
      // alongside unrelated due work, then repairs and drains cleanly via real watchSummaryTreeArtifact.
      await applyMigration(replayDb, "20261230T0846_chat_turns_brief_provenance");
      await applyMigration(replayDb, "20261230T0847_chat_turns_brief_provenance_validate");
      await applyMigration(replayDb, "20261230T0848_document_chunks_run_doc_page_idx");
      const { PGLiteSocketServer: ReplaySocketServer } = await import("@electric-sql/pglite-socket");
      const replayServer = new ReplaySocketServer({ db: replayDb, port: 0, host: "127.0.0.1" });
      await replayServer.start();
      const [, replayPortStr] = replayServer.getServerConn().split(":");
      const replaySql = postgres({
        host: "127.0.0.1",
        port: Number(replayPortStr),
        database: "postgres",
        username: "postgres",
        max: 1,
      });
      try {
        await replaySql`do $$ begin
          if not exists (select 1 from pg_roles where rolname = 'docslurp_app') then create role docslurp_app nologin; end if;
          if not exists (select 1 from pg_roles where rolname = 'docslurp_worker') then create role docslurp_worker nologin; end if;
          if not exists (select 1 from pg_roles where rolname = 'docslurp_backup') then create role docslurp_backup nologin; end if;
        end $$`;
        await reconcileRoleGrants(replayDb as never);
        await replaySql`update storage_cleanup_queue set not_before = now() + interval '1 day' where target = 'o_rep|p_rep|d_rep_null|artifact-watch'`;
        await replaySql`
          insert into storage_cleanup_queue (kind, org_id, target, payload, reason, not_before)
          values
            ('doppler_folder', 'o_rep', 'u_rep/r_rep_explicit/doppler/d-unrel-1/', '{"documentId":"d-unrel-1"}'::jsonb, 'doppler_superseded', now()),
            ('doppler_folder', 'o_rep', 'u_rep/r_rep_explicit/doppler/d-unrel-2/', '{"documentId":"d-unrel-2"}'::jsonb, 'doppler_superseded', now())
        `;
        const repS3Live = new Set([
          "u_rep/r_rep_explicit/doppler/d-unrel-1/fig.png",
          "u_rep/r_rep_explicit/doppler/d-unrel-2/fig.png",
          "u_rep/r_rep_explicit/summary-tree/d-rep-orphan/tree.json",
        ]);
        const repDeleted: string[] = [];
        const repStorage = {
          bucket: "b",
          listKeys: async ({ prefix }: { prefix: string }) => ({
            keys: [...repS3Live].filter((k) => k.startsWith(prefix)),
          }),
          deleteKeys: async (keys: string[]) => {
            for (const key of keys) {
              repS3Live.delete(key);
              repDeleted.push(key);
            }
          },
        };
        await replaySql`set role docslurp_worker`;
        try {
          // Two sweeps process only unrelated work; quarantined malformed watch is never claimed:
          const s1 = await drainStorageCleanupQueue(replaySql as never, repStorage, { graceSeconds: 0, batchSize: 1, deleteSources: true, lancedbRoot: "/tmp/lancedb" });
          const s2 = await drainStorageCleanupQueue(replaySql as never, repStorage, { graceSeconds: 0, batchSize: 1, deleteSources: true, lancedbRoot: "/tmp/lancedb" });
          expect(s1).toMatchObject({ purged: 1, failed: 0 });
          expect(s2).toMatchObject({ purged: 1, failed: 0 });
        } finally {
          await replaySql`reset role`;
        }
        const [stillQuarantined] = await replaySql<{ attempts: number; last_error: string | null; quarantined: boolean }[]>`
          select attempts, last_error, (not_before = 'infinity'::timestamptz) as quarantined
          from storage_cleanup_queue
          where target = 'o_rep|p_rep|d-rep-orphan|artifact-watch'
        `;
        expect(stillQuarantined).toEqual({
          attempts: 10,
          last_error: "Quarantined malformed summary_tree_document artifactRoots pending reconciliation",
          quarantined: true,
        });
        // Repair the exact migration-quarantined watch via real watchSummaryTreeArtifact under docslurp_worker:
        await replaySql`set role docslurp_worker`;
        try {
          await watchSummaryTreeArtifact(replaySql as never, {
            scope: { orgId: "o_rep", projectId: "p_rep" },
            documentId: "d-rep-orphan",
            artifactRoot: "u_rep/r_rep_explicit/summary-tree/d-rep-orphan",
          });
        } finally {
          await replaySql`reset role`;
        }
        const [repairedWatch] = await replaySql<{ prefix_authorized: boolean; attempts: number; last_error: string | null; finite_future: boolean }[]>`
          select prefix_authorized, attempts, last_error,
            (not_before <> 'infinity'::timestamptz and not_before > now() + interval '12 hours') as finite_future
          from storage_cleanup_queue
          where target = 'o_rep|p_rep|d-rep-orphan|artifact-watch'
        `;
        expect(repairedWatch).toEqual({
          prefix_authorized: true,
          attempts: 0,
          last_error: null,
          finite_future: true,
        });
        // Once due, repaired watch drains cleanly and deletes its S3 object!
        await replaySql`update storage_cleanup_queue set not_before = now() where target = 'o_rep|p_rep|d-rep-orphan|artifact-watch'`;
        await replaySql`set role docslurp_worker`;
        try {
          const s3 = await drainStorageCleanupQueue(replaySql as never, repStorage, { graceSeconds: 0, batchSize: 1, deleteSources: true, lancedbRoot: "/tmp/lancedb" });
          expect(s3).toMatchObject({ purged: 1, failed: 0 });
        } finally {
          await replaySql`reset role`;
        }
        expect(repDeleted).toContain("u_rep/r_rep_explicit/summary-tree/d-rep-orphan/tree.json");

        // R37 CI regression: under docslurp_worker, canonical replacement retirement (0076 / completeRun)
        // succeeds for queued/processing documents with a genuine newer same-org/project/canonical
        // completed replacement, while forged superseded_at on unreplaced or completed docs is rejected.
        await replaySql`
          insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, monthly_reservation_cents)
          values
            ('r_canon_old', 'o_rep', 'u_rep', 'p_rep', 'upload', 'processing', 'index', '{}'::jsonb, 1),
            ('r_canon_new', 'o_rep', 'u_rep', 'p_rep', 'upload', 'completed', 'completed', '{}'::jsonb, 1)
        `;
        await replaySql`
          insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, canonical_id, created_at)
          values
            ('d_canon_pending', 'o_rep', 'u_rep', 'p_rep', 'r_canon_old', 'manifest.pdf', 'application/pdf', 'u_rep/r_canon_old/raw/manifest.pdf', 'processing', '/mvidia/manifest.pdf', '2026-01-01T00:00:00Z'),
            ('d_canon_unreplaced', 'o_rep', 'u_rep', 'p_rep', 'r_canon_old', 'other.pdf', 'application/pdf', 'u_rep/r_canon_old/raw/other.pdf', 'processing', '/mvidia/other.pdf', '2026-01-01T00:00:00Z'),
            ('d_canon_newer', 'o_rep', 'u_rep', 'p_rep', 'r_canon_new', 'manifest.pdf', 'application/pdf', 'u_rep/r_canon_new/raw/manifest.pdf', 'completed', '/mvidia/manifest.pdf', '2026-01-02T00:00:00Z')
        `;
        await replaySql`set role docslurp_worker`;
        try {
          // Forged retirement of an unreplaced pending doc or a completed doc must be rejected (55000).
          await expect(
            replaySql`
              update documents
              set status = 'cancelled', superseded_at = now(), superseded_by_document_id = 'd_canon_newer'
              where id = 'd_canon_unreplaced'
            `,
          ).rejects.toMatchObject({ code: "55000" });
          await expect(
            replaySql`
              update documents
              set status = 'cancelled', superseded_at = now(), superseded_by_document_id = 'd_canon_newer'
              where id = 'd_canon_newer'
            `,
          ).rejects.toMatchObject({ code: "55000" });
          // Genuine canonical replacement retirement (as executed by completeRun / 0076) succeeds.
          await replaySql`
            update documents
            set status = 'cancelled', superseded_at = now(), superseded_by_document_id = 'd_canon_newer',
                lexical_searchable_at = null, updated_at = now()
            where id = 'd_canon_pending'
          `;
        } finally {
          await replaySql`reset role`;
        }
        const [retiredCanon] = await replaySql<{ status: string; superseded_by_document_id: string | null }[]>`
          select status, superseded_by_document_id from documents where id = 'd_canon_pending'
        `;
        expect(retiredCanon).toEqual({ status: "cancelled", superseded_by_document_id: "d_canon_newer" });
      } finally {
        await replaySql.end({ timeout: 5 });
        await replayServer.stop();
      }
    } finally {
      await replayDb.close();
    }
  }, 120_000);
});
