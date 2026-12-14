import { afterEach, describe, expect, it, vi } from "vitest";

import { earlyClamScanBudgetMs, inspectAndScanConcurrently, scanDocumentForQuarantine } from "../lib/quarantine.js";
import { inspectQuarantineBytes } from "../lib/quarantine-bytes.js";
import { SandboxInfrastructureError, SandboxRunError } from "../sandbox/types.js";
import type { MalwareScanResult } from "../tools/runner.js";
import { clamScanBudgetMs } from "../tools/clam-limits.js";

const policy = { quarantineFailOpenOnToolMissing: false, quarantineMaxArchiveEntries: 1000, quarantineMaxArchiveDepth: 10, quarantineMaxTotalUncompressedBytes: 1e9, quarantineMaxSingleEntryBytes: 1e9, quarantineMaxExpansionRatio: 1000 } as never;
const clean = { databaseStatus: "current", databaseUpdatedAt: null, databaseAgeHours: null, databaseSource: null, healthWarnings: [], engine: "clamscan", available: true, status: "clean", signature: null, stdout: "", stderr: "", exitCode: 0 } as unknown as MalwareScanResult;
const infected: MalwareScanResult = { ...clean, status: "infected", signature: "Eicar-Test-Signature", exitCode: 1 };
const limitTimeout: MalwareScanResult = { ...clean, status: "infected", signature: "Heuristics.Limits.Exceeded.MaxScanTime", exitCode: 1 };
const scanError: MalwareScanResult = { ...clean, status: "error", signature: null, exitCode: 2 };
const unscannable: MalwareScanResult = { ...clean, status: "unscannable", signature: "Heuristics.Encrypted.PDF", exitCode: 1 };
const pdf = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF\n");
const encryptedPdf = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer << /Encrypt 2 0 R >>\n%%EOF\n");
const inspect = (bytes: Buffer, name = "a.pdf") => inspectQuarantineBytes(bytes, name, policy);
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => { vi.restoreAllMocks(); });

describe("inspectAndScanConcurrently", () => {
  it("starts the inspection and the raw scan at the same time", async () => {
    const events: string[] = [];
    const result = await inspectAndScanConcurrently({
      bytes: pdf.length,
      inspect: async () => { events.push("inspect:start"); await tick(60); events.push("inspect:end"); return inspect(pdf); },
      scan: async () => { events.push("scan:start"); await tick(60); events.push("scan:end"); return clean; }
    });
    expect(events.slice(0, 2).sort()).toEqual(["inspect:start", "scan:start"]);
    expect(result.earlyMalwareScan).toEqual({ budgetMs: earlyClamScanBudgetMs(pdf.length), result: clean });
    // Each phase kept its own duration; the overlap is what was saved.
    expect(result.inspectionMs).toBeGreaterThanOrEqual(50);
    expect(result.scanMs).toBeGreaterThanOrEqual(50);
    expect(result.wallMs).toBeLessThan(result.inspectionMs + result.scanMs - 30);
  });

  it("fails closed when the inspection fails although the scan is clean, cancels the scan and leaves no unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    let scanSignal: AbortSignal | undefined;
    let scanSettled = false;
    try {
      await expect(inspectAndScanConcurrently({
        bytes: pdf.length,
        inspect: async () => { await tick(5); throw new Error("inspection vm failed"); },
        scan: async (signal) => { scanSignal = signal; await tick(40); scanSettled = true; return clean; }
      })).rejects.toThrow("inspection vm failed");
      expect(scanSettled).toBe(true); // awaited, not left running behind the caller
      expect(scanSignal?.aborted).toBe(true);
      await tick(20);
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off("unhandledRejection", unhandled); }
  });

  it("fails closed when the scan fails although the inspection succeeds, and cancels the inspection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    let inspectSignal: AbortSignal | undefined;
    try {
      await expect(inspectAndScanConcurrently({
        bytes: pdf.length,
        inspect: async (signal) => { inspectSignal = signal; await tick(30); return inspect(pdf); },
        scan: async () => { await tick(5); throw new Error("scanner vm failed"); }
      })).rejects.toThrow("scanner vm failed");
      expect(inspectSignal?.aborted).toBe(true);
      await tick(20);
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off("unhandledRejection", unhandled); }
  });

  it("settles both when both fail (inspection's error wins) and when the caller aborts", async () => {
    await expect(inspectAndScanConcurrently({
      bytes: 10,
      inspect: async () => { throw new Error("inspect boom"); },
      scan: async () => { throw new Error("scan boom"); }
    })).rejects.toThrow("inspect boom");
    const controller = new AbortController();
    let inner: AbortSignal | undefined;
    const waits = (signal: AbortSignal | undefined) => new Promise<never>((_, reject) => { inner = signal; signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
    const pending = inspectAndScanConcurrently({ bytes: 10, signal: controller.signal, inspect: waits, scan: (signal) => waits(signal) });
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow();
    expect(inner?.aborted).toBe(true);
  });

  it("rethrows scan's SandboxInfrastructureError when scan fails first and inspect rejects on abort (DD-1)", async () => {
    const infraErr = new SandboxInfrastructureError("modal scanner queue is full");
    const result = inspectAndScanConcurrently({
      bytes: pdf.length,
      inspect: (signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new SandboxRunError("modal sandbox command aborted")), { once: true });
      }),
      scan: async () => { await tick(5); throw infraErr; }
    });
    const caught = await result.catch((err: unknown) => err);
    expect(caught).toBe(infraErr);
    expect(caught).toBeInstanceOf(SandboxInfrastructureError);
  });

  it("rejects immediately when the outer signal is already aborted without starting inspect or scan", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller already cancelled"));
    const inspectFn = vi.fn(async () => inspect(pdf));
    const scanFn = vi.fn(async () => clean);
    await expect(inspectAndScanConcurrently({
      bytes: pdf.length,
      signal: controller.signal,
      inspect: inspectFn,
      scan: scanFn
    })).rejects.toThrow("caller already cancelled");
    expect(inspectFn).not.toHaveBeenCalled();
    expect(scanFn).not.toHaveBeenCalled();
  });
});

