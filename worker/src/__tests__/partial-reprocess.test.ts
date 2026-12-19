import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  DOCUMENT_FAILURE_MARKERS,
  compilePipelinePlan,
  defaultPipelineFeatures,
  pipelineStageOrder,
  type PipelineFeatures,
} from "@docslurp/shared";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Config } from "../config.js";
import { Store } from "../db/store.js";
import { RUN_POLICY_UNRANKABLE_FAILURE, RunPolicyRefusedError } from "../db/run-policy.js";
import { Maintenance } from "../db/maintenance.js";
import type { ArtifactStore } from "../tools/storage.js";
import { runDocumentStage, runDocuments } from "../pipeline/checkpoints.js";
import type { Stage } from "../pipeline/pipeline.js";
import { createStageExecution } from "../pipeline/stage-execution.js";
import { applyParseSource } from "../lib/parse-source.js";
import { resolvePolicy } from "../stages/pii-detect.js";
import { resolvePipelineWorkflowStageOrder } from "../temporal/pipeline-workflow-plan.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * Partial reprocess end to end on a migrated database: the worker seeds the
 * stages a restartFromStage / stageSubset run skips from the source document,
 * executes only the planned stages, and bills only those.
 */
const config = { workerDocConcurrency: 1, workerAdaptiveTuning: false } as Config;

let db: PGlite;
let server: PGLiteSocketServer;
let store: Store;
let sql: postgres.Sql<Record<string, unknown>>;

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@x');
    insert into organizations(id, name, slug, created_by_user_id, credit_balance_cents) values ('o1', 'Org', 'org', 'u1', 10000);
    insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W');
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  const port = served.port;
  store = new Store(`postgres://postgres@127.0.0.1:${port}/postgres`, 60_000, {
    poolMax: 1,
    workerSlots: { ttlMs: 60_000, globalCap: 0, defaultOrgSlots: 2 },
  });
  sql = (store as unknown as { sql: postgres.Sql<Record<string, unknown>> }).sql;
}, 120_000);

afterAll(async () => {
  await store?.close();
  await server?.stop();
  await db?.close();
});

beforeEach(async () => {
  await sql`delete from usage_events`;
  await sql`delete from document_chunks`;
  await sql`delete from document_pages`;
  await sql`delete from document_run_stage_states`;
  await sql`delete from documents`;
  await sql`delete from project_runs`;
});

