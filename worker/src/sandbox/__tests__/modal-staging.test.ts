import { hasTestApplication, testApplicationPath } from "../../test/application-path.js";
import { pricing } from "@docslurp/shared";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandRunner, resolveVenvBin, stageClamDefinitions } from "../../tools/runner.js";
import { resolveScriptsDir } from "../../tools/scripts-dir.js";
import { buildModalUsageEvent, buildScannerSnapshot, modalResources, createModalProvider, modalVmIdleSeconds, modalVmParkSeconds, modalVmsPerActivity, modalVmsPerWorker, type ModalSdk } from "../providers/modal/index.js";
import { CLAM_VOLUME_MOUNT } from "../providers/modal/clam-definition-volume.js";
import { jobRootsChanged, jobRootsListingDigest, modalScannerRegions, registerScannerDrain, ScannerSnapshotCache, scannerRegistryPartition, scannerRegistryRecord, scannerSnapshotKey } from "../providers/modal/scanner.js";
import { ModalWorkspaceAdmission } from "../providers/modal/workspace-admission.js";
import { SessionStaging, type RemoteFs } from "../providers/modal/staging.js";
import { SandboxConfigError, SandboxInfrastructureError, SandboxOutputError, SandboxRunError } from "../types.js";

/** In-memory remote filesystem; every write gets a fresh mtime so changes are always visible. */
class MemoryRemoteFs implements RemoteFs {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  dirs = new Set<string>(["/"]);
  writes: string[] = [];
  reads: string[] = [];
  removed: string[] = [];
  private clock = 0;

  put(p: string, data: string) {
    for (let dir = path.dirname(p); !this.dirs.has(dir); dir = path.dirname(dir)) this.dirs.add(dir);
    this.files.set(p, { data: Buffer.from(data), mtime: ++this.clock });
  }
  async stat(p: string) {
    const file = this.files.get(p);
    if (file) return { path: p, isDir: false, size: file.data.length, mtime: file.mtime };
    return this.dirs.has(p) ? { path: p, isDir: true, size: 0, mtime: 0 } : null;
  }
  async writeFile(p: string, data: Uint8Array) {
    this.writes.push(p);
    this.files.set(p, { data, mtime: ++this.clock });
  }
  async writeFromLocal(p: string, local: string) { await this.writeFile(p, readFileSync(local)); }
  async readFile(p: string) {
    this.reads.push(p);
    const file = this.files.get(p);
    if (!file) throw new Error(`ENOENT ${p}`);
    return file.data;
  }
  async mkdir(p: string) {
    for (let dir = p; !this.dirs.has(dir); dir = path.dirname(dir)) this.dirs.add(dir);
  }
  async remove(p: string) {
    this.removed.push(p);
    const under = (q: string) => q === p || q.startsWith(`${p}/`);
    for (const file of [...this.files.keys()]) if (under(file)) this.files.delete(file);
    for (const dir of [...this.dirs]) if (under(dir)) this.dirs.delete(dir);
  }
  async list(p: string) {
    const out = [];
    for (const dir of this.dirs) if (dir !== p && path.dirname(dir) === p) out.push((await this.stat(dir))!);
    for (const file of this.files.keys()) if (path.dirname(file) === p) out.push((await this.stat(file))!);
    return out;
  }
}

describe("SessionStaging", () => {
  let root: string;
  let remote: MemoryRemoteFs;
  let staging: SessionStaging;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "docslurp-modal-staging-"));
    remote = new MemoryRemoteFs();
    staging = new SessionStaging(remote);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("uploads the same path only once per session", async () => {
    const file = path.join(root, "a.txt");
    writeFileSync(file, "hello");
    await staging.ensureUploaded([file]);
    await staging.ensureUploaded([file, file]);
    expect(remote.writes).toEqual([file]);
    expect(Buffer.from(remote.files.get(file)!.data).toString()).toBe("hello");
  });

  it("stages large inputs from private disk once and releases snapshots on errors", async () => {
    const file = path.join(root, "long.pdf");
    writeFileSync(file, Buffer.alloc(9 * 1024 * 1024, 65));
    const copy = vi.spyOn(remote, "writeFromLocal");
    await staging.ensureUploaded([file, file]);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(existsSync(copy.mock.calls[0]![1])).toBe(false);
    writeFileSync(file, Buffer.alloc(9 * 1024 * 1024, 66));
    copy.mockRejectedValueOnce(new Error("transfer failed"));
    await expect(staging.ensureUploaded([file])).rejects.toThrow("transfer failed");
    expect(existsSync(copy.mock.calls[1]![1])).toBe(false);
    await staging.ensureUploaded([file]);
    expect(copy).toHaveBeenCalledTimes(3);
  });

  it("refreshes a reused input path when its contents change, including same-size edits", async () => {
    const file = path.join(root, "a.txt");
    writeFileSync(file, "first"); await staging.ensureUploaded([file]);
    writeFileSync(file, "other"); await staging.ensureUploaded([file]);
    expect(remote.writes).toEqual([file, file]);
    expect(Buffer.from(remote.files.get(file)!.data).toString()).toBe("other");
  });

  it("uploads directories recursively at the same absolute path", async () => {
    mkdirSync(path.join(root, "in", "nested"), { recursive: true });
    writeFileSync(path.join(root, "in", "one.txt"), "1");
    writeFileSync(path.join(root, "in", "nested", "two.txt"), "2");
    await staging.ensureUploaded([path.join(root, "in")]);
    expect([...remote.files.keys()].sort()).toEqual([
      path.join(root, "in", "nested", "two.txt"),
      path.join(root, "in", "one.txt"),
    ]);
    await staging.ensureUploaded([path.join(root, "in", "one.txt")]);
    expect(remote.writes).toHaveLength(2);
  });

  it("skips local paths that do not exist", async () => {
    await staging.ensureUploaded([path.join(root, "missing")]);
    expect(remote.writes).toEqual([]);
  });

  it("downloads nothing, without throwing, for a writable path the command never created", async () => {
    const target = path.join(root, "never-created");
    const snapshot = await staging.snapshot([target]);
    await expect(staging.download(snapshot)).resolves.toBeUndefined();
    expect(existsSync(target)).toBe(false);
  });

  it("downloads a file the command created", async () => {
    const dir = path.join(root, "out");
    const snapshot = await staging.snapshot([dir]);
    remote.put(path.join(dir, "result.txt"), "done");
    await staging.download(snapshot);
    expect(readFileSync(path.join(dir, "result.txt"), "utf8")).toBe("done");
  });

  it("refuses a listing that climbs out of the staging root, and writes nothing on the host", async () => {
    const dir = path.join(root, "out");
    const outside = path.join(root, "escaped.txt");
    const snapshot = await staging.snapshot([dir]);
    remote.put(path.join(dir, "result.txt"), "done");
    // A VM that forges its listing: `out/..` passes a prefix test and a dirname test, and names the parent directory.
    const honest = remote.list.bind(remote);
    remote.list = async (p: string) => p === dir
      ? [...(await honest(p)), { path: `${dir}/..`, isDir: true, size: 0, mtime: 0 }]
      : p === `${dir}/..` ? [{ path: `${dir}/../escaped.txt`, isDir: false, size: 4, mtime: 1 }] : honest(p);
    remote.files.set(`${dir}/../escaped.txt`, { data: Buffer.from("evil"), mtime: 1 });
    await expect(staging.download(snapshot)).rejects.toBeInstanceOf(SandboxOutputError);
    expect(existsSync(outside)).toBe(false);
    for (const forged of [`${dir}/./x`, `${dir}//x`, `${dir}/x/`, "relative/x", `${dir}/x\0y`, `${dir}/${"n".repeat(256)}`]) {
      remote.list = async (p: string) => p === dir ? [{ path: forged, isDir: false, size: 1, mtime: 1 }] : honest(p);
      await expect(staging.download(snapshot), forged).rejects.toBeInstanceOf(SandboxOutputError);
    }
  });

  it("refuses a root whose stat answers with another path", async () => {
    const dir = path.join(root, "out");
    remote.put(path.join(dir, "result.txt"), "done");
    const honest = remote.stat.bind(remote);
    // A path inside the root passes the prefix test; only the root check refuses it.
    remote.stat = async (p: string) => p === dir ? { path: path.join(dir, "result.txt"), isDir: false, size: 4, mtime: 1 } : honest(p);
    await expect(staging.snapshot([dir])).rejects.toBeInstanceOf(SandboxOutputError);
  });

  it("recreates a directory tree the command created", async () => {
    const dir = path.join(root, "out");
    await remote.mkdir(dir);
    const snapshot = await staging.snapshot([dir]);
    await remote.mkdir(path.join(dir, "empty"));
    remote.put(path.join(dir, "a.txt"), "a");
    remote.put(path.join(dir, "sub", "b.txt"), "b");
    await staging.download(snapshot);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("a");
    expect(readFileSync(path.join(dir, "sub", "b.txt"), "utf8")).toBe("b");
    expect(existsSync(path.join(dir, "empty"))).toBe(true);
  });

  it("downloads only files created or changed since the snapshot, never inputs or earlier files", async () => {
    const dir = path.join(root, "work");
    mkdirSync(dir);
    const input = path.join(dir, "input.txt");
    writeFileSync(input, "local input");
    await staging.ensureUploaded([input]);
    remote.put(path.join(dir, "earlier.txt"), "from an earlier command");
    remote.put(path.join(dir, "rewritten.txt"), "old");
    const snapshot = await staging.snapshot([dir]);
    remote.put(path.join(dir, "rewritten.txt"), "new");
    remote.put(path.join(dir, "out.txt"), "output");
    // The host changed its copy of the input meanwhile; a download must not overwrite it.
    writeFileSync(input, "host edit");
    await staging.download(snapshot);
    expect(remote.reads.sort()).toEqual([path.join(dir, "out.txt"), path.join(dir, "rewritten.txt")]);
    expect(readFileSync(input, "utf8")).toBe("host edit");
    expect(existsSync(path.join(dir, "earlier.txt"))).toBe(false);
    expect(readFileSync(path.join(dir, "rewritten.txt"), "utf8")).toBe("new");
  });

  it("discards a command's new and modified paths and re-uploads a modified input on next use", async () => {
    const dir = path.join(root, "work");
    mkdirSync(dir);
    const input = path.join(dir, "input.txt");
    writeFileSync(input, "input");
    await staging.ensureUploaded([input]);
    remote.put(path.join(dir, "earlier.txt"), "kept");
    const snapshot = await staging.snapshot([dir]);
    remote.put(path.join(dir, "partial.txt"), "partial");
    remote.put(path.join(dir, "pages", "1.png"), "png");
    remote.put(input, "clobbered");

    const removed = await staging.discard(snapshot);
    expect(removed.sort()).toEqual([input, path.join(dir, "pages"), path.join(dir, "partial.txt")]);
    expect([...remote.files.keys()]).toEqual([path.join(dir, "earlier.txt")]);
    expect(remote.dirs.has(dir)).toBe(true);

    await staging.ensureUploaded([input]);
    expect(Buffer.from(remote.files.get(input)!.data).toString()).toBe("input");
  });

  it("never copies back an input uploaded for another command after the snapshot", async () => {
    const dir = path.join(root, "work");
    mkdirSync(dir);
    const snapshot = await staging.snapshot([dir]);
    const otherInput = path.join(dir, "other-input.txt");
    writeFileSync(otherInput, "input");
    await staging.ensureUploaded([otherInput]);
    // The host replaces its copy; a download must not overwrite it with the uploaded one.
    writeFileSync(otherInput, "host edit");
    remote.put(path.join(dir, "out.txt"), "output");
    await staging.download(snapshot);
    expect(remote.reads).toEqual([path.join(dir, "out.txt")]);
    expect(readFileSync(otherInput, "utf8")).toBe("host edit");
  });

  it("does not discard paths a later upload or download put there", async () => {
    const dir = path.join(root, "work");
    await remote.mkdir(dir);
    const aborted = await staging.snapshot([dir]);
    const other = await staging.snapshot([dir]);
    remote.put(path.join(dir, "other.txt"), "finished output");
    await staging.download(other);
    const laterInput = path.join(dir, "later-input.txt");
    writeFileSync(laterInput, "input");
    await staging.ensureUploaded([laterInput]);
    remote.put(path.join(dir, "partial.txt"), "partial");

    expect(await staging.discard(aborted)).toEqual([path.join(dir, "partial.txt")]);
    expect([...remote.files.keys()].sort()).toEqual([laterInput, path.join(dir, "other.txt")]);
  });
});