async function judge(bytes: Buffer, early: { budgetMs: number; result: MalwareScanResult }, over: { filename?: string; declaredMimeType?: string; sizeBytes?: number; decrypt?: (source: string, dir: string) => Promise<unknown>; rescan?: MalwareScanResult | (() => MalwareScanResult) } = {}) {
  const scans: number[] = [];
  const runner = {
    scanForMalware: async (_source: string, _signal: unknown, budget: number) => { scans.push(budget); return typeof over.rescan === "function" ? over.rescan() : over.rescan ?? clean; },
    decryptPdfForScan: over.decrypt ?? (async () => ({ status: "not-encrypted", encrypted: false, ms: 1 }))
  };
  const inspection = inspect(bytes, over.filename ?? "a.pdf");
  // The fixture is a minimal stand-in: what is under test is the stage's decrypt-after-clean-scan path, not the structure check.
  if (inspection.pdf) inspection.pdf.encryptConflict = false;
  const artifact = await scanDocumentForQuarantine({
    documentId: "d", filename: over.filename ?? "a.pdf", declaredMimeType: over.declaredMimeType ?? "application/pdf", bytes, ...(over.sizeBytes !== undefined ? { sizeBytes: over.sizeBytes } : {}), tempFile: "/tmp/none",
    runner: runner as never, policy, inspection, earlyMalwareScan: early
  });
  return { artifact, scans, runner };
}

