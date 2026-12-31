import { MockActivityEnvironment } from "@temporalio/testing";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { Store } from "../db/store.js";
import { repairFigureSlots } from "../figures/resume-runner.js";
import { loadRunState } from "../pipeline/stage-execution.js";

type Sql = postgres.Sql<Record<string, unknown>>;

// Real Postgres (row locks across sessions): OSS CI's native job runs this with NATIVE_PG_TESTS=1 and a migrated DATABASE_URL.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

const outcome = (write: () => Promise<unknown>) =>
  write().then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String((error as { code?: string })?.code ?? error));
const waitingOr = (pending: Promise<string>, ms = 500) =>
  Promise.race([pending, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), ms))]);

/** Runs `fn` inside a Temporal activity attempt (its identity names the stage attempts it starts): one Temporal scheduled
 * at `scheduledMs` (by default, later for a later attempt). */
const inActivity = <T>(activityId: string, attempt: number, fn: () => Promise<T>, scheduledMs = attempt * 1_000): Promise<T> =>
  new MockActivityEnvironment({ activityId, attempt, currentAttemptScheduledTimestampMs: scheduledMs, workflowExecution: { workflowId: "wf", runId: "wf-run" } } as never).run(fn);

/**
 * Attempt fences on everything a document-stage attempt writes (migration 20261217T2107, round 19): its file slots in the
 * run's map, its stage row (start, completion, failure), and the run-stage and transition locks around them.
 */
