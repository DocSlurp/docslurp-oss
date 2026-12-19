import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fingerprintPiiMatch } from "@docslurp/shared";

import { Store } from "../db/store.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import { createPostgresPiiDetectionSink } from "../stages/pii-detect.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

let db: PGlite;
let server: PGLiteSocketServer;
let url: string;
process.env.WORKER_PII_DB_POOL_MAX = "1";

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@x');
    insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'Org', 'org', 'u1');
    insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W');
    insert into project_runs (monthly_reservation_cents,execution_generation, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
      values (100, null, 'run-1', 'o1', 'u1', 'w', 'upload', 'processing', 'pii-detect', '{}', 2);
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, created_at)
      values ('d-block', 'o1', 'u1', 'w', 'run-1', 'hr.pdf', 'application/pdf', 'k1', 'processing', 2, '2026-01-01'),
             ('d-ok', 'o1', 'u1', 'w', 'run-1', 'ok.pdf', 'application/pdf', 'k2', 'processing', 1, '2026-01-02');
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  const port = served.port;
  url = `postgres://postgres@127.0.0.1:${port}/postgres`;
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await db?.close();
});

// The socket server serves one client at a time, so each phase opens and closes its own pool.
async function withStore<T>(fn: (store: Store) => Promise<T>): Promise<T> {
  const store = new Store(url, 60_000, { poolMax: 1 });
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

describe("PII-blocked documents in the run lifecycle", () => {
  it("stay blocked through stage checkpoints and run completion, with a reason", async () => {
    await withStore(async (store) => {
      const state = await loadRunState(store, "run-1", { adoptCurrentExecution: true });
      await store.startDocumentStage(state, "d-block", "pii-detect");
    });

    const sink = createPostgresPiiDetectionSink(url);
    const match = { patternType: "ssn" as const, matchedPrefix: fingerprintPiiMatch("ssn", "123-45-6789"), pageNumber: 2, byteOffset: 4, charOffset: 4, length: 11 };
    // Recording twice (a retried stage) must not duplicate detections.
    await sink.recordDetections("d-block", "run-1", [match], false);
    await sink.recordDetections("d-block", "run-1", [match], false);
    await sink.setDocumentOutcome("d-block", {
      runId: "run-1", scope: "document", withheldPages: [], withheldSectionCount: 0, pageCount: 2,
      action: "block_indexing", matchCount: 1, patternTypes: ["ssn"],
      blocked: true, reviewRequired: false, redacted: false, reason: "PII policy blocked indexing: 1 match (ssn)",
      withheldPageTypes: {},
      findings: [],
      withheldArtifactUris: ["s3://b/k1"],
    });
    await sink.close();

    await withStore(async (store) => {
      const state = await loadRunState(store, "run-1", { adoptCurrentExecution: true });
      expect(state.documents.find((document) => document.id === "d-block")?.status).toBe("pii_blocked");
      await store.completeDocumentStage(state, "d-block", "pii-detect", "", { blocked: true, matchCount: 1 });
      // A later stage starting (it should not, but if it did) cannot flip the status back.
      await store.startDocumentStage(state, "d-block", "embed");
      await store.completeDocumentStage(state, "d-block", "embed", "", {});
      await store.startDocumentStage(state, "d-ok", "index");
      await store.completeDocumentStage(state, "d-ok", "index", "", {});
    });

    await withStore(async (store) => {
      const state = await loadRunState(store, "run-1", { adoptCurrentExecution: true });
      await store.completeRun(state);
      expect(state.documents.find((document) => document.id === "d-block")?.status).toBe("pii_blocked");
    });

    const documents = await db.query<{ id: string; status: string; metadata: { pii?: Record<string, unknown> } }>(
      `select id, status, metadata from documents order by id`,
    );
    expect(documents.rows.map((row) => [row.id, row.status])).toEqual([["d-block", "pii_blocked"], ["d-ok", "completed"]]);
    expect(documents.rows[0]?.metadata.pii).toMatchObject({
      blocked: true, action: "block_indexing", patternTypes: ["ssn"],
      reason: "PII policy blocked indexing: 1 match (ssn)",
      withheldArtifactUris: ["s3://b/k1"],
    });
    // Categories only: no count of matches reaches tenant-visible metadata.
    expect(documents.rows[0]?.metadata.pii).not.toHaveProperty("matchCount");
    const run = await db.query<{ status: string }>(`select status from project_runs where id = 'run-1'`);
    expect(run.rows[0]?.status).toBe("completed");
    const detections = await db.query<{ pattern_type: string; page_number: number; matched_prefix: string }>(
      `select pattern_type, page_number, matched_prefix from pii_detections where document_id = 'd-block'`,
    );
    expect(detections.rows).toEqual([{ pattern_type: "ssn", page_number: 2, matched_prefix: match.matchedPrefix }]);

    // The API's artifact guard (server/src/services/pii-artifact-guard.ts) matches this shape.
    const withheld = await db.query<{ id: string }>(`
      select d.id from documents d
      where exists (
        select 1 from jsonb_array_elements_text(
          case when jsonb_typeof(d.metadata->'pii'->'withheldArtifactUris') = 'array'
            then d.metadata->'pii'->'withheldArtifactUris' else '[]'::jsonb end
        ) as withheld(uri)
        where withheld.uri = any($1::text[])
      )
    `, [["s3://b/k1"]]);
    expect(withheld.rows).toEqual([{ id: "d-block" }]);

    // Search only serves completed documents, so the blocked one is never retrievable.
    const searchable = await db.query<{ id: string }>(
      `select id from documents where project_id = 'w' and status = 'completed' and superseded_at is null`,
    );
    expect(searchable.rows).toEqual([{ id: "d-ok" }]);
  });

  it("a clean rescan lifts an earlier block and clears the PII metadata", async () => {
    // A rescan in a live run (the first test completed run-1; a finished run takes no more stage writes).
    await db.exec(`update project_runs set status = 'processing' where id = 'run-1'`);
    await db.exec(`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
        values ('d-rescan', 'o1', 'u1', 'w', 'run-1', 'r.pdf', 'application/pdf', 'k3', 'pii_blocked', 1, '{"pii": {"blocked": true}, "keep": 1}');
    `);
    await withStore(async (store) => {
      const state = await loadRunState(store, "run-1", { adoptCurrentExecution: true });
      await store.startDocumentStage(state, "d-rescan", "pii-detect");
    });
    const sink = createPostgresPiiDetectionSink(url);
    await sink.setDocumentOutcome("d-rescan", {
      runId: "run-1", scope: "none", withheldPages: [], withheldSectionCount: 0, pageCount: 2,
      action: "block_indexing", matchCount: 0, patternTypes: [],
      blocked: false, reviewRequired: false, redacted: false, withheldPageTypes: {}, findings: [], reason: null, withheldArtifactUris: [],
    });
    await sink.close();

    const row = await db.query<{ status: string; metadata: Record<string, unknown> }>(
      `select status, metadata from documents where id = 'd-rescan'`,
    );
    expect(row.rows[0]).toEqual({ status: "processing", metadata: { keep: 1 } });
  });

  it("page-scoped withholding: a blocked document rescanned with one PII page becomes processable, its pages recorded", async () => {
    // A rescan in a live run (the first test completed run-1; a finished run takes no more stage writes).
    await db.exec(`update project_runs set status = 'processing' where id = 'run-1'`);
    await db.exec(`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, metadata)
        values ('d-pages', 'o1', 'u1', 'w', 'run-1', 'p.pdf', 'application/pdf', 'k5', 'pii_blocked', 5, '{"pii": {"blocked": true}}');
    `);
    await withStore(async (store) => {
      const state = await loadRunState(store, "run-1", { adoptCurrentExecution: true });
      await store.startDocumentStage(state, "d-pages", "pii-detect");
    });
    const sink = createPostgresPiiDetectionSink(url);
    await sink.setDocumentOutcome("d-pages", {
      runId: "run-1", scope: "pages", withheldPages: [3], withheldSectionCount: 0, pageCount: 5,
      action: "block_indexing", matchCount: 1, patternTypes: ["ssn"],
      withheldPageTypes: { "3": ["ssn"] },
      findings: [{ pageNumber: 3, patternType: "ssn", detector: "rule", validation: "structure", confidence: null }],
      blocked: false, reviewRequired: false, redacted: false, reason: "PII policy withheld 1 page", withheldArtifactUris: ["s3://b/page-3.png"],
    });
    await sink.close();

    const row = await db.query<{ status: string; metadata: { pii: Record<string, unknown> } }>(
      `select status, metadata from documents where id = 'd-pages'`,
    );
    expect(row.rows[0]?.status).toBe("processing");
    expect(row.rows[0]?.metadata.pii).toMatchObject({
      scope: "pages", withheldPages: [3], withheldPageCount: 1, pageCount: 5, blocked: false, withheldArtifactUris: ["s3://b/page-3.png"],
      withheldPageTypes: { "3": ["ssn"] },
    });
    // The confidence (none: a rule-based detector, recorded as its basis) is in the operator-only table, never metadata.
    expect(JSON.stringify(row.rows[0]?.metadata)).not.toMatch(/confidence|validation|structure/);
    const findings = await db.query(`select org_id, project_id, run_id, page_number, pattern_type, detector, validation, confidence from pii_page_findings where document_id = 'd-pages'`);
    expect(findings.rows).toEqual([{ org_id: "o1", project_id: "w", run_id: "run-1", page_number: 3, pattern_type: "ssn", detector: "rule", validation: "structure", confidence: null }]);

    // A clean rescan clears the findings with the outcome.
    const rescan = createPostgresPiiDetectionSink(url);
    await rescan.setDocumentOutcome("d-pages", {
      runId: "run-1", scope: "none", withheldPages: [], withheldSectionCount: 0, pageCount: 5,
      action: "block_indexing", matchCount: 0, patternTypes: [], withheldPageTypes: {}, findings: [],
      blocked: false, reviewRequired: false, redacted: false, reason: null, withheldArtifactUris: [],
    });
    await rescan.close();
    expect((await db.query(`select 1 from pii_page_findings where document_id = 'd-pages'`)).rows).toEqual([]);
  });

  it("page-scoped outcome: removes earlier rough-text rows and kept reads of the withheld pages, and withdraws an existing summary tree", async () => {
    await db.exec(`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values ('d-rows', 'o1', 'u1', 'w', 'run-1', 'r.pdf', 'application/pdf', 'k-rows', 'processing', 3);
      insert into document_page_states (document_id, page_number, state, read_text) values
        ('d-rows', 1, 'parsed', 'page one read'), ('d-rows', 2, 'parsed', 'page two read'), ('d-rows', 3, 'unseen', null);
      insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate) values
        ('d-rows-page-0001', 'd-rows', 'run-1', 'u1', 1, 'page one text', 3), ('d-rows-page-0002', 'd-rows', 'run-1', 'u1', 2, 'page two Jane Doe', 4);
      insert into document_summary_trees (document_id, org_id, project_id, run_id, status, embedding_model, dimension, node_count)
        values ('d-rows', 'o1', 'w', 'run-1', 'ready', 'm', 3, 1);
    `);
    const sink = createPostgresPiiDetectionSink(url);
    await sink.setDocumentOutcome("d-rows", {
      runId: "run-1", scope: "pages", withheldPages: [2], withheldSectionCount: 0, pageCount: 3,
      action: "block_indexing", matchCount: 1, patternTypes: ["ssn"],
      blocked: false, reviewRequired: false, redacted: false, withheldPageTypes: {}, findings: [], reason: "PII policy withheld 1 page", withheldArtifactUris: [],
    });
    await sink.close();

    const pages = await db.query<{ page_number: number }>(`select page_number from document_pages where document_id = 'd-rows' order by page_number`);
    expect(pages.rows.map((row) => row.page_number)).toEqual([1]);
    const states = await db.query<{ page_number: number; state: string; read_text: string | null }>(
      `select page_number, state, read_text from document_page_states where document_id = 'd-rows' order by page_number`,
    );
    expect(states.rows).toEqual([
      { page_number: 1, state: "parsed", read_text: "page one read" },
      { page_number: 2, state: "blocked-pii", read_text: null },
      { page_number: 3, state: "unseen", read_text: null },
    ]);
    const tree = await db.query<{ status: string; error: string | null }>(`select status, error from document_summary_trees where document_id = 'd-rows'`);
    expect(tree.rows[0]).toMatchObject({ status: "partial", error: "pii-withheld" });
  });

  it("a PII rescan withdraws early keyword search until embed rewrites the chunks", async () => {
    // A rescan in a live run (the first test completed run-1; a finished run takes no more stage writes).
    await db.exec(`update project_runs set status = 'processing' where id = 'run-1'`);
    await db.exec(`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, lexical_searchable_at)
        values ('d-early', 'o1', 'u1', 'w', 'run-1', 'e.pdf', 'application/pdf', 'k4', 'graph-enrich', 1, now());
    `);
    const marker = async () => (await db.query<{ early: boolean }>(
      `select lexical_searchable_at is not null as early from documents where id = 'd-early'`,
    )).rows[0]?.early;
    await withStore(async (store) => {
      const state = await loadRunState(store, "run-1", { adoptCurrentExecution: true });
      // Other stages keep the marker; a (re)scan clears it while the status reads 'processing'.
      await store.startDocumentStage(state, "d-early", "page-index");
      expect(await marker()).toBe(true);
      await store.startDocumentStage(state, "d-early", "pii-detect");
      expect(await marker()).toBe(false);
      await store.content.markDocumentLexicalSearchable({ orgId: "o1", runId: "run-1", documentId: "d-early" });
      expect(await marker()).toBe(true);
    });
  });
});
