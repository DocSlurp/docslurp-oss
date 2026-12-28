import { createHash } from "node:crypto";
import { Queue, type ModalClient } from "modal";
import { describe, expect, it, vi } from "vitest";

import {
  modalScannerRegistryName,
  pickScannerRegistryRecord,
  quarantineScannerReuseEnabled,
  quarantineScannerVmMaxScans,
  SCANNER_REGISTRY_TTL_MS,
  scannerRegistryPartition,
  scannerRegistryRecord,
  clamOutputNamesValid,
  parseScannerIntegrity,
  scannerIntegrityChanged,
  scannerIntegrityArgv,
  signatureNameHashes,
  knownDetectionName,
} from "../sandbox/providers/modal/scanner.js";
import path from "node:path";
import type { SandboxSession, ScannerSessionSpec } from "../sandbox/types.js";
import { ScannerSessionPool, type ScannerCandidate } from "./scanner-pool.js";

function candidate(hash: string, version = 1, signatureTimeMs = Date.now()) {
  const release = vi.fn(async () => {});
  return { staged: { dir: `/tmp/${hash}`, hash: hash.padEnd(64, "0"), release }, header: { version, signatureTimeMs }, release } satisfies ScannerCandidate & { release: unknown };
}

function harness(overrides: { fresh?: (header: ScannerCandidate["header"]) => boolean; prepare?: (spec: ScannerSessionSpec) => Promise<void>; maxAgeMs?: number; now?: () => number } = {}) {
  const opened: ScannerSessionSpec[] = [];
  const closed: string[] = [];
  const pool = new ScannerSessionPool({
    openSession: async (spec) => {
      opened.push(spec);
      return { providerId: "fake", isolation: { filesystem: true, network: "none", processes: true, location: "remote" }, close: async () => { closed.push(spec.signatureSetHash); } } as unknown as SandboxSession;
    },
    fresh: overrides.fresh ?? (() => true),
    ...(overrides.prepare ? { prepare: overrides.prepare } : {}),
    maxAgeMs: overrides.maxAgeMs ?? 60_000,
    ...(overrides.now ? { now: overrides.now } : {}),
    log: () => {},
  });
  return { pool, opened, closed };
}