describe.skipIf(!url)("stage attempt fences", () => {
  const prefix = "fence19";
  const org = `${prefix}-org`;
  const project = `${prefix}-ws`;
  const run = `${prefix}-run`;
  const doc = `${prefix}-doc`;
  let pg: Sql;
  let store: Store;

  const wipe = async () => {
    await pg`delete from documents where id = ${doc}`;
    await pg`delete from project_runs where id = ${run}`;
    await pg`delete from projects where id = ${project}`;
    await pg`delete from organizations where id = ${org}`;
  };
  const load = (executionGeneration: string | null = "g") => loadRunState(store, run, { hydrate: true, executionGeneration });
  const refs = async () => pg<{ slot: string; uri: string; active: boolean }[]>`
    select slot, uri, active from document_artifact_refs where document_id = ${doc} order by slot, uri`;
  const runArtifacts = async () => (await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${run}`)[0]!.artifacts;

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
    await pg`insert into "user" (id, name, email) values ('fence19-u1', 'U', 'fence19-u1@example.com') on conflict do nothing`;
    await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents) values (${org}, 'F', ${org}, 'fence19-u1', 1000000)`;
    await pg`insert into projects (id, org_id, user_id, name) values (${project}, ${org}, 'fence19-u1', 'W')`;
    await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
      values (100, ${run}, ${org}, 'fence19-u1', ${project}, 'bulk-upload', 'processing', 'extract-markdown', '{}', '{}')`;
    await pg`update project_runs set execution_generation = 'g' where id = ${run}`;
    await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${doc}, ${org}, 'fence19-u1', ${project}, ${run}, 'manifest.pdf', 'application/pdf', 'k/fence19', 'processing', 1)`;
  });

  it("a delayed attempt's checkpoint never puts its document files back over a later attempt's (R19 HIGH-1)", async () => {
    const v1 = "s3://b/fence19-u1/fence19/extract-v1-unredacted.md";
    const ev1 = "s3://b/fence19-u1/fence19/evidence-v1-unredacted.json";
    const v2 = "s3://b/fence19-u1/fence19/extract-v2-redacted.md";
    const ev2 = "s3://b/fence19-u1/fence19/evidence-v2-redacted.json";
    // Attempt 1 starts the extraction, records its (unredacted) files in its ledger, and stalls.
    const attempt1 = await inActivity("extract", 1, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      return state;
    });
    attempt1.artifactLedger.record(`${doc}:markdown`, v1);
    attempt1.artifactLedger.record(`${doc}:summary-evidence`, ev1);
    // Temporal retries the activity (same execution): attempt 2 extracts, checkpoints its files, and the PII scan completes.
    await inActivity("extract", 2, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      state.artifactLedger.record(`${doc}:markdown`, v2);
      state.artifactLedger.record(`${doc}:summary-evidence`, ev2);
      await store.completeDocumentStage(state, doc, "extract-markdown", v2, {});
      await store.updateProgress(state);
      await store.startDocumentStage(state, doc, "pii-detect");
      await store.completeDocumentStage(state, doc, "pii-detect", "", {});
    });
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: v2, [`${doc}:summary-evidence`]: ev2 });

    // The delayed attempt's completion is refused; its checkpoint (an interruption flush, a sibling's checkpoint) writes
    // its usage and progress but not its files.
    expect(await outcome(() => store.completeDocumentStage(attempt1, doc, "extract-markdown", v1, {}))).toBe("stale");
    expect(await outcome(() => store.updateProgress(attempt1))).toBe("wrote");
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: v2, [`${doc}:summary-evidence`]: ev2 });
    const active = (await refs()).filter((ref) => ref.active).map((ref) => ref.uri);
    expect(active).toContain(v2);
    expect(active).toContain(ev2);
    expect(active).not.toContain(v1);
    expect(active).not.toContain(ev1);
    // Settled: a later checkpoint of the same state does not retry them.
    expect(attempt1.artifactLedger.changedSince(attempt1.flushedArtifacts)).toEqual({});
  }, 30_000);

  it("the live attempt's own checkpoint still writes its document files (R19 HIGH-1)", async () => {
    await inActivity("extract", 1, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      state.artifactLedger.record(`${doc}:page-1`, "s3://b/fence19-u1/fence19/page-1.png");
      // Mid-stage (still processing) and after completion.
      await store.updateProgress(state);
      await store.completeDocumentStage(state, doc, "extract-markdown", "s3://b/fence19-u1/fence19/live.md", {});
      state.artifactLedger.record(`${doc}:markdown`, "s3://b/fence19-u1/fence19/live.md");
      await store.updateProgress(state);
    });
    expect(await runArtifacts()).toMatchObject({ [`${doc}:page-1`]: "s3://b/fence19-u1/fence19/page-1.png", [`${doc}:markdown`]: "s3://b/fence19-u1/fence19/live.md" });
  }, 30_000);

  it("a delayed earlier attempt cannot take a stage over from the live retry; a later attempt or another activity can (R19 MED-3)", async () => {
    // A worker crash: attempt 1 left the stage processing; attempt 2 takes it over and completes it.
    const crashed = await inActivity("stage-a", 1, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      return state;
    });
    const live = await inActivity("stage-a", 2, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      return state;
    });
    // The delayed attempt 1 starting again (a new document loop of its own) takes nothing.
    expect(await inActivity("stage-a", 1, () => outcome(async () => store.startDocumentStage(await load(), doc, "extract-markdown")))).toBe("stale");
    expect(await inActivity("stage-a", 1, () => outcome(() => store.startDocumentStage(crashed, doc, "extract-markdown")))).toBe("stale");
    expect(await outcome(() => store.completeDocumentStage(live, doc, "extract-markdown", "s3://b/fence19-u1/fence19/live.md", {}))).toBe("wrote");

    // Another activity scheduled later (a later pass of the stage, the next workflow run) takes over a row an earlier one
    // left processing.
    await inActivity("stage-b", 3, async () => store.startDocumentStage(await load(), doc, "pii-detect"));
    expect(await inActivity("stage-c", 1, () => outcome(async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "pii-detect");
      await store.completeDocumentStage(state, doc, "pii-detect", "", {});
    }), 5_000)).toBe("wrote");
  }, 30_000);

  it("a delayed failure with no stage row to fail records nothing and grants no file (R19 MED-2)", async () => {
    const state = await load();
    await store.startDocumentStage(state, doc, "extract-markdown");
    // closeExpired (or a reset) removed the stage row meanwhile.
    await pg`delete from document_run_stage_states where run_id = ${run} and document_id = ${doc}`;
    expect(await outcome(() => store.failDocumentStage(state, doc, "extract-markdown", "late partial", "s3://b/fence19-u1/fence19/partial.md"))).toBe("stale");
    expect(await pg`select 1 from document_run_stage_states where run_id = ${run}`).toEqual([]);
    expect(await refs()).toEqual([]);
    expect((await pg`select status from documents where id = ${doc}`)[0]).toEqual({ status: "processing" });
  }, 30_000);

  it("a document deleted mid-stage makes its failure and its index completion (no vectors) no-ops, not stale (R19 MED-2, detail MED-2)", async () => {
    for (const stage of ["index", "extract-markdown"]) {
      await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values (${doc}, ${org}, 'fence19-u1', ${project}, ${run}, 'manifest.pdf', 'application/pdf', 'k/fence19', 'processing', 1)
        on conflict (id) do nothing`;
      const state = await load();
      await store.startDocumentStage(state, doc, stage);
      await pg`delete from documents where id = ${doc}`;
      expect(await outcome(() => stage === "index"
        ? store.completeDocumentStage(state, doc, stage, "", {})
        : store.failDocumentStage(state, doc, stage, "deleted", undefined))).toBe("wrote");
    }
  }, 30_000);

  it("a run-stage write's execution check never upgrades its run lock: a concurrent transition does not deadlock (R19 HIGH-2)", async () => {
    // As startRunStage and completeRunStage: the execution check, then (same transaction) the run-row update.
    const writer = await pg.reserve();
    try {
      await writer`begin`;
      await writer`select docslurp_execution_run(${run}, 'g')`;
      // A policy refusal or a cancel arrives (its trigger takes the run FOR UPDATE) and waits.
      const ended = pg`update project_runs set status = 'failed', control_state = 'cancelled', error = 'refused' where id = ${run}`
        .then(() => "ended", (error: { code?: string }) => error.code ?? "error");
      expect(await waitingOr(ended)).toBe("waiting");
      // The writer's own update of the run row: with a weaker lock taken first, this upgrade deadlocked (40P01).
      expect(await writer`update project_runs set stage = 'embed' where id = ${run}`.then(() => "updated", (error: { code?: string }) => error.code ?? "error")).toBe("updated");
      await writer`commit`;
      expect(await ended).toBe("ended");
    } finally {
      await writer`rollback`.catch(() => undefined);
      writer.release();
    }
    expect((await pg`select status, control_state, stage from project_runs where id = ${run}`)[0]).toEqual({ status: "failed", control_state: "cancelled", stage: "embed" });
  }, 30_000);

  it("a real run-stage completion racing a policy refusal: both finish, no deadlock (R19 HIGH-2)", async () => {
    for (let round = 0; round < 10; round++) {
      await pg`update project_runs set status = 'processing', control_state = null, error = null where id = ${run}`;
      await pg`delete from project_run_stage_states where run_id = ${run}`;
      const state = await load();
      await store.startRunStage(state, "extract-markdown");
      const results = await Promise.all([
        outcome(() => store.completeRunStage(state, "extract-markdown", "", {})),
        pg`update project_runs set status = 'failed', control_state = 'cancelled', error = 'refused' where id = ${run}`.then(() => "ended", (error: { code?: string }) => error.code ?? "error"),
      ]);
      expect(results[1]).toBe("ended");
      expect(["wrote", "stale"]).toContain(results[0]);
    }
  }, 60_000);

  it("a superseded or ended execution's run-stage completion with no stage row writes nothing (R19 HIGH-3)", async () => {
    const progress = async () => (await pg<{ processed_documents: number; lease: boolean; stats: Record<string, unknown> }[]>`
      select processed_documents::int as processed_documents, lease_expires_at is not null as lease, stats from project_runs where id = ${run}`)[0];
    const stale = await load("g");
    stale.run.processedDocuments = 99;
    stale.run.stats = { tampered: true };
    // Superseded.
    await pg`update project_runs set execution_generation = 'g2', lease_expires_at = null where id = ${run}`;
    expect(await outcome(() => store.completeRunStage(stale, "pii-detect", "", {}))).toBe("stale");
    expect(await progress()).toMatchObject({ processed_documents: 0, lease: false });
    expect((await progress())!.stats).not.toHaveProperty("tampered");
    // Cancelled (its own generation).
    await pg`update project_runs set execution_generation = 'g', status = 'cancelled', control_state = 'cancelled' where id = ${run}`;
    expect(await outcome(() => store.completeRunStage(stale, "pii-detect", "", {}))).toBe("stale");
    expect(await progress()).toMatchObject({ processed_documents: 0, lease: false });
    expect(await pg`select 1 from project_run_stage_states where run_id = ${run}`).toEqual([]);
  }, 30_000);

  it("a run-stage failure never deadlocks with a document's deletion (R19 MED-1)", async () => {
    for (let round = 0; round < 10; round++) {
      await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
        values (${doc}, ${org}, 'fence19-u1', ${project}, ${run}, 'manifest.pdf', 'application/pdf', 'k/fence19', 'processing', 1)
        on conflict (id) do nothing`;
      await pg`delete from project_run_stage_states where run_id = ${run}`;
      const state = await load();
      await store.startRunStage(state, "extract-markdown");
      await store.startDocumentStage(state, doc, "extract-markdown");
      const [failed, deleted] = await Promise.all([
        outcome(() => store.failRunStage(state, "extract-markdown", "stage boom")),
        pg`delete from documents where id = ${doc}`.then(() => "deleted", (error: { code?: string }) => error.code ?? "error"),
      ]);
      expect({ failed, deleted }).toEqual({ failed: "wrote", deleted: "deleted" });
    }
  }, 60_000);

  it("a document stage write waits for a run update to any non-live status, and for a cancel of the document alone (R19 LOW-1)", async () => {
    for (const end of ["run", "document"] as const) {
      await pg`update project_runs set status = 'processing' where id = ${run}`;
      await pg`update documents set status = 'processing' where id = ${doc}`;
      await pg`delete from document_run_stage_states where run_id = ${run}`;
      await pg`delete from document_artifact_refs where document_id = ${doc}`;
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      const holder = await pg.reserve();
      try {
        await holder`begin`;
        if (end === "run") await holder`update project_runs set status = 'aborted' where id = ${run}`;
        else await holder`update documents set status = 'cancelled' where id = ${doc}`;
        const written = outcome(() => store.completeDocumentStage(state, doc, "extract-markdown", `s3://b/fence19-u1/fence19/${end}.md`, {}));
        expect(await waitingOr(written)).toBe("waiting");
        await holder`commit`;
        expect(await written).toBe("stale");
      } finally {
        await holder`rollback`.catch(() => undefined);
        holder.release();
      }
      expect((await refs()).filter((ref) => ref.active)).toEqual([]);
    }
  }, 30_000);

  it("a figure slot repair racing a rotation reads the generation under its lock (R19 LOW-2)", async () => {
    const asset = "p1.1";
    const storageKey = `fence19-u1/${run}/doppler/${doc}/images/page-0001/image-001.png`;
    await pg`update documents set status = 'completed' where id = ${doc}`;
    await pg`insert into document_extraction_levels (document_id, org_id, project_id, run_id, images_status, assets_current, updated_at)
      values (${doc}, ${org}, ${project}, ${run}, 'partial', true, now())`;
    await pg`insert into document_assets (document_id, org_id, project_id, run_id, asset_id, page_number, kind, fate, status, source, format,
        bytes, sha256, width, height, file_of, storage_key, storage_state)
      values (${doc}, ${org}, ${project}, ${run}, ${asset}, 1, 'picture', 'block', 'extracted', 'render', 'png',
        10, ${"a".repeat(64)}, 10, 10, ${asset}, ${storageKey}, 'stored')`;
    const rotator = await pg.reserve();
    try {
      await rotator`begin`;
      await rotator`update project_runs set execution_generation = 'g2' where id = ${run}`;
      const repaired = repairFigureSlots(pg, { uri: (key) => `s3://b/${key}` }, { documentId: doc, orgId: org, projectId: project, runId: run })
        .then(String, (error: { code?: string }) => error.code ?? "error");
      expect(await waitingOr(repaired)).toBe("waiting");
      await rotator`commit`;
      expect(await repaired).toBe("1");
    } finally {
      await rotator`rollback`.catch(() => undefined);
      rotator.release();
    }
    expect((await refs()).filter((ref) => ref.active).map((ref) => ref.uri)).toEqual([`s3://b/${storageKey}`]);
  }, 30_000);
});

