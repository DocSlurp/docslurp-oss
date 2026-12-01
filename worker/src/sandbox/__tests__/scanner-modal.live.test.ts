import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runWithPerfContext } from "../../lib/perf-context.js";
import modal, { canaryPayload, type ModalConfig } from "../providers/modal/index.js";
import { runWithSandboxScope, SandboxSessionScope, closeSandboxQuietly } from "../session-context.js";
import { setDefaultParserSandbox } from "../startup.js";
import type { ParserSandboxProvider } from "../types.js";
import { CommandRunner } from "../../tools/runner.js";
import { encryptedZipCanary, nestedZipCanary } from "../../tools/clamd-policy.js";

/**
 * Live Modal check of the scanner snapshot path (Q1) against the per-command path it replaces. Runs only with
 * DOCSLURP_SCANNER_LIVE_IMAGE_ID (a Modal image with clamav, clamav-daemon, python3 and util-linux), MODAL_TOKEN_ID,
 * MODAL_TOKEN_SECRET and DOCSLURP_SCANNER_LIVE_SIGS (a directory with main/daily/bytecode .cvd). Timings are appended to
 * DOCSLURP_SCANNER_LIVE_OUT when set.
 */
const imageId = process.env.DOCSLURP_SCANNER_LIVE_IMAGE_ID;
const sigs = process.env.DOCSLURP_SCANNER_LIVE_SIGS;
const live = Boolean(imageId && sigs && process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET);

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const PDF = "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";