describe("scanner session pool (warm reuse)", () => {
  it("shares one session across documents of one signature set and releases the extra staged copies", async () => {
    const { pool, opened } = harness();
    const one = candidate("a");
    const two = candidate("a");
    const first = pool.acquire(one);
    const second = pool.acquire(two);
    expect(second.entry).toBe(first.entry);
    await first.entry.scope.get();
    expect(opened).toHaveLength(1);
    expect(one.release).not.toHaveBeenCalled();
    expect(two.release).toHaveBeenCalled();
    await first.release();
    await second.release();
  });

  it("a session-level failure retires the session: no new document gets it, and it closes after its last document", async () => {
    const { pool, closed } = harness();
    const one = candidate("a");
    const a = pool.acquire(one);
    const b = pool.acquire(candidate("a"));
    await a.entry.scope.get();
    await a.release(true);
    expect(closed).toEqual([]);
    expect(pool.retiredInUse).toBe(1);
    const c = pool.acquire(candidate("a"));
    expect(c.entry).not.toBe(a.entry);
    await b.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toHaveLength(1);
    expect(one.release).toHaveBeenCalled();
    expect(pool.retiredInUse).toBe(0);
    await c.release();
  });

  it("release is idempotent: a double release never closes a session another document holds (L8)", async () => {
    const { pool, closed } = harness();
    const a = pool.acquire(candidate("a"));
    const b = pool.acquire(candidate("a"));
    await a.entry.scope.get();
    await pool.drain();
    await a.release();
    await a.release();
    expect(closed).toEqual([]);
    await b.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toHaveLength(1);
  });

  it("a failed open retires the session at once (M1)", async () => {
    let fail = true;
    const pool = new ScannerSessionPool({
      openSession: async () => { if (fail) { fail = false; throw new Error("no capacity"); } return { close: async () => {} } as unknown as SandboxSession; },
      fresh: () => true, maxAgeMs: 60_000, log: () => {},
    });
    const a = pool.acquire(candidate("a"));
    await expect(a.entry.scope.get()).rejects.toThrow(/no capacity/);
    expect(a.entry.retired).toBe(true);
    const b = pool.acquire(candidate("a"));
    expect(b.entry).not.toBe(a.entry);
    await expect(b.entry.scope.get()).resolves.toBeDefined();
  });

  it("r2 M-A: after drain no session opens: acquire refuses (retryable) and releases the staged copy", async () => {
    const { pool, opened } = harness();
    await pool.drain();
    const late = candidate("a");
    expect(() => pool.acquire(late)).toThrow(/draining/);
    expect(late.release).toHaveBeenCalled();
    expect(opened).toHaveLength(0);
  });

  it("drain retires the current session and closes it when idle", async () => {
    const { pool, closed } = harness();
    const a = pool.acquire(candidate("a"));
    await a.entry.scope.get();
    await a.release();
    await pool.drain();
    expect(closed).toHaveLength(1);
    expect(pool.active).toBeUndefined();
  });

  it("a staged copy whose removal fails never rejects a release (L1)", async () => {
    const { pool } = harness();
    const bad = candidate("a");
    bad.staged.release = vi.fn(async () => { throw new Error("rm failed"); });
    const a = pool.acquire(bad);
    await a.entry.scope.get();
    await pool.drain();
    await expect(a.release()).resolves.toBeUndefined();
  });

  it("a session takes no new document after its maximum age", async () => {
    let now = 0;
    const { pool } = harness({ maxAgeMs: 1000, now: () => now });
    const a = pool.acquire(candidate("a"));
    await a.release();
    now = 1000;
    const b = pool.acquire(candidate("a"));
    expect(b.entry).not.toBe(a.entry);
    await b.release();
  });

  it("a session whose signatures aged out while serving is retired (L4)", async () => {
    let fresh = true;
    const { pool } = harness({ fresh: () => fresh });
    const a = pool.acquire(candidate("a"));
    fresh = false;
    const b = pool.acquire(candidate("a"));
    expect(a.entry.retired).toBe(true);
    expect(b.entry).not.toBe(a.entry);
  });

  it("an older signature set never displaces or prepares against the newer one serving (L3)", async () => {
    const prepare = vi.fn(async () => {});
    const { pool } = harness({ prepare });
    const a = pool.acquire(candidate("b", 5));
    const older = candidate("a", 4);
    expect(pool.acquire(older).entry).toBe(a.entry);
    expect(prepare).not.toHaveBeenCalled();
    expect(older.release).toHaveBeenCalled();
  });

  it("stale current signatures are never served while a new set builds: the new set opens at once", async () => {
    let fresh = true;
    const { pool } = harness({ fresh: (header) => fresh || header.version === 2, prepare: async () => {} });
    const a = pool.acquire(candidate("a"));
    fresh = false;
    const b = pool.acquire(candidate("b", 2));
    expect(b.entry).not.toBe(a.entry);
    expect(b.entry.spec.expectedVersion).toBe(2);
    expect(a.entry.retired).toBe(true);
  });

  it("one background build at a time, and the current set serves until it is ready", async () => {
    let finish!: () => void;
    const prepare = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { pool } = harness({ prepare });
    const a = pool.acquire(candidate("a"));
    const extra = candidate("b", 2);
    expect(pool.acquire(candidate("b", 2)).entry).toBe(a.entry);
    expect(pool.acquire(extra).entry).toBe(a.entry);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(extra.release).toHaveBeenCalled();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const b = pool.acquire(candidate("b", 2));
    expect(b.entry).not.toBe(a.entry);
    expect(a.entry.retired).toBe(true);
  });

  it("a failed background build backs off exponentially (L2) and alerts after repeated failures", async () => {
    let now = 0;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = vi.fn(async () => { throw new Error("build failed api key=syntheticCredential"); });
    const { pool } = harness({ prepare, now: () => now, maxAgeMs: 3_600_000 });
    const a = pool.acquire(candidate("a"));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    pool.acquire(candidate("b", 2)); await settle();
    // Within the 60 s backoff: no retry, however many documents arrive.
    for (let i = 0; i < 5; i++) expect(pool.acquire(candidate("b", 2)).entry).toBe(a.entry);
    expect(prepare).toHaveBeenCalledTimes(1);
    now = 60_000; pool.acquire(candidate("b", 2)); await settle();
    expect(prepare).toHaveBeenCalledTimes(2);
    now = 60_000 + 119_999; pool.acquire(candidate("b", 2)); await settle();
    expect(prepare).toHaveBeenCalledTimes(2);
    now = 60_000 + 120_000; pool.acquire(candidate("b", 2)); await settle();
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("failures=3"));
    expect(error.mock.calls.flat().join(" ")).toContain("build failed");
    expect(error.mock.calls.flat().join(" ")).not.toContain("syntheticCredential");
    error.mockRestore();
  });
});

