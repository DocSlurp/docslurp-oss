import { randomUUID } from "node:crypto";

import postgres from "postgres";
import { expect, it, vi } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { writeSummaryRows } from "../stages/lancedb-summaries.js";
import * as lanceWriter from "../stages/lancedb-writer.js";
import { writeSummaryTreeState } from "../summary-tree/state-store.js";

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";

it.skipIf(!enabled)("keeps the run writable during vector storage and fences the ready transition", async () => {
  const prefix = randomUUID();
  const applicationName = `summary-publication-${prefix}`;
  const pg = postgres(url, { max: 3, connection: { application_name: applicationName } });
  const userId = `${prefix}-user`;
  const scope = { orgId: `${prefix}-org`, projectId: `${prefix}-project` };
  const runId = `${prefix}-run`;
  const documentId = `${prefix}-doc`;
  const owner = "original-builder";
  const execution = { runId, generation: "original" };
  const space = { model: "test-model", dimensions: 2 };
  let storageStarted!: () => void;
  const started = new Promise<void>((resolve) => { storageStarted = resolve; });
  let releaseStorage!: () => void;
  const released = new Promise<void>((resolve) => { releaseStorage = resolve; });
  const write = vi.spyOn(lanceWriter, "writeLanceDbRecords").mockImplementation(async () => {
    storageStarted();
    await released;
  });
  const index = vi.spyOn(lanceWriter, "ensureLanceScalarIndex").mockResolvedValue(false);

  try {
    await pg`insert into "user" (id, name, email) values (${userId}, 'User', ${`${userId}@example.com`})`;
    await pg`insert into organizations (id, name, slug, created_by_user_id) values (${scope.orgId}, 'Org', ${scope.orgId}, ${userId})`;
    await pg`insert into projects (id, org_id, user_id, name) values (${scope.projectId}, ${scope.orgId}, ${userId}, 'Project')`;
    await pg`insert into project_runs (id, org_id, project_id, user_id, kind, status, stage, pipeline, execution_generation, monthly_reservation_cents)
      values (${runId}, ${scope.orgId}, ${scope.projectId}, ${userId}, 'upload', 'processing', 'summary-tree', '{}', ${execution.generation}, 1)`;
    await pg`insert into documents (id, org_id, project_id, user_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${documentId}, ${scope.orgId}, ${scope.projectId}, ${userId}, ${runId}, 'test.md', 'text/markdown', 'test.md', 'processing', 1)`;
    await pg`insert into vector_indexes (id, document_id, backend, bucket, path, embedding_model, dimension)
      values (${`${prefix}-index`}, ${documentId}, 'lancedb', 'test', 'test', ${space.model}, ${space.dimensions})`;
    await writeSummaryTreeState(pg, { scope, space, documentId, runId, execution, status: "building", buildOwner: owner });
    const replacement = { scope, space, documentId, runId, execution: { runId, generation: "replacement" }, status: "building", buildOwner: "replacement-builder" } as const;

    const writing = writeSummaryRows({ sql: pg, scope, space, documentId, runId, owner, execution, rows: [{
      id: `${documentId}:n0`, documentId, runId, level: 1, chunkStart: 0, chunkEnd: 0,
      pageStart: 1, pageEnd: 1, headingPath: "Heading", text: "Summary", vector: [1, 0],
    }] });
    try {
      await Promise.race([started, writing.then(() => { throw new Error("No vector storage call"); })]);
      await pg.begin(async (tx) => {
        await tx`set local lock_timeout = '1s'`;
        await tx`update project_runs set last_heartbeat_at = now() where id = ${runId}`;
        await tx`update project_runs set execution_generation = 'replacement' where id = ${runId}`;
      });
      expect(await pg`select status from document_summary_trees where document_id = ${documentId}`).toEqual([{ status: "building" }]);
      await expect(pg.begin(async (tx) => {
        await tx`set local lock_timeout = '100ms'`;
        await writeSummaryTreeState(tx as unknown as typeof pg, replacement);
      })).rejects.toMatchObject({ code: "55P03" });
    } finally {
      releaseStorage();
      await writing;
    }

    const ready = { scope, space, documentId, runId, execution, status: "ready", expectOwner: owner } as const;
    await expect(writeSummaryTreeState(pg, ready)).rejects.toBeInstanceOf(StaleExecutionError);
    await writeSummaryTreeState(pg, replacement);

    let checkpointLocked!: () => void;
    const locked = new Promise<void>((resolve) => { checkpointLocked = resolve; });
    let releaseCheckpoint!: () => void;
    const checkpointReleased = new Promise<void>((resolve) => { releaseCheckpoint = resolve; });
    const checkpoint = pg.begin(async (tx) => {
      await tx`update project_runs set last_heartbeat_at = now() where id = ${runId}`;
      checkpointLocked();
      await checkpointReleased;
    });
    await Promise.race([locked, checkpoint.then(() => { throw new Error("No heartbeat write"); })]);
    const publication = writeSummaryTreeState(pg, { ...ready, execution: replacement.execution, expectOwner: replacement.buildOwner });
    try {
      await expect.poll(async () => {
        const [row] = await pg<{ waiting: boolean }[]>`select exists (
          select 1 from pg_stat_activity where application_name = ${applicationName} and wait_event_type = 'Lock'
            and query like '%select id from project_runs where id%'
        ) as waiting`;
        return row?.waiting;
      }).toBe(true);
    } finally {
      releaseCheckpoint();
      await Promise.all([checkpoint, publication]);
    }
    expect(await pg`select status from document_summary_trees where document_id = ${documentId}`).toEqual([{ status: "ready" }]);
  } finally {
    write.mockRestore();
    index.mockRestore();
    try {
      await pg`delete from projects where user_id = ${userId}`;
      await pg`delete from organizations where id = ${scope.orgId}`;
      await pg`delete from "user" where id = ${userId}`;
    } finally {
      await pg.end();
    }
  }
}, 15_000);
