import { describe, expect, it, vi } from "vitest";

import {
  modalScannerRegistryName,
  pickScannerRegistryRecord,
  quarantineScannerReuseEnabled,
  quarantineScannerVmMaxScans,
  SCANNER_REGISTRY_TTL_MS,
  scannerRegistryPartition,
  scannerRegistryRecord,
} from "../sandbox/providers/modal/scanner.js";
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
    expect(second).toBe(first);
    await first.scope.get();
    expect(opened).toHaveLength(1);
    expect(one.release).not.toHaveBeenCalled();
    expect(two.release).toHaveBeenCalled();
    await pool.release(first);
    await pool.release(second);
  });

  it("a document's sandbox failure retires the session: no new document gets it, and it closes after its last document", async () => {
    const { pool, closed } = harness();
    const one = candidate("a");
    const a = pool.acquire(one);
    const b = pool.acquire(candidate("a"));
    await a.scope.get();
    await pool.release(a, true);
    expect(closed).toEqual([]);
    const c = pool.acquire(candidate("a"));
    expect(c).not.toBe(a);
    await pool.release(b);
    expect(closed).toHaveLength(1);
    expect(one.release).toHaveBeenCalled();
    await pool.release(c);
  });

  it("a session takes no new document after its maximum age", async () => {
    let now = 0;
    const { pool } = harness({ maxAgeMs: 1000, now: () => now });
    const a = pool.acquire(candidate("a"));
    await pool.release(a);
    now = 1000;
    const b = pool.acquire(candidate("a"));
    expect(b).not.toBe(a);
    await pool.release(b);
  });

  it("without a background build, or with stale current signatures, a new signature set opens at once", async () => {
    const { pool } = harness({ fresh: () => false, prepare: async () => {} });
    const a = pool.acquire(candidate("a"));
    const b = pool.acquire(candidate("b", 2));
    expect(b).not.toBe(a);
    expect(b.spec.expectedVersion).toBe(2);
    expect(a.retired).toBe(true);
  });

  it("one background build at a time, and the current set serves until it is ready", async () => {
    let finish!: () => void;
    const prepare = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { pool } = harness({ prepare });
    const a = pool.acquire(candidate("a"));
    const extra = candidate("b", 2);
    expect(pool.acquire(candidate("b", 2))).toBe(a);
    expect(pool.acquire(extra)).toBe(a);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(extra.release).toHaveBeenCalled();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const b = pool.acquire(candidate("b", 2));
    expect(b).not.toBe(a);
    expect(a.retired).toBe(true);
  });

  it("a failed background build leaves the current set serving and is retried by a later document", async () => {
    const prepare = vi.fn().mockRejectedValueOnce(new Error("build failed")).mockResolvedValueOnce(undefined);
    const { pool } = harness({ prepare });
    const a = pool.acquire(candidate("a"));
    expect(pool.acquire(candidate("b", 2))).toBe(a);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pool.acquire(candidate("b", 2))).toBe(a);
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});

describe("scanner settings and registry records", () => {
  it("reuse is on by default and off only when asked", () => {
    expect(quarantineScannerReuseEnabled({})).toBe(true);
    for (const off of ["off", "0", "false", "no"]) expect(quarantineScannerReuseEnabled({ DOCSLURP_QUARANTINE_SCANNER_REUSE: off })).toBe(false);
    expect(quarantineScannerReuseEnabled({ DOCSLURP_QUARANTINE_SCANNER_REUSE: "on" })).toBe(true);
  });

  it("bounds the scans per VM, falling back to the default on a bad value", () => {
    expect(quarantineScannerVmMaxScans({})).toBe(200);
    expect(quarantineScannerVmMaxScans({ DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS: "5" })).toBe(5);
    expect(quarantineScannerVmMaxScans({ DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS: "0" })).toBe(200);
    expect(quarantineScannerVmMaxScans({ DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS: "-1" })).toBe(200);
  });

  it("names the registry, or none when off, and refuses a malformed name", () => {
    expect(modalScannerRegistryName({})).toBe("docslurp-scanner-snapshots");
    expect(modalScannerRegistryName({ DOCSLURP_MODAL_SCANNER_REGISTRY: "off" })).toBeUndefined();
    expect(() => modalScannerRegistryName({ DOCSLURP_MODAL_SCANNER_REGISTRY: "bad name/" })).toThrow(/REGISTRY/);
  });

  it("picks the newest record for exactly the key, ignoring other keys, malformed, expired and unrestorable ones", () => {
    const now = 10 * SCANNER_REGISTRY_TTL_MS;
    const records = [
      scannerRegistryRecord("k", "sn-old", now - 1000),
      scannerRegistryRecord("k", "sn-new", now - 10),
      scannerRegistryRecord("other", "sn-other", now),
      scannerRegistryRecord("k", "sn-expired", now - SCANNER_REGISTRY_TTL_MS - 1),
      { v: 1, key: "k", snapshotId: "bad id!", builtAt: now },
      { v: 2, key: "k", snapshotId: "sn-v2", builtAt: now },
      "garbage",
      null,
    ];
    expect(pickScannerRegistryRecord(records, "k", now)?.snapshotId).toBe("sn-new");
    expect(pickScannerRegistryRecord(records, "k", now, new Set(["sn-new"]))?.snapshotId).toBe("sn-old");
    expect(pickScannerRegistryRecord(records, "missing", now)).toBeUndefined();
    expect(scannerRegistryPartition("k")).toMatch(/^s[0-9a-f]{40}$/);
    expect(scannerRegistryPartition("k")).not.toBe(scannerRegistryPartition("other"));
  });
});
