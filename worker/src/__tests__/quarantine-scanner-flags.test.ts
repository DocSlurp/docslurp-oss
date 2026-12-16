import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultPipelineFeatures } from "@docslurp/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Config } from "../config.js";
import type { Document, ProjectRun } from "../models.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { sha256Bytes } from "../sandbox/source-integrity.js";
import { QuarantineStage, quarantineSourceEvidence } from "../stages/quarantine.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { memoryCheckpointStore } from "../pipeline/checkpoint-store-memory.js";

// Authored EICAR test string: the industry-standard harmless test file every engine reports as infected.
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function fixture(extra: Document[] = []) {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DOCSLURP_SERVICE_PROFILE", "development");
  const dir = await mkdtemp(join(tmpdir(), "quarantine-scanner-flags-")); dirs.push(dir);
  const sources = new Map([["report.txt", Buffer.from("Quarterly revenue up 12% on strong demand")], ["eicar.txt", Buffer.from(EICAR)]]);
  const now = new Date();
  const documents: Document[] = [...sources].map(([filename, bytes]) => ({
    id: filename, userId: "u", runId: "run", filename, mimeType: "text/plain", sourceKey: filename, sourceSha256: sha256Bytes(bytes),
    parseSourceDecision: "unscanned-allowed", status: "queued", extractionMode: "hybrid", pageCount: 1, createdAt: now, updatedAt: now,
  }));
  for (const document of extra) { documents.push(document); sources.set(document.sourceKey, Buffer.from("other")); }
  const run: ProjectRun = { id: "run", orgId: "org-a", projectId: "project", userId: "u", kind: "bulk-upload", status: "processing", stage: "quarantine",
    totalDocuments: documents.length, processedDocuments: 0, pagesTotal: documents.length, pagesProcessed: 0, spentCents: 0,
    pipeline: { ...defaultPipelineFeatures }, error: null, stats: {}, artifacts: {}, claimId: null, createdAt: now, updatedAt: now };
  const state = WorkflowState.create(run, documents);
  state.docConcurrency = 2;
  const store = memoryCheckpointStore({
    startDocumentStage: vi.fn(async () => {}), completeDocumentStage: vi.fn(async () => {}), failDocumentStage: vi.fn(async () => {}),
    updateProgress: vi.fn(async () => {}), appendEvent: vi.fn(async () => {}),
  });
  for (const document of documents) store.records.add(document.id, { runId: run.id, orgId: run.orgId });
  state.bindStore(store);
  let sequence = 0;
  const artifacts = new Map<string, Record<string, unknown>>();
  const storage = {
    downloadSourceToTempFile: async (key: string) => { const p = join(await mkdtemp(join(dir, "doc-")), `${sequence++}-${key}`); await writeFile(p, sources.get(key)!); return p; },
    putArtifactJson: async (key: string, payload: Record<string, unknown>) => { artifacts.set(key, payload); },
    uri: (key: string) => `s3://test/${key}`,
  } as unknown as ArtifactStore;
  // The scanner double reports what clamd reports for these bytes; the real stage, refusal and checkpoint code run.
  const sessions: Array<{ scanned: string[] }> = [];
  const current = new AsyncLocalStorage<{ scanned: string[] }>();
  const verdict = async (p: string) => ({ status: (await readFile(p, "utf8")) === EICAR ? "infected" : "clean", engine: "clamdscan", signature: "Eicar-Test-Signature", databaseStatus: "fresh", healthWarnings: [] });
  const batches: string[][] = [];
  const runner = {
    scanForMalware: vi.fn(async (p: string) => {
      current.getStore()?.scanned.push(p);
      return { ...(await verdict(p)), timings: { leaseMs: 3, execMs: 5, batchSize: 1, vm: { stagingMs: 1, commandMs: 3, controlMs: 1 } } };
    }),
    // One command for the batch, one verdict per file in order (the real mapping is tested in scanner-scan.test.ts).
    scanForMalwareBatch: vi.fn(async (items: Array<{ source: string }>) => {
      batches.push(items.map((item) => item.source));
      return await Promise.all(items.map(async (item) => ({ ...(await verdict(item.source)), timings: { leaseMs: 7, execMs: 11, batchSize: items.length, vm: { stagingMs: 3, commandMs: 5, controlMs: 2 } } })));
    }),
    withMalwareScanner: vi.fn(async (fn: () => Promise<unknown>) => {
      const session = { scanned: [] as string[] };
      sessions.push(session);
      return await current.run(session, fn);
    }),
  } as unknown as CommandRunner;
  const config = { quarantineEnabled: true, quarantineFailOpenOnToolMissing: false, quarantineMaxArchiveEntries: 10, quarantineMaxArchiveDepth: 3,
    quarantineMaxTotalUncompressedBytes: 1 << 20, quarantineMaxSingleEntryBytes: 1 << 20, quarantineMaxExpansionRatio: 10 } as Config;
  return { state, stage: new QuarantineStage(runner, storage, config), runner, sessions, batches, artifacts };
}