/** A completed source run whose document went through every enabled stage. */
async function seedSourceRun(pipeline: PipelineFeatures) {
  const artifacts = {
    "src:markdown": "s3://b/u1/run-src/markdown/src.md",
    "src:canonical-document": "s3://b/u1/run-src/canonical/src.json",
    "src:normalizedFormat": "pdf",
    "src:embeddings": "s3://b/u1/run-src/embeddings/src.json",
    "other:markdown": "s3://b/u1/run-src/markdown/other.md",
  };
  await sql`
    insert into project_runs (monthly_reservation_cents,id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts, total_documents, pages_total)
    values (100, 'run-src', 'o1', 'u1', 'w', 'bulk-upload', 'completed', 'completed', ${sql.json(pipeline as unknown as postgres.JSONValue)},
      ${sql.json(artifacts)}, 1, 2)
  `;
  await sql`
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
    values ('src', 'o1', 'u1', 'w', 'run-src', 'a.pdf', 'application/pdf', 'raw/a.pdf', 'completed', 2)
  `;
  for (const stage of compilePipelinePlan(pipeline).stageOrder) {
    await sql`
      insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, artifact_uri, stats, completed_at)
      values ('run-src', 'src', ${stage}, 'completed', 1, ${`s3://b/u1/run-src/${stage}/src`}, '{}'::jsonb, now())
    `;
  }
  await sql`insert into document_pages (id, document_id, run_id, user_id, page_number, text) values ('src-p1', 'src', 'run-src', 'u1', 1, 'page one')`;
  await sql`
    insert into document_chunks (id, document_id, run_id, user_id, chunk_index, text, page_number, parent_page_id)
    values ('src-000', 'src', 'run-src', 'u1', 0, 'prior chunk', 1, 'src-p1')
  `;
  await sql`
    insert into usage_events (id, user_id, run_id, provider, model, metric, amount, unit, cost_cents, metadata)
    values ('src-usage', 'u1', 'run-src', 'openai', 'vision', 'vision-tokens', 100, 'token', 5, '{}'::jsonb)
  `;
}

async function seedPartialRun(pipeline: PipelineFeatures, reusedFrom: string | null = "src") {
  await sql`
    insert into project_runs (monthly_reservation_cents,id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, pages_total)
    values (100, 'run-re', 'o1', 'u1', 'w', 'bulk-upload', 'queued', 'queued', ${sql.json(pipeline as unknown as postgres.JSONValue)}, 1, 2)
  `;
  await sql`update project_runs set execution_generation = 'test-generation' where id = 'run-re'`;
  await sql`
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count,
      previous_version_id, reused_from_document_id)
    values ('re', 'o1', 'u1', 'w', 'run-re', 'a.pdf', 'application/pdf', 'raw/a.pdf', 'queued', 2, 'src', ${reusedFrom})
  `;
}

/**
 * Fake stages for every pipeline stage; they log what they run and the inputs they read. The fake quarantine records a
 * parse decision as the real one does (lib/parse-source.ts): with `scannedCopy`, a copy under this run's own artifacts.
 */
function recordingStages(options: { scannedCopy?: boolean } = {}) {
  const executed: string[] = [];
  const inputs: Record<string, string | undefined> = {};
  const stages: Stage[] = pipelineStageOrder.map((name) => ({
    name,
    async run(state, signal) {
      executed.push(name);
      await runDocuments(state.documents, 1, async (document) => {
        const slot = name === "embed" ? `${document.id}:embeddings` : `${document.id}:${name}`;
        await runDocumentStage(state, document, name, slot, `${name} ready`, async () => {
          if (name === "quarantine") {
            const copy = options.scannedCopy ? { key: `u1/${state.run.id}/quarantine/${document.id}.scanned.pdf`, sha256: "c".repeat(64) } : null;
            const decision = { copy, scannedSha256: "a".repeat(64) };
            await state.store!.records.setDocumentParseSource(state.run.id, document.id, decision);
            applyParseSource(document, decision);
          }
          if (name === "embed") {
            inputs.embedMarkdown = state.artifactLedger.readDocument(document.id, "markdown");
            inputs.embedCanonical = state.artifactLedger.readDocument(document.id, "canonical-document");
            inputs.embedSourceKey = document.sourceKey;
            state.usageLedger.record({
              provider: "openai", model: "text-embedding-3-small", metric: "embedding-tokens",
              amount: 40, unit: "token", inputTokens: 40, costCents: 0.01,
              metadata: { documentId: document.id },
            });
            return { artifactUri: `s3://b/u1/${state.run.id}/embeddings/${document.id}.json` };
          }
          if (name === "index") inputs.indexEmbeddings = state.artifactLedger.readDocument(document.id, "embeddings");
          if (name === "page-index") inputs.pageIndexMarkdown = state.artifactLedger.readDocument(document.id, "markdown");
          return { artifactUri: `s3://b/u1/${state.run.id}/${name}/${document.id}` };
        }, signal);
      });
    },
  }));
  return { stages, executed, inputs };
}

/** Drives Stage Execution the way the documentPipeline workflow does. */
async function runWorkflow(stages: Stage[], pipeline: PipelineFeatures) {
  const stageOrder = resolvePipelineWorkflowStageOrder({ stageOrder: compilePipelinePlan(pipeline).stageOrder });
  const execution = createStageExecution({ store, stages, config });
  const runtime = { signal: new AbortController().signal, heartbeat: () => {}, attempt: 1, heartbeatIntervalMs: 3_600_000 };
  let { artifacts } = await execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: stageOrder.length });
  for (const stageName of stageOrder) {
    const result = await execution.runStage({ stageName, runId: "run-re", executionGeneration: "test-generation", totalStages: stageOrder.length, artifacts }, runtime);
    artifacts = { ...artifacts, ...result.artifacts };
  }
  await execution.completeRun({ runId: "run-re", executionGeneration: "test-generation" });
  return { stageOrder, artifacts };
}

