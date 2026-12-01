import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  GATED_FEATURES, piiWholeDocumentServable, piiWithholding, publicRunStage, QUARANTINE_RELEASE_STAGE as SHARED_RELEASE,
  QUARANTINE_SCAN_STAGE as SHARED_SCAN, quarantineReasonOf, scanVerdictServable, scanVerdictServableSql,
} from "@docslurp/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Config } from "../config.js";
import { pageRenderWithheld } from "../deferred/render-page.js";
import { resolveWorkerCapabilities } from "../db/worker-capabilities.js";
import { Store } from "../db/store.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import { recordedVerdictGate } from "../pipeline/first-pass-gate.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import { QuarantineStage } from "../stages/quarantine.js";
import { QuarantineReleaseStage, QuarantineScanStage } from "../stages/quarantine-scan.js";
import { resolvePipelineWorkflowStageOrder } from "../temporal/pipeline-workflow-plan.js";
import { planConcurrentQuarantine, QUARANTINE_RELEASE_STAGE, QUARANTINE_SCAN_STAGE } from "../temporal/quarantine-concurrent.js";
import { WORKFLOW_STAGE_ORDER } from "../temporal/workflow-stage-order.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";
import type { CommandRunner, MalwareScanResult } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";

describe("concurrent quarantine: workflow plan and replay", () => {
  it("histories without the recorded input plan nothing and keep the legacy stage order", () => {
    expect(planConcurrentQuarantine([...WORKFLOW_STAGE_ORDER], {})).toBeNull();
    expect(planConcurrentQuarantine([...WORKFLOW_STAGE_ORDER], { quarantineConcurrent: false })).toBeNull();
    // The internal stages are never plan stages: the legacy fallback order (and so old histories' commands) is unchanged.
    expect(WORKFLOW_STAGE_ORDER as readonly string[]).not.toContain(QUARANTINE_SCAN_STAGE);
    expect(WORKFLOW_STAGE_ORDER as readonly string[]).not.toContain(QUARANTINE_RELEASE_STAGE);
    expect(resolvePipelineWorkflowStageOrder({}, () => true)).toEqual([...WORKFLOW_STAGE_ORDER]);
  });

  it("starts the scan after quarantine and awaits it before the first publishing stage", () => {
    const order = ["quarantine", "format-detect", "split-pages", "extract-markdown", "pii-detect", "embed", "index"];
    expect(planConcurrentQuarantine(order, { quarantineConcurrent: true })).toEqual({ startAfterIndex: 0, awaitBefore: "pii-detect" });
    expect(planConcurrentQuarantine(["quarantine", "format-detect", "page-embed", "embed"], { quarantineConcurrent: true })?.awaitBefore).toBe("page-embed");
    expect(planConcurrentQuarantine(["quarantine", "format-detect", "extract-markdown"], { quarantineConcurrent: true })?.awaitBefore).toBeNull();
    expect(planConcurrentQuarantine(["format-detect", "embed"], { quarantineConcurrent: true })).toBeNull();
  });

  it("names the same internal stages as the shared contract and reports them publicly as quarantine", () => {
    expect(QUARANTINE_SCAN_STAGE).toBe(SHARED_SCAN);
    expect(QUARANTINE_RELEASE_STAGE).toBe(SHARED_RELEASE);
    expect(publicRunStage(QUARANTINE_SCAN_STAGE)).toBe("quarantine");
    expect(publicRunStage(QUARANTINE_RELEASE_STAGE)).toBe("quarantine");
  });

  it("is a gated feature advertised only with the workflow host and the schema", async () => {
    expect(GATED_FEATURES.find((feature) => feature.capability === "workflow.quarantine-concurrent")?.flag).toBe("DOCSLURP_QUARANTINE_CONCURRENT");
    const base = { creditLeasesActive: async () => false, lexicalColumnPresent: async () => false };
    expect(await resolveWorkerCapabilities({ ...base, scanVerdictColumn: async () => true })).not.toContain("workflow.quarantine-concurrent");
    expect(await resolveWorkerCapabilities({ ...base, scanVerdictColumn: async () => false, quarantineConcurrentWorkflow: () => true })).not.toContain("workflow.quarantine-concurrent");
    expect(await resolveWorkerCapabilities({ ...base, scanVerdictColumn: async () => true, quarantineConcurrentWorkflow: () => true })).toContain("workflow.quarantine-concurrent");
  });
});