describe("modal provider secrets", () => {
  const secret = "as-super-secret-value-123";
  const config = {
    tokenId: "ak-id",
    tokenSecret: secret,
    app: "app",
    image: "debian:trixie-slim",
    cpu: 1,
    memoryMb: 512,
    sessionTimeoutSeconds: 60,
  };

  function sdkRejecting(): ModalSdk {
    return {
      ModalClient: class {
        constructor() {
          throw new Error(`auth failed for token ${secret}`);
        }
      },
    } as unknown as ModalSdk;
  }

  it("never puts the token secret in a probe failure detail", async () => {
    const provider = createModalProvider(async () => sdkRejecting());
    const result = await provider.probe(config);
    expect(result.ok).toBe(false);
    expect(result.detail).not.toContain(secret);
  });

  it("never puts the token secret in an openSession error", async () => {
    const provider = createModalProvider(async () => sdkRejecting());
    const error = await provider.openSession(config, { activityId: "a" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(secret);
  });

  it("rejects a wrong-typed secret without echoing it", async () => {
    const provider = createModalProvider(async () => sdkRejecting());
    const bad = { ...config, tokenSecret: { nested: secret } as unknown as string };
    const error = await provider.openSession(bad, { activityId: "a" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxConfigError);
    expect(JSON.stringify((error as Error).message)).not.toContain(secret);
  });

  it("reports a missing package as a probe failure, not a crash", async () => {
    const provider = createModalProvider(async () => {
      throw new Error("Cannot find package 'modal'");
    });
    const result = await provider.probe(config);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("modal package not installed");
  });
});

const lifecycleConfig = {
  tokenId: "ak-id",
  tokenSecret: "as-secret",
  app: "app",
  image: "debian:trixie-slim",
  cpu: 1,
  memoryMb: 512,
  sessionTimeoutSeconds: 60,
  // Deterministic tests: no random canaries, and no first-scan canary (tests that check canaries turn them on).
  scannerCanaryRate: 0,
  scannerFirstScanCanary: false,
};

class NotFound extends Error {}
class ModalNotFound extends Error {}
class ModalFsError extends Error {}

type FakeProcess = { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; wait(): Promise<number> };
function stream(text: string | Uint8Array): ReadableStream<Uint8Array> { return new ReadableStream({ start(c) { c.enqueue(typeof text === "string" ? Buffer.from(text) : text); c.close(); } }); }
function finished(stdout = "out", exitCode = 0): FakeProcess { return { stdout: stream(stdout), stderr: stream(""), wait: async () => exitCode }; }
function running(): { process: FakeProcess; end(exitCode: number): void } {
  let end!: (exitCode: number) => void;
  const exited = new Promise<number>((resolve) => (end = resolve));
  const pending = () => new ReadableStream<Uint8Array>({ async start(c) { await exited; c.close(); } });
  return { process: { stdout: pending(), stderr: pending(), wait: () => exited }, end };
}

/** The provider launches commands as [sh, -c, launch, sh, start, control, binary, ...args] and kills as [sh, -c, kill, sh, control]. */
const isKill = (argv: string[]) => argv.length === 5;
const controlOf = (argv: string[]) => (isKill(argv) ? argv[4] : argv[5]);

/**
 * A Modal SDK double: an in-memory sandbox filesystem plus a scripted `exec`. Each test
 * scripts the parser command (`exec` gets the command's own argv); kills are recorded and
 * passed to `onKill` with the control path of the command being killed.
 */
function fakeSdk(
  opts: {
    createFails?: boolean;
    clamVolumeUnavailable?: boolean;
    clamVolumeMountMissing?: boolean;
    clamVolumeVerificationExit?: number;
    createGate?: Promise<void>;
    exec?: (command: string[], control: string, vm: number) => Promise<FakeProcess>;
    onKill?: (control: string) => void;
    /** VM creation (the nth create and later) fails. */
    createFailsFrom?: number;
    /** The leftover kill fails only in this VM. */
    killFailsInVm?: number;
    /** The scanner VM's root process check output (vm, nth check in that VM); default: one clamd, unchanged. */
    integrity?: (vm: number, nth: number) => string;
    /** The canary's exit on restored VMs (number, or by the nth canary on that VM). */
    selfTestExitFromRestore?: number | ((nth: number) => number);
    /** The image lock fails on restored VMs only. */
    lockFailsFromRestore?: boolean;
    /** Restored VMs list job roots other than the build's. */
    restoreListingDiffers?: boolean;
    /** A shared scanner snapshot registry (a named Modal Queue), by partition; shared by every fake client given it. */
    registry?: Map<string, unknown[]>;
    /** The post-command reset finds the VM's disk or job roots unusable (exit 5) in this VM. */
    resetUnhealthyInVm?: number;
    /** Every reset from the Nth on (1-based) reports an unusable VM (exit 5). */
    resetFailFrom?: number;
    /** The VM-start image lock finds paths the parser user can write (exit 6). */
    lockFails?: boolean;
    /** The post-command reset exec throws: Modal's exec deadline (a wipe of millions of files) or a transport error. */
    resetThrows?: "deadline" | "transport";
    /** Observes a reset in a controlled timing test. */
    onReset?: () => void;
    /** The job-tree probe before another document's staging finds the tree unusable (council X #1). */
    treeBroken?: boolean | (() => boolean);
    /** The job-tree upload copy (cp as the parser user) exits non-zero, e.g. ENOSPC in the job tree. */
    cpFails?: boolean;
    /** Read-only asset writes never answer while this returns true (council X #5). */
    assetWriteHangs?: () => boolean;
    /** Each read-only asset write takes this long (council W #7). */
    assetWriteDelayMs?: number;
    /** A create that fails left a VM behind anyway, found by name (council W #6). */
    orphanOnFailedCreate?: boolean;
    /** A root file write (an upload or an asset) fails with this message, by target path. */
    writeFails?: (target: string) => string | undefined;
    /** The leftover kill exec throws: a deadline (held up inside the VM) or a transport error. */
    killThrows?: "deadline" | "transport";
    /** The app lookup before each create takes this long (a slow Modal API). */
    lookupDelayMs?: number;
    /** Directory creation in job trees exits non-zero (a job broke the tree). */
    mkdirFails?: boolean | (() => boolean);
    /** The first client's terminate request never answers (a stuck connection). */
    terminateHangs?: boolean;
    /** Terminate requests wait on this (a slow acknowledgement). */
    terminateGate?: Promise<void>;
    /** Every terminate request fails, the late retry on a fresh client too. */
    terminateFails?: boolean;
    /** The VM's link hardening fails (a sysctl that cannot be written or reads back 0). */
    hardeningFails?: boolean;
    /** The leftover kill waits on this (a slow kill). */
    killGate?: Promise<void>;
    /** The leftover kill leaves a parser-user process alive (exit 4). */
    killFails?: boolean;
    /** Scanner build: the daily version clamd reports (default 28180). */
    scannerVersion?: number;
    /** Scanner build: the EICAR self-test exit (default 1, detected). */
    selfTestExit?: number;
    /** Scanner build: the daemon's policy self-test answers like a daemon without the alert options (clean). */
    policyCanaryClean?: "encrypted" | "recursion";
    /** Scanner build: a job root gains an entry between the two listings. */
    jobRootGains?: boolean;
    /** Scanner build: clamd fails to start. */
    clamdFails?: boolean;
    /** Restored scanner VM: the root egress check reaches the internet (exit 3). */
    egressOpen?: boolean;
  } = {},
) {
  const remote = new MemoryRemoteFs();
  const state = {
    terminate: 0,
    lateTerminate: 0,
    terminateWaits: [] as unknown[],
    hardened: 0,
    readsAsUser: 0,
    leftoverKills: 0,
    locks: 0,
    lookups: [] as string[],
    mkdirExecs: 0,
    probes: 0,
    assetWritesInFlight: 0,
    maxAssetWritesInFlight: 0,
    orphanTerminates: [] as string[],
    /** Sandboxes reattached by id (a parked VM adopted by another session). */
    reattached: [] as string[],
    resets: [] as Array<{ vm: number; roots: string[] }>,
    rootWrites: [] as string[],
    events: [] as string[],
    clientClose: 0,
    mkdirs: [] as string[],
    stats: [] as string[],
    images: [] as Array<[string, unknown]>,
    commands: [] as string[][],
    commandTimeouts: [] as Array<number | undefined>,
    kills: [] as string[],
    createOptions: [] as unknown[],
    /** Which VM ran each parser command, in start order. */
    commandVms: [] as number[],
    commandEnvs: [] as Array<Record<string, string>>,
    chmods: [] as string[][],
    /** Scanner snapshots: builds (VM numbers), snapshots taken, restores, and the order of build/restore/command events. */
    snapshots: 0,
    restores: 0,
    scannerEvents: [] as string[],
    integrityChecks: [] as number[],
    restoredVms: [] as number[],
    canaries: [] as number[],
    jobRootListings: 0,
    /** When each VM was created and terminated (index = VM number - 1). */
    createdAt: [] as number[],
    terminatedAt: [] as number[],
    remote,
  };
  const info = (entry: { path: string; isDir: boolean; size: number; mtime: number }) => ({
    path: entry.path,
    type: entry.isDir ? "directory" : "file",
    size: entry.size,
    modifiedTime: entry.mtime,
  });
  const sandbox = {
    sandboxId: "sb-test",
    terminate: async (options?: { wait?: boolean }) => {
      state.terminateWaits.push(options);
      state.terminate++;
      if (opts.terminateHangs) await new Promise(() => {});
      await opts.terminateGate;
      if (opts.terminateFails) throw new Error("terminate refused");
    },
    filesystem: {
      // Root's filesystem API: recorded, so a test can require that root writes only its own control directory.
      makeDirectory: async (p: string) => {
        state.mkdirs.push(p);
        state.rootWrites.push(p);
        await remote.mkdir(p);
      },
      writeBytes: (data: Uint8Array, p: string) => {
        state.rootWrites.push(p);
        const failure = typeof opts.writeFails === "function" ? opts.writeFails(p) : undefined;
        // Modal's filesystem API rejects with a SandboxFilesystemError carrying only the message (real-Modal W2a).
        if (failure) return Promise.reject(Object.assign(new ModalFsError(failure), { name: "SandboxFilesystemError" }));
        if (opts.assetWriteHangs?.() && p.startsWith("/opt/docslurp-assets/")) return new Promise<void>(() => {});
        if (opts.assetWriteDelayMs && p.startsWith("/opt/docslurp-assets/")) {
          state.assetWritesInFlight++;
          state.maxAssetWritesInFlight = Math.max(state.maxAssetWritesInFlight, state.assetWritesInFlight);
          return new Promise((resolve) => setTimeout(resolve, opts.assetWriteDelayMs)).then(() => { state.assetWritesInFlight--; return remote.writeFile(p, data); });
        }
        return remote.writeFile(p, data);
      },
      readBytes: (p: string) => remote.readFile(p),
      remove: (p: string) => { state.rootWrites.push(p); return remote.remove(p); },
      stat: async (p: string) => {
        state.stats.push(p);
        const entry = await remote.stat(p);
        if (!entry) throw new NotFound();
        return info(entry);
      },
      listFiles: async (p: string) => (await remote.list(p)).map(info),
    },
    exec: async (argv: string[], params?: { timeoutMs?: number }, vm = 1) => {
      if (argv[0] === "/bin/sh" && argv[2]?.includes("protected_hardlinks")) { state.hardened++; return finished("", opts.hardeningFails ? 3 : 0); }
      if (argv[0] === "/bin/sh" && argv[2]?.includes("/proc/meminfo")) return finished("4 4000000 max 100000 max");
      if (argv[0] === "python3" && argv[3]?.startsWith("# docslurp-clam-volume")) return finished("", opts.clamVolumeVerificationExit ?? 0);
      // Scanner snapshot build (root): job-root listings, daemon setup, start, version, self-test.
      if (argv[0] === "python3" && argv[3]?.includes("out.append('absent '")) {
        state.jobRootListings++;
        state.scannerEvents.push(`listing:${vm}`);
        if (opts.restoreListingDiffers && state.restoredVms.includes(vm)) return finished("/tmp/planted 100000 0 0\n/tmp 40000 0 0");
        return finished(opts.jobRootGains && state.jobRootListings % 2 === 0 ? "/tmp/leftover 100000 10001 5\n/tmp 40000 0 0" : "/tmp 40000 0 0");
      }
      if (argv[0] === "python3" && argv[3]?.startsWith("# docslurp-clamd-integrity")) {
        const nth = (state.integrityChecks[vm] = (state.integrityChecks[vm] ?? 0) + 1);
        state.scannerEvents.push(`integrity:${vm}`);
        return finished(opts.integrity?.(vm, nth) ?? JSON.stringify({ clamd: [[100, 5, "/usr/sbin/clamd", 3, ["/usr/sbin/clamd"]]], procs: [[1, 1, "/init"], [100, 5, "/usr/sbin/clamd"]], defs: true }));
      }
      if (argv[0] === "python3" && argv[3]?.includes("egress blocked")) { state.scannerEvents.push(`egress:${vm}`); return finished(opts.egressOpen ? "egress open 1.1.1.1" : "egress blocked", opts.egressOpen ? 3 : 0); }
      if (argv[0] === "/bin/sh" && argv[2]?.startsWith("set -eu\ninstall")) { state.scannerEvents.push(`setup:${vm}`); return finished("", 0); }
      if (argv[0] === "/usr/sbin/clamd") { state.scannerEvents.push(`clamd:${vm}`); return finished("", opts.clamdFails ? 1 : 0); }
      if (argv[0] === "clamdscan" && argv.includes("--version")) return finished(`ClamAV 1.4.6/${opts.scannerVersion ?? 28180}/Wed Nov 11 06:24:27 2026\n`);
      if (argv[0] === "clamdscan" && argv.at(-1)?.endsWith("self-test.txt")) {
        state.scannerEvents.push(`self-test:${vm}`);
        if (state.restoredVms.includes(vm) && opts.selfTestExitFromRestore !== undefined) {
          const nth = (state.canaries[vm] = (state.canaries[vm] ?? 0) + 1);
          const exit = typeof opts.selfTestExitFromRestore === "function" ? opts.selfTestExitFromRestore(nth) : opts.selfTestExitFromRestore;
          return finished(exit === 0 ? "" : `${argv.at(-1)}: Eicar-Test-Signature FOUND`, exit);
        }
        return finished(opts.selfTestExit === 0 ? "" : `${argv.at(-1)}: Eicar-Test-Signature FOUND`, opts.selfTestExit ?? 1);
      }
      if (argv[0] === "clamdscan" && /-canary\.\w+$/.test(argv.at(-1) ?? "")) {
        const file = argv.at(-1)!;
        const kind = /([a-z0-9]+)-canary\.\w+$/.exec(file)![1]!;
        // Content canaries (PDF, ZIP member, OLE2 stream, HTML data URI) are EICAR detections; no event, so the
        // recorded build order stays the alert canaries'.
        if (!["encrypted", "recursion"].includes(kind)) return finished(`${file}: Eicar-Test-Signature FOUND`, 1);
        state.scannerEvents.push(`policy-${kind}:${vm}`);
        if (opts.policyCanaryClean === kind) return finished("", 0);
        return finished(`${file}: ${kind === "encrypted" ? "Heuristics.Encrypted.Zip" : "Heuristics.Limits.Exceeded.MaxRecursion"} FOUND`, 1);
      }
      if (argv[0] === "/bin/rm" && argv[2] === "--") return finished("", 0);
      // Readback and listing run as the parser user (setpriv prefix): record it, then serve them.
      const asUser = argv[0] === "/usr/bin/setpriv" && argv.includes("--reuid=10001") ? argv.slice(argv.indexOf("--") + 1) : null;
      if (asUser?.[0] === "/bin/cat") {
        state.readsAsUser++;
        // cat exits 1 on a file it cannot read (EACCES, a fifo the job left).
        const data = await remote.readFile(asUser[2]!).catch(() => null);
        return data ? { stdout: stream(data), stderr: stream(""), wait: async () => 0 } : finished("", 1);
      }
      if (asUser?.[0] === "python3" && asUser[1] === "-I") return finished((await remote.list(asUser[4]!)).map((entry) => JSON.stringify(entry)).join("\n"));
      // Staging in job trees, as the parser user (council M #3).
      if (asUser?.[0] === "/bin/mkdir") { if (typeof opts.mkdirFails === "function" ? opts.mkdirFails() : opts.mkdirFails) return finished("", 1); state.mkdirExecs++; for (const dir of asUser.slice(3)) { state.mkdirs.push(dir); await remote.mkdir(dir); } return finished("", 0); }
      if (asUser?.[0] === "/bin/rm") { await remote.remove(asUser[3]!); return finished("", 0); }
      if (asUser?.[0] === "/bin/sh" && asUser[2]?.includes(".docslurp-probe.")) { state.probes++; return finished("", (typeof opts.treeBroken === "function" ? opts.treeBroken() : opts.treeBroken) ? 3 : 0); }
      if (asUser?.[0] === "/bin/sh" && asUser[2]?.includes("cp --")) { if (opts.cpFails) return finished("cp: error writing: No space left on device", 1); await remote.writeFile(asUser[5]!, await remote.readFile(asUser[4]!)); return finished("", 0); }
      // VM start: the image lock and writable check (council W #1).
      if (argv[0] === "python3" && argv[3]?.startsWith("# docslurp-image-lock")) { state.locks++; return finished("", opts.lockFails || (opts.lockFailsFromRestore && state.restoredVms.includes(vm)) ? 6 : 0); }
      // After every command: the root wipe of the parser user's scratch and the health check (council W #1, U #8).
      if (argv[0] === "python3" && argv[3]?.startsWith("# docslurp-reset")) {
        state.resets.push({ vm, roots: argv.slice(4) });
        state.events.push("reset");
        opts.onReset?.();
        if (opts.resetThrows === "deadline") throw new Error("Deadline exceeded while waiting for the exec");
        if (opts.resetThrows === "transport") throw new Error("stream reset by peer");
        if (opts.resetFailFrom !== undefined && state.resets.length >= opts.resetFailFrom) return finished("", 5);
        return finished("", opts.resetUnhealthyInVm === vm ? 5 : 0);
      }
      // The root leftover kill (KILL_PARSER_USER_ARGV): kill(-1) as the parser user, verified.
      if (argv[0] === "python3" && argv[3]?.includes("os.kill(-1")) {
        state.leftoverKills++;
        state.events.push("kill-start");
        await opts.killGate;
        state.events.push("kill-end");
        if (opts.killThrows === "deadline") throw new Error("Deadline exceeded while waiting for the exec");
        if (opts.killThrows === "transport") throw new Error("stream reset by peer");
        return finished("", opts.killFails || opts.killFailsInVm === vm ? 4 : 0);
      }
      if (argv[0] === "/bin/chmod") { state.chmods.push(argv.slice(1)); return finished("", 0); }
      if (argv[0] === "/bin/cat" || argv[0] === "python3") throw new Error("root must never read or list job output");
      if (isKill(argv)) {
        state.kills.push(controlOf(argv));
        opts.onKill?.(controlOf(argv));
        return finished("", 0);
      }
      const command = argv.slice(7 + Number(argv[6]));
      state.scannerEvents.push(`command:${vm}`);
      state.commands.push(command);
      state.events.push(`exec:${command.join(" ")}`);
      state.commandTimeouts.push(params?.timeoutMs);
      state.commandVms.push(vm);
      state.commandEnvs.push((params as { env?: Record<string, string> } | undefined)?.env ?? {});
      return (opts.exec ?? (async () => finished()))(command, controlOf(argv), vm);
    },
  };
  const sdk = {
    SandboxFilesystemNotFoundError: NotFound,
    NotFoundError: ModalNotFound,
    Sandbox: class { constructor(_client: unknown, _id: string) {} async terminate() { state.terminate++; state.lateTerminate++; if (opts.terminateFails) throw new Error("terminate refused"); } },
    ModalClient: class {
      apps = { fromName: async () => { if (opts.lookupDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.lookupDelayMs)); return {}; } };
      images = { fromRegistry: (tag: string, secret?: unknown) => void state.images.push([tag, secret]) };
      volumes = { fromName: async (name: string) => {
        if (opts.clamVolumeUnavailable) throw new ModalNotFound(`no volume named ${name}`);
        return { withMountOptions: (mount: unknown) => ({ name, mount }) };
      } };
      secrets = { fromName: async (name: string) => ({ secret: name }) };
      queues = { fromName: async () => {
        if (!opts.registry) throw new ModalNotFound("no registry");
        const registry = opts.registry;
        return {
          put: async (value: unknown, params: { partition: string }) => { registry.set(params.partition, [...(registry.get(params.partition) ?? []), value]); },
          iterate: async function* (params: { partition: string }) { for (const item of registry.get(params.partition) ?? []) yield item; },
        };
      } };
      sandboxSnapshots = { fromId: async (snapshotId: string) => ({ snapshotId }) };
      sandboxes = {
        fromName: async (_app: string, name: string) => {
          state.lookups.push(name);
          if (!opts.orphanOnFailedCreate) throw new ModalNotFound(`no sandbox named ${name}`);
          return { terminate: async () => { state.orphanTerminates.push(name); } };
        },
        fromId: async (id: string) => {
          state.reattached.push(id);
          const vm = Number(id.slice(3));
          return {
            ...sandbox, sandboxId: id,
            terminate: async (options?: { wait?: boolean }) => { await sandbox.terminate(options); state.terminatedAt[vm - 1] = Date.now(); },
            exec: (argv: string[], params?: { timeoutMs?: number }) => sandbox.exec(argv, params, vm),
          };
        },
        create: async (_app: unknown, _image: unknown, options: unknown) => {
          state.createOptions.push(options);
          await opts.createGate;
          if (opts.clamVolumeMountMissing && Object.keys((options as { volumes?: object }).volumes ?? {}).length) {
            throw new ModalNotFound("no signature generation");
          }
          if (opts.createFails) throw new Error("no capacity");
          const vm = state.createOptions.length;
          if (opts.createFailsFrom !== undefined && vm >= opts.createFailsFrom) throw new Error("no capacity");
          state.createdAt[vm - 1] = Date.now();
          if ((options as { experimentalEnableSnapshot?: boolean }).experimentalEnableSnapshot) state.scannerEvents.push(`build-create:${vm}`);
          return {
            ...sandbox, sandboxId: `sb-${vm}`,
            terminate: async (options?: { wait?: boolean }) => { await sandbox.terminate(options); state.terminatedAt[vm - 1] = Date.now(); state.scannerEvents.push(`terminate:${vm}`); },
            exec: (argv: string[], params?: { timeoutMs?: number }) => sandbox.exec(argv, params, vm),
            experimentalSnapshot: async () => { state.snapshots++; state.scannerEvents.push(`snapshot:${vm}`); return { snapshotId: `sn-${vm}`, vm }; },
          };
        },
        experimentalFromSnapshot: async (snapshot: { snapshotId: string }) => {
          state.createOptions.push({ restoredFrom: snapshot.snapshotId });
          const vm = state.createOptions.length;
          state.restores++;
          state.restoredVms.push(vm);
          state.createdAt[vm - 1] = Date.now();
          state.scannerEvents.push(`restore:${vm}:${snapshot.snapshotId}`);
          return { ...sandbox, sandboxId: `sb-${vm}`, terminate: async (options?: { wait?: boolean }) => { await sandbox.terminate(options); state.terminatedAt[vm - 1] = Date.now(); state.scannerEvents.push(`terminate:${vm}`); }, exec: (argv: string[], params?: { timeoutMs?: number }) => sandbox.exec(argv, params, vm) };
        },
      };
      close() {
        state.clientClose++;
      }
    },
  } as unknown as ModalSdk;
  return { sdk, state };
}

describe("modal provider session lifecycle", () => {
  const config = lifecycleConfig;
  const command = {
    binary: "/usr/bin/true",
    args: [],
    env: {},
    readablePaths: [],
    inputPaths: [],
    writablePaths: [],
    limits: { timeoutMs: 5_000 },
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  async function open(opts: Parameters<typeof fakeSdk>[0] = {}) {
    const { sdk, state } = fakeSdk(opts);
    const provider = createModalProvider(async () => sdk);
    return { state, provider, session: () => provider.openSession(config, { activityId: "a" }) };
  }

  it("closes a creation deadline promptly and terminates a late VM with a fresh client", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const { state, session } = await open({ createGate: gate });
      const pending = session().catch((error: unknown) => error);
      // The 30 s creation deadline, then up to 5 s for the create call to settle before its capacity is quarantined
      // (recheck T #1).
      await vi.advanceTimersByTimeAsync(30_001);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await pending).toBeInstanceOf(Error);
      expect(state.clientClose).toBe(1);
      release(); await vi.advanceTimersByTimeAsync(1);
      expect(state.terminate).toBe(1); expect(state.clientClose).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("hardens kernel link protections once per VM, and reads job output only as the parser user (council K #5)", async () => {
    const { state, session } = await open({ exec: async () => finished() });
    const opened = await session();
    await opened.run!({ ...command, writablePaths: ["/job/out"] });
    await opened.close();
    expect(state.hardened).toBe(1);
  });

  it("root writes only its own control directory; job trees are staged as the parser user (council M #3)", async () => {
    const { state, session } = await open({ exec: async () => finished() });
    const opened = await session();
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-m3-"));
    try {
      const input = path.join(dir, "in.txt");
      await writeFile(input, "first");
      await opened.run!({ ...command, inputPaths: [input], writablePaths: [path.join(dir, "out")] });
      await writeFile(input, "second edit");
      await opened.run!({ ...command, inputPaths: [input], writablePaths: [path.join(dir, "out")] });
      expect(state.rootWrites.length).toBeGreaterThan(0);
      for (const target of state.rootWrites) expect(target.startsWith("/tmp/.docslurp-modal-control")).toBe(true);
      expect(Buffer.from(await state.remote.readFile(input)).toString()).toBe("second edit");
      // Leftover parser-user processes are killed after each command, before anything is read back or staged.
      expect(state.leftoverKills).toBeGreaterThanOrEqual(2);
    } finally {
      await opened.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("commands in a session run one at a time: a command arriving during a run or the leftover kill waits (council P #3, O #4)", async () => {
    let release!: () => void;
    const killGate = new Promise<void>((resolve) => { release = resolve; });
    const slow = running();
    let calls = 0;
    const { state, session } = await open({ killGate, exec: async () => (++calls === 1 ? slow.process : finished()) });
    const opened = await session();
    const first = opened.run!({ ...command, binary: "/bin/first" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = opened.run!({ ...command, binary: "/bin/second" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.events.some((event) => event.startsWith("exec:/bin/second"))).toBe(false); // not while the first runs
    slow.end(0);
    for (let i = 0; i < 50 && !state.events.includes("kill-start"); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.events.some((event) => event.startsWith("exec:/bin/second"))).toBe(false); // nor during the kill
    release();
    await first;
    await second;
    const events = state.events.filter((event) => event === "kill-end" || event.startsWith("exec:"));
    expect(events.slice(0, 3)).toEqual(["exec:/bin/first", "kill-end", "exec:/bin/second"]);
    await opened.close();
  });

  it("a leftover kill that leaves a parser-user process alive fails that command's document and terminates its VM (council O #4, recheck S #2b)", async () => {
    const { state, session } = await open({ killFailsInVm: 1, exec: async () => finished() });
    const opened = await session();
    const failure = await opened.run!(command).catch((error: unknown) => error);
    // The survivors are the command's own processes: its document fails, once, rather than retrying the stage.
    expect(failure).toBeInstanceOf(SandboxOutputError);
    expect(failure).not.toBeInstanceOf(SandboxInfrastructureError);
    expect(String((failure as Error).message)).toMatch(/could not be killed; VM terminated/);
    expect(state.terminate).toBe(1);
    // That VM never runs another command: the next one gets a fresh VM, hardened like the first.
    await expect(opened.run!(command)).resolves.toMatchObject({ exitCode: 0 });
    expect(state.createOptions).toHaveLength(2);
    expect(state.commandVms).toEqual([1, 2]);
    expect(state.hardened).toBe(2);
    await opened.close();
  });

  it("a leftover kill cut short by the session closing is the sandbox's plain retry, not a document verdict or strike", async () => {
    // Modal out of sandboxes (2026-12-06): another document's failure closed the shared session, which terminated this
    // busy VM while its leftover kill ran. The kill cannot verify, but nothing points at this document's processes.
    let release!: () => void;
    const killGate = new Promise<void>((resolve) => { release = resolve; });
    const { state, session } = await open({ killGate, killFails: true, exec: async () => finished() });
    const opened = await session();
    const run = opened.run!(command).catch((error: unknown) => error);
    for (let i = 0; i < 200 && !state.events.includes("kill-start"); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(state.events).toContain("kill-start");
    const closing = opened.close();
    release();
    const failure = await run;
    await closing;
    expect(failure).toBeInstanceOf(SandboxInfrastructureError);
    // Another document's failure closed the session: a plain retry, never this document's strike.
    expect((failure as SandboxInfrastructureError).afterCommand).toBe(false);
    expect((failure as SandboxInfrastructureError).sessionLevel).toBe(true);
    expect(String((failure as Error).message)).toMatch(/session closed while its leftover kill ran/);
  });

  it("a VM whose disk or job roots a command left unusable is that command's strike, never the next document's (council U #8)", async () => {
    const { state, session } = await open({ resetUnhealthyInVm: 1, exec: async () => finished() });
    const opened = await session();
    const failure = await opened.run!({ ...command, affinityKey: "doc-a" }).catch((error: unknown) => error);
    // Checked right after doc-a's own command, as part of the leftover kill, with the job roots to check.
    expect(failure).toBeInstanceOf(SandboxInfrastructureError);
    expect((failure as SandboxInfrastructureError).afterCommand).toBe(true);
    expect(String((failure as Error).message)).toMatch(/unusable after this document's command; VM terminated/);
    expect(state.resets[0]!.roots.length).toBeGreaterThan(0);
    expect(state.terminate).toBe(1);
    // doc-b runs on a fresh VM and never sees the broken one.
    await expect(opened.run!({ ...command, affinityKey: "doc-b" })).resolves.toMatchObject({ exitCode: 0 });
    expect(state.commandVms).toEqual([1, 2]);
    await opened.close();
  });

  it("creates a command's directories in one exec and keeps a document's inputs only across its own commands (council X #7)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-x7-"));
    try {
      const input = path.join(dir, "in.pdf");
      await writeFile(input, "%PDF");
      const { state, session } = await open({ exec: async () => finished() });
      const opened = await session();
      await opened.run!({ ...command, affinityKey: "doc-a", inputPaths: [input], writablePaths: [path.join(dir, "out")] });
      expect(state.mkdirExecs).toBe(1); // writable path and the 7 scratch directories together
      await opened.run!({ ...command, affinityKey: "doc-a", inputPaths: [input] });
      // After each doc-a command, the reset keeps doc-a's uploaded input.
      expect(state.resets.map((reset: { roots: string[] }) => reset.roots.slice(reset.roots.indexOf("--keep")))).toEqual([["--keep", input], ["--keep", input]]);
      await opened.run!({ ...command, affinityKey: "doc-b" });
      // doc-b's command was preceded by a full reset (no --keep), then its own reset kept nothing (it uploaded nothing).
      const tail = state.resets.slice(2).map((reset: { roots: string[] }) => reset.roots.includes("--keep"));
      expect(tail).toEqual([false, false]);
      await opened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("each command gets its own HOME, temp and XDG directories outside its writable paths, wiped after it (council W #1)", async () => {
    const { state, session } = await open({ exec: async () => finished() });
    const opened = await session();
    await opened.run!({ ...command, affinityKey: "doc-a", env: { PATH: "/usr/bin", HOME: "/home/docslurp", TMPDIR: "/tmp" } });
    await opened.run!({ ...command, affinityKey: "doc-b" });
    const [first, second] = state.commandEnvs;
    const scratchOf = (env: Record<string, string>) => env.HOME!.replace(/\/home$/, "");
    for (const env of [first!, second!]) {
      const scratch = scratchOf(env);
      expect(scratch).toMatch(/^\/tmp\/docslurp-parser-sandbox\/\.cmd-\d+-\d+$/);
      expect(env).toMatchObject({ TMPDIR: `${scratch}/tmp`, TMP: `${scratch}/tmp`, TEMP: `${scratch}/tmp`, XDG_CACHE_HOME: `${scratch}/xdg/cache`, XDG_CONFIG_HOME: `${scratch}/xdg/config`, XDG_DATA_HOME: `${scratch}/xdg/data`, XDG_STATE_HOME: `${scratch}/xdg/state`, XDG_RUNTIME_DIR: `${scratch}/xdg/runtime` });
      for (const dir of [env.HOME!, env.TMPDIR!, env.XDG_RUNTIME_DIR!]) expect(state.mkdirs).toContain(dir);
      expect(command.writablePaths.some((w: string) => env.HOME!.startsWith(w))).toBe(false);
    }
    // The caller's own PATH survives; its HOME and TMPDIR do not.
    expect(first!.PATH).toBe("/usr/bin");
    expect(scratchOf(first!)).not.toBe(scratchOf(second!));
    // A root reset ran after each command, on the same VM, before the next one.
    expect(state.resets.map((reset: { vm: number }) => reset.vm)).toEqual([1, 1]);
    const order = state.events.filter((event: string) => event === "reset" || event.startsWith("exec:"));
    expect(order).toEqual([expect.stringMatching(/^exec:/), "reset", expect.stringMatching(/^exec:/), "reset"]);
    await opened.close();
  });

  it("a VM whose image the parser user can write runs nothing (council W #1)", async () => {
    const { state, session } = await open({ lockFails: true, exec: async () => finished() });
    await expect(session()).rejects.toThrow(/creation failed: parser VM image paths are writable by the parser user/);
    expect(state.locks).toBe(1);
    expect(state.commands).toEqual([]);
  });

  it("staging the document's own inputs strikes it only when the VM refuses them; a broken tree blames the previous document (council W #2)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-w2-"));
    try {
      const input = path.join(dir, "in.pdf");
      await writeFile(input, "%PDF");
      const isUpload = (target: string) => target.includes("/upload-");
      const full = await open({ writeFails: (target) => (isUpload(target) ? "ENOSPC: no space left on device" : undefined), exec: async () => finished() });
      const noSpace = await (await full.session()).run!({ ...command, affinityKey: "doc-a", inputPaths: [input] }).catch((error: unknown) => error);
      expect(noSpace).toBeInstanceOf(SandboxInfrastructureError);
      expect((noSpace as SandboxInfrastructureError).afterCommand).toBe(true);
      // Modal reports the same full disk on writeBytes as a bare "I/O error" (real-Modal W2a): still this document's.
      const io = await open({ writeFails: (target) => (isUpload(target) ? "I/O error" : undefined), exec: async () => finished() });
      const ioError = await (await io.session()).run!({ ...command, affinityKey: "doc-a", inputPaths: [input] }).catch((error: unknown) => error);
      expect((ioError as SandboxInfrastructureError).afterCommand).toBe(true);
      const flaky = await open({ writeFails: (target) => (isUpload(target) ? "stream reset by peer" : undefined), exec: async () => finished() });
      const transport = await (await flaky.session()).run!({ ...command, affinityKey: "doc-a", inputPaths: [input] }).catch((error: unknown) => error);
      expect((transport as SandboxInfrastructureError).afterCommand).toBe(false);
      expect((transport as SandboxInfrastructureError).strikes).toBe(false);
      // The worker's read-only assets failing to reach the VM is no document's strike.
      const assets = path.join(dir, "docslurp-clam-definitions-0123");
      await mkdir(assets);
      await writeFile(path.join(assets, "daily.cvd"), "defs");
      const noAssets = await open({ writeFails: (target) => (target.startsWith("/opt/docslurp-assets/") ? "ENOSPC: no space left on device" : undefined), exec: async () => finished() });
      const assetFailure = await (await noAssets.session()).run!({ ...command, affinityKey: "doc-a", readOnlyAssetDir: assets }).catch((error: unknown) => error);
      expect(assetFailure).toBeInstanceOf(SandboxInfrastructureError);
      expect(String((assetFailure as Error).message)).toMatch(/read-only asset staging failed/);
      expect((assetFailure as SandboxInfrastructureError).strikes).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    let broken = false;
    const shared = await open({ treeBroken: () => broken, exec: async () => finished() });
    const opened = await shared.session();
    await opened.run!({ ...command, affinityKey: "doc-a" });
    broken = true;
    const theirs = await opened.run!({ ...command, affinityKey: "doc-b", writablePaths: ["/job/out"] }).catch((error: unknown) => error);
    expect((theirs as SandboxInfrastructureError).blameDocumentId).toBe("doc-a");
    expect((theirs as SandboxInfrastructureError).afterCommand).toBe(false);
    await opened.close();
  });

  it.each(["verified", "mismatch", "unavailable", "mount-missing", "writable"] as const)(
    "uses only confirmed read-only matching ClamAV definitions (%s)",
    async (condition) => {
      const source = await mkdtemp(path.join(tmpdir(), "docslurp-clam-volume-test-"));
      await writeFile(path.join(source, "daily.cvd"), "defs");
      vi.stubEnv("DOCSLURP_CLAMAV_DB_DIR", source);
      const definitions = await stageClamDefinitions(source);
      try {
        const { sdk, state } = fakeSdk({
          clamVolumeUnavailable: condition === "unavailable",
          clamVolumeMountMissing: condition === "mount-missing",
          clamVolumeVerificationExit: condition === "writable" ? 2 : condition === "mismatch" ? 1 : 0,
        });
        const provider = createModalProvider(async () => sdk);
        const opening = provider.openSession({ ...config, clamDefinitionsVolume: "clam-reference" }, { activityId: "a" });
        if (condition === "writable") {
          await expect(opening).rejects.toThrow(/ClamAV volume is not confirmed read-only/);
          expect(state.commands).toHaveLength(0);
          expect(state.terminate).toBe(1);
          return;
        }

        const session = await opening;
        try {
          const file = definitions.files[0]!;
          await expect(session.run!({
            ...command, args: ["--database", file], inputPaths: [file], readOnlyAssetDir: definitions.dir,
          })).resolves.toMatchObject({ exitCode: 0 });
          const mounted = condition !== "unavailable";
          expect(state.createOptions[0]).toMatchObject({
            includeOidcIdentityToken: false, env: {}, secrets: [], cloudBucketMounts: {}, blockNetwork: true,
            volumes: mounted ? {
              [CLAM_VOLUME_MOUNT]: { name: "clam-reference", mount: { readOnly: true, subPath: `/${definitions.hash}` } },
            } : {},
          });
          if (condition === "mount-missing") {
            expect(state.createOptions).toHaveLength(2);
            expect(state.createOptions[1]).toMatchObject({ volumes: {} });
          }
          const expected = condition === "verified" ? CLAM_VOLUME_MOUNT : `/opt/docslurp-assets/${path.basename(definitions.dir)}`;
          expect(state.commands.at(-1)).toEqual(["/usr/bin/true", "--database", `${expected}/daily.cvd`]);
          expect(state.rootWrites.filter((file) => file.endsWith("/daily.cvd"))).toEqual(
            condition === "verified" ? [] : [`${expected}/daily.cvd`],
          );
        } finally {
          await session.close();
        }
      } finally {
        vi.unstubAllEnvs();
        await definitions.release();
        await rm(definitions.dir, { recursive: true, force: true });
        await rm(source, { recursive: true, force: true });
      }
    },
  );

  it("a stuck asset write times out, strikes no one and frees the worker's staging slot (council X #5)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-x5-"));
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const assets = path.join(dir, "docslurp-clam-definitions-0123");
      mkdirSync(assets);
      writeFileSync(path.join(assets, "daily.cvd"), "defs");
      let hang = true;
      const { sdk } = fakeSdk({ assetWriteHangs: () => hang, exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerWorker: 2, assetWriteDeadlineMs: 100 };
      const a = await provider.openSession(pooled, { activityId: "a" });
      const error = await a.run!({ ...command, readOnlyAssetDir: assets }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(SandboxInfrastructureError);
      expect(String((error as Error).message)).toMatch(/read-only asset staging failed: parser VM control deadline exceeded/);
      expect((error as SandboxInfrastructureError).strikes).toBe(false);
      // The slot is free: another VM stages its assets.
      hang = false;
      const b = await provider.openSession(pooled, { activityId: "b" });
      await expect(b.run!({ ...command, readOnlyAssetDir: assets })).resolves.toMatchObject({ exitCode: 0 });
      await a.close(); await b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stages the read-only assets into one VM at a time per worker, never into several at once (council W #7)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-w7-"));
    try {
      const assets = path.join(dir, "docslurp-clam-definitions-0123");
      await mkdir(assets);
      for (const name of ["main.cvd", "daily.cvd"]) await writeFile(path.join(assets, name), name);
      const { sdk, state } = fakeSdk({ assetWriteDelayMs: 40, exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const sessions = await Promise.all(["a", "b", "c"].map((activityId) => provider.openSession({ ...config, vmsPerWorker: 3 }, { activityId })));
      await Promise.all(sessions.map((session) => session.run!({ ...command, readOnlyAssetDir: assets })));
      expect(state.createOptions).toHaveLength(3);
      expect(state.maxAssetWritesInFlight).toBe(1);
      for (const session of sessions) await session.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a wipe that runs past its deadline strikes the command that just ran and terminates the VM; a transport error does not (council X #2)", async () => {
    const slow = await open({ resetThrows: "deadline", exec: async () => finished() });
    const overran = await (await slow.session()).run!(command).catch((error: unknown) => error);
    expect(overran).toBeInstanceOf(SandboxInfrastructureError);
    expect((overran as SandboxInfrastructureError).afterCommand).toBe(true);
    expect(String((overran as Error).message)).toMatch(/scratch wipe ran past its deadline/);
    expect(slow.state.terminate).toBe(1);
    const lost = await open({ resetThrows: "transport", exec: async () => finished() });
    const transport = await (await lost.session()).run!(command).catch((error: unknown) => error);
    expect((transport as SandboxInfrastructureError).afterCommand).toBe(false);
    expect(lost.state.terminate).toBe(1);
  });

  it("document B's own oversize input or job-tree ENOSPC strikes B, never the previous document A (council X #1)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-x1-"));
    try {
      const big = path.join(dir, "big.bin");
      await writeFile(big, "");
      const { truncate } = await import("node:fs/promises");
      await truncate(big, 1024 * 1024 * 1024 + 1);
      const small = path.join(dir, "in.pdf");
      await writeFile(small, "%PDF");
      // Oversize: B's verdict (a document failure), nothing blamed on A.
      const oversize = await open({ exec: async () => finished() });
      const s1 = await oversize.session();
      await s1.run!({ ...command, affinityKey: "doc-a" });
      const tooBig = await s1.run!({ ...command, affinityKey: "doc-b", inputPaths: [big] }).catch((error: unknown) => error);
      expect(tooBig).toBeInstanceOf(SandboxOutputError);
      expect((tooBig as { blameDocumentId?: string }).blameDocumentId).toBeUndefined();
      await s1.close();
      // The copy into B's job tree fails (ENOSPC): B's strike, not A's.
      let failCopy = false;
      const enospc = await open({ exec: async () => finished() });
      const s2 = await enospc.session();
      await s2.run!({ ...command, affinityKey: "doc-a", inputPaths: [small] });
      failCopy = true;
      Object.assign(enospc.state, {});
      const copyFailure = await (async () => {
        const opened = await open({ cpFails: true, exec: async () => finished() });
        const session = await opened.session();
        await session.run!({ ...command, affinityKey: "doc-a" });
        return session.run!({ ...command, affinityKey: "doc-b", inputPaths: [small] }).catch((error: unknown) => error);
      })();
      expect(failCopy).toBe(true);
      expect(copyFailure).toBeInstanceOf(SandboxInfrastructureError);
      expect((copyFailure as SandboxInfrastructureError).afterCommand).toBe(true);
      expect((copyFailure as SandboxInfrastructureError).blameDocumentId).toBeUndefined();
      await s2.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("only a failure after the document's own command ran counts toward its strikes (council U #4)", async () => {
    // VM creation failing (a Modal outage) is a plain retry.
    const { sdk } = fakeSdk({ createFailsFrom: 1, exec: async () => finished() });
    const created = await createModalProvider(async () => sdk).openSession({ ...config, vmsPerActivity: 1 }, { activityId: "a" }).catch((error: unknown) => error);
    expect(created).toBeInstanceOf(SandboxInfrastructureError);
    expect((created as SandboxInfrastructureError).afterCommand).toBe(false);
    // A leftover kill that could not run is Modal's, even after the command.
    const lost = await (await open({ killThrows: "transport", exec: async () => finished() }).then((opened) => opened.session())).run!(command).catch((error: unknown) => error);
    expect((lost as SandboxInfrastructureError).afterCommand).toBe(false);
    // A VM lost while this document's command ran may be its doing: a strike.
    const crashed = await (await open({ exec: async () => { throw new Error("stream reset by peer"); } }).then((opened) => opened.session())).run!(command).catch((error: unknown) => error);
    expect(crashed).toBeInstanceOf(SandboxInfrastructureError);
    expect((crashed as SandboxInfrastructureError).afterCommand).toBe(true);
    // A job tree an earlier document broke is never the next document's strike.
    let broken = false;
    const shared = await open({ treeBroken: () => broken, exec: async () => finished() });
    const opened = await shared.session();
    await opened.run!({ ...command, affinityKey: "doc-a" });
    broken = true;
    const theirs = await opened.run!({ ...command, affinityKey: "doc-b", writablePaths: ["/job/out"] }).catch((error: unknown) => error);
    expect(theirs).toBeInstanceOf(SandboxInfrastructureError);
    expect((theirs as SandboxInfrastructureError).afterCommand).toBe(false);
    await opened.close();
  });

  it("a command after close, or queued when the session closes, is a retryable infrastructure failure (recheck R #2)", async () => {
    const slow = running();
    const { session } = await open({ exec: async () => slow.process });
    const opened = await session();
    const busy = opened.run!(command).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const queued = opened.run!(command).catch((error: unknown) => error);
    await opened.close();
    slow.end(0);
    await busy;
    expect(await queued).toBeInstanceOf(SandboxInfrastructureError);
    const after = await opened.run!(command).catch((error: unknown) => error);
    expect(after).toBeInstanceOf(SandboxInfrastructureError);
    expect(String((after as Error).message)).toMatch(/session is closed/);
  });

  it("an output over the staging limit is the document's failure, metered and never retried as infrastructure (recheck Q #1)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-q1-"));
    const out = path.join(dir, "out");
    try {
      const { state, session } = await open({ exec: async () => { state.remote.put(path.join(out, "bomb.bin"), "x"); return finished(); } });
      const stat = state.remote.stat.bind(state.remote);
      state.remote.stat = async (p: string) => { const entry = await stat(p); return entry && p.endsWith("bomb.bin") ? { ...entry, size: 200 * 1024 * 1024 } : entry; };
      const opened = await session();
      const failure = await opened.run!({ ...command, writablePaths: [out] }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SandboxOutputError);
      expect(failure).not.toBeInstanceOf(SandboxInfrastructureError);
      expect((failure as SandboxOutputError).usage).toBeDefined();
      const { isDocumentLevelFailure } = await import("../../lib/document-failure.js");
      expect(isDocumentLevelFailure(failure)).toBe(true);
      // Its VM is terminated: the disk and processes a hostile document left are not trusted (recheck S #3). The next
      // document gets a fresh VM.
      expect(state.terminate).toBe(1);
      state.remote.stat = stat;
      await expect(opened.run!(command)).resolves.toMatchObject({ exitCode: 0 });
      expect(state.createOptions).toHaveLength(2);
      await opened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("output the job made unreadable is the document's failure; a transport error is infrastructure (recheck Q #1)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-q1-"));
    const out = path.join(dir, "out");
    try {
      const { state, session } = await open({ exec: async () => { state.remote.put(path.join(out, "locked.txt"), "x"); return finished(); } });
      state.remote.readFile = async () => { throw new Error("EACCES"); };
      const opened = await session();
      expect(await opened.run!({ ...command, writablePaths: [out] }).catch((error: unknown) => error)).toBeInstanceOf(SandboxOutputError);
      await opened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const { session } = await open({ exec: async () => { throw new Error("stream reset by peer"); } });
    const opened = await session();
    expect(await opened.run!(command).catch((error: unknown) => error)).toBeInstanceOf(SandboxInfrastructureError);
    await opened.close();
  });

  it("tells the runner when a queued command is admitted (recheck Q #4)", async () => {
    const slow = running();
    let calls = 0;
    const { session } = await open({ exec: async () => (++calls === 1 ? slow.process : finished()) });
    const opened = await session();
    const events: string[] = [];
    const first = opened.run!(command, undefined, { onStart: () => events.push("first") });
    const second = opened.run!(command, undefined, { onStart: () => events.push("second") });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(["first"]); // the second waits for the VM, not yet started
    slow.end(0);
    await Promise.all([first, second]);
    expect(events).toEqual(["first", "second"]);
    await opened.close();
  });

  describe("failures a document can force are its own, not the sandbox's (recheck S #2)", () => {
    it("(a) an output listing over its byte bound fails the document and terminates the VM", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "docslurp-s2a-"));
      const out = path.join(dir, "out");
      try {
        const { state, session } = await open({ exec: async () => finished() });
        await state.remote.mkdir(out);
        // Under 8192 entries, but long names: the JSON listing passes 4 MiB.
        const list = state.remote.list.bind(state.remote);
        state.remote.list = async (p: string) => (p === out
          ? Array.from({ length: 5_000 }, (_, i) => ({ path: path.join(out, `${"n".repeat(900)}${i}`), isDir: false, size: 1, mtime: 1 }))
          : list(p));
        const opened = await session();
        const failure = await opened.run!({ ...command, writablePaths: [out] }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SandboxOutputError);
        expect(String((failure as Error).message)).toMatch(/listing exceeds its limit/);
        expect(state.terminate).toBe(1);
        await opened.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("(b) a leftover kill held up inside the VM (a SIGSTOP loop) fails the document; a kill that cannot run is infrastructure", async () => {
      const stalled = await open({ killThrows: "deadline", exec: async () => finished() });
      const held = await (await stalled.session()).run!(command).catch((error: unknown) => error);
      expect(held).toBeInstanceOf(SandboxOutputError);
      expect(stalled.state.terminate).toBe(1);
      const broken = await open({ killThrows: "transport", exec: async () => finished() });
      const lost = await (await broken.session()).run!(command).catch((error: unknown) => error);
      expect(lost).toBeInstanceOf(SandboxInfrastructureError);
      expect(broken.state.terminate).toBe(1);
    });

    it("(c) a job tree the parser user cannot stage into fails the document that broke it; on a VM another document used last it is infrastructure", async () => {
      const own = await open({ mkdirFails: true, exec: async () => finished() });
      const mine = await (await own.session()).run!({ ...command, affinityKey: "doc-a", writablePaths: ["/job/out"] }).catch((error: unknown) => error);
      // Its own staging failing before its command: its strike, on a fresh VM next time (council X #1).
      expect(mine).toBeInstanceOf(SandboxInfrastructureError);
      expect((mine as SandboxInfrastructureError).afterCommand).toBe(true);
      expect(own.state.terminate).toBe(1);

      let broken = false;
      const shared = await open({ treeBroken: () => broken, exec: async () => finished() });
      const opened = await shared.session();
      await opened.run!({ ...command, affinityKey: "doc-a" });
      // doc-a's command left the tree so that staging fails for the next document on this VM.
      broken = true;
      const theirs = await opened.run!({ ...command, affinityKey: "doc-b", writablePaths: ["/job/out"] }).catch((error: unknown) => error);
      expect(theirs).toBeInstanceOf(SandboxInfrastructureError);
      expect(String((theirs as Error).message)).toMatch(/left unusable by an earlier command/);
      expect(shared.state.terminate).toBe(1);
      await opened.close();
    });

    it("a command flooding its stdout past the bound fails its document", async () => {
      const { state, session } = await open({ exec: async () => finished("x".repeat(9 * 1024 * 1024)) });
      const failure = await (await session()).run!(command).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SandboxOutputError);
      expect(String((failure as Error).message)).toMatch(/stdout exceeds its limit/);
      expect(state.terminate).toBe(1);
    });
  });

  it("creates and hardens the VM before admitting the command; a VM that cannot be created never admits it (recheck S #4)", async () => {
    const { sdk, state } = fakeSdk({ createFailsFrom: 2, exec: async () => finished() });
    const provider = createModalProvider(async () => sdk);
    const opened = await provider.openSession({ ...config, vmsPerActivity: 1, vmIdleSeconds: 0.05 }, { activityId: "a" });
    const events: string[] = [];
    await opened.run!(command, undefined, { onStart: () => events.push(`start after ${state.hardened} hardened`) });
    await new Promise((resolve) => setTimeout(resolve, 120)); // the idle VM is reaped
    const failure = await opened.run!(command, undefined, { onStart: () => events.push("admitted without a VM") }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxInfrastructureError);
    expect(String((failure as Error).message)).toMatch(/creation failed/);
    expect(events).toEqual(["start after 1 hardened"]);
    await opened.close();
  });

  it("re-uploads a document's inputs after another document used the VM (recheck S #7)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-s7-"));
    try {
      const input = path.join(dir, "in.txt");
      await writeFile(input, "doc-a input");
      const { state, session } = await open({ exec: async () => finished() });
      const opened = await session();
      // Each upload goes through its own control-dir temp file (written, then removed): count those.
      const uploads = () => new Set(state.rootWrites.filter((target) => target.includes("/upload-"))).size;
      await opened.run!({ ...command, affinityKey: "doc-a", inputPaths: [input] });
      await opened.run!({ ...command, affinityKey: "doc-a", inputPaths: [input] });
      // The same document's inputs are kept across its own commands (council X #7): no re-upload.
      expect(uploads()).toBe(1);
      // doc-b's parser rewrites doc-a's remote copy.
      await opened.run!({ ...command, affinityKey: "doc-b" });
      await state.remote.writeFile(input, Buffer.from("tampered"));
      await opened.run!({ ...command, affinityKey: "doc-a", inputPaths: [input] });
      expect(uploads()).toBe(2);
      expect(Buffer.from(await state.remote.readFile(input)).toString()).toBe("doc-a input");
      await opened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stages read-only assets once per VM, root-owned and read-only, outside the job tree (real-Modal P1)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-clam-definitions-0123456789abcdef"));
    try {
      await writeFile(path.join(dir, "daily.cvd"), "daily signatures");
      await writeFile(path.join(dir, "main.cvd"), "main signatures");
      const { state, session } = await open({ exec: async () => finished() });
      const opened = await session();
      const name = path.basename(dir);
      const scan = (key: string) => opened.run!({ ...command, affinityKey: key, args: ["--database", path.join(dir, "daily.cvd"), "--database", path.join(dir, "main.cvd"), "/job/in.pdf"], inputPaths: [path.join(dir, "daily.cvd"), path.join(dir, "main.cvd")], readOnlyAssetDir: dir });
      await scan("doc-a");
      await scan("doc-b"); // another document on the same VM: no second copy
      const assetWrites = state.rootWrites.filter((target) => target.startsWith(`/opt/docslurp-assets/${name}/`));
      expect(assetWrites.sort()).toEqual([`/opt/docslurp-assets/${name}/daily.cvd`, `/opt/docslurp-assets/${name}/main.cvd`]);
      // Files read-only, directories root-owned 0755: the parser user (uid 10001) can read them, never change them.
      expect(state.chmods.some((args) => args[0] === "0444" && assetWrites.every((file) => args.includes(file)))).toBe(true);
      expect(state.chmods.some((args) => args[0] === "0755" && args.includes("/opt/docslurp-assets"))).toBe(true);
      // The command reads them at the VM path; nothing of them went through the job-tree upload.
      for (const run of state.commands) expect(run).toEqual(expect.arrayContaining([`/opt/docslurp-assets/${name}/daily.cvd`, `/opt/docslurp-assets/${name}/main.cvd`]));
      expect(state.rootWrites.filter((target) => target.includes("/upload-"))).toEqual([]);
      await opened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("meters each command from its admission, not from its wait in the queue (recheck R #3)", async () => {
    const { session } = await open({ exec: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return finished(); } });
    const opened = await session();
    const startedAt = Date.now();
    const results = await Promise.all([opened.run!(command), opened.run!(command)]);
    const elapsed = (Date.now() - startedAt) / 1000;
    const metered = results.map((result) => Number(result.usage?.metadata?.wallSeconds));
    // One VM, so the two run back to back: together they bill the session's busy time, not 0.3 + 0.6 seconds.
    expect(metered.every((seconds) => seconds >= 0.29 && seconds < 0.45)).toBe(true);
    expect(metered[0]! + metered[1]!).toBeLessThanOrEqual(elapsed + 0.01);
    expect(metered[0]! + metered[1]!).toBeGreaterThanOrEqual(0.58);
    await opened.close();
  });



  describe("a pool of parser VMs per activity (recheck R #5)", () => {
    async function pooled(vmsPerActivity: number, opts: Parameters<typeof fakeSdk>[0] = {}) {
      const { sdk, state } = fakeSdk(opts);
      const provider = createModalProvider(async () => sdk);
      return { state, opened: await provider.openSession({ ...config, vmsPerActivity }, { activityId: "a" }) };
    }

    it("runs concurrent documents in parallel on separate VMs, each VM one command at a time with its own leftover kill", async () => {
      const runs = new Map<number, ReturnType<typeof running>>();
      let active = 0;
      let peak = 0;
      const { state, opened } = await pooled(2, {
        exec: async () => {
          active++; peak = Math.max(peak, active);
          const proc = running();
          runs.set(state.commands.length, proc);
          void proc.process.wait().then(() => active--);
          return proc.process;
        },
      });
      const first = opened.run!({ ...command, affinityKey: "doc-a" });
      const second = opened.run!({ ...command, affinityKey: "doc-b" });
      await vi.waitFor(() => expect(state.commands).toHaveLength(2));
      expect(peak).toBe(2); // both documents' commands run at once
      expect(new Set(state.commandVms)).toEqual(new Set([1, 2]));
      // A third command waits for a VM: the pool never exceeds its cap.
      const third = opened.run!({ ...command, affinityKey: "doc-a" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(state.commands).toHaveLength(2);
      expect(state.createOptions).toHaveLength(2);
      runs.get(1)!.end(0);
      runs.get(2)!.end(0);
      await Promise.all([first, second]);
      await vi.waitFor(() => expect(state.commands).toHaveLength(3));
      runs.get(3)!.end(0);
      await third;
      // doc-a's later command went back to the VM that ran doc-a, which already holds its inputs.
      expect(state.commandVms[2]).toBe(state.commandVms[0]);
      // Every command was followed by its VM's root leftover kill.
      expect(state.leftoverKills).toBe(3);
      expect(state.hardened).toBe(2);
      await opened.close();
      expect(state.terminate).toBe(2);
    });

    it("opens a second VM only when the first is busy", async () => {
      const { state, opened } = await pooled(4, { exec: async () => finished() });
      for (const key of ["a", "b", "c"]) await opened.run!({ ...command, affinityKey: key });
      expect(state.createOptions).toHaveLength(1);
      await opened.close();
    });

    it("a VM that cannot be created for a concurrent command is a retryable infrastructure failure, and the pool recovers", async () => {
      const slow = running();
      let calls = 0;
      const { state, opened } = await pooled(2, { createFailsFrom: 2, exec: async () => (++calls === 1 ? slow.process : finished()) });
      const busy = opened.run!({ ...command, affinityKey: "a" });
      await vi.waitFor(() => expect(state.commands).toHaveLength(1));
      const failure = await opened.run!({ ...command, affinityKey: "b" }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SandboxInfrastructureError);
      expect(String((failure as Error).message)).toMatch(/modal sandbox creation failed: no capacity/);
      slow.end(0);
      await busy;
      // The failed lane is gone; the next command runs on the healthy VM.
      await expect(opened.run!({ ...command, affinityKey: "b" })).resolves.toMatchObject({ exitCode: 0 });
      expect(state.commandVms).toEqual([1, 1]);
      await opened.close();
    });

    it("a command waiting for a VM can be aborted, and close fails waiting commands as infrastructure", async () => {
      const slow = running();
      const { opened } = await pooled(1, { exec: async () => slow.process });
      const busy = opened.run!(command).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const controller = new AbortController();
      const aborted = opened.run!(command, controller.signal).catch((error: unknown) => error);
      controller.abort();
      const abortedError = await aborted;
      expect(abortedError).toBeInstanceOf(SandboxRunError);
      expect(abortedError).not.toBeInstanceOf(SandboxInfrastructureError);
      const waiting = opened.run!(command).catch((error: unknown) => error);
      await opened.close();
      slow.end(0);
      await busy;
      expect(await waiting).toBeInstanceOf(SandboxInfrastructureError);
    });

    it("reaps a VM idle past the window; the next command opens a fresh one (VM pool follow-up)", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const opened = await provider.openSession({ ...config, vmsPerActivity: 2, vmIdleSeconds: 0.1 }, { activityId: "a" });
      await opened.run!(command);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(state.terminate).toBe(0); // still inside the window
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(state.terminate).toBe(1);
      await opened.run!(command);
      expect(state.createOptions).toHaveLength(2);
      await opened.close();
      expect(state.terminate).toBe(2);
    });

    it("meters each VM's whole life, from creation to terminate, across commands, idle time and reaping", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return finished(); } });
      const provider = createModalProvider(async () => sdk);
      const opened = await provider.openSession({ ...config, vmsPerActivity: 2, vmIdleSeconds: 0.15 }, { activityId: "a" });
      const recorded: number[] = [];
      const gaps: number[] = [];
      const hooks = { recordUsage: (event: { metadata?: Record<string, unknown> }) => {
        recorded.push(Number(event.metadata?.wallSeconds));
        if (event.metadata?.sharedIdle) gaps.push(Number(event.metadata.wallSeconds));
      } };
      const metered: number[] = [];
      const run = async (key: string) => metered.push(Number((await opened.run!({ ...command, affinityKey: key }, undefined, hooks)).usage?.metadata?.wallSeconds));
      await new Promise((resolve) => setTimeout(resolve, 80)); // idle before the first command
      await Promise.all([run("a"), run("b")]); // two VMs
      await new Promise((resolve) => setTimeout(resolve, 60)); // idle between commands
      await run("a");
      await new Promise((resolve) => setTimeout(resolve, 300)); // both reaped
      expect(state.terminate).toBe(2);
      const lifetime = state.createdAt.reduce((total, created, index) => total + (state.terminatedAt[index]! - created), 0) / 1000;
      const billed = [...metered, ...recorded].reduce((total, seconds) => total + seconds, 0);
      // The eager VM waits before its first command. The second VM starts on demand.
      expect(gaps).toHaveLength(2);
      expect(gaps[0]).toBeGreaterThanOrEqual(0.07);
      expect(gaps[1]).toBeGreaterThanOrEqual(0.05);
      expect(recorded).toHaveLength(4); // prewarm, inter-command gap, two tails
      expect(Math.abs(billed - lifetime)).toBeLessThan(0.05);
      await opened.close();
    });

    it("bills a VM from when Modal's create returns, not from the request (real-Modal M1)", async () => {
      // A slow app lookup before the create returns: about 0.2 s Modal never bills.
      const createGate = new Promise<void>((resolve) => setTimeout(resolve, 200));
      const { sdk, state } = fakeSdk({ lookupDelayMs: 200, createGate, exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const requested = Date.now();
      const opened = await provider.openSession({ ...config, vmsPerActivity: 1, vmIdleSeconds: 60 }, { activityId: "a" });
      const tails: number[] = [];
      const result = await opened.run!(command, undefined, { recordUsage: (event) => tails.push(Number(event.metadata?.wallSeconds)) });
      await opened.close();
      expect(state.createdAt[0]! - requested).toBeGreaterThanOrEqual(190);
      const lifetime = (state.terminatedAt[0]! - state.createdAt[0]!) / 1000;
      const billed = Number(result.usage?.metadata?.wallSeconds) + tails.reduce((total, seconds) => total + seconds, 0);
      expect(Math.abs(billed - lifetime)).toBeLessThan(0.05);
      expect(billed).toBeLessThan((state.terminatedAt[0]! - requested) / 1000 - 0.15);
    });

    it("settle terminates idle VMs and records their remaining time before the stage's checkpoint", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const opened = await provider.openSession({ ...config, vmsPerActivity: 2, vmIdleSeconds: 60 }, { activityId: "a" });
      const recorded: unknown[] = [];
      await opened.run!(command, undefined, { recordUsage: (event) => {
        if (!event.metadata?.sharedIdle) recorded.push(event);
      } });
      await opened.settle!();
      expect(state.terminate).toBe(1);
      expect(recorded).toHaveLength(1);
      await opened.run!(command); // still usable: a fresh VM
      expect(state.createOptions).toHaveLength(2);
      await opened.close();
    });

    it("caps parser VMs per worker across activities; a waiting activity takes another activity's idle VM", async () => {
      const slow = running();
      let calls = 0;
      const { sdk, state } = fakeSdk({ exec: async () => (++calls === 1 ? slow.process : finished()) });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerActivity: 4, vmsPerWorker: 2, vmIdleSeconds: 60 };
      const a = await provider.openSession(pooled, { activityId: "a" });
      const b = await provider.openSession(pooled, { activityId: "b" });
      expect(state.createOptions).toHaveLength(2);
      const busy = a.run!({ ...command, affinityKey: "x" }); // A's VM busy
      await vi.waitFor(() => expect(state.commands).toHaveLength(1));
      await b.run!(command); // B's own VM; B is now idle with one VM
      // A wants a second VM: the worker is at its limit, so B's idle VM is reaped for it.
      await a.run!({ ...command, affinityKey: "y" });
      expect(state.createOptions).toHaveLength(3);
      expect(state.terminate).toBe(1);
      slow.end(0);
      await busy;
      await Promise.all([a.close(), b.close()]);
      expect(state.terminate).toBe(3);
    });

    it("holds the worker's VM capacity and keeps metering until Modal acknowledges a slow terminate (recheck T #1)", async () => {
      let ack!: () => void;
      const terminateGate = new Promise<void>((resolve) => (ack = resolve));
      const { sdk, state } = fakeSdk({ terminateGate, exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerActivity: 1, vmsPerWorker: 1, vmIdleSeconds: 60 };
      const a = await provider.openSession(pooled, { activityId: "a" });
      const tails: number[] = [];
      await a.run!(command, undefined, { recordUsage: (event) => {
        if (!event.metadata?.sharedIdle) tails.push(Number(event.metadata?.wallSeconds));
      } });
      const settling = a.settle!(); // terminate requested, not yet acknowledged
      const opening = provider.openSession(pooled, { activityId: "b" });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(state.createOptions).toHaveLength(1); // no second VM while the first may still run
      expect(tails).toEqual([]); // still metering
      ack();
      await settling;
      const b = await opening;
      expect(state.createOptions).toHaveLength(2);
      expect(tails).toHaveLength(1);
      expect(tails[0]!).toBeGreaterThanOrEqual(0.11); // metered through the acknowledgement
      expect(state.createdAt[1]!).toBeGreaterThanOrEqual(state.terminatedAt[0]!); // never two at once
      await b.close();
    });

    it("quarantines capacity after a terminate that cannot be confirmed, billed to the VM's lifetime limit (recheck T #1)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { sdk, state } = fakeSdk({ terminateFails: true, exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerActivity: 1, vmsPerWorker: 1, vmIdleSeconds: 60, sessionTimeoutSeconds: 0.4 };
      const a = await provider.openSession(pooled, { activityId: "a" });
      const tails: number[] = [];
      await a.run!(command, undefined, { recordUsage: (event) => {
        if (!event.metadata?.sharedIdle) tails.push(Number(event.metadata?.wallSeconds));
      } });
      await a.settle!();
      expect(state.lateTerminate).toBe(1); // retried on a fresh client, refused too
      expect(tails).toHaveLength(1);
      // Billed to the lifetime limit counted from creation (0.4 s), not to the failed request.
      const created = state.createdAt[0]!;
      expect(tails[0]!).toBeGreaterThan(0.3);
      const started = Date.now();
      const b = provider.openSession(pooled, { activityId: "b" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(state.createOptions).toHaveLength(1); // the quarantined token is still taken
      await b.then((session) => session.close().catch(() => {}));
      expect(state.createdAt[1]!).toBeGreaterThanOrEqual(created + 400 - 5); // only after the limit
      expect(Date.now() - started).toBeLessThan(2_500);
    });

    it("a quarantined VM's capacity is held for its lifetime from when Modal created it, not from the request (council V #1)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { sdk, state } = fakeSdk({ terminateFails: true, lookupDelayMs: 300, exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerActivity: 1, vmsPerWorker: 1, vmIdleSeconds: 60, sessionTimeoutSeconds: 0.4 };
      const a = await provider.openSession(pooled, { activityId: "a" });
      await a.run!(command);
      await a.settle!(); // terminate refused: quarantined
      const b = await provider.openSession(pooled, { activityId: "b" });
      // The replacement's own create came at least the lifetime after the first VM's create returned.
      expect(state.createdAt[1]! - state.createdAt[0]!).toBeGreaterThanOrEqual(400 - 5);
      await b.close().catch(() => {});
    });

    it("holds capacity while a creation is unconfirmed, and frees it once the late VM is stopped (council V #1)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        let release!: () => void;
        const createGate = new Promise<void>((resolve) => (release = resolve));
        const { sdk, state } = fakeSdk({ createGate, exec: async () => finished() });
        const provider = createModalProvider(async () => sdk);
        const pooled = { ...config, vmsPerActivity: 1, vmsPerWorker: 1, vmIdleSeconds: 60, createSettleMs: 30 };
        // A's create hangs past its 30 s deadline; its terminate gives up waiting after 30 ms: creation unconfirmed.
        const failed = provider.openSession(pooled, { activityId: "a" }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(30_001);
        await vi.advanceTimersByTimeAsync(31);
        expect(await failed).toBeInstanceOf(Error);
        // The worker's only token stays with the unconfirmed create: B does not start a VM, however long it waits.
        let bOpened = false;
        const b = provider.openSession(pooled, { activityId: "b" }).then((session) => { bOpened = true; return session; });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(bOpened).toBe(false);
        expect(state.createOptions).toHaveLength(1);
        // The create finally returns: that late VM is stopped (fresh client), and only then does B get the token.
        release();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(state.lateTerminate).toBe(1);
        const session = await b;
        expect(state.createOptions).toHaveLength(2);
        await session.close();
      } finally { vi.useRealTimers(); }
    });

    it("frees an unconfirmed creation's capacity as soon as Modal rejects that create, with no quarantine (council U #7)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        let reject!: (error: Error) => void;
        const createGate = new Promise<void>((_resolve, fail) => (reject = fail));
        createGate.catch(() => {});
        const { sdk, state } = fakeSdk({ createGate, exec: async () => finished() });
        const provider = createModalProvider(async () => sdk);
        const pooled = { ...config, vmsPerActivity: 1, vmsPerWorker: 1, vmIdleSeconds: 60, createSettleMs: 30 };
        const failed = provider.openSession(pooled, { activityId: "a" }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(30_001);
        await vi.advanceTimersByTimeAsync(31);
        expect(await failed).toBeInstanceOf(Error);
        // B waits: the worker's only token is with A's unconfirmed create.
        const b = provider.openSession(pooled, { activityId: "b" }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state.createOptions).toHaveLength(1);
        // Modal rejects the late create: no VM exists, so nothing is stopped and the token goes straight to B (not 15 min).
        // (This fake's gate rejects B's create too; what matters is that B was admitted to create a VM.)
        reject(new Error("create rejected"));
        await vi.advanceTimersByTimeAsync(100);
        expect(state.createOptions).toHaveLength(2);
        expect(state.lateTerminate).toBe(0);
        await vi.advanceTimersByTimeAsync(31_000);
        await b;
      } finally { vi.useRealTimers(); }
    });

    it("releases an unconfirmed creation's capacity at the lifetime backstop if its create call never settles (council W #6)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const never = new Promise<void>(() => {});
        const { sdk, state } = fakeSdk({ createGate: never, exec: async () => finished() });
        const provider = createModalProvider(async () => sdk);
        const pooled = { ...config, vmsPerActivity: 1, vmsPerWorker: 1, vmIdleSeconds: 60, createSettleMs: 30, unconfirmedBackstopMs: 120_000 };
        const failed = provider.openSession(pooled, { activityId: "a" }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(30_001);
        await vi.advanceTimersByTimeAsync(31);
        expect(await failed).toBeInstanceOf(Error);
        const b = provider.openSession(pooled, { activityId: "b" }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(88_900); // ~119.9 s after the create request
        expect(state.createOptions).toHaveLength(1); // still held
        await vi.advanceTimersByTimeAsync(1_200); // past 120 s from the request, not from the terminate (council X #5)
        expect(state.createOptions).toHaveLength(2); // the backstop freed it for B
        await vi.advanceTimersByTimeAsync(31_000);
        await b;
      } finally { vi.useRealTimers(); }
    });

    it("after a create that fails in transit, finds a VM Modal made anyway by its name and stops it (council W #6)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const orphaned = fakeSdk({ createFails: true, orphanOnFailedCreate: true, exec: async () => finished() });
      await expect(createModalProvider(async () => orphaned.sdk).openSession(config, { activityId: "a" })).rejects.toThrow(/creation failed/);
      const name = (orphaned.state.createOptions[0] as { name?: string }).name!;
      expect(name).toMatch(/^docslurp-parser-[0-9a-f]{24}$/);
      expect(orphaned.state.lookups).toEqual([name]);
      expect(orphaned.state.orphanTerminates).toEqual([name]);
      // No VM by that name: nothing to stop, nothing logged as a failure.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const clean = fakeSdk({ createFails: true, exec: async () => finished() });
      await expect(createModalProvider(async () => clean.sdk).openSession(config, { activityId: "a" })).rejects.toThrow(/creation failed/);
      expect(clean.state.lookups).toHaveLength(1);
      expect(clean.state.orphanTerminates).toEqual([]);
      expect(warn.mock.calls.some((call) => String(call[0]).includes("orphan-vm-lookup-failed"))).toBe(false);
    });

    it("waits for a worker VM before admitting a command, and an abort ends that wait (recheck T #2)", async () => {
      const slow = running();
      let calls = 0;
      const { sdk, state } = fakeSdk({ exec: async (argv) => (argv[0] === "/bin/slow" && ++calls === 1 ? slow.process : finished()) });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerActivity: 2, vmsPerWorker: 1, vmIdleSeconds: 60 };
      const b = await provider.openSession(pooled, { activityId: "b" });
      await b.run!(command); // B's VM, now idle
      const a = await provider.openSession(pooled, { activityId: "a" }); // the worker is full: B's idle VM is reaped for A
      expect(state.terminate).toBe(1);
      const busy = a.run!({ ...command, binary: "/bin/slow" });
      await vi.waitFor(() => expect(state.commands.some(([binary]) => binary === "/bin/slow")).toBe(true));

      // B has no VM and the worker no token: B's command is queued, not admitted, and its abort ends the wait.
      const events: string[] = [];
      const controller = new AbortController();
      const waiting = b.run!(command, controller.signal, { onStart: () => events.push("aborted") }).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(events).toEqual([]);
      controller.abort();
      const aborted = await waiting;
      expect(aborted).toBeInstanceOf(SandboxRunError);
      expect(aborted).not.toBeInstanceOf(SandboxInfrastructureError);

      // Another waits the same way, and is admitted once A's VM is idle and handed over.
      const later = b.run!(command, undefined, { onStart: () => events.push("later") });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(events).toEqual([]);
      slow.end(0);
      await Promise.all([busy, later]);
      expect(events).toEqual(["later"]);
      expect(state.createOptions).toHaveLength(3); // B, A, then B again: never two at once (worker cap 1)
      for (let vm = 1; vm < 3; vm++) expect(state.createdAt[vm]!).toBeGreaterThanOrEqual(state.terminatedAt[vm - 1]!);
      await Promise.all([a.close(), b.close()]);
    });

    it("a command waiting for a worker VM takes over its own activity's VM when it goes idle, instead of a new one (real-Modal P2)", async () => {
      let ack!: () => void;
      const terminateGate = new Promise<void>((resolve) => (ack = resolve));
      const slow = running();
      let calls = 0;
      const { sdk, state } = fakeSdk({ terminateGate, exec: async (argv) => (argv[0] === "/bin/slow" && ++calls === 1 ? slow.process : finished()) });
      const provider = createModalProvider(async () => sdk);
      const pooled = { ...config, vmsPerActivity: 2, vmsPerWorker: 2, vmIdleSeconds: 60 };
      const c = await provider.openSession(pooled, { activityId: "c" });
      await c.run!(command); // C's VM, idle
      const a = await provider.openSession(pooled, { activityId: "a" });
      const busy = a.run!({ ...command, binary: "/bin/slow", affinityKey: "x" });
      await vi.waitFor(() => expect(state.commands.some(([binary]) => binary === "/bin/slow")).toBe(true));
      // A's second command opens a lane (C holds an idle VM to give up); C's terminate is slow, so it waits for a token.
      const second = a.run!({ ...command, affinityKey: "y" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(state.createOptions).toHaveLength(2);
      slow.end(0); // A's own VM goes idle: the waiting command takes it over
      await Promise.all([busy, second]);
      expect(state.createOptions).toHaveLength(2); // no third VM for A
      ack();
      await Promise.all([a.close(), c.close()]);
    });

    it("sizes the pool from the document and candidate concurrency settings", () => {
      expect(modalVmsPerActivity({ WORKER_DOC_CONCURRENCY: "4" })).toBe(8);
      expect(modalVmsPerActivity({ WORKER_DOC_CONCURRENCY: "4", WORKER_SERIALIZE_PDF_CANDIDATES: "1" })).toBe(4);
      expect(modalVmsPerActivity({ WORKER_DOC_CONCURRENCY: "1", WORKER_SERIALIZE_PDF_CANDIDATES: "true" })).toBe(1);
      expect(modalVmsPerActivity({ WORKER_DOC_CONCURRENCY: "4", DOCSLURP_MODAL_VMS_PER_ACTIVITY: "3" })).toBe(3);
      expect(modalVmsPerActivity({ WORKER_DOC_CONCURRENCY: "64" })).toBe(16);
      expect(modalVmsPerActivity({ DOCSLURP_MODAL_VMS_PER_ACTIVITY: "0", WORKER_DOC_CONCURRENCY: "2" })).toBe(4);
      expect(modalVmsPerWorker({ WORKER_ACTIVITY_CONCURRENCY: "2" })).toBe(2);
      expect(modalVmsPerWorker({ WORKER_ACTIVITY_CONCURRENCY: "8", DOCSLURP_MODAL_VMS_PER_WORKER: "3" })).toBe(3);
      expect(modalVmIdleSeconds({})).toBe(20);
      expect(modalVmIdleSeconds({ DOCSLURP_MODAL_VM_IDLE_SECONDS: "0" })).toBe(20);
      expect(modalVmIdleSeconds({ DOCSLURP_MODAL_VM_IDLE_SECONDS: "45" })).toBe(45);
      expect(modalVmParkSeconds({})).toBe(30);
      expect(modalVmParkSeconds({ DOCSLURP_MODAL_VM_PARK_SECONDS: "0" })).toBe(0);
      expect(modalVmParkSeconds({ DOCSLURP_MODAL_VM_PARK_SECONDS: "120" })).toBe(120);
      expect(modalVmParkSeconds({ DOCSLURP_MODAL_VM_PARK_SECONDS: "999" })).toBe(30);
    });
  });

  it("a job VM whose link hardening fails runs nothing and is terminated (Modal check)", async () => {
    const commands: string[][] = [];
    const { state, session } = await open({ hardeningFails: true, exec: async (argv) => { commands.push(argv); return finished(); } });
    await expect(session()).rejects.toThrow(/creation failed/);
    expect(state.hardened).toBe(1);
    expect(commands).toEqual([]);
    expect(state.terminate).toBe(1);
  });

  it("starts every parser VM with the idle command, never the image's entrypoint (validation N1)", async () => {
    const { state, session } = await open();
    await (await session()).close();
    expect(state.createOptions[0]).toMatchObject({ command: ["sleep", "infinity"] });
  });

  it("a terminate request that never answers is retried on a fresh client and does not hang close (validation N1)", async () => {
    vi.useFakeTimers();
    try {
      const { state, session } = await open({ terminateHangs: true });
      const opened = await session();
      const closing = opened.close().then(() => "closed", (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await closing).toBe("closed");
      expect(state.lateTerminate).toBe(1);
      expect(state.clientClose).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("the startup probe's VM gets a short lifetime and a stuck teardown does not fail the probe (validation N1)", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { sdk, state } = fakeSdk({ terminateHangs: true, exec: async () => finished(JSON.stringify({ protocol: "parser-vm@5", uid: 10001, links: { hardlinks: 1, symlinks: 1 }, hardening: { suidDumpable: 0, ptraceScope: 1 }, qpdfVersion: "12.2.0" })) });
      const provider = createModalProvider(async () => sdk);
      const probing = provider.probe(config);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await probing).toMatchObject({ ok: true });
      expect(state.createOptions[0]).toMatchObject({ command: ["sleep", "infinity"], timeoutMs: Math.min(config.sessionTimeoutSeconds, 120) * 1000 });
      expect(state.lateTerminate).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("close terminates the sandbox once and is idempotent", async () => {
    const { state, session } = await open();
    const opened = await session();
    await opened.close();
    await opened.close();
    expect(state.terminate).toBe(1);
    expect(state.clientClose).toBe(1);
    expect(state.createOptions[0]).toMatchObject({ runtime: "vm", blockNetwork: true, includeOidcIdentityToken: false, env: {}, secrets: [], volumes: {}, cloudBucketMounts: {} });
  });

  /** Usage lines logged for this test's commands. */
  function usageLines(): string[] {
    return vi.mocked(console.log).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[sandbox-usage]"));
  }

  it("aborting a command kills its process group and rejects only that command", async () => {
    const processes = new Map<string, ReturnType<typeof running>>();
    let calls = 0;
    const { state, session } = await open({
      exec: async (_command, control) => {
        if (++calls > 1) return finished("second");
        const proc = running();
        processes.set(control, proc);
        return proc.process;
      },
      onKill: (control) => processes.get(control)?.end(137),
    });
    const opened = await session();
    const controller = new AbortController();
    const running1 = opened.run!(command, controller.signal).catch((e: unknown) => e);
    await vi.waitFor(() => expect(processes.size).toBe(1));
    controller.abort();
    const error = await running1;
    expect(error).toBeInstanceOf(SandboxRunError);
    expect((error as Error).message).toBe("modal sandbox command aborted");
    expect(state.kills).toEqual([...processes.keys()]);
    expect(state.terminate).toBe(0);
    // Usage is recorded exactly once for the aborted command.
    expect((error as SandboxRunError).usage?.provider).toBe("modal");
    expect(usageLines()).toHaveLength(1);

    const next = await opened.run!(command);
    expect(next.stdout).toBe("second");
    expect(usageLines()).toHaveLength(2);
    await opened.close();
    expect(state.terminate).toBe(1);
  });

  it("starts no remote process when the abort lands while inputs are staging", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-modal-abort-"));
    try {
      const input = path.join(dir, "input.pdf");
      writeFileSync(input, "%PDF");
      const { state, session } = await open();
      const opened = await session();
      const controller = new AbortController();
      const write = state.remote.writeFile.bind(state.remote);
      state.remote.writeFile = async (p, data) => {
        controller.abort();
        await write(p, data);
      };
      const error = await opened.run!({ ...command, inputPaths: [input], writablePaths: [dir] }, controller.signal).catch(
        (e: unknown) => e,
      );
      expect((error as Error).message).toBe("modal sandbox command aborted");
      expect(state.commands).toEqual([]);
      expect(state.kills).toEqual([]);
      expect(usageLines()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes an aborted command's partial output remotely and never downloads it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-modal-abort-"));
    try {
      const partial = path.join(dir, "partial.json");
      const processes = new Map<string, ReturnType<typeof running>>();
      const { state, session } = await open({
        exec: async ([binary], control) => {
          if (binary === "partial") {
            state.remote.put(partial, "{\"incomplete\":");
            const proc = running();
            processes.set(control, proc);
            return proc.process;
          }
          state.remote.put(path.join(dir, "ok.json"), "{}");
          return finished();
        },
        // Killing stops the process; it writes nothing after the kill.
        onKill: (control) => processes.get(control)?.end(137),
      });
      const opened = await session();
      const controller = new AbortController();
      const aborted = opened.run!({ ...command, binary: "partial", writablePaths: [dir] }, controller.signal).catch(
        (e: unknown) => e,
      );
      await vi.waitFor(() => expect(processes.size).toBe(1));
      controller.abort();
      expect((await aborted) as Error).toBeInstanceOf(SandboxRunError);
      expect(state.remote.files.has(partial)).toBe(false);
      expect(existsSync(partial)).toBe(false);

      await opened.run!({ ...command, binary: "ok", writablePaths: [dir] });
      expect(readFileSync(path.join(dir, "ok.json"), "utf8")).toBe("{}");
      expect(existsSync(partial)).toBe(false);
      await opened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills a timed-out command and discards its partial output", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-modal-timeout-"));
    try {
      const partial = path.join(dir, "partial.json");
      const { state, session } = await open({
        exec: async () => {
          state.remote.put(partial, "{");
          throw new Error("Deadline exceeded while streaming stdio for exec x");
        },
      });
      const opened = await session();
      const result = await opened.run!({ ...command, writablePaths: [dir] });
      expect(result.exitCode).toBeNull();
      expect(state.kills).toHaveLength(1);
      expect(state.remote.files.has(partial)).toBe(false);
      expect(existsSync(partial)).toBe(false);
      expect(usageLines()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a discard that fails terminates the VM; the next command runs on a fresh one (recheck Q #8)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-modal-discard-"));
    try {
      const partial = path.join(dir, "partial.json");
      let calls = 0;
      const { state, session } = await open({
        exec: async () => {
          if (++calls > 1) return finished();
          state.remote.put(partial, "{");
          throw new Error("Deadline exceeded while streaming stdio for exec x");
        },
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const remove = state.remote.remove.bind(state.remote);
      state.remote.remove = async () => { throw new Error("rm failed"); };
      const opened = await session();
      expect((await opened.run!({ ...command, writablePaths: [dir] })).exitCode).toBeNull();
      expect(state.terminate).toBe(1);
      state.remote.remove = remove;
      await expect(opened.run!({ ...command, writablePaths: [dir] })).resolves.toMatchObject({ exitCode: 0 });
      expect(state.createOptions).toHaveLength(2);
      expect(state.commandVms).toEqual([1, 2]);
      await opened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes an aborted command's changes before the next command in the session starts (commands run one at a time, council O #4)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-modal-serial-"));
    try {
      const processes = new Map<string, ReturnType<typeof running>>();
      const { state, session } = await open({
        exec: async ([binary]) => {
          const proc = running();
          processes.set(binary, proc);
          state.remote.put(path.join(dir, `${binary}.json`), binary === "next" ? "{\"done\":true}" : "{");
          if (binary === "next") proc.end(0);
          return proc.process;
        },
        onKill: () => processes.get("aborted")?.end(137),
      });
      const opened = await session();
      const controller = new AbortController();
      const aborted = opened.run!({ ...command, binary: "aborted", writablePaths: [dir] }, controller.signal).catch((e: unknown) => e);
      await vi.waitFor(() => expect(processes.has("aborted")).toBe(true));
      const next = opened.run!({ ...command, binary: "next", writablePaths: [dir] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(processes.has("next")).toBe(false); // waits for the aborted command, its discard and the leftover kill
      controller.abort();
      expect((await aborted) as Error).toBeInstanceOf(SandboxRunError);
      await next;
      expect(state.remote.removed).toEqual([path.join(dir, "aborted.json")]);
      expect(readFileSync(path.join(dir, "next.json"), "utf8")).toBe("{\"done\":true}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it("reports an exec error caused by an abort while the exec starts as an abort", async () => {
    const controller = new AbortController();
    const { state, session } = await open({
      exec: async () => {
        controller.abort();
        throw new Error("stream reset while starting exec");
      },
    });
    const opened = await session();
    const error = await opened.run!(command, controller.signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxRunError);
    expect((error as Error).message).toBe("modal sandbox command aborted");
    expect(state.kills).toHaveLength(1);
    expect(usageLines()).toHaveLength(1);
  });

  it("drops pending removals and queued commands once the session is closed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docslurp-modal-closed-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const processes = new Map<string, ReturnType<typeof running>>();
      const { state, session } = await open({
        exec: async ([binary]) => {
          const proc = running();
          processes.set(binary, proc);
          state.remote.put(path.join(dir, `${binary}.json`), "{");
          return proc.process;
        },
        onKill: () => processes.get("aborted")?.end(137),
      });
      const opened = await session();
      const controller = new AbortController();
      const aborted = opened.run!({ ...command, binary: "aborted", writablePaths: [dir] }, controller.signal).catch((e: unknown) => e);
      await vi.waitFor(() => expect(processes.has("aborted")).toBe(true));
      const queued = opened.run!({ ...command, binary: "queued", writablePaths: [dir] }).catch((e: unknown) => e);
      await opened.close();
      controller.abort();
      await aborted;
      expect(await queued).toBeInstanceOf(Error);
      expect(processes.has("queued")).toBe(false);
      expect(state.remote.removed).toEqual([]);
      // No discard ran against the closed sandbox (the only warning allowed is the idle VM time this direct run, outside
      // a stage, has nowhere to record).
      expect(warn.mock.calls.filter(([line]) => !String(line).startsWith("[sandbox-usage]"))).toEqual([]);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an already-aborted command without terminating the session", async () => {
    const { state, session } = await open();
    const opened = await session();
    const error = await opened.run!(command, AbortSignal.abort()).catch((e: unknown) => e);
    expect((error as Error).message).toContain("aborted");
    expect(state.terminate).toBe(0);
    await expect(opened.run!(command)).resolves.toMatchObject({ exitCode: 0 });
  });

  it("terminates and releases the client when sandbox creation fails", async () => {
    const { state, session } = await open({ createFails: true });
    await expect(session()).rejects.toThrow("modal sandbox creation failed");
    expect(state.clientClose).toBe(1);
  });

  it("rethrows a non-timeout exec error instead of reporting a timeout", async () => {
    const { session } = await open({
      exec: async () => {
        throw new Error("container crashed");
      },
    });
    const opened = await session();
    await expect(opened.run!(command)).rejects.toThrow("container crashed");
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(
      /status=command-failed activity=a lane=\d+ binary=true exit_code=unknown timed_out=false cpu_request=1 cpu_limit=1 memory_request_mib=512 memory_limit_mib=512 reason=exec-error/,
    ));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("container crashed"));
  });

  it("returns the command's provider cost as a usage event, and attaches it to failures", async () => {
    const { session } = await open();
    const opened = await session();
    const result = await opened.run!(command);
    expect(result.usage).toMatchObject({ provider: "modal", metric: "sandbox_compute", costCents: 0 });

    const failing = await open({
      exec: async () => {
        throw new Error("container crashed");
      },
    });
    const error = await (await failing.session()).run!(command).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxRunError);
    expect((error as SandboxRunError).usage?.provider).toBe("modal");
  });

  it("pulls the image with the named registry secret when one is configured", async () => {
    const { sdk, state } = fakeSdk();
    const provider = createModalProvider(async () => sdk);
    await (await provider.openSession({ ...config, registrySecret: "ghcr-pull" }, { activityId: "a" })).close();
    await (await provider.openSession(config, { activityId: "b" })).close();
    expect(state.images).toEqual([
      ["debian:trixie-slim", { secret: "ghcr-pull" }],
      ["debian:trixie-slim", undefined],
    ]);
  });

  it("rounds a command's time limit up to the whole seconds Modal accepts", async () => {
    const { state, session } = await open();
    const opened = await session();
    await opened.run!({ ...command, limits: { timeoutMs: 1_500 } });
    await opened.run!({ ...command, limits: { timeoutMs: 30_000 } });
    expect(state.commandTimeouts).toEqual([2_000, 30_000]);
  });

  it("reports an exec deadline as a killed command", async () => {
    const { session } = await open({
      exec: async () => {
        throw new Error("Deadline exceeded while streaming stdio for exec x");
      },
    });
    const opened = await session();
    const result = await opened.run!(command);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain("time limit");
    expect(result.cpuSecondsMeasurement).toBe("provider-estimate");
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/status=command-failed activity=a lane=\d+ binary=true exit_code=unknown timed_out=true/));
    await opened.close();
  });

  it("labels CPU estimates and logs signal-style exits without logging ordinary parser verdicts", async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const statuses = [1, 137];
    const { provider } = await open({
      exec: async () => {
        now.mockReturnValue(Date.now() + 1_000);
        return finished("", statuses.shift());
      },
    });
    const session = await provider.openSession({ ...config, cpuLimit: 2, memoryLimitMb: 4096 }, { activityId: "a" });
    try {
      expect(await session.run!(command)).toMatchObject({ exitCode: 1 });
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("status=command-failed"));
      expect(await session.run!(command)).toMatchObject({ exitCode: 137, cpuSeconds: 2, cpuSecondsMeasurement: "provider-estimate" });
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(
        /status=command-failed activity=a lane=\d+ binary=true exit_code=137 timed_out=false cpu_request=1 cpu_limit=2 memory_request_mib=512 memory_limit_mib=4096/,
      ));
      expect(usageLines()).toContainEqual(expect.stringMatching(/cpu_seconds=2\.000 .*basis=limit/));
    } finally {
      await session.close();
    }
  });

  it("reports guest sizing for an unmetered probe with split sizing", async () => {
    const { provider } = await open();
    const probe = await provider.openSession({ ...config, cpuLimit: 2 }, { activityId: "startup-probe", unmetered: true });
    try {
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("status=resource-readback kind=probe visible_cpus=4"));
    } finally {
      await probe.close();
    }
  });

  describe("parked VMs across sessions (compute reuse across activities, runs and organizations)", () => {
    const parkConfig = { ...config, vmParkSeconds: 30, sessionTimeoutSeconds: 900 };

    it("parks a closed session's idle VM; the next session (another organization) adopts it warm and wipes the job tree before staging", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished("own-output") });
      const provider = createModalProvider(async () => sdk);
      const dir = await mkdtemp(path.join(tmpdir(), "docslurp-park-"));
      try {
        const inputA = path.join(dir, "a.pdf");
        const inputB = path.join(dir, "b.pdf");
        await writeFile(inputA, "org a bytes");
        await writeFile(inputB, "org b bytes");
        const a = await provider.openSession(parkConfig, { activityId: "a" });
        await a.run!({ ...command, tenantKey: "org-a", affinityKey: "doc-a", inputPaths: [inputA] });
        await a.close();
        expect(state.createOptions).toHaveLength(1);
        expect(state.terminate).toBe(0);
        const before = state.events.length;
        const resetsBefore = state.resets.length;
        const b = await provider.openSession(parkConfig, { activityId: "b" });
        // Adopted: no create, no hardening again.
        expect(state.createOptions).toHaveLength(1);
        expect(state.reattached).toEqual(["sb-1"]);
        expect(state.hardened).toBe(1);
        const result = await b.run!({ ...command, tenantKey: "org-b", affinityKey: "doc-b", inputPaths: [inputB] });
        expect(result.stdout).toBe("own-output");
        // The adopting session's first act on the VM is a full wipe (no input kept), before its own command runs.
        const events = state.events.slice(before);
        expect(events[0]).toBe("reset");
        expect(events.findIndex((event) => event.startsWith("exec:"))).toBeGreaterThan(0);
        expect(state.resets[resetsBefore]!.roots).not.toContain("--keep");
        expect(state.commandVms).toEqual([1, 1]);
        await b.close();
        await provider.drain!();
        expect(state.terminate).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("carries a workspace slot through parking, adoption and a confirmed drain", async () => {
      const { sdk, state } = fakeSdk();
      const provider = createModalProvider(async () => sdk);
      const operations: string[] = [];
      const workspaceAdmission = new ModalWorkspaceAdmission("test", async (command) => {
        operations.push(command[5]!);
        return [1, 1, 0];
      });
      const options = { ...parkConfig, workspaceAdmission };
      const a = await provider.openSession(options, { activityId: "a" });
      await a.close();
      expect(operations).toEqual(["claim", "started"]);
      const b = await provider.openSession(options, { activityId: "b" });
      await b.close();
      expect(operations).toEqual(["claim", "started"]);
      expect(state.createOptions).toHaveLength(1);
      await provider.drain!();
      expect(operations).toEqual(["claim", "started", "remove"]);
    });

    it("keeps the workspace slot when both provider termination attempts fail", async () => {
      const { sdk, state } = fakeSdk({ terminateFails: true });
      const provider = createModalProvider(async () => sdk);
      const operations: string[] = [];
      const workspaceAdmission = new ModalWorkspaceAdmission("test", async (command) => {
        operations.push(command[5]!);
        return [1, 1, 0];
      });
      const session = await provider.openSession({ ...config, workspaceAdmission }, { activityId: "a" });
      await expect(session.close()).rejects.toThrow("terminate failed");
      expect(state.terminateWaits).toEqual([{ wait: true }]);
      expect(state.lateTerminate).toBe(1);
      expect(operations).toEqual(["claim", "started"]);
    });

    it("terminates a parked VM after its park window, and a later session creates a fresh one", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const a = await provider.openSession({ ...parkConfig, vmParkSeconds: 0.05 }, { activityId: "a" });
      await a.run!({ ...command, affinityKey: "doc-a" });
      await a.close();
      expect(state.terminate).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(state.terminate).toBe(1);
      const b = await provider.openSession(parkConfig, { activityId: "b" });
      expect(state.createOptions).toHaveLength(2);
      await b.close();
      await provider.drain!();
    });

    it("at the worker's VM cap, a new session adopts the parked VM instead of waiting for capacity", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const capped = { ...parkConfig, vmsPerWorker: 1, vmsPerActivity: 1 };
      const a = await provider.openSession(capped, { activityId: "a" });
      await a.run!({ ...command, affinityKey: "doc-a" });
      await a.settle!();
      const b = await provider.openSession(capped, { activityId: "b" });
      await b.run!({ ...command, affinityKey: "doc-b" });
      expect(state.createOptions).toHaveLength(1);
      expect(state.commandVms).toEqual([1, 1]);
      await b.close();
      await a.close();
      await provider.drain!();
      expect(state.terminate).toBe(1);
    });

    it("reuses a parked VM with equivalent limits and creates one when the limits change", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      try {
        const a = await provider.openSession(parkConfig, { activityId: "a" });
        await a.run!({ ...command, affinityKey: "doc-a" });
        await a.close();

        const equal = { ...parkConfig, cpuLimit: parkConfig.cpu, memoryLimitMb: parkConfig.memoryMb };
        const b = await provider.openSession(equal, { activityId: "b" });
        expect(state.reattached).toEqual(["sb-1"]);
        await b.close();

        const split = { ...parkConfig, cpuLimit: 2, memoryLimitMb: 4096 };
        const c = await provider.openSession(split, { activityId: "c" });
        expect(state.reattached).toEqual(["sb-1"]);
        expect(state.createOptions).toHaveLength(2);
        expect(state.createOptions[1]).toMatchObject({
          cpu: parkConfig.cpu, cpuLimit: 2, memoryMiB: parkConfig.memoryMb, memoryLimitMiB: 4096,
          runtime: "vm", blockNetwork: true, env: {}, secrets: [], includeOidcIdentityToken: false,
        });
        await c.close();
      } finally {
        await provider.drain!();
      }
    });

    it("a parked VM whose wipe fails is stopped, and the adopting session starts a fresh VM (no token leaked)", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished(), resetFailFrom: 2 });
      const provider = createModalProvider(async () => sdk);
      const capped = { ...parkConfig, vmsPerWorker: 1, vmsPerActivity: 1 };
      const a = await provider.openSession(capped, { activityId: "a" });
      await a.run!({ ...command, affinityKey: "doc-a" });
      await a.close();
      expect(state.terminate).toBe(0);
      // The adoption wipe (reset 2) fails: the parked VM is stopped and its capacity goes to a fresh VM.
      const b = await provider.openSession({ ...capped, vmParkSeconds: 0 }, { activityId: "b" });
      expect(state.reattached).toEqual(["sb-1"]);
      expect(state.terminate).toBe(1);
      expect(state.createOptions).toHaveLength(2);
      await b.close();
    });

    it("parks nothing once the provider drained (worker shutdown)", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const a = await provider.openSession(parkConfig, { activityId: "a" });
      await a.run!({ ...command, affinityKey: "doc-a" });
      await provider.drain!();
      await a.close();
      expect(state.terminate).toBe(1);
    });

    it("never parks an unmetered session's VM, nor a VM with too little lifetime left", async () => {
      const { sdk, state } = fakeSdk({ exec: async () => finished() });
      const provider = createModalProvider(async () => sdk);
      const probe = await provider.openSession(parkConfig, { activityId: "probe", unmetered: true });
      await probe.run!(command);
      await probe.close();
      expect(state.terminate).toBe(1);
      // A 0.3 s lifetime: parked with about 0.3 s left, but adoption needs two thirds of it, so it is stopped instead.
      const short = { ...parkConfig, sessionTimeoutSeconds: 0.3 };
      const a = await provider.openSession(short, { activityId: "a" });
      await a.run!(command);
      await a.close();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const b = await provider.openSession(short, { activityId: "b" });
      expect(state.createOptions).toHaveLength(3);
      expect(state.reattached).toEqual([]);
      await b.close();
      await provider.drain!();
    });
  });
});

describe("CommandRunner through the modal provider", () => {
  let project: string;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    project = mkdtempSync(path.join(tmpdir(), "docslurp-modal-runner-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  it("stages only the command's input file, never the host runtime", async () => {
    const { sdk, state } = fakeSdk();
    const provider = createModalProvider(async () => sdk);
    const runner = new CommandRunner({
      openSession: (activityId) => provider.openSession(lifecycleConfig, { activityId }),
    });
    const input = path.join(project, "source.pdf");
    writeFileSync(input, "%PDF-1.7");
    const output = path.join(project, "source.pdf.md");
    const script = path.join(resolveScriptsDir(), "pdf_extract.py");
    const venvPython = path.join(resolveVenvBin(process.env.PYTHON_VENV), "python3");

    await runner.run({ binary: venvPython, args: [script, "--input", input, "--output", output], available: true });

    // Root stages the bytes in its control directory; the parser user copies them to the input path (council M #3).
    expect(state.remote.writes.filter((p: string) => !p.startsWith("/tmp/.docslurp-modal-control/"))).toEqual([input]);
    // Besides the job tree, only the command's own HOME/temp/XDG scratch (council W #1).
    const scratchDirs = state.mkdirs.filter((p: string) => /\/\.cmd-\d+-\d+\//.test(p));
    expect(scratchDirs.length).toBe(7);
    expect(state.mkdirs.filter((p: string) => !scratchDirs.includes(p))).toEqual(["/tmp/.docslurp-modal-control", project]);
    const staged = [...state.remote.writes.filter((p: string) => !p.startsWith("/tmp/.docslurp-modal-control/")), ...state.mkdirs.slice(1)].join("\n");
    for (const host of ["node_modules", ".venv", process.execPath, resolveScriptsDir()]) expect(staged).not.toContain(host);
    expect(staged.split("\n").some((p) => p === "/usr" || p.startsWith("/usr/"))).toBe(false);
  });
});

describe("modal usage event", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is provider cost only, never customer credits, even with compute billing on", () => {
    vi.stubEnv("DOCSLURP_BILL_COMPUTE", "true");
    const event = buildModalUsageEvent(lifecycleConfig, "activity-1", 10);
    expect(event.provider).toBe("modal");
    expect(event.costCents).toBe(0);
    expect(event.metadata).toMatchObject({ costRollup: "included", billable: false, activityId: "activity-1" });
    expect(Number(event.metadata?.effectiveCostCents)).toBeGreaterThan(0);
  });

  it("records the provider cost at the pricing provider's sandbox rates, on the sandbox's own size", () => {
    for (const [cpu, memoryMb] of [[2, 2048], [2, 3072]] as const) {
      const event = buildModalUsageEvent({ ...lifecycleConfig, cpu, memoryMb }, "activity-1", 10);
      const expected = pricing().internalCost.sandboxCostCents({ provider: "modal", cores: cpu, memoryGib: memoryMb / 1024, seconds: 10 });
      expect(expected).toBeGreaterThan(0);
      expect(Number(event.metadata?.providerCostCents)).toBeCloseTo(expected, 10);
      expect(event.metadata).toMatchObject({ physicalCores: cpu, memoryGib: memoryMb / 1024, rateSource: "modal-sandbox", costRole: "provider" });
      expect(event.costCents).toBe(0);
    }
    // A larger sandbox costs more.
    expect(Number(buildModalUsageEvent({ ...lifecycleConfig, cpu: 2, memoryMb: 3072 }, "a", 10).metadata?.providerCostCents))
      .toBeGreaterThan(Number(buildModalUsageEvent({ ...lifecycleConfig, cpu: 2, memoryMb: 2048 }, "a", 10).metadata?.providerCostCents));
  });
});

describe("modal request and limit", () => {
  const env = { MODAL_TOKEN_ID: "test-token", MODAL_TOKEN_SECRET: "test-secret", DOCSLURP_VERSION: "1.2.3" };

  it("defaults the limit to the request and never lets it fall below", () => {
    expect(modalResources({ cpu: 2, memoryMb: 4096 })).toMatchObject({ cpu: 2, cpuLimit: 2, memoryMiB: 4096, memoryLimitMiB: 4096 });
    expect(modalResources({ cpu: 2, memoryMb: 4096, cpuLimit: 1, memoryLimitMb: 1024 })).toMatchObject({ cpuLimit: 2, memoryLimitMiB: 4096 });
  });

  it.each([
    ["DOCSLURP_MODAL_CPU", "0.1"],
    ["DOCSLURP_MODAL_CPU_LIMIT", "0"],
    ["DOCSLURP_MODAL_MEMORY_MB", "127"],
    ["DOCSLURP_MODAL_MEMORY_LIMIT_MB", "1024.5"],
  ])("refuses an invalid %s at configuration time", (variable, value) => {
    const provider = createModalProvider(async () => { throw new Error("SDK should not load"); });
    expect(() => provider.readConfig({ ...env, [variable]: value })).toThrow(variable);
  });

  it("warns when a configured limit is raised and logs the effective size", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const provider = createModalProvider(async () => { throw new Error("SDK should not load"); });
      provider.readConfig({ ...env, DOCSLURP_MODAL_CPU_LIMIT: "1", DOCSLURP_MODAL_MEMORY_LIMIT_MB: "1024" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("DOCSLURP_MODAL_CPU_LIMIT is below"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("DOCSLURP_MODAL_MEMORY_LIMIT_MB is below"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("cpu_request=2 cpu_limit=2 memory_request_mib=4096 memory_limit_mib=4096"));
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("estimates cost on Modal's billing basis (CPU and memory at the request) and keeps the limit as a ceiling", () => {
    const small = buildModalUsageEvent({ ...lifecycleConfig, cpu: 0.25, memoryMb: 512, cpuLimit: 2, memoryLimitMb: 4096 }, "a", 10);
    const full = buildModalUsageEvent({ ...lifecycleConfig, cpu: 2, memoryMb: 4096 }, "a", 10);
    const atRequest = pricing().internalCost.sandboxCostCents({ provider: "modal", cores: 0.25, memoryGib: 0.5, seconds: 10 });
    expect(Number(small.metadata?.providerCostCents)).toBeCloseTo(atRequest, 10);
    expect(Number(small.metadata?.providerCostCents)).toBeLessThan(Number(full.metadata?.providerCostCents));
    expect(Number(small.metadata?.costCeilingCents)).toBeCloseTo(Number(full.metadata?.providerCostCents), 10);
    expect(small.metadata).toMatchObject({
      physicalCores: 2, memoryGib: 4, cpuRequest: 0.25, cpuLimit: 2, memoryRequestMiB: 512, memoryLimitMiB: 4096,
    });
  });
});

describe("modal usage amount is not provider cost (real-Modal run)", () => {
  it.skipIf(!hasTestApplication())("the loss alert and spend attribution read providerCostCents, and amount only for billable metrics", async () => {
    const { readFileSync } = await import("node:fs");
    const attribution = readFileSync(testApplicationPath("src/services/usage-attribution.ts"), "utf8");
    // The provider-cost loss query takes provider cost from metadata.providerCostCents, never from amount.
    const loss = attribution.slice(attribution.indexOf("function settledUsageItems"), attribution.indexOf("function settledUsageItems") + 2_500);
    expect(loss).toMatch(/metadata -> 'providerCostCents'/);
    expect(loss).not.toMatch(/\bamount\b/);
    // amount is summed per metric, and only billable unit metrics are read from that sum.
    const sums = attribution.slice(attribution.indexOf("sum(au.amount)") - 1_500, attribution.indexOf("sum(au.amount)") + 1_500);
    expect([...sums.matchAll(/get\(([^)]+)\)\.amount/g)].every(([, metric]) => metric!.startsWith("BILLABLE_UNIT_METRICS."))).toBe(true);
    const event = buildModalUsageEvent(lifecycleConfig, "a", 10);
    expect(event.metric).toBe("sandbox_compute");
    expect(event.costCents).toBe(0);
  });
});

describe("modal image default", () => {
  const provider = createModalProvider(async () => {
    throw new Error("not loaded");
  });
  const tokens = { MODAL_TOKEN_ID: "ak-id", MODAL_TOKEN_SECRET: "as-secret" };

  it("defaults to the worker-full image of the release the worker image was built from", () => {
    expect(provider.readConfig({ ...tokens, DOCSLURP_VERSION: "1.2.3" }).image).toBe("ghcr.io/docslurp/worker-full:1.2.3");
  });

  it("uses DOCSLURP_MODAL_IMAGE when set", () => {
    expect(provider.readConfig({ ...tokens, DOCSLURP_VERSION: "1.2.3", DOCSLURP_MODAL_IMAGE: "example/parsers:1" }).image).toBe(
      "example/parsers:1",
    );
  });

  const digest = `sha256:${"ab".repeat(32)}`;

  it("pins the default release image by digest when DOCSLURP_MODAL_IMAGE_DIGEST is set", () => {
    expect(provider.readConfig({ ...tokens, DOCSLURP_VERSION: "1.2.3", DOCSLURP_MODAL_IMAGE_DIGEST: digest }).image).toBe(
      `ghcr.io/docslurp/worker-full@${digest}`,
    );
  });

  it("accepts digest-pinned images and keeps registry ports", () => {
    expect(provider.readConfig({ ...tokens, DOCSLURP_MODAL_IMAGE: `ghcr.io/docslurp/worker-full@${digest}` }).image).toBe(
      `ghcr.io/docslurp/worker-full@${digest}`,
    );
    expect(provider.readConfig({ ...tokens, DOCSLURP_MODAL_IMAGE: "registry.local:5000/parsers:1", DOCSLURP_MODAL_IMAGE_DIGEST: digest }).image).toBe(
      `registry.local:5000/parsers@${digest}`,
    );
    expect(provider.readConfig({ ...tokens, DOCSLURP_MODAL_IMAGE: "registry.local:5000/parsers" }).image).toBe("registry.local:5000/parsers");
  });

  it("rejects malformed or conflicting digests without echoing values", () => {
    const read = (env: Record<string, string>) => () => provider.readConfig({ ...tokens, DOCSLURP_VERSION: "1.2.3", ...env });
    expect(read({ DOCSLURP_MODAL_IMAGE_DIGEST: "sha256:short" })).toThrow(/invalid: DOCSLURP_MODAL_IMAGE_DIGEST/);
    expect(read({ DOCSLURP_MODAL_IMAGE: "example/parsers@md5:abc" })).toThrow(/invalid: DOCSLURP_MODAL_IMAGE /);
    expect(
      read({ DOCSLURP_MODAL_IMAGE: `example/parsers@sha256:${"cd".repeat(32)}`, DOCSLURP_MODAL_IMAGE_DIGEST: digest }),
    ).toThrow(/does not match/);
  });

  it("requires DOCSLURP_MODAL_IMAGE when DOCSLURP_VERSION is unset", () => {
    const read = () => provider.readConfig({ ...tokens });
    expect(read).toThrow(SandboxConfigError);
    expect(read).toThrow(/DOCSLURP_MODAL_IMAGE.*DOCSLURP_VERSION is unset/);
  });
});

function integrityJson(opts: { pid?: number; start?: number; threads?: number; maps?: string[]; extra?: boolean }): string {
  const pid = opts.pid ?? 100, start = opts.start ?? 5;
  return JSON.stringify({ clamd: [[pid, start, "/usr/sbin/clamd", opts.threads ?? 3, opts.maps ?? ["/usr/sbin/clamd"]]], procs: [[1, 1, "/init"], [pid, start, "/usr/sbin/clamd"], ...(opts.extra ? [[300, 50, "/usr/bin/nc"]] : [])], defs: true });
}

const REGISTRY_KEY = "k".repeat(40);
const REGISTRY_SCOPE = "docslurp-scanner-snapshots-test|";
const registryConfig = { scannerRegistry: "docslurp-scanner-snapshots-test", scannerRegistryKey: REGISTRY_KEY, scannerRegistryScope: REGISTRY_SCOPE, scannerCanaryRate: 0 };
/** The fake VM's job-root listing, as a snapshot built in it records. */
const LISTING = jobRootsListingDigest("/tmp 40000 0 0");

describe("modal scanner sessions (quarantine Q1)", () => {
  const command = { binary: "clamdscan", args: ["--fdpass"], env: {}, readablePaths: [], inputPaths: [], writablePaths: [], limits: { timeoutMs: 5_000 }, affinityKey: "doc-1" };
  let sigDir: string;
  const hash = "a".repeat(64);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    sigDir = await mkdtemp(path.join(tmpdir(), "docslurp-scanner-sigs-"));
    await writeFile(path.join(sigDir, "daily.cvd"), "daily");
    await writeFile(path.join(sigDir, "main.cvd"), "main");
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(sigDir, { recursive: true, force: true }); });

  function open(opts: Parameters<typeof fakeSdk>[0] = {}) {
    const { sdk, state } = fakeSdk({ exec: async () => finished(""), ...opts });
    const provider = createModalProvider(async () => sdk);
    const spec = (signatureSetHash = hash) => ({ definitionsDir: sigDir, signatureSetHash, expectedVersion: 28180, knownName: async (name: string) => name === "Eicar-Test-Signature" });
    return {
      state, provider,
      scanner: (signatureSetHash?: string, config = lifecycleConfig) => provider.openSession(config, { activityId: "q", scanner: spec(signatureSetHash) }),
    };
  }

  it("takes the snapshot before any job input exists: the build VM runs no job command and is terminated; jobs run only in restored VMs", async () => {
    const { state, scanner } = open();
    const session = await scanner();
    await session.run!({ ...command, tenantKey: "org-a" });
    await session.close();
    const events = state.scannerEvents;
    const snapshotAt = events.indexOf("snapshot:1");
    expect(events[0]).toBe("build-create:1");
    expect(snapshotAt).toBeGreaterThan(events.indexOf("self-test:1"));
    // The daemon's effective policy was proven before the snapshot: encrypted content and limit hits are detections.
    expect(events.indexOf("policy-encrypted:1")).toBeGreaterThan(events.indexOf("self-test:1"));
    expect(snapshotAt).toBeGreaterThan(events.indexOf("policy-recursion:1"));
    // The build VM (1) never runs a job command; it is terminated right after its snapshot, before the first restore.
    expect(events.filter((event) => event === "command:1")).toHaveLength(0);
    expect(events.indexOf("terminate:1")).toBeLessThan(events.findIndex((event) => event.startsWith("restore:")));
    expect(events.findIndex((event) => event.startsWith("command:"))).toBeGreaterThan(snapshotAt);
    // The job roots are listed before the build changes anything and again right before the snapshot.
    expect(events.filter((event) => event === "listing:1")).toHaveLength(2);
    // Nothing the build wrote is under a job root: only the signature assets, the daemon config, the EICAR and policy
    // self-test files (removed before the snapshot) and the control directory.
    expect(state.rootWrites.length).toBeGreaterThan(0);
    expect(state.rootWrites.filter((p) => !p.startsWith("/opt/docslurp-assets/") && !p.startsWith("/etc/docslurp-clamd/") && p !== "/tmp/.docslurp-modal-control")).toEqual([]);
    expect(state.snapshots).toBe(1);
  });

  it("restores a fresh VM per session from one snapshot per signature set, and rebuilds when the signatures change", async () => {
    const { state, scanner } = open();
    for (let i = 0; i < 3; i++) {
      const session = await scanner();
      await session.run!({ ...command, tenantKey: "org-a" });
      await session.close();
    }
    expect(state.snapshots).toBe(1);
    expect(state.restores).toBe(3);
    const updated = await scanner("b".repeat(64));
    await updated.close();
    expect(state.snapshots).toBe(2);
    // Every restored VM was terminated with its session.
    const restored = state.scannerEvents.filter((event) => event.startsWith("restore:")).map((event) => event.split(":")[1]);
    for (const vm of restored) expect(state.scannerEvents).toContain(`terminate:${vm}`);
  });

  it("takes separate workspace slots for building and restoring scanner VMs", async () => {
    const { state, scanner } = open();
    const operations: string[] = [];
    const workspaceAdmission = new ModalWorkspaceAdmission("test", async (command) => {
      operations.push(command[5]!);
      return [1, 1, 0];
    });
    const options = { ...lifecycleConfig, workspaceAdmission };
    const session = await scanner(undefined, options);
    expect(state.snapshots).toBe(1);
    expect(state.restores).toBe(1);
    expect(operations).toEqual(["claim", "started", "remove", "claim", "started"]);
    await session.close();
    expect(operations.at(-1)).toBe("remove");
  });

  it("rebuilds scanner snapshots when the resource limits change", async () => {
    const { state, scanner } = open();
    const a = await scanner();
    await a.close();
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("status=resource-readback"));
    const split = { ...lifecycleConfig, cpuLimit: 2, memoryLimitMb: 4096 };
    const b = await scanner(undefined, split);
    await b.close();
    const c = await scanner(undefined, split);
    await c.close();
    const readbacks = vi.mocked(console.log).mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("status=resource-readback"));
    expect(readbacks).toEqual([
      expect.stringMatching(/kind=scanner-source .* visible_cpus=4/),
      expect.stringMatching(/kind=scanner-restore .* visible_cpus=4/),
    ]);
    expect(state.snapshots).toBe(2);
    expect(state.restores).toBe(3);
    expect(state.createOptions[2]).toMatchObject({
      cpu: lifecycleConfig.cpu, cpuLimit: 2, memoryMiB: lifecycleConfig.memoryMb, memoryLimitMiB: 4096,
      runtime: "vm", blockNetwork: true, env: {}, secrets: [], includeOidcIdentityToken: false,
    });
    expect(state.createOptions[3]).toMatchObject({ restoredFrom: "sn-3" });
  });

  it("a scanner session runs commands of any organization and document (no per-organization compute binding)", async () => {
    const { state, scanner } = open();
    const session = await scanner();
    await session.run!({ ...command, tenantKey: "org-a", affinityKey: "doc-1" });
    await session.run!({ ...command, tenantKey: "org-b", affinityKey: "doc-2" });
    await session.run!({ ...command, tenantKey: "org-c", affinityKey: "doc-3" });
    expect(state.commands).toHaveLength(3);
    await session.close();
  });

  it("refuses a scanner command without its organization or document (fail closed)", async () => {
    const { state, scanner } = open();
    const session = await scanner();
    await expect(session.run!({ ...command, tenantKey: undefined })).rejects.toThrow(/organization and document/);
    await expect(session.run!({ ...command, tenantKey: "org-a", affinityKey: undefined })).rejects.toThrow(/organization and document/);
    expect(state.commands).toHaveLength(0);
    await session.close();
  });

  it("warm reuse: one restored VM scans documents of several organizations, each command getting only its own result", async () => {
    const { state, scanner } = open({ exec: async (argv) => finished(argv.at(-1) === "/tmp/doc-b" ? "/tmp/doc-b: Eicar-Test-Signature FOUND\n" : "", argv.at(-1) === "/tmp/doc-b" ? 1 : 0) });
    const session = await scanner();
    const a = await session.run!({ ...command, args: ["--fdpass", "/tmp/doc-a"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    const b = await session.run!({ ...command, args: ["--fdpass", "/tmp/doc-b"], requiresScanner: true, tenantKey: "org-b", affinityKey: "doc-b" });
    const c = await session.run!({ ...command, args: ["--fdpass", "/tmp/doc-c"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-c" });
    expect([a.exitCode, b.exitCode, c.exitCode]).toEqual([0, 1, 0]);
    expect(a.stdout).toBe("");
    expect(b.stdout).toContain("doc-b");
    expect(c.stdout).toBe("");
    // One restore for all three documents.
    expect(state.restores).toBe(1);
    expect(new Set(state.commandVms).size).toBe(1);
    await session.close();
  });

  it.each([2, 137])("a clamd error (exit %s) recycles the restored VM: the next scan restores a fresh one", async (code) => {
    let exits: number[] = [code, 0];
    const { state, scanner } = open({ exec: async () => finished("", exits.shift() ?? 0) });
    const session = await scanner();
    const first = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(first.exitCode).toBe(code);
    const vm = state.commandVms[0]!;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${vm}`);
    const second = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-b", affinityKey: "doc-b" });
    expect(second.exitCode).toBe(0);
    expect(state.commandVms[1]).not.toBe(vm);
    expect(state.restores).toBe(2);
    exits = [];
    await session.close();
  });

  it("a restored VM is replaced after its scan budget", async () => {
    const { state, sdk } = fakeSdk({ exec: async () => finished("") });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession({ ...lifecycleConfig, scannerVmMaxScans: 2 }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180 } });
    for (let i = 0; i < 5; i++) await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: `doc-${i}` });
    expect(state.restores).toBe(3);
    await session.close();
  });

  it("a restored VM whose daemon reports another signature version is refused (a registry record is never trusted alone)", async () => {
    const registry = new Map<string, unknown[]>();
    const config = { ...lifecycleConfig, ...registryConfig };
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28181 };
    const key = scannerSnapshotKey(config, modalResources(config), ["us"], spec);
    registry.set(scannerRegistryPartition(key), [scannerRegistryRecord(REGISTRY_KEY, REGISTRY_SCOPE, key, "sn-mismatched", LISTING)]);
    // The restored daemon answers 28180.
    const { state, sdk } = fakeSdk({ exec: async () => finished(""), registry });
    const provider = createModalProvider(async () => sdk);
    await expect(provider.openSession(config, { activityId: "q", scanner: spec })).rejects.toThrow(/reports signature version 28180, expected 28181/);
    expect(state.scannerEvents).toContain("restore:1:sn-mismatched");
    expect(state.commands).toHaveLength(0);
    // M2: never restored again here, and (r2 M-B) the rebuild backs off: the next open fails at once, without a build.
    await expect(provider.openSession(config, { activityId: "q", scanner: spec })).rejects.toThrow(/expected 28181/);
    expect(state.scannerEvents.filter((event) => event.startsWith("restore:") && event.endsWith(":sn-mismatched"))).toHaveLength(1);
    expect(state.scannerEvents.some((event) => event.startsWith("build-create:"))).toBe(false);
  });

  it("H2: unsigned or wrongly signed registry records are ignored: the worker builds its own snapshot", async () => {
    const registry = new Map<string, unknown[]>();
    const config = { ...lifecycleConfig, ...registryConfig };
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180 };
    const key = scannerSnapshotKey(config, modalResources(config), ["us"], spec);
    registry.set(scannerRegistryPartition(key), [
      { v: 2, key, snapshotId: "sn-unsigned", builtAt: String(Date.now()), listing: LISTING },
      scannerRegistryRecord("y".repeat(40), REGISTRY_SCOPE, key, "sn-other-key", LISTING),
      { v: 1, key, snapshotId: "sn-v1", builtAt: Date.now() },
    ]);
    const { state, sdk } = fakeSdk({ exec: async () => finished(""), registry });
    const session = await createModalProvider(async () => sdk).openSession(config, { activityId: "q", scanner: spec });
    expect(state.snapshots).toBe(1);
    expect(state.scannerEvents.filter((event) => event.startsWith("restore:"))).toEqual(["restore:2:sn-1"]);
    await session.close();
  });

  it("H2: without a signing key the registry is off (logged); the default queue name carries the environment", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const provider = createModalProvider(async () => { throw new Error("not loaded"); });
    const env = { MODAL_TOKEN_ID: "ak-id", MODAL_TOKEN_SECRET: "as-secret", DOCSLURP_VERSION: "1.2.3", DOCSLURP_QUARANTINE_SCAN_SNAPSHOT: "on", DOCSLURP_ENVIRONMENT: "staging" };
    expect(provider.readConfig(env).scannerRegistry).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("scanner-registry-off"));
    const keyed = provider.readConfig({ ...env, DOCSLURP_MODAL_SCANNER_REGISTRY_KEY: REGISTRY_KEY });
    expect(keyed).toMatchObject({ scannerRegistry: "docslurp-scanner-snapshots-staging", scannerRegistryKey: REGISTRY_KEY });
  });

  it.each([
    // The first check is the restore's baseline; the second follows the scan.
    ["clamd was replaced (another pid)", (nth: number) => integrityJson({ pid: nth > 1 ? 101 : 100 }), "clamd-replaced"],
    ["clamd restarted (another start time)", (nth: number) => integrityJson({ start: nth > 1 ? 9 : 5 }), "clamd-replaced"],
    ["a new process appeared", (nth: number) => integrityJson({ extra: nth > 1 }), "unexpected-processes:1"],
    ["clamd grew threads past its pool", (nth: number) => integrityJson({ threads: nth > 1 ? 40 : 3 }), "clamd-threads:40"],
    ["clamd mapped new executable code (a memfd)", (nth: number) => integrityJson({ maps: nth > 1 ? ["/usr/sbin/clamd", "/memfd:x (deleted)"] : ["/usr/sbin/clamd"] }), "clamd-mappings"],
    ["the check output is malformed", (nth: number) => (nth > 1 ? "not json" : integrityJson({})), "check-malformed"],
  ])("H1: after a scan, %s: error verdict, VM recycled", async (_label, integrity, reason) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { state, scanner } = open({ integrity: (_vm, nth) => integrity(nth), exec: async () => finished("") });
    const session = await scanner();
    const result = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`reason=${reason}`));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it("H1: a detection name outside the strict charset is an error verdict and recycles the VM", async () => {
    const { state, scanner } = open({ exec: async () => finished("/tmp/x: other-org-bytes here FOUND\n", 1) });
    const session = await scanner();
    const result = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(result).toMatchObject({ exitCode: 2, stdout: "" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it("H1: the scan budget defaults to 50 per VM", async () => {
    const provider = createModalProvider(async () => { throw new Error("not loaded"); });
    expect(provider.readConfig({ MODAL_TOKEN_ID: "ak-id", MODAL_TOKEN_SECRET: "as-secret", DOCSLURP_VERSION: "1.2.3", DOCSLURP_QUARANTINE_SCAN_SNAPSHOT: "on" }).scannerVmMaxScans).toBe(50);
  });

  it.each([
    ["the restored job roots differ from the snapshot's", { restoreListingDiffers: true }, /job roots differ/],
    ["this signature set's definitions are absent", { integrity: () => JSON.stringify({ clamd: [[100, 5, "/usr/sbin/clamd", 3, []]], procs: [], defs: false }) }, /not this signature set/],
  ])("M1/L9: a restored VM is refused when %s, and its snapshot is never restored again", async (_label, opts, message) => {
    const { state, provider } = open({ exec: async () => finished(""), ...opts });
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180 };
    await expect(provider.openSession(lifecycleConfig, { activityId: "q", scanner: spec })).rejects.toThrow(message);
    // The snapshot is dropped (M2) and its rebuild backs off (r2 M-B): the next open fails at once, no build, no restore.
    await expect(provider.openSession(lifecycleConfig, { activityId: "q", scanner: spec })).rejects.toThrow(message);
    expect(state.snapshots).toBe(1);
    expect(state.restores).toBe(1);
  });

  it("r2 M-B: a transient restore failure keeps the snapshot: the next VM restores from it without a rebuild", async () => {
    let fail = true;
    const { state, sdk } = fakeSdk({ exec: async () => finished("") });
    const restore = (sdk as unknown as { ModalClient: new () => { sandboxes: { experimentalFromSnapshot: unknown } } }).ModalClient;
    const provider = createModalProvider(async () => {
      const Patched = class extends (restore as unknown as new () => { sandboxes: { experimentalFromSnapshot: (...args: unknown[]) => Promise<unknown> } }) {
        constructor() {
          super();
          const original = this.sandboxes.experimentalFromSnapshot;
          this.sandboxes.experimentalFromSnapshot = async (...args: unknown[]) => { if (fail) { fail = false; throw new Error("deadline exceeded"); } return original(...args); };
        }
      };
      return { ...sdk, ModalClient: Patched } as unknown as ModalSdk;
    });
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180 };
    await expect(provider.openSession(lifecycleConfig, { activityId: "q", scanner: spec })).rejects.toThrow(/deadline/);
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: spec });
    expect(state.snapshots).toBe(1);
    await session.close();
  });

  /** A fake daemon that, like a real one, detects the canary's wrapped EICAR (it reads the staged host file). */
  const canaryAware = (customer: () => FakeProcess, detects = () => true) => async (argv: string[]) => {
    const file = argv.at(-1) ?? "";
    let bytes: Buffer | undefined;
    try { bytes = readFileSync(file); } catch { /* the customer's fake path */ }
    if (bytes && (bytes.subarray(0, 2).toString() === "PK" || bytes.subarray(0, 4).toString() === "%PDF")) {
      return detects() ? finished(`${file}: Eicar-Test-Signature FOUND\n`, 1) : finished("", 0);
    }
    return customer();
  };
  const withKnown = { knownName: async (name: string) => name === "Eicar-Test-Signature" };

  it("r3 M1: before a VM's first scan, a customer-shaped canary runs through the same command path", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const { state, sdk } = fakeSdk({ exec: canaryAware(
      () => { now += 200; return finished(""); },
      () => { now += 100; return true; },
    ) });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession({ ...lifecycleConfig, scannerFirstScanCanary: true }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    const scan = { ...command, args: ["--fdpass", "/tmp/docslurp-quarantine-abc/upload.pdf"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" };
    const result = await session.run!(scan).finally(() => clock.mockRestore());
    expect(result.exitCode).toBe(0);
    expect(result.scannerVmTimings).toEqual({ stagingMs: 0, commandMs: 200, controlMs: 100 });
    // Two commands on one VM: the canary (same binary and flags, a random file of the same extension) then the scan.
    expect(state.commands).toHaveLength(2);
    expect(state.commands[0]![0]).toBe(state.commands[1]![0]);
    expect(state.commands[0]!.at(-1)).toMatch(/\/docslurp-quarantine-[^/]+\/[0-9a-f]{12}\.pdf$/);
    expect(new Set(state.commandVms).size).toBe(1);
    await session.close();
  });

  it("attributes a reused scanner's pre-scan reset and job tree probe to control, outside input staging", async () => {
    let now = 0;
    const { sdk } = fakeSdk({
      exec: async () => { now += 200; return finished(""); },
      treeBroken: () => { now += 70; return false; },
      onReset: () => { now += 50; },
      mkdirFails: () => { now += 30; return false; },
    });
    const provider = createModalProvider(async () => sdk);
    const context = { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } };
    const session = await provider.openSession({ ...lifecycleConfig, vmsPerActivity: 1, scannerFirstScanCanary: false }, context);
    const input = path.join(sigDir, "upload.pdf");
    await writeFile(input, "%PDF-1.4");
    const scan = { ...command, inputPaths: [input], args: ["--fdpass", input], requiresScanner: true, tenantKey: "org-a" };
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      await session.run!({ ...scan, affinityKey: "doc-a" });
      const result = await session.run!({ ...scan, affinityKey: "doc-b" });
      expect(result.exitCode).toBe(0);
      expect(result.scannerVmTimings).toEqual({ stagingMs: 30, commandMs: 200, controlMs: 170 });
    } finally {
      clock.mockRestore();
      await session.close();
    }
  });

  it("r3 M2: a missed canary recycles only that VM; misses on two VMs retire the snapshot", async () => {
    const { state, sdk } = fakeSdk({ exec: canaryAware(() => finished(""), () => false) });
    const provider = createModalProvider(async () => sdk);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = { ...lifecycleConfig, scannerFirstScanCanary: true };
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown };
    const session = await provider.openSession(config, { activityId: "q", scanner: spec });
    const scan = { ...command, args: ["--fdpass", "/tmp/docslurp-quarantine-abc/upload.pdf"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" };
    await expect(session.run!(scan)).rejects.toThrow(/canary/);
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("scanner_snapshot_canary_retired"));
    await expect(session.run!(scan)).rejects.toThrow(/canary/);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("scanner_snapshot_canary_retired"));
    // The customer file never reached a VM that missed its canary.
    expect(state.commands.every((argv) => argv.at(-1) !== "/tmp/docslurp-quarantine-abc/upload.pdf")).toBe(true);
    await session.close();
    // No backoff window: the next open rebuilds at once (r3 M-2).
    await provider.openSession(config, { activityId: "q", scanner: spec }).catch(() => {});
    expect(state.snapshots).toBe(2);
  });

  it("r4 M-1: a canary that cannot run (transport error) recycles the VM and keeps its own error; it is never a miss", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let throws = 2;
    const aware = canaryAware(() => finished(""));
    const { state, sdk } = fakeSdk({ exec: async (argv) => {
      const file = argv.at(-1) ?? "";
      if (/[0-9a-f]{12}\.pdf$/.test(file) && throws-- > 0) throw new Error("stream reset by peer");
      return aware(argv);
    } });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession({ ...lifecycleConfig, scannerFirstScanCanary: true }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    const scan = { ...command, args: ["--fdpass", "/tmp/docslurp-quarantine-abc/upload.pdf"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" };
    // r5 M-A: a plain retry, never a strike on the document.
    const thrown = await session.run!(scan).catch((caught: unknown) => caught) as SandboxInfrastructureError;
    expect(thrown).toBeInstanceOf(SandboxInfrastructureError);
    expect(thrown.message).toMatch(/scanner canary could not run; retry/);
    expect(thrown.afterCommand).toBe(false);
    expect(thrown.strikes).toBe(false);
    await expect(session.run!(scan)).rejects.toThrow(/canary could not run/);
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("scanner_snapshot_canary_retired"));
    expect((await session.run!(scan)).exitCode).toBe(0);
    expect(state.snapshots).toBe(1);
    await session.close();
  });

  it("r4 M-3: a probe that could not run is rescanned once on a fresh VM; the document gets that scan's verdict", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // VM 2's post-scan probe (its second check) prints garbage; VM 3 is clean.
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const { state, sdk } = fakeSdk({
      exec: async () => { now += 200; return finished(""); },
      integrity: (vm, nth) => (vm === 2 && nth === 2 ? "garbage" : integrityJson({})),
    });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    const result = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" })
      .finally(() => clock.mockRestore());
    expect(result.exitCode).toBe(0);
    expect(result.scannerVmTimings?.commandMs).toBe(400);
    expect(new Set(state.commandVms).size).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("scanner_vm_rescan reason=check-malformed"));
    await session.close();
  });

  it("r4 M-3: a true mismatch is not rescanned (error verdict)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { state, sdk } = fakeSdk({ exec: async () => finished(""), integrity: (_vm, nth) => integrityJson({ pid: nth > 1 ? 101 : 100 }) });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    expect((await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" })).exitCode).toBe(2);
    expect(state.commands).toHaveLength(1);
    await session.close();
  });

  it("r4 adv L1: more than 8 detection records in one output is an error verdict", async () => {
    const lines = Array.from({ length: 9 }, () => "/tmp/x: Eicar-Test-Signature FOUND").join("\n");
    const { sdk } = fakeSdk({ exec: async () => finished(lines, 1) });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    expect((await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" })).exitCode).toBe(2);
    await session.close();
  });

  it("r2 H1 b: a random canary after a scan that the daemon misses: error verdict, VM recycled", async () => {
    let canaries = 0;
    const { state, sdk } = fakeSdk({ exec: canaryAware(() => finished(""), () => ++canaries === 1) });
    const provider = createModalProvider(async () => sdk);
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown };
    const session = await provider.openSession({ ...lifecycleConfig, scannerCanaryRate: 1, scannerFirstScanCanary: true }, { activityId: "q", scanner: spec });
    const result = await session.run!({ ...command, args: ["--fdpass", "/tmp/docslurp-quarantine-abc/a.pdf"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(result.exitCode).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it("SP-1: batch canary sends ONLY the single canary file (no sibling customer files) and rejects a non-canary FOUND path", async () => {
    const batchFiles = Array.from({ length: 16 }, (_, i) => `/tmp/docslurp-quarantine-abc/doc-${i}.pdf`);
    const { state, sdk } = fakeSdk({ exec: canaryAware(() => finished(batchFiles.map((f) => `${f}: OK`).join("\n") + "\n", 0)) });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession({ ...lifecycleConfig, scannerFirstScanCanary: true }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    const batchCmd = { ...command, args: ["--fdpass", "--no-summary", ...batchFiles], inputPaths: batchFiles, readablePaths: batchFiles, writablePaths: [], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" };
    expect((await session.run!(batchCmd)).exitCode).toBe(0);
    // First command is the canary: must contain ONLY flags + the single canary file (never the 15 sibling customer files).
    expect(state.commands).toHaveLength(2);
    const canaryArgv = state.commands[0]!;
    for (const f of batchFiles) expect(canaryArgv).not.toContain(f);
    expect(canaryArgv.filter((a) => a.endsWith(".pdf"))).toHaveLength(1);
    await session.close();

    // If a compromised daemon reports a non-canary path as FOUND instead of the canary file itself, the canary MUST fail.
    const { sdk: spoofSdk } = fakeSdk({
      exec: async (argv) => {
        const file = argv.at(-1) ?? "";
        if (/[0-9a-f]{12}\.pdf$/.test(file)) return finished(`${batchFiles[0]}: Eicar-Test-Signature FOUND\n`, 1);
        return finished("", 0);
      }
    });
    const spoofProvider = createModalProvider(async () => spoofSdk);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spoofSession = await spoofProvider.openSession({ ...lifecycleConfig, scannerFirstScanCanary: true }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    await expect(spoofSession.run!(batchCmd)).rejects.toThrow(/canary/);
    await spoofSession.close();
  });

  it("SP-1: 16-file batch with 12 detections settles cleanly in 1 command with zero VM recycles (scaled CLAM_MAX_RECORDS)", async () => {
    const batchFiles = Array.from({ length: 16 }, (_, i) => `/tmp/docslurp-quarantine-abc/doc-${i}.pdf`);
    const batchOutput = batchFiles.map((f, i) => (i < 12 ? `${f}: Eicar-Test-Signature FOUND` : `${f}: OK`)).join("\n") + "\n";
    const { state, sdk } = fakeSdk({ exec: async () => finished(batchOutput, 1) });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    const batchCmd = { ...command, args: ["--fdpass", "--no-summary", ...batchFiles], inputPaths: batchFiles, readablePaths: batchFiles, writablePaths: [], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" };
    const result = await session.run!(batchCmd);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(batchOutput);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).not.toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it.each([
    ["a tab separator", "fd[3]:\tLEAKED FOUND\n"],
    ["a CR hiding the record", "x: LEAKED FOUND\rx: Eicar-Test-Signature FOUND\n"],
    ["U+2028", "x: LEAKED FOUND\u2028x: Eicar-Test-Signature FOUND\n"],
  ])("r3 H1: output with %s is an error verdict and recycles the VM", async (_label, output) => {
    const { state, sdk } = fakeSdk({ exec: async () => finished(output, 1) });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    const result = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(result).toMatchObject({ exitCode: 2, stdout: "" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it("r3 M-1: unknown-name recycles are capped per session; the verdict stays an error", async () => {
    const { state, sdk } = fakeSdk({ exec: async () => finished("/tmp/x: Made.Up FOUND\n", 1) });
    const provider = createModalProvider(async () => sdk);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, ...withKnown } });
    for (let i = 0; i < 5; i++) expect((await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: `d${i}` })).exitCode).toBe(2);
    expect(state.restores).toBe(4);
    await session.close();
  });

  it("r2 H1 a: a detection name that is not in the loaded set is an error verdict and recycles the VM", async () => {
    const { state, sdk } = fakeSdk({ exec: async () => finished("/tmp/x: Made.Up.Name FOUND\n", 1) });
    const provider = createModalProvider(async () => sdk);
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, knownName: async (name: string) => name === "Eicar-Test-Signature" };
    const session = await provider.openSession(lifecycleConfig, { activityId: "q", scanner: spec });
    const result = await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(result).toMatchObject({ exitCode: 2, stdout: "" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it("r2: two documents scan at once on two VMs of one shared session, each with its own result", async () => {
    const gates: Array<() => void> = [];
    const { state, sdk } = fakeSdk({ exec: async (argv) => { await new Promise<void>((resolve) => gates.push(resolve)); return finished(argv.at(-1) === "/tmp/b" ? "/tmp/b: Eicar-Test-Signature FOUND\n" : "", argv.at(-1) === "/tmp/b" ? 1 : 0); } });
    const provider = createModalProvider(async () => sdk);
    const session = await provider.openSession({ ...lifecycleConfig, vmsPerActivity: 2, vmsPerWorker: 4 }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180, knownName: async (name: string) => name === "Eicar-Test-Signature" } });
    const a = session.run!({ ...command, args: ["--fdpass", "/tmp/a"], requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    const b = session.run!({ ...command, args: ["--fdpass", "/tmp/b"], requiresScanner: true, tenantKey: "org-b", affinityKey: "doc-b" });
    while (gates.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    gates.forEach((open) => open());
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.exitCode, rb.exitCode]).toEqual([0, 1]);
    expect(rb.stdout).toContain("/tmp/b");
    expect(ra.stdout).toBe("");
    expect(new Set(state.commandVms).size).toBe(2);
    await session.close();
  });

  it("r2 M-E: past the waiter cap a scan is refused at once (retryable)", async () => {
    const gates: Array<() => void> = [];
    const { sdk } = fakeSdk({ exec: async () => { await new Promise<void>((resolve) => gates.push(resolve)); return finished(""); } });
    const provider = createModalProvider(async () => sdk);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const session = await provider.openSession({ ...lifecycleConfig, vmsPerActivity: 1, scannerMaxWaiters: 1 }, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180 } });
    const run = (doc: string) => session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: doc });
    const first = run("d1");
    while (gates.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = run("d2");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(run("d3")).rejects.toThrow(/queue is full/);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("scanner_queue_full"));
    gates.shift()!();
    await first;
    while (gates.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    gates.shift()!();
    await second;
    await session.close();
  });

  it("M3: any non-scan command in a scanner session recycles that VM before the next scan", async () => {
    const { state, scanner } = open({ exec: async () => finished("") });
    const session = await scanner();
    await session.run!({ ...command, binary: "qpdf", tenantKey: "org-a", affinityKey: "doc-a" });
    await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(state.commandVms[1]).not.toBe(state.commandVms[0]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.scannerEvents).toContain(`terminate:${state.commandVms[0]}`);
    await session.close();
  });

  it("M5: a scanner VM's idle tail is platform cost, never recorded in a stage's ledger", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const recorded: unknown[] = [];
    const { scanner } = open({ exec: async () => finished("") });
    const session = await scanner();
    await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" }, undefined, { recordUsage: (event) => recorded.push(event) });
    const before = recorded.length;
    await session.close();
    expect(recorded).toHaveLength(before);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("kind=scanner-idle"));
  });

  it("H1 (correctness): the provider's drain() runs the scanner pool drain hooks", async () => {
    const hook = vi.fn(async () => {});
    registerScannerDrain(hook);
    const { provider } = open();
    await provider.drain!();
    expect(hook).toHaveBeenCalled();
  });

  it("shares one snapshot across worker processes through the registry, and builds when the registry has none for the key", async () => {
    const registry = new Map<string, unknown[]>();
    const one = fakeSdk({ exec: async () => finished(""), registry });
    const two = fakeSdk({ exec: async () => finished(""), registry });
    const config = { ...lifecycleConfig, ...registryConfig };
    const spec = { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 28180 };
    await createModalProvider(async () => one.sdk).prepareScanner!(config, spec);
    expect(one.state.snapshots).toBe(1);
    expect([...registry.values()].flat()).toEqual([expect.objectContaining({ v: 2, snapshotId: "sn-1", mac: expect.stringMatching(/^[0-9a-f]{64}$/) })]);
    // Another worker process restores the published snapshot without building.
    const session = await createModalProvider(async () => two.sdk).openSession(config, { activityId: "q", scanner: spec });
    await session.run!({ ...command, requiresScanner: true, tenantKey: "org-a", affinityKey: "doc-a" });
    expect(two.state.snapshots).toBe(0);
    expect(two.state.scannerEvents).toContain("restore:1:sn-1");
    await session.close();
    // A different signature set is not served by that record.
    await createModalProvider(async () => two.sdk).prepareScanner!(config, { ...spec, signatureSetHash: "b".repeat(64) });
    expect(two.state.snapshots).toBe(1);
  });

  it("a plain parser session refuses a command that needs the scanner daemon", async () => {
    const { sdk } = fakeSdk({ exec: async () => finished("") });
    const session = await createModalProvider(async () => sdk).openSession(lifecycleConfig, { activityId: "plain" });
    await expect(session.run!({ ...command, requiresScanner: true })).rejects.toThrow(/scanner session/);
    await session.close();
  });

  it("refuses a scanner session with a malformed signature set or version", async () => {
    const { provider } = open();
    await expect(provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: "zz", expectedVersion: 1 } })).rejects.toThrow(/signature set/);
    await expect(provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: hash, expectedVersion: 0 } })).rejects.toThrow(/signature set/);
  });

  it.each([
    ["the daemon loaded another signature version", { scannerVersion: 28179 }, /signature version 28179, expected 28180/],
    ["the EICAR self-test was not detected", { selfTestExit: 0 }, /EICAR self-test/],
    ["the daemon reported the encrypted canary clean", { policyCanaryClean: "encrypted" as const }, /policy self-test: encrypted ZIP canary/],
    ["the daemon reported the recursion canary clean", { policyCanaryClean: "recursion" as const }, /policy self-test: nested ZIP canary/],
    ["the daemon did not start", { clamdFails: true }, /daemon did not start/],
    ["a job root changed before the snapshot", { jobRootGains: true }, /job roots changed/],
  ])("fails closed with no snapshot when %s", async (_label, opts, message) => {
    const { state, scanner } = open(opts);
    await expect(scanner()).rejects.toThrow(message);
    expect(state.snapshots).toBe(0);
    expect(state.restores).toBe(0);
    expect(state.commands).toHaveLength(0);
    // The build VM is terminated on failure too.
    expect(state.scannerEvents).toContain("terminate:1");
  });
});

describe("scanner session council fixes (PR #339)", () => {
  const command = { binary: "clamdscan", args: ["--fdpass"], env: {}, readablePaths: [], inputPaths: [], writablePaths: [], limits: { timeoutMs: 5_000 } };
  let sigDir: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    sigDir = await mkdtemp(path.join(tmpdir(), "docslurp-scanner-sigs-"));
    await writeFile(path.join(sigDir, "daily.cvd"), "daily");
  });
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await rm(sigDir, { recursive: true, force: true }); });

  function scanner(opts: Parameters<typeof fakeSdk>[0] = {}) {
    const { sdk, state } = fakeSdk({ exec: async () => finished(""), ...opts });
    const provider = createModalProvider(async () => sdk);
    const open = () => provider.openSession(lifecycleConfig, { activityId: "q", scanner: { definitionsDir: sigDir, signatureSetHash: "c".repeat(64), expectedVersion: 28180 } });
    return { state, open };
  }

  it("L1: a restored VM that can reach the internet is refused before it runs anything", async () => {
    const { state, open } = scanner({ egressOpen: true });
    await expect(open()).rejects.toThrow(/not network-blocked/);
    expect(state.commands).toHaveLength(0);
    const restored = state.scannerEvents.find((event) => event.startsWith("restore:"))!.split(":")[1];
    expect(state.scannerEvents).toContain(`egress:${restored}`);
    expect(state.scannerEvents).toContain(`terminate:${restored}`);
  });

  it("L1: a network-blocked restored VM passes the egress check before its first command", async () => {
    const { state, open } = scanner();
    const session = await open();
    await session.run!({ ...command, tenantKey: "org-a", affinityKey: "doc-1" });
    await session.close();
    const restored = state.scannerEvents.find((event) => event.startsWith("restore:"))!.split(":")[1];
    expect(state.scannerEvents.indexOf(`egress:${restored}`)).toBeLessThan(state.scannerEvents.indexOf(`command:${restored}`));
    // The build VM is created with blockNetwork; it is never egress-checked because it never runs a job command.
    expect(state.scannerEvents).not.toContain("egress:1");
  });

  it("L3: the snapshot build's VM time is platform cost, never recorded in the triggering organization's ledger", async () => {
    const { open } = scanner();
    const log = vi.mocked(console.log);
    const session = await open();
    const recorded: unknown[] = [];
    await session.run!({ ...command, tenantKey: "org-a", affinityKey: "doc-1" }, undefined, { recordUsage: (event) => recorded.push(event) });
    await session.close();
    expect(log.mock.calls.some(([line]) => String(line).includes("status=platform kind=scanner-build"))).toBe(true);
    expect(recorded.every((event) => (event as { metadata?: { activityId?: string } }).metadata?.activityId !== "scanner-snapshot-build")).toBe(true);
  });

  it("correctness Medium: a build VM whose create resolves after the deadline is terminated and metered, never orphaned", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    const terminate = vi.fn(async () => {});
    const fromName = vi.fn(async () => { throw new Error("not found yet"); });
    const create = vi.fn(() => pending);
    const client = { apps: { fromName: async () => ({}) }, images: { fromId: async () => ({}) }, sandboxes: { create, fromName } };
    const usage: unknown[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const outcome = buildScannerSnapshot({} as ModalSdk, client as never, { ...lifecycleConfig, imageId: "im-test" } as never,
      { definitionsDir: sigDir, signatureSetHash: "a".repeat(64), expectedVersion: 1 }, (event) => usage.push(event)).catch((error: Error) => error);
    // Real file I/O (the signature read) runs before create; setImmediate is not faked. Bounded by real time, not turns.
    const waitUntil = performance.now() + 10_000;
    while (!create.mock.calls.length && performance.now() < waitUntil) await new Promise((resolve) => setImmediate(resolve));
    expect(create).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(((await outcome) as Error).message).toMatch(/snapshot build failed/);
    expect(fromName).toHaveBeenCalledOnce();
    expect(terminate).not.toHaveBeenCalled();
    finish({ sandboxId: "sb-late", terminate });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(terminate).toHaveBeenCalledOnce();
    expect(usage).toHaveLength(1);
  });

  it("L3: a failed build backs off instead of rebuilding for every scan, and two signature sets in turn build once each", async () => {
    let now = 0;
    const cache = new ScannerSnapshotCache<string>(2, 60_000, () => now);
    const failing = vi.fn(async () => { throw new Error("daemon reported another version"); });
    await expect(cache.get("A", failing)).rejects.toThrow(/another version/);
    await expect(cache.get("A", failing)).rejects.toThrow(/another version/);
    expect(failing).toHaveBeenCalledOnce();
    now = 60_001;
    await expect(cache.get("A", failing)).rejects.toThrow();
    expect(failing).toHaveBeenCalledTimes(2);
    const build = vi.fn(async () => "snapshot");
    for (const key of ["B", "C", "B", "C", "B"]) await cache.get(key, build);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("re-check L1: a build in flight is never evicted, so A, B, C, A builds A once (reviewer's reproducer)", async () => {
    const cache = new ScannerSnapshotCache<string>();
    const finish: Array<(value: string) => void> = [];
    let builds = 0;
    const build = () => { builds++; return new Promise<string>((resolve) => finish.push(resolve)); };
    const a = cache.get("A", build), b = cache.get("B", build), c = cache.get("C", build), again = cache.get("A", build);
    expect(builds).toBe(3);
    expect(again).toBe(a);
    expect(cache.pendingBuilds).toBe(3);
    finish.forEach((resolve, index) => resolve(`snapshot-${index}`));
    expect(await Promise.all([a, b, c, again])).toEqual(["snapshot-0", "snapshot-1", "snapshot-2", "snapshot-0"]);
    // Completed snapshots are bounded by the LRU (two kept); nothing is left building.
    expect(cache.size).toBe(2);
    expect(cache.pendingBuilds).toBe(0);
  });

  it("re-check L1: out-of-order completions and failures of a superseded build do not touch the current one", async () => {
    let now = 0;
    const cache = new ScannerSnapshotCache<string>(2, 60_000, () => now);
    const settle: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> = [];
    const build = vi.fn(() => new Promise<string>((resolve, reject) => settle.push({ resolve, reject })));
    const first = cache.get("A", build);
    // The first build's snapshot is dropped while it is still building (as a failed restore would): a new build starts.
    cache.forget("A", first);
    const second = cache.get("A", build);
    expect(build).toHaveBeenCalledTimes(2);
    // The superseded build fails late: no backoff is recorded, and the current build is unaffected.
    settle[0]!.reject(new Error("late failure from a superseded build"));
    await expect(first).rejects.toThrow(/superseded/);
    expect(cache.get("A", build)).toBe(second);
    settle[1]!.resolve("current");
    await expect(second).resolves.toBe("current");
    expect(await cache.get("A", build)).toBe("current");
    expect(build).toHaveBeenCalledTimes(2);
    // A superseded build that succeeds late does not replace the current snapshot either.
    const third = cache.get("B", build);
    cache.forget("B", third);
    const fourth = cache.get("B", build);
    settle[3]!.resolve("current-b");
    await fourth;
    settle[2]!.resolve("stale-b");
    await third;
    expect(await cache.get("B", build)).toBe("current-b");
    expect(cache.size).toBe(2);
  });

  it("re-check 2 L1: failed keys expire after their backoff and are bounded, whatever keys keep failing (reviewer's reproducer)", async () => {
    let now = 0;
    const cache = new ScannerSnapshotCache<string>(2, 1_000, () => now, 4, 3);
    const failing = vi.fn(async () => { throw new Error("build failed"); });
    for (const key of ["A", "B", "C", "D", "E"]) await expect(cache.get(key, failing)).rejects.toThrow(/build failed/);
    // Never more than maxFailures held: the oldest dropped first.
    expect(cache.failedKeys).toBe(3);
    // Past the backoff, a get for a new key sweeps every expired failure.
    now = 1_001;
    await expect(cache.get("F", failing)).rejects.toThrow();
    expect(cache.failedKeys).toBe(1);
    // A still-backed-off key fails at once without another build.
    const calls = failing.mock.calls.length;
    await expect(cache.get("F", failing)).rejects.toThrow(/build failed/);
    expect(failing.mock.calls.length).toBe(calls);
  });

  it("re-check 2 L1: builds in flight are bounded; a scan past the bound fails closed and starts nothing", async () => {
    const cache = new ScannerSnapshotCache<string>(2, 60_000, Date.now, 2);
    const finish: Array<(value: string) => void> = [];
    const build = vi.fn(() => new Promise<string>((resolve) => finish.push(resolve)));
    const a = cache.get("A", build), b = cache.get("B", build);
    await expect(cache.get("C", build)).rejects.toThrow(/at their limit/);
    expect(build).toHaveBeenCalledTimes(2);
    expect(cache.pendingBuilds).toBe(2);
    // A key already building still joins its build.
    expect(cache.get("A", build)).toBe(a);
    finish.forEach((resolve, index) => resolve(`snapshot-${index}`));
    await Promise.all([a, b]);
    // Once the builds finish there is room again.
    const c = cache.get("C", build);
    expect(build).toHaveBeenCalledTimes(3);
    finish[2]!("snapshot-2");
    expect(await c).toBe("snapshot-2");
    expect(cache.pendingBuilds).toBe(0);
  });

  it("L4/correctness Low: with the snapshot flag off, a bad DOCSLURP_MODAL_SCANNER_REGIONS is ignored; on, it is refused", () => {
    expect(modalScannerRegions({ DOCSLURP_MODAL_SCANNER_REGIONS: "invalid region" })).toBeUndefined();
    expect(modalScannerRegions({ DOCSLURP_QUARANTINE_SCAN_SNAPSHOT: "off", DOCSLURP_MODAL_SCANNER_REGIONS: "EU" })).toBeUndefined();
    expect(() => modalScannerRegions({ DOCSLURP_QUARANTINE_SCAN_SNAPSHOT: "on", DOCSLURP_MODAL_SCANNER_REGIONS: "EU" })).toThrow(/SCANNER_REGIONS/);
    expect(modalScannerRegions({ DOCSLURP_QUARANTINE_SCAN_SNAPSHOT: "on" })).toEqual(["us"]);
    const provider = createModalProvider(async () => ({}) as ModalSdk);
    const env = { NODE_ENV: "test", MODAL_TOKEN_ID: "authored-id", MODAL_TOKEN_SECRET: "authored-secret", DOCSLURP_MODAL_IMAGE: "example/image:test", DOCSLURP_MODAL_SCANNER_REGIONS: "invalid region" };
    expect(() => provider.readConfig(env)).not.toThrow();
  });

  it("L5: any changed entry under a job root is reported, including the control directory and its ancestors", () => {
    const before = "'/tmp' 41777 0 0 0\n'/tmp/.docslurp-modal-control' 40711 0 0 0";
    expect(jobRootsChanged(before, before)).toEqual([]);
    expect(jobRootsChanged(before, "'/tmp' 40711 0 0 0\n'/tmp/.docslurp-modal-control' 40711 0 0 0")).toHaveLength(2);
    expect(jobRootsChanged(before, `${before}\n'/tmp/.docslurp-modal-control/x' 100644 10001 10001 3`)).toEqual(["'/tmp/.docslurp-modal-control/x' 100644 10001 10001 3"]);
    expect(jobRootsChanged(before, "'/tmp' 41777 0 0 0")).toEqual(["'/tmp/.docslurp-modal-control' 40711 0 0 0"]);
  });
});