describe("scanner settings and registry records", () => {
  it("reuse is on by default and off only when asked", () => {
    expect(quarantineScannerReuseEnabled({})).toBe(true);
    for (const off of ["off", "0", "false", "no"]) expect(quarantineScannerReuseEnabled({ DOCSLURP_QUARANTINE_SCANNER_REUSE: off })).toBe(false);
    expect(quarantineScannerReuseEnabled({ DOCSLURP_QUARANTINE_SCANNER_REUSE: "on" })).toBe(true);
  });

  it("bounds the scans per VM, falling back to the default on a bad value", () => {
    expect(quarantineScannerVmMaxScans({})).toBe(50);
    expect(quarantineScannerVmMaxScans({ DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS: "5" })).toBe(5);
    expect(quarantineScannerVmMaxScans({ DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS: "0" })).toBe(50);
    expect(quarantineScannerVmMaxScans({ DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS: "-1" })).toBe(50);
  });

  it("names the registry, or none when off, and refuses a malformed name", () => {
    expect(modalScannerRegistryName({})).toBe("docslurp-scanner-snapshots-development");
    expect(modalScannerRegistryName({ NODE_ENV: "production" })).toBe("docslurp-scanner-snapshots-production");
    expect(modalScannerRegistryName({ NODE_ENV: "production", DOCSLURP_ENVIRONMENT: "staging" })).toBe("docslurp-scanner-snapshots-staging");
    expect(modalScannerRegistryName({ DOCSLURP_MODAL_SCANNER_REGISTRY: "off" })).toBeUndefined();
    expect(() => modalScannerRegistryName({ DOCSLURP_MODAL_SCANNER_REGISTRY: "bad name/" })).toThrow(/REGISTRY/);
  });

  it("keeps signed epoch milliseconds through the installed Modal queue codec", async () => {
    // Exercise the real serializer with only the network transport replaced.
    let value: Uint8Array | undefined;
    const queue = new Queue({ cpClient: {
      queuePut: async (request: { values: Uint8Array[] }) => { value = request.values[0]; },
      queueNextItems: async () => ({ items: [{ entryId: "1", value }] }),
    } } as unknown as ModalClient, "test");
    const now = 1_800_000_000_123;
    const secret = "s".repeat(40);
    const signed = scannerRegistryRecord(secret, "scope", "key", "sn-1", "0".repeat(64), now);
    await queue.put(signed);
    const item = (await queue.iterate().next()).value;
    const pick = (record: unknown, at = now) => pickScannerRegistryRecord(secret, "scope", [record], "key", at);
    expect(pick(item)?.builtAt).toBe(now);
    expect(pick(item, now + SCANNER_REGISTRY_TTL_MS + 1)).toBeUndefined();
    expect(pick(item, now - 3_600_001)).toBeUndefined();
    expect(pick({ ...item, mac: undefined })).toBeUndefined();
    expect(pick(Object.create(item))).toBeUndefined();
    expect(pick(Object.assign([], item))).toBeUndefined();
    expect(pick({ ...item, extra: true })).toEqual(pick(item));
    for (const builtAt of ["1".repeat(16), now | 0, String(now + 1), "0" + now, now + "ms", [String(now)], null]) {
      expect(pick({ ...item, builtAt })).toBeUndefined();
    }
  });

  it("picks the newest record for exactly the key, ignoring other keys, malformed, expired and unrestorable ones", () => {
    const now = 10 * SCANNER_REGISTRY_TTL_MS;
    const secret = "s".repeat(40);
    const scope = "queue-prod|main";
    const listing = "0".repeat(64);
    const forged = { ...scannerRegistryRecord(secret, scope, "k", "sn-forged", listing, now), snapshotId: "sn-swapped" };
    const records = [
      scannerRegistryRecord(secret, scope, "k", "sn-old", listing, now - 1000),
      scannerRegistryRecord(secret, scope, "k", "sn-new", listing, now - 10),
      scannerRegistryRecord(secret, scope, "other", "sn-other", listing, now),
      scannerRegistryRecord(secret, scope, "k", "sn-expired", listing, now - SCANNER_REGISTRY_TTL_MS - 1),
      scannerRegistryRecord("w".repeat(40), scope, "k", "sn-wrong-key", listing, now),
      forged,
      { v: 2, key: "k", snapshotId: "sn-unsigned", builtAt: String(now), listing },
      { v: 1, key: "k", snapshotId: "sn-v1", builtAt: now },
      "garbage",
      null,
    ];
    expect(pickScannerRegistryRecord(secret, scope, records, "k", now)?.snapshotId).toBe("sn-new");
    expect(pickScannerRegistryRecord(secret, scope, records, "k", now, new Set(["sn-new"]))?.snapshotId).toBe("sn-old");
    expect(pickScannerRegistryRecord(secret, scope, records, "missing", now)).toBeUndefined();
    // r2 M2: a record signed for another queue or Modal environment never verifies here, even with the same key.
    expect(pickScannerRegistryRecord(secret, "queue-dev|dev", records, "k", now)).toBeUndefined();
    expect(scannerRegistryPartition("k")).not.toBe("s" + createHash("sha256").update("k").digest("hex").slice(0, 40));
    expect(scannerRegistryPartition("k")).toMatch(/^s[0-9a-f]{40}$/);
    expect(scannerRegistryPartition("k")).not.toBe(scannerRegistryPartition("other"));
  });
});