describe("scanDocumentForQuarantine with an early raw scan", () => {
  const early = (result: MalwareScanResult) => ({ budgetMs: earlyClamScanBudgetMs(pdf.length), result });

  it("accepts a clean document without scanning the upload again", async () => {
    const { artifact, scans } = await judge(pdf, early(clean));
    expect(artifact.decision).toBe("accepted");
    expect(scans).toEqual([]);
  });

  it("still quarantines an infected upload although the inspection succeeded", async () => {
    const { artifact, scans } = await judge(pdf, early(infected));
    expect(artifact.decision).toBe("quarantined");
    expect(artifact.malwareScan.status).toBe("infected");
    expect(artifact.reasons.some((reason) => reason.severity === "error")).toBe(true);
    expect(scans).toEqual([]);
  });

  it("still refuses an unscannable upload", async () => {
    const { artifact } = await judge(pdf, early(unscannable), { rescan: unscannable });
    expect(artifact.decision).toBe("quarantined");
  });

  it("still fails closed on a mime mismatch with a clean scan", async () => {
    const { artifact } = await judge(pdf, early(clean), { filename: "a.docx", declaredMimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    expect(artifact.mimeMismatch).toBe(true);
    expect(artifact.decision).toBe("quarantined");
    expect(artifact.reasons.map((reason) => reason.code)).toContain("mime-mismatch");
  });

  it("still decrypts an encrypted PDF whose raw scan was clean and scans the plaintext copy", async () => {
    const decrypt = vi.fn(async (_source: string, dir: string) => {
      const { writeFile } = await import("node:fs/promises");
      const output = `${dir}/decrypted.pdf`;
      await writeFile(output, pdf);
      return { status: "decrypted", path: output, bytes: pdf.length, ms: 2, encrypted: true };
    });
    const { artifact, scans } = await judge(encryptedPdf, { budgetMs: earlyClamScanBudgetMs(encryptedPdf.length), result: clean }, { decrypt });
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(scans).toHaveLength(1); // only the decrypted copy; the upload's scan came from the early result
    expect(artifact.pdfDecryption?.status).toBe("decrypted");
    expect(artifact.pdfDecryption?.malwareScan?.status).toBe("clean");
    expect(artifact.decision).toBe("accepted");
  });

  it("quarantines an encrypted PDF whose decrypted copy is infected", async () => {
    const decrypt = async (_source: string, dir: string) => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(`${dir}/decrypted.pdf`, pdf);
      return { status: "decrypted", path: `${dir}/decrypted.pdf`, bytes: pdf.length, ms: 2, encrypted: true };
    };
    const { artifact } = await judge(encryptedPdf, { budgetMs: earlyClamScanBudgetMs(encryptedPdf.length), result: clean }, { decrypt, rescan: infected });
    expect(artifact.decision).toBe("quarantined");
    expect(artifact.pdfDecryption?.malwareScan?.status).toBe("infected");
  });

  it("never decrypts when the raw scan was not clean", async () => {
    const decrypt = vi.fn(async () => ({ status: "failed", reason: "x", ms: 1 }));
    const { artifact } = await judge(encryptedPdf, { budgetMs: earlyClamScanBudgetMs(encryptedPdf.length), result: infected }, { decrypt });
    expect(decrypt).not.toHaveBeenCalled();
    expect(artifact.decision).toBe("quarantined");
  });

  it("rescans with the full budget on MaxScanTime limit alert or scan error, but not on real malware or encrypted unscannable (DD-2)", async () => {
    const pages = 20_000;
    const big = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from("/Type /Page\n".repeat(pages))]);
    const earlyBudget = earlyClamScanBudgetMs(big.length);
    const full = clamScanBudgetMs({ bytes: big.length, pages });
    expect(full).toBeGreaterThan(earlyBudget);

    // Heuristics.Limits.Exceeded.MaxScanTime maps to status "infected" but MUST rescan under the larger page budget.
    const fromLimit = await judge(big, { budgetMs: earlyBudget, result: limitTimeout }, { rescan: clean });
    expect(fromLimit.scans).toEqual([full]);
    expect(fromLimit.artifact.malwareScan.status).toBe("clean");

    // Transient scan error under a smaller budget also rescans with the full budget.
    const fromError = await judge(big, { budgetMs: earlyBudget, result: scanError }, { rescan: clean });
    expect(fromError.scans).toEqual([full]);
    expect(fromError.artifact.malwareScan.status).toBe("clean");

    // A final verdict (real malware or deterministic encrypted refusal) stands without a rescan.
    const finalInfected = await judge(big, { budgetMs: earlyBudget, result: infected });
    expect(finalInfected.scans).toEqual([]);
    expect(finalInfected.artifact.decision).toBe("quarantined");

    const finalEncrypted = await judge(big, { budgetMs: earlyBudget, result: unscannable });
    expect(finalEncrypted.scans).toEqual([]);
    expect(finalEncrypted.artifact.decision).toBe("quarantined");
  });

  it("uses sizeBytes (not 1 KiB header bytes.length) for scanBudgetMs under vmOnlyParsing (DD-5)", async () => {
    const pages = 20_000;
    const big = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from("/Type /Page\n".repeat(pages))]);
    const headerOnly = big.subarray(0, 1024);
    const earlyBudget = earlyClamScanBudgetMs(big.length);
    const full = clamScanBudgetMs({ bytes: big.length, pages });
    expect(full).toBeGreaterThan(earlyBudget);
    const inspection = inspect(big, "big.pdf");
    const scans: number[] = [];
    const artifact = await scanDocumentForQuarantine({
      documentId: "d",
      filename: "big.pdf",
      declaredMimeType: "application/pdf",
      bytes: headerOnly,
      sizeBytes: big.length,
      tempFile: "/tmp/none",
      runner: {
        scanForMalware: async (_source: string, _signal: unknown, budget: number) => { scans.push(budget); return clean; },
        decryptPdfForScan: async () => ({ status: "not-encrypted", encrypted: false, ms: 1 })
      } as never,
      policy,
      inspection,
      earlyMalwareScan: { budgetMs: earlyBudget, result: limitTimeout }
    });
    expect(scans).toEqual([full]);
    expect(artifact.malwareScan.status).toBe("clean");
  });

  it("strips timings from both artifact.malwareScan and artifact.pdfDecryption.malwareScan (DD-3)", async () => {
    const decrypt = async (_source: string, dir: string) => {
      const { writeFile } = await import("node:fs/promises");
      const output = `${dir}/decrypted.pdf`;
      await writeFile(output, pdf);
      return { status: "decrypted", path: output, bytes: pdf.length, ms: 2, encrypted: true };
    };
    const earlyWithTimings: MalwareScanResult = { ...clean, timings: { batchWaitMs: 10, leaseMs: 20, execMs: 30, batchSize: 4 } };
    const copyWithTimings: MalwareScanResult = { ...clean, timings: { leaseMs: 5, execMs: 15, batchSize: 1 } };
    const { artifact } = await judge(encryptedPdf, { budgetMs: earlyClamScanBudgetMs(encryptedPdf.length), result: earlyWithTimings }, { decrypt, rescan: copyWithTimings });
    expect(artifact.decision).toBe("accepted");
    expect("timings" in artifact.malwareScan).toBe(false);
    expect(artifact.pdfDecryption?.malwareScan).toBeDefined();
    expect("timings" in artifact.pdfDecryption!.malwareScan!).toBe(false);
  });
});