describe("partial reprocess", () => {
  it("reindex (stageSubset embed+index) runs only embed and index on the source document's extraction", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    const pipeline = { ...defaultPipelineFeatures, stageSubset: ["embed", "index"] };
    await seedPartialRun(pipeline);
    const { stages, executed, inputs } = recordingStages();

    const { stageOrder, artifacts } = await runWorkflow(stages, pipeline);

    // Quarantine always re-runs (council R7-H1): parsers read only this run's own scan decision.
    expect(stageOrder).toEqual(["quarantine", "embed", "index"]);
    expect(executed).toEqual(["quarantine", "embed", "index"]);
    // embed reads the source document's extraction, re-keyed to the new document.
    expect(inputs.embedMarkdown).toBe("s3://b/u1/run-src/markdown/src.md");
    expect(inputs.embedCanonical).toBe("s3://b/u1/run-src/canonical/src.json");
    // index reads the embedding artifact embed wrote in this run, not the source's.
    expect(inputs.indexEmbeddings).toBe("s3://b/u1/run-re/embeddings/re.json");
    expect(artifacts["re:normalizedFormat"]).toBe("pdf");
    expect(Object.keys(artifacts).some((key) => key.startsWith("other:"))).toBe(false);
    // The seeded slots' file references are recorded for the new document (one batched seed, the delta writer).
    const refs = await sql<{ slot: string; uri: string; active: boolean }[]>`
      select slot, uri, active from document_artifact_refs where document_id = 're' and slot like 're:%' order by slot`;
    expect(refs.filter((ref) => ref.slot === "re:markdown" || ref.slot === "re:canonical-document")).toEqual([
      { slot: "re:canonical-document", uri: "s3://b/u1/run-src/canonical/src.json", active: true },
      { slot: "re:markdown", uri: "s3://b/u1/run-src/markdown/src.md", active: true },
    ]);
    expect(refs.some((ref) => ref.slot === "re:normalizedFormat")).toBe(false);

    // Skipped stages are checkpointed as reused; executed ones as this run's work.
    const states = await sql<{ stage_name: string; reused: boolean }[]>`
      select stage_name, coalesce((stats->>'reused')::boolean, false) as reused
      from document_run_stage_states where run_id = 'run-re' and document_id = 're'
    `;
    const byStage = new Map(states.map((row) => [row.stage_name, row.reused]));
    expect(byStage.get("extract-markdown")).toBe(true);
    expect(byStage.get("quarantine")).toBe(false);
    expect(byStage.get("embed")).toBe(false);
    expect(byStage.get("index")).toBe(false);

    // Only executed stages are billed: no usage copied from the source run, and
    // local compute only for embed and index.
    const usage = await sql<{ metric: string; stage: string | null; document: string | null }[]>`
      select metric, metadata->>'stage' as stage, metadata->>'documentId' as document from usage_events where run_id = 'run-re' order by metric, stage
    `;
    expect(usage.filter((row) => row.metric === "worker-stage").map((row) => row.stage).sort()).toEqual(["embed", "index", "quarantine"]);
    // A stage over one document measured that document's time: its compute events name it, and bill nothing more.
    expect(usage.filter((row) => row.metric === "worker-stage").map((row) => row.document)).toEqual(["re", "re", "re"]);
    expect(usage.map((row) => row.metric)).not.toContain("vision-tokens");
    expect(usage.filter((row) => row.metric === "embedding-tokens")).toHaveLength(1);

    const [run] = await sql<{ status: string }[]>`select status from project_runs where id = 'run-re'`;
    expect(run?.status).toBe("completed");
    // A reindex reused the source's extraction, so the new version keeps the source's ingest version (an old source
    // here: 0), plus the parse decision its own quarantine recorded; the run is not stamped as current output.
    const [stamp] = await sql<{ ingest_version: number; ingest_capabilities: string[] }[]>`
      select ingest_version, ingest_capabilities from documents where id = 're'`;
    expect(stamp).toEqual({ ingest_version: 0, ingest_capabilities: ["parseSourceDecision"] });
    const [runStamp] = await sql<{ ingest_version: number }[]>`select ingest_version from project_runs where id = 'run-re'`;
    expect(runStamp?.ingest_version).toBe(0);
    // The run start pinned evidence routing (v3) in the persisted run artifacts.
    expect(artifacts["run:vision-routing-version"]).toBe("v3");
    const [pinned] = await sql<{ version: string | null }[]>`
      select artifacts->>'run:vision-routing-version' as version from project_runs where id = 'run-re'`;
    expect(pinned?.version).toBe("v3");
  }, 60_000);

  it("restartFromStage reuses earlier stages' rows, including prior chunks when embed is skipped", async () => {
    const base = { ...defaultPipelineFeatures, indexVectors: false, pageIndex: true };
    await seedSourceRun(base);
    const pipeline = { ...base, restartFromStage: "page-index" };
    await seedPartialRun(pipeline);
    const { stages, executed, inputs } = recordingStages();

    await runWorkflow(stages, pipeline);

    expect(executed).toEqual(["quarantine", "page-index"]);
    expect(inputs.pageIndexMarkdown).toBe("s3://b/u1/run-src/markdown/src.md");
    const chunks = await sql<{ text: string; run_id: string }[]>`select text, run_id from document_chunks where document_id = 're'`;
    expect(chunks).toEqual([{ text: "prior chunk", run_id: "run-re" }]);
    // Copied chunks are complete at run start, so keyword search may serve them early.
    const [marked] = await sql<{ lexical: boolean }[]>`select lexical_searchable_at is not null as lexical from documents where id = 're'`;
    expect(marked?.lexical).toBe(true);

    // A delayed init may not mutate a terminal run, even with its original token.
    const plan = compilePipelinePlan(pipeline);
    const [ownership] = await sql`select execution_generation from project_runs where id = 'run-re'`;
    await expect(store.seedReusedStageOutputs("run-re", plan.reusedStages, { runId: "run-re", orgId: "o1", projectId: "w", executionGeneration: ownership!.execution_generation ?? undefined })).rejects.toThrow("ownership");
    expect(await sql`select id from document_chunks where document_id = 're'`).toHaveLength(1);
  }, 60_000);

  it("rejects reused-stage seeding by a superseded generation before any mutation", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    const pipeline = { ...defaultPipelineFeatures, restartFromStage: "page-index" };
    await seedPartialRun(pipeline);
    await sql`update project_runs set execution_generation = 'replacement' where id = 'run-re'`;
    const snapshot = async () => ({
      runs: await sql`select * from project_runs order by id`,
      documents: await sql`select * from documents order by id`,
      stages: await sql`select * from document_run_stage_states order by run_id, document_id, stage_name`,
      pages: await sql`select * from document_pages order by id`,
      chunks: await sql`select * from document_chunks order by id`,
    });
    const before = await snapshot();
    await expect(store.seedReusedStageOutputs("run-re", compilePipelinePlan(pipeline).reusedStages,
      { runId: "run-re", orgId: "o1", projectId: "w", executionGeneration: "test-generation" })).rejects.toThrow("ownership");
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it("a partial run re-runs quarantine and parses its own scanned copy, never the source run's copy or the original (council R7-H1)", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    await sql`update documents set parse_source_key = 'u1/run-src/quarantine/src.scanned.pdf', parse_source_sha256 = ${"a".repeat(64)}, parse_source_scan_version = 1 where id = 'src'`;
    const pipeline = { ...defaultPipelineFeatures, stageSubset: ["embed", "index"] };
    await seedPartialRun(pipeline);
    const { stages, inputs, executed } = recordingStages({ scannedCopy: true });

    await runWorkflow(stages, pipeline);

    expect(executed[0]).toBe("quarantine");
    expect(inputs.embedSourceKey).toBe("u1/run-re/quarantine/re.scanned.pdf");
    const [row] = await sql<{ parse_source_key: string | null; source_key: string; parse_source_scan_version: number | null }[]>`
      select parse_source_key, source_key, parse_source_scan_version from documents where id = 're'`;
    expect(row).toEqual({ parse_source_key: "u1/run-re/quarantine/re.scanned.pdf", source_key: "raw/a.pdf", parse_source_scan_version: 1 });
  }, 60_000);

  it("retention skips a source run while a partial run reuses it, and run start re-checks after a purge", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    await sql`update documents set parse_source_key = 'u1/run-src/quarantine/src.scanned.pdf', parse_source_sha256 = ${"b".repeat(64)}, parse_source_scan_version = 1 where id = 'src'`;
    await sql`update projects set artifact_retention_days = 1 where id = 'w'`;
    await sql`update project_runs set created_at = now() - interval '10 days' where id = 'run-src'`;
    const pipeline = { ...defaultPipelineFeatures, restartFromStage: "embed" };
    await seedPartialRun(pipeline);
    const deleted: string[] = [];
    const storage = { bucket: "b", deleteKeys: async (keys: string[]) => { deleted.push(...keys); } } as unknown as ArtifactStore;
    const purge = () => (new Maintenance(store.stageSql) as unknown as {
      purgeExpiredArtifacts(storage: ArtifactStore, batchSize: number): Promise<void>;
    }).purgeExpiredArtifacts(storage, 10);

    try {
      await purge();
      expect(deleted).toEqual([]);
      expect(await sql`select id from project_runs where artifacts_purged_at is not null`).toEqual([]);

      // Once the reusing run is terminal, retention proceeds as usual.
      await sql`update project_runs set status = 'failed' where id = 'run-re'`;
      await purge();
      expect(deleted).toContain("u1/run-src/markdown/src.md");
      // The scanned parse copy of an encrypted PDF (lib/parse-source.ts) goes with the run's artifacts.
      expect(deleted).toContain("u1/run-src/quarantine/src.scanned.pdf");

      // A run created before the purge finds the artifacts gone and fails clearly.
      await sql`update project_runs set status = 'queued' where id = 'run-re'`;
      const { stages, executed } = recordingStages();
      const execution = createStageExecution({ store, stages, config });
      await expect(execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 }))
        .rejects.toThrow(/purged by retention.*Reprocess every stage instead/);
      expect(executed).toEqual([]);
    } finally {
      await sql`update projects set artifact_retention_days = null where id = 'w'`;
    }
  }, 60_000);

  it("never reuses another organization's document as a source: the run start fails and copies nothing", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    await sql`insert into "user"(id, name, email) values ('u9', 'Z', 'z@example.com') on conflict do nothing`;
    await sql`insert into organizations(id, name, slug, created_by_user_id) values ('o9', 'Other', 'other', 'u9') on conflict do nothing`;
    await sql`update documents set org_id = 'o9' where id = 'src'`;
    const pipeline = { ...defaultPipelineFeatures, restartFromStage: "embed" };
    await seedPartialRun(pipeline);
    const { stages, executed } = recordingStages();
    const execution = createStageExecution({ store, stages, config });

    await expect(execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 })).rejects.toThrow(/has no source document/);
    expect(executed).toEqual([]);
    expect(await sql`select id from document_chunks where document_id = 're'`).toEqual([]);
    expect(await sql`select id from document_pages where document_id = 're'`).toEqual([]);
  }, 60_000);

  it("never reuses a same-organization document whose run belongs to another organization: no source, nothing copied", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    await sql`insert into "user"(id, name, email) values ('u9', 'Z', 'z@example.com') on conflict do nothing`;
    await sql`insert into organizations(id, name, slug, created_by_user_id) values ('o9', 'Other', 'other', 'u9') on conflict do nothing`;
    // A legacy mismatch: the document is this organization's, the run it points at is not. Written past the fence.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update project_runs set org_id = 'o9' where id = 'run-src'`;
    });
    // Standard privacy and PII off: the policy comparison alone would have admitted a missing source run.
    const pipeline = { ...defaultPipelineFeatures, restartFromStage: "embed" };
    await seedPartialRun(pipeline);
    const { stages, executed } = recordingStages();
    const execution = createStageExecution({ store, stages, config });

    await expect(execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 })).rejects.toThrow(/has no source document/);
    expect(executed).toEqual([]);
    const [target] = await sql<{ artifacts: Record<string, unknown> | null }[]>`select artifacts from project_runs where id = 'run-re'`;
    expect(Object.keys(target?.artifacts ?? {}).filter((key) => key.startsWith("re:"))).toEqual([]);
    expect(await sql`select id from document_chunks where document_id = 're'`).toEqual([]);
  }, 60_000);

  it("never reuses outputs of a source run whose privacy or PII policy does not cover this run's: the start fails and copies nothing", async () => {
    // The source ran under flag_for_review; the partial run carries the project's block_document.
    await seedSourceRun({ ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "flag_for_review" } });
    const pipeline = { ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "block_document" as const }, restartFromStage: "embed" };
    await seedPartialRun(pipeline);
    const { stages, executed } = recordingStages();
    const execution = createStageExecution({ store, stages, config });

    await expect(execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 }))
      .rejects.toThrow(/less strict privacy or PII policy.*Reprocess every stage instead/);
    expect(executed).toEqual([]);
    expect(await sql`select stage_name from document_run_stage_states where run_id = 'run-re'`).toEqual([]);
    expect(await sql`select id from document_chunks where document_id = 're'`).toEqual([]);
  }, 60_000);

  it("a queued run whose policy no longer covers its project's fails at start, not retried", async () => {
    const weak = { ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "flag_for_review" as const } };
    await seedPartialRun(weak, null);
    const before = await sql<{ pipeline: unknown }[]>`select pipeline from projects where id = 'w'`;
    await sql`update projects set pipeline = ${sql.json({ piiPolicy: { enabled: true, action: "block_document" } })} where id = 'w'`;
    try {
      const { stages, executed } = recordingStages();
      const execution = createStageExecution({ store, stages, config });
      const error = await execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 }).then(() => null, (caught: unknown) => caught);
      expect(error).toMatchObject({ type: "RunPolicyRefused", nonRetryable: true });
      expect(String((error as Error).message)).toMatch(/less strict than its project's/);
      expect(executed).toEqual([]);
    } finally {
      await sql`update projects set pipeline = ${sql.json((before[0]?.pipeline ?? {}) as postgres.JSONValue)} where id = 'w'`;
    }
  }, 60_000);

  it("a run already processing finishes under its admitted policy when the project tightens mid-run, and completion logs it", async () => {
    const weak = { ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "flag_for_review" as const } };
    await seedPartialRun(weak, null);
    const before = await sql<{ pipeline: unknown }[]>`select pipeline from projects where id = 'w'`;
    const warn = vi.spyOn(console, "warn");
    try {
      const { stages } = recordingStages();
      const stageOrder = resolvePipelineWorkflowStageOrder({ stageOrder: compilePipelinePlan(weak).stageOrder });
      const execution = createStageExecution({ store, stages, config });
      const runtime = { signal: new AbortController().signal, heartbeat: () => {}, attempt: 1, heartbeatIntervalMs: 3_600_000 };
      let { artifacts } = await execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: stageOrder.length });
      // Tightened after the run started: no per-stage check, the run is not failed.
      await sql`update projects set pipeline = ${sql.json({ piiPolicy: { enabled: true, action: "block_document" } })} where id = 'w'`;
      for (const stageName of stageOrder) {
        const result = await execution.runStage({ stageName, runId: "run-re", executionGeneration: "test-generation", totalStages: stageOrder.length, artifacts }, runtime);
        artifacts = { ...artifacts, ...result.artifacts };
      }
      await execution.completeRun({ runId: "run-re", executionGeneration: "test-generation" });
      const [run] = await sql<{ status: string }[]>`select status from project_runs where id = 'run-re'`;
      expect(run?.status).toBe("completed");
      expect(warn.mock.calls.some(([line]) => String(line).includes("metric=run_policy_tightened_mid_run run=run-re"))).toBe(true);
    } finally {
      warn.mockRestore();
      await sql`update projects set pipeline = ${sql.json((before[0]?.pipeline ?? {}) as postgres.JSONValue)} where id = 'w'`;
    }
  }, 60_000);

  it("a project policy this worker cannot rank is retried at start, never ended (an older worker during a rollout)", async () => {
    const weak = { ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "flag_for_review" as const } };
    await seedPartialRun(weak, null);
    const before = await sql<{ pipeline: unknown }[]>`select pipeline from projects where id = 'w'`;
    await sql`update projects set pipeline = ${sql.json({ piiPolicy: { enabled: true, action: "quarantine_forever" } })} where id = 'w'`;
    try {
      const { stages, executed } = recordingStages();
      const execution = createStageExecution({ store, stages, config });
      const error = await execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 }).then(() => null, (caught: unknown) => caught);
      // Not retried by the activity's short window: the workflow waits and starts it again for about a worker drain.
      expect(error).toMatchObject({ type: RUN_POLICY_UNRANKABLE_FAILURE });
      // The unrankable marker, never the full-reprocess refusal's.
      expect(String((error as Error).message)).toContain(DOCUMENT_FAILURE_MARKERS.policyUnrankable);
      expect(String((error as Error).message)).not.toContain(DOCUMENT_FAILURE_MARKERS.policyRefusedRun);
      expect(executed).toEqual([]);
      const [run] = await sql<{ status: string }[]>`select status from project_runs where id = 'run-re'`;
      expect(run?.status).not.toBe("failed");
    } finally {
      await sql`update projects set pipeline = ${sql.json((before[0]?.pipeline ?? {}) as postgres.JSONValue)} where id = 'w'`;
    }
  }, 60_000);

  it("a run naming a detector this worker does not know is never run, and loading it never drops the detector", async () => {
    // A newer API admitted it (the fence compares detector names as strings); this worker can't scan for the detector.
    const newer = { ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "block_document" as const,
      patterns: ["ssn", "mvidia-badge-id"] } } as unknown as PipelineFeatures;
    await seedPartialRun(newer, null);
    const loaded = await store.loadRun("run-re");
    expect(loaded.pipeline.piiPolicy.patterns).toContain("mvidia-badge-id");
    // The scan refuses rather than checking only the detectors it knows.
    expect(() => resolvePolicy(loaded.pipeline)).toThrow(/cannot detect: mvidia-badge-id/);
    const { stages, executed } = recordingStages();
    const execution = createStageExecution({ store, stages, config });
    const error = await execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 }).then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject({ type: RUN_POLICY_UNRANKABLE_FAILURE });
    expect(executed).toEqual([]);
  }, 60_000);

  it("a partial run whose project tightened after admission seeds nothing, even with a source under its own policy", async () => {
    const weak = { ...defaultPipelineFeatures, piiPolicy: { ...defaultPipelineFeatures.piiPolicy, enabled: true, action: "flag_for_review" as const } };
    await seedSourceRun(weak);
    const pipeline = { ...weak, restartFromStage: "embed" };
    await seedPartialRun(pipeline);
    const before = await sql<{ pipeline: unknown }[]>`select pipeline from projects where id = 'w'`;
    await sql`update projects set pipeline = ${sql.json({ piiPolicy: { enabled: true, action: "block_document" } })} where id = 'w'`;
    try {
      const { stages, executed } = recordingStages();
      const execution = createStageExecution({ store, stages, config });
      await expect(execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 }))
        .rejects.toMatchObject({ type: "RunPolicyRefused", nonRetryable: true });
      // The seeding transaction checks too, under the project lock, whoever calls it.
      await expect(store.seedReusedStageOutputs("run-re", compilePipelinePlan(pipeline).reusedStages,
        { runId: "run-re", orgId: "o1", projectId: "w", executionGeneration: "test-generation" })).rejects.toBeInstanceOf(RunPolicyRefusedError);
      expect(executed).toEqual([]);
      expect(await sql`select id from document_chunks where document_id = 're'`).toEqual([]);
      expect(await sql`select stage_name from document_run_stage_states where run_id = 'run-re'`).toEqual([]);
      const [doc] = await sql<{ lexical: boolean }[]>`select lexical_searchable_at is not null as lexical from documents where id = 're'`;
      expect(doc?.lexical).toBe(false);
    } finally {
      await sql`update projects set pipeline = ${sql.json((before[0]?.pipeline ?? {}) as postgres.JSONValue)} where id = 'w'`;
    }
  }, 60_000);

  it("fails the run start instead of running everything when no source document is linked", async () => {
    await seedSourceRun(defaultPipelineFeatures);
    const pipeline = { ...defaultPipelineFeatures, restartFromStage: "embed" };
    await seedPartialRun(pipeline, null);
    const { stages, executed } = recordingStages();
    const execution = createStageExecution({ store, stages, config });

    await expect(execution.startRun({ runId: "run-re", executionGeneration: "test-generation", totalStages: 2 })).rejects.toThrow(/has no source document/);
    expect(executed).toEqual([]);
  }, 60_000);
});