describe("scanner VM integrity probe", () => {
  const clamd = (over: Partial<{ pid: number; start: number; threads: number; maps: string[] }> = {}) => [over.pid ?? 100, over.start ?? 5, "/usr/sbin/clamd", over.threads ?? 3, over.maps ?? ["/usr/sbin/clamd"]];
  const base = { clamd: [clamd()], procs: [[1, 1, "/init"], [100, 5, "/usr/sbin/clamd"]], defs: true };
  it("parses one clamd with its signature set present, and refuses anything else", () => {
    expect(parseScannerIntegrity(JSON.stringify(base))).not.toBeNull();
    expect(parseScannerIntegrity(JSON.stringify({ ...base, clamd: [] }))).toBeNull();
    expect(parseScannerIntegrity(JSON.stringify({ ...base, clamd: [clamd(), clamd({ pid: 101 })] }))).toBeNull();
    expect(parseScannerIntegrity(JSON.stringify({ ...base, defs: false }))).toBeNull();
    expect(parseScannerIntegrity("junk")).toBeNull();
  });
  it("reports a replaced clamd, extra threads, new executable mappings and added processes; an exited process is fine", () => {
    const was = parseScannerIntegrity(JSON.stringify(base))!;
    const with_ = (over: object) => ({ ...was, ...over }) as typeof was;
    expect(scannerIntegrityChanged(was, was)).toBeNull();
    expect(scannerIntegrityChanged(was, with_({ procs: [[100, 5, "/usr/sbin/clamd"]] }))).toBeNull();
    expect(scannerIntegrityChanged(was, with_({ clamd: [clamd({ threads: 6 })] }))).toBeNull();
    expect(scannerIntegrityChanged(was, with_({ clamd: [clamd({ start: 6 })] }))).toBe("clamd-replaced");
    expect(scannerIntegrityChanged(was, with_({ clamd: [clamd({ threads: 40 })] }))).toBe("clamd-threads:40");
    expect(scannerIntegrityChanged(was, with_({ clamd: [clamd({ maps: ["/usr/sbin/clamd", "/memfd:x (deleted)"] })] }))).toBe("clamd-mappings");
    expect(scannerIntegrityChanged(was, with_({ procs: [...was.procs, [200, 9, "/bin/sh"]] }))).toBe("unexpected-processes:1");
  });
  it("accepts only short, plain detection names", () => {
    expect(clamOutputNamesValid("/tmp/a: Eicar-Test-Signature FOUND\n")).toBe(true);
    expect(clamOutputNamesValid("/tmp/a: Heuristics.Limits.Exceeded.MaxFileSize FOUND")).toBe(true);
    expect(clamOutputNamesValid("/tmp/a: secret text FOUND")).toBe(false);
    expect(clamOutputNamesValid(`/tmp/a: ${"A".repeat(129)} FOUND`)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("the real probe script runs, parses, and never lists itself or its parent", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-integrity-"));
    try {
      const argv = scannerIntegrityArgv(dir);
      const run = () => JSON.parse(execFileSync(argv[0]!, argv.slice(1), { encoding: "utf8" })) as { clamd: unknown[]; procs: unknown[]; defs: boolean };
      const first = run();
      const second = run();
      expect(first.defs).toBe(true);
      // On a busy host other processes come and go between runs; the probe itself must never appear in either.
      for (const run_ of [first, second]) expect((run_.procs as Array<[number, number, string]>).every((entry) => entry.length === 3 && Number.isSafeInteger(entry[0]))).toBe(true);
      // The probe never lists itself or its parent (this process).
      expect((first.procs as Array<[number]>).some(([pid]) => pid === process.pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("detection names of a signature set", () => {
  it("indexes the names of a database's hash, body and logical files, and knows the heuristics", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { gzipSync } = await import("node:zlib");
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-names-"));
    const entry = (name: string, body: string) => {
      const header = Buffer.alloc(512);
      header.write(name, 0, "latin1");
      header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, "latin1");
      const data = Buffer.alloc(Math.ceil(body.length / 512) * 512);
      data.write(body, 0, "latin1");
      return Buffer.concat([header, data]);
    };
    const tar = Buffer.concat([entry("daily.hdb", "44d88612fea8a8f36de82e1278abb02f:68:Eicar-Test-Signature\n"), entry("daily.ndb", "Win.Trojan.Body-1:0:*:deadbeef\n"), entry("daily.ldb", "Doc.Macro.Logic-2;Engine:51-255,Target:2;0;41\n"), Buffer.alloc(1024)]);
    const file = path.join(dir, "daily.cvd");
    writeFileSync(file, Buffer.concat([Buffer.alloc(512, 32), gzipSync(tar)]));
    try {
      const names = await signatureNameHashes([file]);
      expect(names.length).toBe(3);
      for (const name of ["Eicar-Test-Signature", "Win.Trojan.Body-1", "Doc.Macro.Logic-2", "Heuristics.Encrypted.Zip", "Heuristics.Limits.Exceeded.MaxRecursion"]) expect(knownDetectionName(names, name)).toBe(true);
      for (const name of ["Made.Up", "Eicar-Test-Signaturf", "Heuristics.Bad Name", `Heuristics.Limits.${"A".repeat(49)}`, "Smuggled.Data.0123"]) expect(knownDetectionName(names, name)).toBe(false);
      // Run-time names (heuristics, bytecode, phishing) are accepted by their short prefixed form (r3 M-1).
      for (const name of ["Heuristics.Encrypted.Anything", "Heuristics.Phishing.Email.SSL-Spoof", "BC.Win.Exploit.Foo-1", "Phishing.Heuristics.Email.SpoofedDomain"]) expect(knownDetectionName(names, name)).toBe(true);
      // Only known heuristic families, and BC names of at most 40 characters (r4 adv L1).
      for (const name of ["Heuristics.Smuggled.Data", `BC.${"A".repeat(41)}`]) expect(knownDetectionName(names, name)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("name index (council #602 r4 M-2)", () => {
  it("never returns a partial index: one unreadable database fails the whole build", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-names-bad-"));
    try {
      writeFileSync(path.join(dir, "main.cvd"), Buffer.concat([Buffer.alloc(512, 32), Buffer.from("not gzip")]));
      await expect(signatureNameHashes([path.join(dir, "main.cvd")])).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("run-time names (council #602 r5 L1)", () => {
  it("every explicitly listed heuristic is of a family the run-time form accepts, and HTML/Safebrowsing families pass", async () => {
    const { CLAM_HEURISTIC_NAMES, CLAM_RUNTIME_NAME } = await import("../sandbox/providers/modal/scanner.js");
    for (const name of CLAM_HEURISTIC_NAMES) expect(CLAM_RUNTIME_NAME.test(name)).toBe(true);
    for (const name of ["Heuristics.HTML.Obfuscated", "Heuristics.Safebrowsing.Suspected-phishing_safebrowsing.clamav.net"]) expect(CLAM_RUNTIME_NAME.test(name)).toBe(true);
  });
});
