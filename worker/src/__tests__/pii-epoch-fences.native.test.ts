import { MockActivityEnvironment } from "@temporalio/testing";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { StaleExecutionError } from "../db/execution-ownership.js";
import { Store } from "../db/store.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import { runDocumentStage } from "../pipeline/checkpoints.js";
import { normalizePipelineFeatures } from "@docslurp/shared";

import { fromEnv } from "../config.js";
import { createPostgresPiiDetectionSink, PiiDetectStage, type PiiDocumentOutcome } from "../stages/pii-detect.js";
import { buildSummaryEvidence } from "../stages/summary-evidence.js";
import type { CommandRunner } from "../tools/runner.js";
import { SCAN_ROOT_KEY, ScanRootWriteRefused, type ArtifactStore } from "../tools/storage.js";

type Sql = postgres.Sql<Record<string, unknown>>;

/** Object storage in memory: what the stage reads and writes. */
class MemoryArtifacts {
  readonly bucket = "b";
  readonly objects = new Map<string, string>();
  uri(key: string) { return `s3://${this.bucket}/${key}`; }
  async getBytes(key: string) {
    const value = this.objects.get(key);
    if (value === undefined) throw new Error(`missing ${key}`);
    return Buffer.from(value, "utf8");
  }
  async getJson<T>(key: string): Promise<T> { return JSON.parse((await this.getBytes(key)).toString("utf8")) as T; }
  // As the real store (tools/storage.ts): a scan attempt's folder takes writes only through that attempt's own view.
  scanRoot: string | null = null;
  forScanRoot(root: string): MemoryArtifacts {
    const view = Object.create(this) as MemoryArtifacts;
    view.scanRoot = `${root.replace(/\/+$/, "")}/`;
    return view;
  }
  private assertWritable(key: string) {
    if (SCAN_ROOT_KEY.test(key) && !(this.scanRoot !== null && key.startsWith(this.scanRoot))) throw new ScanRootWriteRefused(key);
  }
  async putJson(key: string, value: unknown) { this.assertWritable(key); this.objects.set(key, JSON.stringify(value)); }
  async putBytes(key: string, bytes: Buffer) { this.assertWritable(key); this.objects.set(key, bytes.toString("utf8")); }
  async streamText(key: string, text: string) { this.assertWritable(key); this.objects.set(key, text); }
  async deleteKeys(keys: string[]) { for (const key of keys) this.objects.delete(key); }
}

// Real Postgres (row locks across sessions): OSS CI's native job runs this with NATIVE_PG_TESTS=1 and a migrated DATABASE_URL.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;
// The worker's own connection, when given (the docslurp_worker role after roles.mjs): every store and sink call runs as
// production's worker does, so a privilege it lacks fails here (42501) rather than passing as the database owner.
const workerUrl = process.env.NATIVE_PG_WORKER_URL?.trim() || url;

const outcome = (write: () => Promise<unknown>) =>
  write().then(() => "wrote", (error: unknown) => error instanceof StaleExecutionError ? "stale" : String((error as { code?: string })?.code ?? error));
/** Deadlocks Postgres resolved in this database (the worker retries a victim, so a passing write can still hide one). */
const deadlocks = async (pg: postgres.Sql<Record<string, unknown>>) => {
  await pg`select pg_stat_clear_snapshot()`;
  return Number((await pg<{ deadlocks: string }[]>`select deadlocks from pg_stat_database where datname = current_database()`)[0]!.deadlocks);
};
const waitingOr = (pending: Promise<string>, ms = 500) =>
  Promise.race([pending, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), ms))]);

/** Runs `fn` inside a Temporal activity attempt that Temporal scheduled at `scheduledMs`. */
const inActivity = <T>(activityId: string, scheduledMs: number, fn: () => Promise<T>, attempt = 1): Promise<T> =>
  new MockActivityEnvironment({ activityId, attempt, currentAttemptScheduledTimestampMs: scheduledMs, workflowExecution: { workflowId: "wf", runId: "wf-run" } } as never).run(fn);

/**
 * The PII epoch (migration 20261217T2107, round 20): a document's files are servable under a withholding policy only when
 * vetted under its current completed pii-detect scan, and a slot vetted so is never replaced by a file that was not,
 * whoever writes it; a stage in flight is never taken over by an attempt Temporal scheduled earlier; and every writer takes
 * run, documents, stage rows, then vector rows.
 */