describe("concurrent quarantine: serving gate", () => {
  it("serves only a null (sequential) or clean verdict; anything else, or a verdict not selected, is refused", () => {
    expect(scanVerdictServable(null)).toBe(true);
    expect(scanVerdictServable("clean")).toBe(true);
    for (const value of ["pending", "refused", undefined, "CLEAN", 1]) expect(scanVerdictServable(value)).toBe(false);
    expect(scanVerdictServableSql("d")).toBe("(d.scan_verdict is null or d.scan_verdict = 'clean')");
    expect(() => scanVerdictServableSql("d; drop table x")).toThrow();
  });

  it("withholds every page, image and whole-document artifact before a clean verdict", () => {
    for (const scanVerdict of ["pending", "refused"]) {
      expect(piiWithholding({ status: "completed", metadata: {}, scanVerdict })).toEqual({ scope: "document", reason: "malware-scan-not-clean" });
      expect(piiWholeDocumentServable({ status: "completed", pii: null, piiPolicy: null, piiDetectCompleted: true, scanVerdict })).toBe(false);
      expect(pageRenderWithheld({ status: "completed", metadata: {}, withheld: false, scan_verdict: scanVerdict }, 1)).toBe(true);
    }
    expect(piiWithholding({ status: "completed", metadata: {}, scanVerdict: "clean" })).toEqual({ scope: "none" });
    expect(piiWholeDocumentServable({ status: "completed", pii: null, piiPolicy: null, piiDetectCompleted: true, scanVerdict: null })).toBe(true);
    expect(pageRenderWithheld({ status: "completed", metadata: {}, withheld: false, scan_verdict: null }, 1)).toBe(false);
  });
});

let db: PGlite;
let server: PGLiteSocketServer;
let url: string;
let dir: string;

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const sources = new Map<string, Buffer>([
  ["k-clean", Buffer.from("Quarterly revenue up 12% on strong demand; the team opens the London office in March.\n")],
  ["k-malware", Buffer.from(`Launch checklist for the new region.\n${EICAR}\n`)],
  ["k-error", Buffer.from("Customer go-live notes: the rollout finished a week early.\n")],
  ["k-unscanned", Buffer.from("Earnings beat: margins widened for the third quarter running.\n")],
]);

beforeAll(async () => {
  dir = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "quarantine-concurrent-"));
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@example.com');
    insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'Org', 'org', 'u1');
    insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W');
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation)
      values (100, 'run-c', 'o1', 'u1', 'w', 'upload', 'processing', 'quarantine', '{}', 4, null);
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, created_at)
      values ('d-clean', 'o1', 'u1', 'w', 'run-c', 'q3.txt', 'text/plain', 'k-clean', 'processing', 1, '2026-01-01'),
             ('d-malware', 'o1', 'u1', 'w', 'run-c', 'launch.txt', 'text/plain', 'k-malware', 'processing', 1, '2026-01-02'),
             ('d-error', 'o1', 'u1', 'w', 'run-c', 'golive.txt', 'text/plain', 'k-error', 'processing', 1, '2026-01-03'),
             ('d-unscanned', 'o1', 'u1', 'w', 'run-c', 'earnings.txt', 'text/plain', 'k-unscanned', 'processing', 1, '2026-01-04');
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  url = `postgres://postgres@127.0.0.1:${served.port}/postgres`;
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await db?.close();
  await rm(dir, { recursive: true, force: true });
});

const config = { quarantineEnabled: true, quarantineFailOpenOnToolMissing: false, quarantineMaxArchiveEntries: 10, quarantineMaxArchiveDepth: 3,
  quarantineMaxTotalUncompressedBytes: 1 << 20, quarantineMaxSingleEntryBytes: 1 << 20, quarantineMaxExpansionRatio: 10 } as Config;

function scanResult(status: MalwareScanResult["status"], signature: string | null = null): MalwareScanResult {
  return { status, engine: "clamscan", available: true, signature, databaseStatus: "fresh", databaseUpdatedAt: null, databaseAgeHours: 0,
    databaseSource: null, healthWarnings: [], stdout: "", stderr: status === "error" ? "scanner crashed" : "", exitCode: status === "error" ? 2 : 0 };
}

