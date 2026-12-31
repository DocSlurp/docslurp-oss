import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Store } from "../db/store.js";
import { loadRunState } from "../pipeline/stage-execution.js";

type Sql = postgres.Sql<Record<string, unknown>>;

// Real Postgres (concurrent transactions + advisory lock wait across connections):
// OSS CI's native job runs this with NATIVE_PG_TESTS=1 and a migrated DATABASE_URL.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!url)("completeRun canonical replacement retirement", () => {
  const prefix = "canonretire";
  const org = `${prefix}-org`;
  const project = `${prefix}-ws`;
  const user = `${prefix}-u1`;
  const runOld = `${prefix}-run-old`;
  const runNew = `${prefix}-run-new`;
  const runBatch = `${prefix}-run-batch`;
  let pg: Sql;
  let store: Store;

  const wipe = async () => {
    await pg`delete from documents where org_id = ${org}`;
    await pg`delete from project_runs where org_id = ${org}`;
    await pg`delete from projects where id = ${project}`;
    await pg`delete from organizations where id = ${org}`;
  };

  beforeAll(async () => {
    pg = postgres(url!, { max: 6, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(url!, 60_000, { poolMax: 6 });
  });

  afterAll(async () => {
    await wipe().catch(() => undefined);
    await store?.close();
    await pg?.end();
  });

  beforeEach(async () => {
    await wipe();
    await pg`insert into "user" (id, name, email) values (${user}, 'U', ${`${user}@example.com`}) on conflict do nothing`;
    await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents) values (${org}, 'MVIDIA', ${org}, ${user}, 1000000)`;
    await pg`insert into projects (id, org_id, user_id, name) values (${project}, ${org}, ${user}, 'Export Manifests')`;
  });

  it("retires a pending document whose newer canonical replacement commits during the advisory-lock wait (Architect R37)", async () => {
    const canonicalId = "/mvidia/manifests/gpu-batch-42.pdf";
    await pg`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, monthly_reservation_cents, total_documents)
      values
        (${runOld}, ${org}, ${user}, ${project}, 'upload', 'processing', 'index', '{}'::jsonb, 1, 2),
        (${runNew}, ${org}, ${user}, ${project}, 'upload', 'processing', 'index', '{}'::jsonb, 1, 1)
    `;
    await pg`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, canonical_id, created_at, lexical_searchable_at, lexical_index_key)
      values
        (${`${prefix}-old-replaced`}, ${org}, ${user}, ${project}, ${runOld}, 'gpu-batch-42.pdf', 'application/pdf', ${`${user}/${runOld}/raw/gpu-batch-42.pdf`}, 'processing', ${canonicalId}, '2026-01-01T00:00:00Z', now(), 'lex/old-replaced'),
        (${`${prefix}-old-fresh`}, ${org}, ${user}, ${project}, ${runOld}, 'jacket-order.pdf', 'application/pdf', ${`${user}/${runOld}/raw/jacket-order.pdf`}, 'processing', '/mvidia/manifests/jacket-order.pdf', '2026-01-01T00:00:00Z', now(), 'lex/old-fresh'),
        (${`${prefix}-new-replacement`}, ${org}, ${user}, ${project}, ${runNew}, 'gpu-batch-42.pdf', 'application/pdf', ${`${user}/${runNew}/raw/gpu-batch-42.pdf`}, 'processing', ${canonicalId}, '2026-01-02T00:00:00Z', null, null)
    `;

    const state = await loadRunState(store, runOld, { adoptCurrentExecution: true });
    const owner = { runId: runOld, orgId: org, projectId: project, executionGeneration: state.executionGeneration ?? undefined };
    const contender = await pg.reserve();
    try {
      await contender`begin`;
      // Hold the canonical advisory lock and complete the newer version without committing yet.
      await contender`update documents set status = 'completed', updated_at = now() where id = ${`${prefix}-new-replacement`}`;
      const completing = store.completeRun(state, owner);
      // Wait until completeRun's advisory-lock statement is visibly blocked on our canonical lock.
      let waiting = false;
      for (let i = 0; i < 60; i += 1) {
        const [{ n }] = await pg<{ n: number }[]>`
          select count(*)::int as n
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'
            and wait_event = 'advisory'
        `;
        if (n > 0) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await contender`commit`;
      await completing;
      expect(waiting).toBe(true);
    } finally {
      await contender`rollback`.catch(() => undefined);
      contender.release();
    }

    const rows = await pg<{
      id: string;
      status: string;
      superseded_by_document_id: string | null;
      superseded: boolean;
      lexical_searchable_at: string | null;
      lexical_index_key: string | null;
    }[]>`
      select id, status, superseded_by_document_id, (superseded_at is not null) as superseded,
             lexical_searchable_at, lexical_index_key
      from documents
      where id in (${`${prefix}-old-replaced`}, ${`${prefix}-old-fresh`})
      order by id
    `;
    expect(rows).toEqual([
      {
        id: `${prefix}-old-fresh`,
        status: "completed",
        superseded_by_document_id: null,
        superseded: false,
        lexical_searchable_at: expect.anything(),
        lexical_index_key: "lex/old-fresh",
      },
      {
        id: `${prefix}-old-replaced`,
        status: "cancelled",
        superseded_by_document_id: `${prefix}-new-replacement`,
        superseded: true,
        lexical_searchable_at: null,
        lexical_index_key: null,
      },
    ]);
  }, 30_000);

  it("handles repeated canonical scopes with exact (created_at, id) tie-breaking and distinct scopes together (Performance R37)", async () => {
    const sharedCanon = "/mvidia/handbook/export-controls.pdf";
    const distinctCanon = "/mvidia/manifests/cloud-extradition.pdf";
    await pg`
      insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, monthly_reservation_cents, total_documents)
      values
        (${runNew}, ${org}, ${user}, ${project}, 'upload', 'completed', 'completed', '{}'::jsonb, 1, 2),
        (${runBatch}, ${org}, ${user}, ${project}, 'upload', 'processing', 'index', '{}'::jsonb, 1, 4)
    `;
    await pg`
      insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, canonical_id, created_at)
      values
        (${`${prefix}-comp-mid`}, ${org}, ${user}, ${project}, ${runNew}, 'export-controls.pdf', 'application/pdf', ${`${user}/${runNew}/raw/export-controls.pdf`}, 'completed', ${sharedCanon}, '2026-01-02T00:00:00Z'),
        (${`${prefix}-comp-distinct`}, ${org}, ${user}, ${project}, ${runNew}, 'cloud-extradition.pdf', 'application/pdf', ${`${user}/${runNew}/raw/cloud-extradition.pdf`}, 'completed', ${distinctCanon}, '2026-01-05T00:00:00Z'),
        -- Older than comp-mid -> must be retired to comp-mid
        (${`${prefix}-pend-older`}, ${org}, ${user}, ${project}, ${runBatch}, 'export-controls.pdf', 'application/pdf', ${`${user}/${runBatch}/raw/older.pdf`}, 'processing', ${sharedCanon}, '2026-01-01T00:00:00Z'),
        -- Same timestamp as comp-mid with smaller id ('a' < 'c') -> must be retired to comp-mid
        (${`${prefix}-a-tie-smaller`}, ${org}, ${user}, ${project}, ${runBatch}, 'export-controls.pdf', 'application/pdf', ${`${user}/${runBatch}/raw/tie.pdf`}, 'processing', ${sharedCanon}, '2026-01-02T00:00:00Z'),
        -- Newer than comp-mid -> must NOT be retired (completes)
        (${`${prefix}-pend-newer`}, ${org}, ${user}, ${project}, ${runBatch}, 'export-controls.pdf', 'application/pdf', ${`${user}/${runBatch}/raw/newer.pdf`}, 'processing', ${sharedCanon}, '2026-01-03T00:00:00Z'),
        -- Distinct canonical scope with newer completed replacement -> must be retired to comp-distinct
        (${`${prefix}-pend-distinct`}, ${org}, ${user}, ${project}, ${runBatch}, 'cloud-extradition.pdf', 'application/pdf', ${`${user}/${runBatch}/raw/distinct.pdf`}, 'processing', ${distinctCanon}, '2026-01-04T00:00:00Z')
    `;

    const state = await loadRunState(store, runBatch, { adoptCurrentExecution: true });
    await store.completeRun(state, { runId: runBatch, orgId: org, projectId: project, executionGeneration: state.executionGeneration ?? undefined });

    const rows = await pg<{ id: string; status: string; superseded_by_document_id: string | null }[]>`
      select id, status, superseded_by_document_id
      from documents
      where run_id = ${runBatch}
      order by id
    `;
    expect(rows).toEqual([
      { id: `${prefix}-a-tie-smaller`, status: "cancelled", superseded_by_document_id: `${prefix}-comp-mid` },
      { id: `${prefix}-pend-distinct`, status: "cancelled", superseded_by_document_id: `${prefix}-comp-distinct` },
      { id: `${prefix}-pend-newer`, status: "completed", superseded_by_document_id: null },
      { id: `${prefix}-pend-older`, status: "cancelled", superseded_by_document_id: `${prefix}-comp-mid` },
    ]);
  }, 30_000);
});