describe.skipIf(!url)("PII epoch fences", () => {
  const prefix = "r20epoch";
  const org = `${prefix}-org`;
  const project = `${prefix}-ws`;
  const run = `${prefix}-run`;
  const doc = `${prefix}-doc`;
  const file = (name: string) => `s3://b/r20epoch-u1/${prefix}/${name}`;
  let pg: Sql;
  let store: Store;

  const wipe = async () => {
    await pg`delete from vector_indexes where document_id = ${doc}`;
    await pg`delete from documents where id = ${doc}`;
    await pg`delete from project_runs where id = ${run}`;
    await pg`delete from projects where id = ${project}`;
    await pg`delete from organizations where id = ${org}`;
  };
  const load = () => loadRunState(store, run, { hydrate: true, executionGeneration: "g" });
  const runArtifacts = async () => (await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${run}`)[0]!.artifacts;
  /** What the file proxy serves under a withholding policy: an active reference, and one vetted under the current epoch. */
  const servable = async (uri: string) => (await pg<{ ok: boolean }[]>`
    select exists (select 1 from document_artifact_refs where document_id = ${doc} and uri = ${uri} and active)
      and exists (select 1 from document_artifact_refs where document_id = ${doc} and uri = ${uri}
        and coalesce(pii_token, '') = docslurp_pii_epoch(${doc})) as ok`)[0]!.ok;
  let scans = 0;
  /**
   * A scan in production order (checkpoints.ts): the stage records its files, its completion commits (and flushes the
   * document's slots in the same transaction), and only then does the throttled checkpoint run, if ever.
   */
  const scan = async (state: WorkflowState, files: Record<string, string>, { checkpoint = true } = {}) => {
    await store.startDocumentStage(state, doc, "pii-detect");
    for (const [slot, uri] of Object.entries(files)) state.artifactLedger.record(`${doc}:${slot}`, uri);
    await store.completeDocumentStage(state, doc, "pii-detect", file(`pii/${doc}/${++scans}/detections.json`), {});
    if (checkpoint) await store.updateProgress(state);
  };
  /** The parse decision every stage after quarantine requires (assertParseSourceDecided). */
  const decide = (state: WorkflowState) => {
    for (const document of state.documents) Object.assign(document, { parseSourceDecision: "original", sourceSha256: "a".repeat(64), sourceKey: "k/r20epoch" });
  };
  /** The pii-detect attempt a state holds, as its sink writes are fenced on. */
  const held = (state: WorkflowState) => ({ token: state.stageAttemptToken(doc, "pii-detect"), generation: state.executionGeneration ?? null });
  const cleanOutcome = (): PiiDocumentOutcome => ({
    runId: run, scope: "none", withheldPages: [], withheldSectionCount: 0, pageCount: 1, action: "redact_artifacts", matchCount: 0,
    patternTypes: [], withheldPageTypes: {}, findings: [], blocked: false, reviewRequired: false, redacted: false, reason: null,
    withheldArtifactUris: [],
  });
  const redactedOutcome = (): PiiDocumentOutcome => ({
    ...cleanOutcome(), matchCount: 1, patternTypes: ["ssn"], redacted: true, redactedPages: [1], reason: "PII policy redacted matches",
  });

  beforeAll(async () => {
    pg = postgres(url!, { max: 6, prepare: false, onnotice: () => undefined }) as unknown as Sql;
    store = new Store(workerUrl!, 60_000, { poolMax: 6 });
  });

  afterAll(async () => {
    await wipe().catch(() => undefined);
    await store?.close();
    await pg?.end();
  });

  beforeEach(async () => {
    await wipe();
    await pg`insert into "user" (id, name, email) values ('r20epoch-u1', 'U', 'r20epoch-u1@example.com') on conflict do nothing`;
    await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents) values (${org}, 'F', ${org}, 'r20epoch-u1', 1000000)`;
    await pg`insert into projects (id, org_id, user_id, name) values (${project}, ${org}, 'r20epoch-u1', 'W')`;
    await pg`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts)
      values (100, ${run}, ${org}, 'r20epoch-u1', ${project}, 'bulk-upload', 'processing', 'extract-markdown', '{}', '{}')`;
    await pg`update project_runs set execution_generation = 'g' where id = ${run}`;
    await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${doc}, ${org}, 'r20epoch-u1', ${project}, ${run}, 'manifest.pdf', 'application/pdf', 'k/r20epoch', 'processing', 1)`;
  });

  it("a completed earlier stage's delayed checkpoint after the scan neither replaces the scanned files nor serves its own (R20 HIGH-1)", async () => {
    // Extraction attempt 1 completes the document (its stage row commits first) and stalls before its throttled checkpoint:
    // its pre-scan files stay in its ledger, among them a parser candidate.
    const stalled = await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v1-unredacted.md"), {});
      return state;
    });
    const pre = {
      "summary-evidence": file("ev1-unredacted.json"), "canonical-document": file("c1-unredacted.json"),
      "extraction-contract": file("k1-unredacted.json"), heatmap: file("h1-unredacted.json"),
      "parser-candidate:doppler": file("p1-unredacted.md"), markdown: file("v1-unredacted.md"),
    };
    for (const [slot, uri] of Object.entries(pre)) stalled.artifactLedger.record(`${doc}:${slot}`, uri);
    // The scan runs (another activity, scheduled later) and writes the redacted text and evidence.
    await inActivity("pii", 2_000, async () => scan(await load(), { markdown: file("v2-redacted.md"), "summary-evidence": file("ev2-redacted.json") }));
    expect(await servable(file("v2-redacted.md"))).toBe(true);
    expect(await servable(file("ev2-redacted.json"))).toBe(true);

    // The stalled attempt's token is still on its completed stage row: the attempt fence lets its checkpoint through.
    expect(await outcome(() => store.updateProgress(stalled))).toBe("wrote");
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: file("v2-redacted.md"), [`${doc}:summary-evidence`]: file("ev2-redacted.json") });
    for (const uri of Object.values(pre).filter((uri) => uri !== file("v1-unredacted.md"))) expect(await servable(uri), uri).toBe(false);
    expect(await servable(file("v2-redacted.md"))).toBe(true);
    expect(await servable(file("ev2-redacted.json"))).toBe(true);
    // Settled: the dropped slots are not retried by a later checkpoint.
    expect(stalled.artifactLedger.changedSince(stalled.flushedArtifacts)).toEqual({});
  }, 30_000);

  it("files written with no attempt for the document (a skipped completed stage, a hydrated state) never serve or displace scanned files (R20 HIGH-2)", async () => {
    // The first extraction completes its stage row and stalls before its checkpoint (its slot never reaches the run).
    await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v1-unredacted.md"), {});
    });
    // A state hydrated now (any later stage activity) reads the extraction's output under the stage's name, as already
    // flushed: it is not a change of that state's, so no checkpoint of it writes the slot (R21 Neon 4, at the source).
    const hydrated = await load();
    expect(hydrated.artifactLedger.read(`${doc}:extract-markdown`)).toBe(file("v1-unredacted.md"));
    expect(hydrated.artifactLedger.changedSince(hydrated.flushedArtifacts)).toEqual({});
    // A pass that skips the completed stage (checkpoints.ts already-completed branch, run for real) fills the document's
    // empty slot with the stage's output, in memory only, with no attempt of its own for the document.
    const skipped = await load();
    decide(skipped);
    await runDocumentStage(skipped, skipped.documents[0]!, "extract-markdown", `${doc}:markdown`, "m", async () => { throw new Error("a skipped stage never runs"); });
    expect(skipped.artifactLedger.read(`${doc}:markdown`)).toBe(file("v1-unredacted.md"));
    expect(skipped.artifactLedger.changedSince(skipped.flushedArtifacts)).toEqual({});
    // The extraction reruns (a later pass) to v2, and the scan vets what it read.
    await inActivity("extract-2", 2_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown", { reopenCompleted: true });
      state.artifactLedger.record(`${doc}:markdown`, file("v2.md"));
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v2.md"), {});
      await store.updateProgress(state);
    });
    await inActivity("pii", 3_000, async () => scan(await load(), { markdown: file("v2-redacted.md") }));
    expect(hydrated.documentAttempts.size + skipped.documentAttempts.size).toBe(0);

    expect(await outcome(() => store.updateProgress(hydrated))).toBe("wrote");
    expect(await outcome(() => store.updateProgress(skipped))).toBe("wrote");
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: file("v2-redacted.md") });
    expect(await servable(file("v1-unredacted.md"))).toBe(false);
    expect(await servable(file("v2-redacted.md"))).toBe(true);
  }, 30_000);

  for (const [label, zombieActivity, stage] of [
    ["a timed-out first pass", "first-pass-batch-0", "pii-detect"],
    ["a timed-out shard", "pipeline-stage-shard-0", "extract-markdown"],
  ] as const) {
    it(`${label} never takes a stage over from the pass the workflow ran after it, nor completes it (R20 HIGH-3)`, async () => {
      // The workflow gave up on the zombie (scheduled at 1s) and ran the ordinary pass (scheduled at 5s), which started the
      // stage. The zombie wakes up and starts the same stage: refused, and the live pass completes it.
      const live = await inActivity(`ordinary-${stage}`, 5_000, async () => {
        const state = await load();
        await store.startDocumentStage(state, doc, stage);
        return state;
      });
      expect(await inActivity(zombieActivity, 1_000, () => outcome(async () => {
        const state = await load();
        await store.startDocumentStage(state, doc, stage);
        await store.completeDocumentStage(state, doc, stage, file("zombie.json"), {});
      }))).toBe("stale");
      expect(await outcome(() => store.completeDocumentStage(live, doc, stage, file("live.json"), {}))).toBe("wrote");
      expect((await pg`select artifact_uri from document_run_stage_states where run_id = ${run} and document_id = ${doc} and stage_name = ${stage}`)[0])
        .toEqual({ artifact_uri: file("live.json") });
    }, 30_000);
  }

  it("a scan another attempt took over never writes its outcome over the live scan's (R20 HIGH-3)", async () => {
    const sink = createPostgresPiiDetectionSink(workerUrl!);
    try {
      // The first pass held the scan, then timed out; the ordinary pass took it over and found the SSN.
      const zombie = await inActivity("first-pass-batch-0", 1_000, async () => {
        const state = await load();
        await store.startDocumentStage(state, doc, "pii-detect");
        return state;
      });
      const live = await inActivity("ordinary-pii-detect", 5_000, async () => {
        const state = await load();
        await store.startDocumentStage(state, doc, "pii-detect");
        return state;
      });
      expect(await outcome(() => sink.setDocumentOutcome(doc, redactedOutcome(), held(live)))).toBe("wrote");
      await store.completeDocumentStage(live, doc, "pii-detect", file("live-detections.json"), {});
      // The zombie's clean outcome of the text it read, and its completion, write nothing.
      expect(await outcome(() => sink.recordDetections(doc, run, [], false, held(zombie)))).toBe("stale");
      expect(await outcome(() => sink.setDocumentOutcome(doc, cleanOutcome(), held(zombie)))).toBe("stale");
      expect(await outcome(() => store.completeDocumentStage(zombie, doc, "pii-detect", file("zombie.json"), {}))).toBe("stale");
      const [row] = await pg<{ pii: { redacted?: boolean } | null }[]>`select metadata->'pii' as pii from documents where id = ${doc}`;
      expect(row!.pii?.redacted).toBe(true);
    } finally {
      await sink.close();
    }
  }, 30_000);

  it("a scan's outcome, detections and title scrub land only while its run is live under its execution (R21 Neon 5)", async () => {
    const sink = createPostgresPiiDetectionSink(workerUrl!);
    try {
      const live = await inActivity("pii", 1_000, async () => {
        const state = await load();
        await store.startDocumentStage(state, doc, "pii-detect");
        return state;
      });
      // A superseded execution's attempt (another generation), though its token still holds the row.
      expect(await outcome(() => sink.setDocumentOutcome(doc, redactedOutcome(), { ...held(live), generation: "old" }))).toBe("stale");
      expect(await outcome(() => sink.scrubTitlesAndMap!(doc, run, "all", () => true, { ...held(live), generation: "old" }))).toBe("stale");
      // The run was cancelled: nothing lands.
      await pg`update project_runs set status = 'failed', control_state = 'cancelled' where id = ${run}`;
      expect(await outcome(() => sink.setDocumentOutcome(doc, redactedOutcome(), held(live)))).toBe("stale");
      expect(await outcome(() => sink.recordDetections(doc, run, [], false, held(live)))).toBe("stale");
      expect(await outcome(() => sink.scrubTitlesAndMap!(doc, run, "all", () => true, held(live)))).toBe("stale");
      const [row] = await pg<{ pii: unknown }[]>`select metadata->'pii' as pii from documents where id = ${doc}`;
      expect(row!.pii ?? null).toBeNull();
    } finally {
      await sink.close();
    }
  }, 30_000);

  it("an index completion waits for a document cancel in flight and then publishes nothing (R20 MED-1)", async () => {
    const state = await load();
    await store.startDocumentStage(state, doc, "index");
    state.vectorIndexes.push({ documentId: doc, backend: "lancedb", bucket: "b", path: `vectors/${doc}`, embeddingModel: "m", dimension: 4, indexConfigHash: "h" });
    const cancel = await pg.reserve();
    try {
      await cancel`begin`;
      await cancel`update documents set status = 'cancelled' where id = ${doc}`;
      const completion = outcome(() => store.completeDocumentStage(state, doc, "index", "", {}));
      expect(await waitingOr(completion)).toBe("waiting");
      await cancel`commit`;
      expect(await completion).toBe("stale");
    } finally {
      cancel.release();
    }
    expect(await pg`select status from document_run_stage_states where run_id = ${run} and document_id = ${doc} and stage_name = 'index'`).toEqual([{ status: "processing" }]);
    expect(await pg`select 1 from vector_indexes where document_id = ${doc}`).toEqual([]);
    expect((await pg`select status from documents where id = ${doc}`)[0]).toEqual({ status: "cancelled" });
  }, 30_000);

  for (const [label, holdThenWrite] of [
    ["a stage write that holds the document (stageWriteGuard's order)", async (other: postgres.ReservedSql) => {
      await other`select 1 from project_runs where id = ${run} for key share`;
      await other`select 1 from documents where id = ${doc} for no key update`;
      return () => other`update document_run_stage_states set updated_at = now() where run_id = ${run} and document_id = ${doc} and stage_name = 'index'`;
    }],
    ["the document's delete", async (other: postgres.ReservedSql) => {
      await other`select 1 from documents where id = ${doc} for update`;
      return () => other`delete from documents where id = ${doc}`;
    }],
  ] as const) {
    it(`an index completion never deadlocks with ${label} (R20 MED-1)`, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "index");
      state.vectorIndexes.push({ documentId: doc, backend: "lancedb", bucket: "b", path: `vectors/${doc}`, embeddingModel: "m", dimension: 4, indexConfigHash: "h" });
      const before = await deadlocks(pg);
      const other = await pg.reserve();
      let otherResult = "pending";
      try {
        await other`begin`;
        const write = await holdThenWrite(other);
        const completion = outcome(() => store.completeDocumentStage(state, doc, "index", "", {}));
        expect(await waitingOr(completion)).toBe("waiting");
        otherResult = await write().then(() => "ok", (error: { code?: string }) => error.code ?? String(error));
        await other`commit`;
        const done = await completion;
        expect(["wrote", "stale"]).toContain(done);
      } finally {
        await other`rollback`.catch(() => undefined);
        other.release();
      }
      expect(otherResult).toBe("ok");
      // Stats are flushed at transaction end with a short delay.
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(await deadlocks(pg) - before).toBe(0);
    }, 30_000);
  }

  it("a zombie extraction rewriting its fixed keys after the scan never changes what the scanned slots serve (R21 byte overwrite)", async () => {
    const ssn = "123-45-6789";
    const storage = new MemoryArtifacts();
    const pipeline = normalizePipelineFeatures({ piiPolicy: { enabled: true, patterns: ["ssn"], action: "redact_artifacts", allowlistPatterns: [] } });
    await pg`update project_runs set pipeline = ${pg.json(pipeline as never)} where id = ${run}`;
    const fixed = {
      markdown: `r20epoch-u1/r20epoch/extraction/${doc}.md`,
      "canonical-document": `r20epoch-u1/canonical/${doc}.json`,
      "summary-evidence": `r20epoch-u1/summary-evidence/${doc}.json`,
    } as const;
    const unredacted = `Ship 40 GPUs to the bonded warehouse.\n\nCustoms broker SSN ${ssn} on file.`;
    const canonicalValue = { documentId: doc, blocks: [{ id: "b1", type: "paragraph", order: 0, text: unredacted, headingPath: [], pageNumber: 1, metadata: {} }] };
    const writeFixed = () => {
      storage.objects.set(fixed.markdown, unredacted);
      storage.objects.set(fixed["canonical-document"], JSON.stringify(canonicalValue));
      storage.objects.set(fixed["summary-evidence"], JSON.stringify(buildSummaryEvidence({
        text: unredacted, pageCount: 1, documentId: doc, sourceUri: storage.uri(fixed.markdown),
      })));
    };
    // The extraction writes its fixed keys, records its slots and completes; its activity then stalls (a zombie).
    const zombie = await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      writeFixed();
      for (const [slot, key] of Object.entries(fixed)) state.artifactLedger.record(`${doc}:${slot}`, storage.uri(key));
      await store.completeDocumentStage(state, doc, "extract-markdown", storage.uri(fixed.markdown), {});
      await store.updateProgress(state);
      return state;
    });
    // The scan (the real stage, a later activity) redacts the SSN.
    const sink = createPostgresPiiDetectionSink(workerUrl!);
    try {
      await inActivity("pii", 2_000, async () => {
        const state = await load();
        // This build's quarantine decided the source (a run that reached the scan has one).
        decide(state);
        await new PiiDetectStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), sink).run(state);
        await store.updateProgress(state);
      });
    } finally {
      await sink.close();
    }
    const scanned = await runArtifacts();
    const bytesOf = (uri: string) => storage.objects.get(uri.replace(`s3://${storage.bucket}/`, "")) ?? "";
    for (const slot of Object.keys(fixed)) expect(bytesOf(scanned[`${doc}:${slot}`]!), slot).toContain("[REDACTED:ssn]");

    // The zombie wakes up: it writes its fixed keys again (the unredacted text) and flushes its slots.
    writeFixed();
    expect(await outcome(() => store.updateProgress(zombie))).toBe("wrote");

    const after = await runArtifacts();
    for (const slot of Object.keys(fixed)) {
      const served = after[`${doc}:${slot}`]!;
      expect(served, slot).toBe(scanned[`${doc}:${slot}`]);
      expect(await servable(served), slot).toBe(true);
      expect(bytesOf(served), slot).not.toContain(ssn);
      expect(bytesOf(served), slot).toContain("[REDACTED:ssn]");
      // The zombie's write landed on the fixed key, which the slot no longer names and the proxy does not serve.
      expect(served, slot).not.toBe(storage.uri(fixed[slot as keyof typeof fixed]));
      expect(await servable(storage.uri(fixed[slot as keyof typeof fixed])), slot).toBe(false);
    }
  }, 30_000);

  it("a stage that runs before the scan, run again after it, replaces the Markdown but serves nothing until a scan reads it (R21)", async () => {
    await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      state.artifactLedger.record(`${doc}:markdown`, file("v1.md"));
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v1.md"), {});
      await store.updateProgress(state);
    });
    await inActivity("pii-1", 2_000, async () => scan(await load(), { markdown: file("v1-scanned.md") }));
    expect(await servable(file("v1-scanned.md"))).toBe(true);
    // A reconciliation the pipeline orders before the scan (vision) runs after it, live: its Markdown replaces the slot
    // (the content stages re-run on it), but it is unscanned, so nothing of it is servable yet.
    await inActivity("vision-1", 3_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "vision-extract");
      state.artifactLedger.record(`${doc}:markdown`, file("v2-vision.md"));
      await store.completeDocumentStage(state, doc, "vision-extract", file("v2-vision.json"), {});
      await store.updateProgress(state);
    });
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: file("v2-vision.md") });
    expect(await servable(file("v2-vision.md"))).toBe(false);
    expect(await servable(file("v2-vision.json"))).toBe(false);
    // An output stage (after the scan in the pipeline) started now produces vetted files under the epoch.
    await inActivity("summary-1", 3_500, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "document-summary");
      await store.completeDocumentStage(state, doc, "document-summary", file("summary.json"), {});
    });
    expect(await servable(file("summary.json"))).toBe(true);
    // The scan runs again on the new Markdown and vets its copy.
    // A post-scan stage that names the unvetted file again never upgrades its reference (R21 Fable C): only a completed
    // scan vets, and only the slots it read.
    await inActivity("summary-2", 3_700, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "document-summary", { reopenCompleted: true });
      state.artifactLedger.record(`${doc}:markdown`, file("v2-vision.md"));
      state.artifactLedger.record(`${doc}:document-summary-source`, file("v2-vision.md"));
      await store.completeDocumentStage(state, doc, "document-summary", file("summary-2.json"), {});
      await store.updateProgress(state);
    });
    expect(await servable(file("v2-vision.md"))).toBe(false);
    // The scan runs again on the new Markdown and vets its copy.
    await inActivity("pii-2", 4_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "pii-detect", { reopenCompleted: true });
      state.artifactLedger.record(`${doc}:markdown`, file("v2-scanned.md"));
      await store.completeDocumentStage(state, doc, "pii-detect", file("pii-detections-2.json"), {});
      await store.updateProgress(state);
    });
    expect(await servable(file("v2-scanned.md"))).toBe(true);
    expect(await servable(file("v2-vision.md"))).toBe(false);
  }, 30_000);

  it("a scan whose worker dies right after its completion commits still leaves the run on its vetted copies (R21 Neon 2)", async () => {
    await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      state.artifactLedger.record(`${doc}:markdown`, file("v1-unredacted.md"));
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v1-unredacted.md"), {});
      await store.updateProgress(state);
    });
    // No checkpoint after the completion: the process died there.
    await inActivity("pii", 2_000, async () => scan(await load(), { markdown: file("v1-scanned.md") }, { checkpoint: false }));
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: file("v1-scanned.md") });
    expect(await servable(file("v1-scanned.md"))).toBe(true);
    expect(await servable(file("v1-unredacted.md"))).toBe(false);
    // The epoch is on the document too, so the run's later deletion does not take the vetting with it (R21 Neon 3).
    expect((await pg<{ epoch: string | null }[]>`select pii_epoch as epoch from documents where id = ${doc}`)[0]!.epoch)
      .toBe(await pg<{ e: string }[]>`select docslurp_pii_epoch(${doc}) as e`.then((rows) => rows[0]!.e));
  }, 30_000);

  it("a scan that finishes while its run's cancel is requested completes with its slots, or not at all (R21 adversarial MED-1)", async () => {
    await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      state.artifactLedger.record(`${doc}:markdown`, file("v1-unredacted.md"));
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v1-unredacted.md"), {});
      await store.updateProgress(state);
    });
    await inActivity("pii", 2_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "pii-detect");
      state.artifactLedger.record(`${doc}:markdown`, file("v1-scanned.md"));
      // The cancel lands while the scan is in flight: a stage in flight may still finish.
      await pg`update project_runs set control_state = 'cancel_requested' where id = ${run}`;
      await store.completeDocumentStage(state, doc, "pii-detect", file(`pii/${doc}/c/detections.json`), {});
    });
    expect((await pg`select status from document_run_stage_states where run_id = ${run} and document_id = ${doc} and stage_name = 'pii-detect'`)[0]).toEqual({ status: "completed" });
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: file("v1-scanned.md") });
    expect(await servable(file("v1-scanned.md"))).toBe(true);
  }, 30_000);

  it("a pass that skips a completed stage and then runs a post-scan stage keeps the scan's copy in the slot (R21 Fable B)", async () => {
    await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      state.artifactLedger.record(`${doc}:markdown`, file("v1-unredacted.md"));
      await store.completeDocumentStage(state, doc, "extract-markdown", file("v1-unredacted.md"), {});
      await store.updateProgress(state);
    });
    await inActivity("pii", 2_000, async () => scan(await load(), { markdown: file("v1-scanned.md") }));
    // A later pass loads the run (its markdown slot holds the scan's copy), skips the completed extraction, then embeds.
    await inActivity("embed", 3_000, async () => {
      const state = await load();
      decide(state);
      await runDocumentStage(state, state.documents[0]!, "extract-markdown", `${doc}:markdown`, "m", async () => { throw new Error("a skipped stage never runs"); });
      expect(state.artifactLedger.read(`${doc}:markdown`)).toBe(file("v1-scanned.md"));
      await runDocumentStage(state, state.documents[0]!, "embed", `${doc}:embeddings`, "m", async () => {
        state.artifactLedger.record(`${doc}:embeddings`, file("embeddings.json"));
        return { artifactUri: file("embeddings.json") };
      });
      await store.updateProgress(state);
    });
    expect(await runArtifacts()).toMatchObject({ [`${doc}:markdown`]: file("v1-scanned.md"), [`${doc}:embeddings`]: file("embeddings.json") });
    expect(await servable(file("v1-scanned.md"))).toBe(true);
    expect(await servable(file("v1-unredacted.md"))).toBe(false);
    expect(await servable(file("embeddings.json"))).toBe(true);
  }, 30_000);

  // R22 HIGH-1 (flag off, as on main): pii-detect runs twice in one run in production, a first-pass scan and then the
  // ordinary scan once a later stage replaced the Markdown (firstPassCheckpointStale). The second attempt reads the first's
  // copies and completes; one attempt's decision stands.
  it.each(["block_indexing", "redact_artifacts"] as const)("a first-pass scan then the ordinary scan (%s) both complete (R22 HIGH-1)", async (action) => {
    const ssn = "123-45-6789";
    const storage = new MemoryArtifacts();
    await pg`update documents set page_count = 2 where id = ${doc}`;
    const pipeline = normalizePipelineFeatures({ piiPolicy: { enabled: true, patterns: ["ssn"], action, allowlistPatterns: [] } });
    await pg`update project_runs set pipeline = ${pg.json(pipeline as never)} where id = ${run}`;
    const pages = ["Ship 40 GPUs to the bonded warehouse.", `Customs broker SSN ${ssn} on file.`];
    const canonicalValue = { documentId: doc, blocks: pages.map((text, index) => ({ id: `b${index}`, type: "paragraph", order: index, text, headingPath: [], pageNumber: index + 1, metadata: {} })) };
    await inActivity("extract-1", 1_000, async () => {
      const state = await load();
      await store.startDocumentStage(state, doc, "extract-markdown");
      storage.objects.set(`r20epoch-u1/${prefix}/extraction/${doc}.md`, pages.join("\f"));
      storage.objects.set(`r20epoch-u1/${prefix}/canonical/${doc}.json`, JSON.stringify(canonicalValue));
      state.artifactLedger.record(`${doc}:markdown`, storage.uri(`r20epoch-u1/${prefix}/extraction/${doc}.md`));
      state.artifactLedger.record(`${doc}:canonical-document`, storage.uri(`r20epoch-u1/${prefix}/canonical/${doc}.json`));
      await store.completeDocumentStage(state, doc, "extract-markdown", storage.uri(`r20epoch-u1/${prefix}/extraction/${doc}.md`), {});
      await store.updateProgress(state);
    });
    const sink = createPostgresPiiDetectionSink(workerUrl!);
    const stageRow = async () => (await pg<{ status: string; error: string | null }[]>`select status, error from document_run_stage_states
      where run_id = ${run} and document_id = ${doc} and stage_name = 'pii-detect'`)[0];
    try {
      await inActivity("pii-first-pass", 2_000, async () => {
        const state = await load();
        decide(state);
        state.firstPassShard = true;
        await new PiiDetectStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), sink).run(state);
        await store.updateProgress(state);
      });
      const first = await runArtifacts();
      expect(first[`${doc}:canonical-document`]).toMatch(/\/pii\/r20epoch-doc\/[0-9a-f]{24}\//);
      const firstOutcome = (await pg<{ pii: Record<string, unknown> }[]>`select metadata->'pii' as pii from documents where id = ${doc}`)[0]!.pii;
      // The ordinary pass after the first-pass shard: its checkpoint is stale, so pii-detect runs again in this run.
      await inActivity("pii-ordinary", 3_000, async () => {
        const state = await load();
        decide(state);
        await new PiiDetectStage({} as CommandRunner, storage as unknown as ArtifactStore, fromEnv(), sink).run(state);
        await store.updateProgress(state);
      });
      expect(await stageRow()).toMatchObject({ status: "completed" });
      const after = await runArtifacts();
      expect(after[`${doc}:canonical-document`]).toMatch(/\/pii\/r20epoch-doc\/[0-9a-f]{24}\//);
      expect(after[`${doc}:canonical-document`]).not.toBe(first[`${doc}:canonical-document`]);
      const pii = (await pg<{ pii: Record<string, unknown> }[]>`select metadata->'pii' as pii from documents where id = ${doc}`)[0]!.pii;
      for (const key of ["scope", "blocked", "redacted", "withheldPages"]) expect(pii[key], key).toEqual(firstOutcome[key]);
      const bytesOf = (uri: string) => storage.objects.get(uri.replace(`s3://${storage.bucket}/`, "")) ?? "";
      for (const slot of ["markdown", "canonical-document"]) {
        expect(bytesOf(after[`${doc}:${slot}`]!), slot).not.toContain(ssn);
        expect(bytesOf(first[`${doc}:${slot}`]!), slot).not.toContain(ssn);
      }
    } finally {
      await sink.close();
    }
  }, 30_000);
});