describe("concurrent quarantine: stages against the real schema", () => {
  it("defers the scan, keeps a malware document's outputs from publishing, refuses scan errors and unanswered scans", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "off");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new Store(url, 60_000, { poolMax: 1 });
    const objects = new Map<string, unknown>();
    const deleted: string[] = [];
    let sequence = 0;
    const storage = {
      bucket: "test",
      downloadSourceToTempFile: async (key: string) => {
        const file = path.join(await mkdtemp(path.join(dir, `${sequence++}-`)), key);
        await writeFile(file, sources.get(key)!);
        return file;
      },
      putArtifactJson: async (key: string, value: unknown) => { objects.set(key, value); },
      getJson: async (key: string) => { if (!objects.has(key)) throw new Error("missing"); return objects.get(key); },
      deleteKeys: async (keys: string[]) => { deleted.push(...keys); },
      uri: (key: string) => `s3://test/${key}`,
    } as unknown as ArtifactStore;
    const scanned: string[] = [];
    const runner = {
      scanForMalware: async (file: string) => {
        const name = path.basename(file);
        scanned.push(name);
        if (name === "k-malware") return scanResult("infected", "Eicar-Test-Signature");
        if (name === "k-error") return scanResult("error");
        return scanResult("clean");
      },
      decryptPdfForScan: async () => { throw new Error("no encrypted PDF here"); },
    } as unknown as CommandRunner;
    try {
      const state = await loadRunState(store, "run-c", { totalStages: 1 });
      state.docConcurrency = 4;
      state.quarantineConcurrent = true;

      // 1. Inspection only: no scan, every accepted document pending, each with a parse decision so extraction can run.
      await new QuarantineStage(runner, storage, config).run(state);
      expect(scanned).toEqual([]);
      for (const id of ["d-clean", "d-malware", "d-error", "d-unscanned"]) expect(state.documentStage(id, "quarantine")?.status).toBe("completed");
      const pending = await db.query<{ id: string; scan_verdict: string; parse_source_sha256: string | null }>(`select id, scan_verdict, parse_source_sha256 from documents where run_id = 'run-c' order by id`);
      expect(pending.rows.every((row) => row.scan_verdict === "pending" && row.parse_source_sha256)).toBe(true);

      // The first pass never publishes a pending (or refused) document.
      await db.exec(`update documents set scan_verdict = 'refused' where id = 'd-unscanned'`);
      expect(await recordedVerdictGate.awaitClean({ state, documentId: "d-unscanned", quarantineEnabled: true })).toBe(false);
      await db.exec(`update documents set scan_verdict = 'pending' where id = 'd-unscanned'`);

      // 2. Extraction writes servable outputs while the scan has not answered (simulated rows and artifacts).
      await db.exec(`
        insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate)
          values ('p-clean', 'd-clean', 'run-c', 'u1', 1, 'revenue up', 2), ('p-malware', 'd-malware', 'run-c', 'u1', 1, 'launch', 1),
                 ('p-error', 'd-error', 'run-c', 'u1', 1, 'go-live', 1), ('p-unscanned', 'd-unscanned', 'run-c', 'u1', 1, 'earnings', 1);
      `);
      for (const id of ["d-clean", "d-malware", "d-error", "d-unscanned"]) state.artifactLedger.recordDocument(id, "markdown", `s3://test/runs/run-c/markdown/${id}.md`);

      // 3. The scan beside extraction. d-unscanned's scan never answers (its activity failed): it is left out here.
      const unscanned = state.documents.find((document) => document.id === "d-unscanned")!;
      state.documents = state.documents.filter((document) => document !== unscanned);
      await new QuarantineScanStage(runner, storage, config).run(state);
      state.documents.push(unscanned);
      expect(scanned.sort()).toEqual(["k-clean", "k-error", "k-malware"]);
      expect(state.documentStage("d-clean", QUARANTINE_SCAN_STAGE)?.status).toBe("completed");
      const malwareError = state.documentStage("d-malware", QUARANTINE_SCAN_STAGE)?.error;
      expect(malwareError).toMatch(/^quarantined \[malware-detected\]/);
      expect(quarantineReasonOf(malwareError)).toBeTruthy();
      expect(state.documentStage("d-error", QUARANTINE_SCAN_STAGE)?.error).toMatch(/malware-scan-error/);

      // 4. Release, before the first publishing stage: only the clean document goes on; refused ones lose their outputs.
      await new QuarantineReleaseStage(storage, config).run(state);
      expect(state.documentStage("d-unscanned", QUARANTINE_RELEASE_STAGE)?.status).toBe("failed");
      expect(healthyDocuments(state).map((document) => document.id)).toEqual(["d-clean"]);
      const after = await db.query<{ id: string; scan_verdict: string; parse_source_sha256: string | null; pages: number }>(`
        select d.id, d.scan_verdict, d.parse_source_sha256, (select count(*)::int from document_pages p where p.document_id = d.id) as pages
        from documents d where d.run_id = 'run-c' order by d.id`);
      expect(Object.fromEntries(after.rows.map((row) => [row.id, [row.scan_verdict, row.parse_source_sha256 !== null, row.pages]]))).toEqual({
        "d-clean": ["clean", true, 1],
        "d-error": ["refused", false, 0],
        "d-malware": ["refused", false, 0],
        "d-unscanned": ["refused", false, 0],
      });
      expect(deleted.sort()).toEqual(["runs/run-c/markdown/d-error.md", "runs/run-c/markdown/d-malware.md", "runs/run-c/markdown/d-unscanned.md"]);

      // 5. Serving: only the clean document passes the SQL gate every reader applies.
      const servable = await db.query<{ id: string }>(`select d.id from documents d where d.run_id = 'run-c' and ${scanVerdictServableSql("d")} order by d.id`);
      expect(servable.rows.map((row) => row.id)).toEqual(["d-clean"]);
      expect(await recordedVerdictGate.awaitClean({ state, documentId: "d-clean", quarantineEnabled: true })).toBe(true);
      // A refusal never turns back into clean.
      expect(await store.records.setDocumentScanVerdict("run-c", "d-malware", "clean", ["pending"])).toBe(false);
    } finally {
      await store.close();
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