async function record(row: Record<string, unknown>): Promise<void> {
  const out = process.env.DOCSLURP_SCANNER_LIVE_OUT;
  console.log(JSON.stringify(row));
  if (out) await appendFile(out, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
}

(live ? describe : describe.skip)("scanner snapshot on live Modal", () => {
  vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });
  const env = { ...process.env };
  let dir: string;
  const config = {
    tokenId: process.env.MODAL_TOKEN_ID!, tokenSecret: process.env.MODAL_TOKEN_SECRET!,
    app: process.env.DOCSLURP_MODAL_APP ?? "docslurp-quarantine-latency-probe-sbx",
    image: "unused", imageId, cpu: 2, memoryMb: 4096, sessionTimeoutSeconds: 300,
    vmsPerActivity: 4, vmsPerWorker: 8, vmIdleSeconds: 20, scannerRegions: ["us"],
  } as ModalConfig;
  const provider = modal as unknown as ParserSandboxProvider<ModalConfig>;
  const runner = new CommandRunner();

  beforeAll(async () => {
    process.env.NODE_ENV = "production";
    process.env.DOCSLURP_CLAMAV_DB_DIR = sigs;
    process.env.DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS = "72";
    setDefaultParserSandbox({ provider: provider as unknown as ParserSandboxProvider, config: config as unknown as Record<string, unknown>, isolation: { filesystem: true, network: "full", processes: true, location: "remote" }, tools: ["clamscan", "clamdscan", "python3"] });
    dir = await mkdtemp(path.join(tmpdir(), "docslurp-scanner-live-"));
  });
  afterAll(async () => {
    setDefaultParserSandbox(undefined);
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });

  const inContext = <T>(orgId: string, documentId: string, fn: () => Promise<T>) => runWithPerfContext({
    runId: "live-run", documentId, orgId, scope: "document", stageName: "quarantine", pushPerformance: () => {}, pushUsage: () => {},
  }, fn);

  async function file(name: string, body: string): Promise<string> {
    const p = path.join(dir, name);
    await writeFile(p, body);
    return p;
  }

  it("before: the per-command path (version check and clamscan in a fresh activity session)", async () => {
    process.env.DOCSLURP_QUARANTINE_SCAN_SNAPSHOT = "off";
    for (const [name, body, expected] of [["a.pdf", PDF, "clean"], ["eicar.txt", EICAR, "infected"], ["b.pdf", PDF, "clean"]] as const) {
      const source = await file(name, body);
      const scope = new SandboxSessionScope(() => provider.openSession(config, { activityId: "live-before" }));
      const started = Date.now();
      const result = await runWithSandboxScope(scope, () => inContext("org-a", name, () => runner.scanForMalware(source)));
      const scanMs = Date.now() - started;
      await closeSandboxQuietly(() => scope.close(), "live-before");
      await record({ arm: "before-per-command", file: name, status: result.status, engine: result.engine, ms: scanMs, databaseStatus: result.databaseStatus });
      expect(result.status).toBe(expected);
    }
  });

  it("Q1 (warm reuse by default): restored scanner VMs shared across documents; EICAR infected, PDF clean; freshness from the host header", async () => {
    process.env.DOCSLURP_QUARANTINE_SCAN_SNAPSHOT = "on";
    const coldStart = Date.now();
    let first = true;
    for (const [name, body, expected] of [["a.pdf", PDF, "clean"], ["eicar.txt", EICAR, "infected"], ["b.pdf", PDF, "clean"], ["c.pdf", PDF, "clean"]] as const) {
      const source = await file(name, body);
      const started = Date.now();
      const result = await inContext("org-a", name, () => runner.withMalwareScanner(() => runner.scanForMalware(source)));
      await record({ arm: first ? "Q1-cold-includes-snapshot-build" : "Q1-warm", file: name, status: result.status, engine: result.engine, ms: Date.now() - started, databaseStatus: result.databaseStatus, signature: result.signature });
      first = false;
      expect(result.status).toBe(expected);
      if (expected === "infected") expect(result.signature).toMatch(/Eicar/i);
      expect(result.databaseStatus).toBe("fresh");
    }
    await record({ arm: "Q1-total", ms: Date.now() - coldStart });
  });

  it("warm reuse vs one restore per document; integrity check false positives; drain leaves no sandbox running", async () => {
    process.env.DOCSLURP_QUARANTINE_SCAN_SNAPSHOT = "on";
    const error = vi.spyOn(console, "error");
    const log = vi.spyOn(console, "log");
    const docs = 6;
    const count = (pattern: string) => log.mock.calls.filter(([line]) => String(line).includes(pattern)).length;
    const perArm: Record<string, { restores: number; recycles: number }> = {};
    for (const reuse of ["off", "on"] as const) {
      process.env.DOCSLURP_QUARANTINE_SCANNER_REUSE = reuse;
      const [restoresBefore, recyclesBefore] = [count("status=scanner-vm-restored"), count("status=scanner-vm-recycled")];
      for (let i = 0; i < docs; i++) {
        const source = await file(`${reuse}-${i}.pdf`, i === 2 ? EICAR : PDF);
        const started = Date.now();
        const result = await inContext(i % 2 ? "org-b" : "org-a", `${reuse}-${i}`, () => runner.withMalwareScanner(() => runner.scanForMalware(source)));
        await record({ arm: `reuse-${reuse}`, doc: i, status: result.status, ms: Date.now() - started, exitCode: result.exitCode, stderr: result.stderr?.slice(0, 300), stdout: result.stdout?.slice(0, 300) });
        expect(result.status).toBe(i === 2 ? "infected" : "clean");
      }
      perArm[reuse] = { restores: count("status=scanner-vm-restored") - restoresBefore, recycles: count("status=scanner-vm-recycled") - recyclesBefore };
      await record({ arm: `reuse-${reuse}-vms`, ...perArm[reuse] });
    }
    // Reuse: one restore and no recycle across every sequential scan (council #602 r2 M-D).
    expect(perArm.on).toEqual({ restores: 1, recycles: 0 });
    // Real detections through the name allowlist on the reused VM (council #602 r3 M-1): an encrypted ZIP is unscannable,
    // a ZIP nested past MaxRecursion is a limit detection; neither recycles the VM.
    const recyclesBefore = count("status=scanner-vm-recycled");
    for (const [name, body, expected, signature] of [["enc.zip", encryptedZipCanary(), "unscannable", /Heuristics\.Encrypted/], ["nested.zip", nestedZipCanary(), "infected", /Heuristics\.Limits\.Exceeded/]] as const) {
      const source = path.join(dir, name);
      await writeFile(source, body);
      const started = Date.now();
      const result = await inContext("org-c", name, () => runner.withMalwareScanner(() => runner.scanForMalware(source)));
      await record({ arm: "detections", file: name, status: result.status, signature: result.signature, ms: Date.now() - started });
      expect(result.status).toBe(expected);
      expect(result.signature).toMatch(signature);
    }
    // Every canary wrapper shape is detected by real clamd under a loaded-set name (council #602 r4 L-5).
    for (const shape of [0, 1, 2]) {
      const source = path.join(dir, `canary-${shape}.${shape === 2 ? "pdf" : "zip"}`);
      await writeFile(source, canaryPayload(shape));
      const result = await inContext("org-c", `canary-${shape}`, () => runner.withMalwareScanner(() => runner.scanForMalware(source)));
      await record({ arm: "canary-shape", shape, status: result.status, signature: result.signature });
      expect(result.status).toBe("infected");
    }
    expect(count("status=scanner-vm-recycled") - recyclesBefore).toBe(0);
    const integrity = error.mock.calls.filter(([line]) => String(line).includes("scanner-vm-integrity"));
    const restores = log.mock.calls.filter(([line]) => String(line).includes("status=scanner-vm-restored")).length;
    await record({ arm: "integrity", falsePositives: integrity.map(([line]) => String(line)), restores });
    expect(integrity).toHaveLength(0);
    await provider.drain!();
    // Every VM of the app is gone once drain returns (Modal may report a terminate a few seconds late).
    const { ModalClient } = await import("modal");
    const client = new ModalClient({ tokenId: config.tokenId, tokenSecret: config.tokenSecret });
    let running: string[] = [];
    try {
      const app = await client.apps.fromName(config.app);
      for (let attempt = 0; attempt < 10; attempt++) {
        running = [];
        for await (const sandbox of client.sandboxes.list({ appId: app.appId })) running.push(sandbox.sandboxId);
        if (!running.length) break;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    } finally {
      client.close();
    }
    await record({ arm: "after-drain", running: running.length });
    expect(running).toEqual([]);
    error.mockRestore();
    log.mockRestore();
  });

  it("shared scanner session: another document and another organization scan on it; the restored VM is network-blocked", async () => {
    process.env.DOCSLURP_QUARANTINE_SCAN_SNAPSHOT = "on";
    const log = vi.spyOn(console, "log");
    const [first, second] = await Promise.all([file("one.pdf", PDF), file("two.pdf", PDF)]);
    const results = await inContext("org-a", "doc-one", () => runner.withMalwareScanner(async () => {
      const status = (await runner.scanForMalware(first)).status;
      const refuse = (orgId: string, documentId: string) => inContext(orgId, documentId, () => runner.scanForMalware(second)).then(() => "ran", (error: unknown) => (error as Error).message);
      return { status, otherDocument: await refuse("org-a", "doc-two"), otherOrg: await refuse("org-b", "doc-one") };
    }));
    // The root egress check ran on the restored VM and found no route out (council L1).
    const restored = log.mock.calls.filter(([line]) => String(line).includes("status=scanner-vm-restored egress=blocked"));
    log.mockRestore();
    await record({ arm: "shared-session", ...results, egressChecks: restored.length });
    expect(results.status).toBe("clean");
    // No per-document or per-organization binding (AGENTS.md, owner 2026-11-17): both scan, each with its own result.
    expect(results.otherDocument).toBe("ran");
    expect(results.otherOrg).toBe("ran");
    expect(restored.length).toBeGreaterThanOrEqual(1);
  });
});