describe("quarantine scanner flags", () => {
  it.each([
    ["both off", "off", "off", 0],
    ["snapshot, batching off (one scan command per document)", "on", "off", 2],
    ["batch without snapshot (ignored)", "off", "on", 0],
  ])("EICAR is refused and never reaches extraction or indexing: %s", async (_label, snapshot, batch, scannerSessions) => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", snapshot);
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH", batch);
    const f = await fixture();
    await f.stage.run(f.state);
    expect(f.state.documentStage("eicar.txt", "quarantine")?.status).toBe("failed");
    expect(f.state.documentStage("report.txt", "quarantine")?.status).toBe("completed");
    // Later stages (extract, embed, index) work only on healthy documents: the infected one is never searchable.
    expect(healthyDocuments(f.state).map((document) => document.id)).toEqual(["report.txt"]);
    // Snapshot off: the stage never opens a scanner session (exactly today's path).
    expect(f.runner.withMalwareScanner).toHaveBeenCalledTimes(scannerSessions);
    expect(f.sessions.every((session) => session.scanned.length === 1)).toBe(true);
    expect(f.batches).toEqual([]);
  });

  it("batching on (default): one scan command for the run's files; one infected file in the batch quarantines only that file", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "on");
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS", "1000");
    const now = new Date();
    const extra = ["notes.txt", "memo.txt"].map((name): Document => ({ id: name, userId: "u", runId: "run", filename: name, mimeType: "text/plain",
      sourceKey: name, sourceSha256: sha256Bytes(Buffer.from("other")), parseSourceDecision: "unscanned-allowed", status: "queued",
      extractionMode: "hybrid", pageCount: 1, createdAt: now, updatedAt: now }));
    const f = await fixture(extra);
    f.state.docConcurrency = 4;
    await f.stage.run(f.state);
    // All four documents' uploads went out in one command, never one scan each.
    expect(f.batches).toHaveLength(1);
    expect(f.batches[0]).toHaveLength(4);
    expect(f.runner.scanForMalware).not.toHaveBeenCalled();
    expect(f.state.documentStage("eicar.txt", "quarantine")?.status).toBe("failed");
    for (const id of ["report.txt", "notes.txt", "memo.txt"]) expect(f.state.documentStage(id, "quarantine")?.status).toBe("completed");
    expect(healthyDocuments(f.state).map((document) => document.id).sort()).toEqual(["memo.txt", "notes.txt", "report.txt"]);
  });

  const extras = (n: number) => Array.from({ length: n }, (_, i): Document => { const now = new Date(); return { id: `x${i}.txt`, userId: "u", runId: "run", filename: `x${i}.txt`, mimeType: "text/plain",
    sourceKey: `x${i}.txt`, sourceSha256: sha256Bytes(Buffer.from("other")), parseSourceDecision: "unscanned-allowed", status: "queued", extractionMode: "hybrid", pageCount: 1, createdAt: now, updatedAt: now }; });

  it("DOCSLURP_QUARANTINE_CONCURRENCY=16 batches more than WORKER_DOC_CONCURRENCY (4) files in one command", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "on");
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS", "1000");
    vi.stubEnv("DOCSLURP_QUARANTINE_CONCURRENCY", "16");
    const f = await fixture(extras(10));
    f.state.docConcurrency = 4;
    await f.stage.run(f.state);
    expect(f.batches).toHaveLength(1);
    expect(f.batches[0]).toHaveLength(12);
  });

  it("without DOCSLURP_QUARANTINE_CONCURRENCY (or with an invalid one) the batch stays at the document concurrency", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "on");
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS", "1000");
    vi.stubEnv("DOCSLURP_QUARANTINE_CONCURRENCY", "999");
    const f = await fixture(extras(10));
    f.state.docConcurrency = 4;
    await f.stage.run(f.state);
    expect(Math.max(...f.batches.map((b) => b.length))).toBe(4);
    expect(f.batches.flat()).toHaveLength(12);
  });

  it("reports scan sub-timings in the stage stats without leaking timings into QuarantineArtifact JSON (DD-3)", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "on");
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS", "1000");
    const batched = await fixture(extras(2));
    batched.state.docConcurrency = 4;
    await batched.stage.run(batched.state);
    const stats = batched.state.documentStage("x0.txt", "quarantine")?.stats as Record<string, number>;
    expect(stats).toMatchObject({
      quarantineScanLeaseMs: 7, quarantineScanExecMs: 11, quarantineScanBatchSize: 4,
      quarantineScanVmStagingMs: 3, quarantineScanVmCommandMs: 5, quarantineScanVmControlMs: 2,
    });
    expect(stats.quarantineScanBatchWaitMs).toBeGreaterThanOrEqual(0);
    expect(stats.quarantineScanChecksMs).toBeGreaterThanOrEqual(0);
    expect(stats.quarantineParallelOverlapMs).toBeGreaterThanOrEqual(0);
    for (const artifact of batched.artifacts.values()) {
      expect("timings" in (artifact.malwareScan as Record<string, unknown>)).toBe(false);
    }

    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH", "off");
    const single = await fixture();
    await single.stage.run(single.state);
    expect(single.state.documentStage("report.txt", "quarantine")?.stats).toMatchObject({
      quarantineScanLeaseMs: 3, quarantineScanExecMs: 5, quarantineScanBatchSize: 1,
      quarantineScanVmStagingMs: 1, quarantineScanVmCommandMs: 3, quarantineScanVmControlMs: 1,
    });
    expect(single.state.documentStage("report.txt", "quarantine")?.stats).not.toHaveProperty("quarantineScanBatchWaitMs");
    for (const artifact of single.artifacts.values()) {
      expect("timings" in (artifact.malwareScan as Record<string, unknown>)).toBe(false);
    }
  });

  it("flushes a small run immediately when DOCSLURP_QUARANTINE_CONCURRENCY exceeds documents.length, and bypasses batching at concurrency=1 (DD-6)", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "on");
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS", "1000");
    vi.stubEnv("DOCSLURP_QUARANTINE_CONCURRENCY", "16");
    const small = await fixture(extras(2)); // 4 docs total, concurrency 16
    const started = performance.now();
    await small.stage.run(small.state);
    expect(performance.now() - started).toBeLessThan(500);
    expect(small.batches).toHaveLength(1);
    expect(small.batches[0]).toHaveLength(4);

    vi.stubEnv("DOCSLURP_QUARANTINE_CONCURRENCY", "1");
    const serial = await fixture(extras(1)); // 3 docs total, concurrency 1
    await serial.stage.run(serial.state);
    expect(serial.batches).toEqual([]);
    expect(serial.runner.scanForMalwareBatch).not.toHaveBeenCalled();
    expect(serial.runner.scanForMalware).toHaveBeenCalledTimes(3);
  });

  it("quarantineSourceEvidence returns full sizeBytes while keeping only the 1 KiB header slice (DD-5)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "quarantine-evidence-size-"));
    dirs.push(dir);
    const file = join(dir, "big.bin");
    const payload = Buffer.alloc(10_000, 0x41);
    await writeFile(file, payload);
    const evidence = await quarantineSourceEvidence(file);
    expect(evidence.bytes.length).toBe(1024);
    expect(evidence.sizeBytes).toBe(10_000);
  });
});
