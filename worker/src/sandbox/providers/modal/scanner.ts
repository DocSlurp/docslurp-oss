import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { open, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { clamdLimitLines } from "../../../tools/clam-limits.js";
import { clamFoundLines } from "../../../tools/clamd-policy.js";
import type { ScannerSessionSpec, ScannerVmTimings } from "../../types.js";

/**
 * Malware scanner snapshots (quarantine fast path, Q1).
 *
 * A scanner snapshot is a memory snapshot of a hardened, locked parser VM in which clamd has loaded one signature set and
 * nothing else has happened: it is built from the worker's own signature files before any job input exists, and no job
 * command ever runs in the VM it is taken from. Scan jobs restore fresh VMs from it, so the signature load (seconds of CPU
 * per VM) and the image lock happen once per signature set instead of once per document. With reuse on (the default) one
 * worker-wide scanner session per signature set scans documents of any run or organization on a few restored VMs, each
 * replaced after a bounded number of scans, on any scan error, and before its lifetime ends; the staged file and job
 * tree of one document are wiped before the next document's command. Results go back only over the asking command's own
 * exec. Nothing a job wrote is ever in a snapshot. Workers share snapshots through a named registry (by cache key).
 *
 * Every restored VM resumes the same memory, userspace random-number state included (council L2: a Python process started
 * before the snapshot printed the same random() in two restores; the kernel RNG is reseeded). The snapshot therefore holds
 * nothing that needs per-VM randomness or secrecy, such as keys, tokens or nonces: only the image, the worker's signature
 * files, the clamd config and the loaded daemon. Keep it that way.
 */

/** Root-owned home of the clamd configuration in a scanner VM, outside every job tree. */
export const SCANNER_CONFIG_DIR = "/etc/docslurp-clamd";
export const SCANNER_CONFIG_FILE = `${SCANNER_CONFIG_DIR}/clamd.conf`;
/** clamd's socket directory: owned by clamd's user, 0755, so the parser user can connect but never replace the socket. */
export const SCANNER_SOCKET_DIR = "/run/docslurp-clamd";
export const SCANNER_SOCKET = `${SCANNER_SOCKET_DIR}/clamd.sock`;
/** clamd's own temporary directory, owned by its unprivileged user and outside the parser scratch roots. */
export const SCANNER_TEMP_DIR = "/var/lib/docslurp-clamd";
/** The unprivileged user clamd drops to after loading (created by the image's clamav package). */
export const SCANNER_DAEMON_USER = "clamav";
export const CLAMD_BINARY = "/usr/sbin/clamd";

/** The VM directory a signature set is staged in for its snapshot (content-named, under the asset root). */
export function scannerDefinitionsDir(assetRoot: string, signatureSetHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(signatureSetHash)) throw new Error("invalid signature set hash");
  return `${assetRoot}/clam-${signatureSetHash.slice(0, 32)}`;
}

/**
 * clamd configuration for a scanner VM. Scan limits are CLAM_SCAN_LIMITS, the ones the per-command clamscan applies too
 * (clam-limits.ts): every byte quarantine accepts is scanned, and a limit hit is a detection, never a clean verdict.
 */
export function clamdConfig(definitionsDir: string): string {
  return [
    `LocalSocket ${SCANNER_SOCKET}`,
    // The parser user runs clamdscan --fdpass and must connect; the directory (root 0755) keeps the path itself fixed.
    "LocalSocketMode 666",
    "FixStaleSocket yes",
    `DatabaseDirectory ${definitionsDir}`,
    `TemporaryDirectory ${SCANNER_TEMP_DIR}`,
    `User ${SCANNER_DAEMON_USER}`,
    "Foreground no",
    // The signature set is fixed for the snapshot's life: no reload, no self-check that could reload it.
    "SelfCheck 0",
    "ConcurrentDatabaseReload no",
    "MaxThreads 4",
    ...clamdLimitLines(),
    "LogTime no",
    "",
  ].join("\n");
}

/** Root setup before clamd starts: its directories, config and temp directory (exit non-zero on any failure). */
export function scannerSetupArgv(): string[] {
  const script = [
    "set -eu",
    `install -d -o root -g root -m 0755 ${SCANNER_CONFIG_DIR}`,
    // clamd binds its socket after dropping to its user: that user owns the directory; the parser user cannot write it.
    `install -d -o ${SCANNER_DAEMON_USER} -g ${SCANNER_DAEMON_USER} -m 0755 ${SCANNER_SOCKET_DIR}`,
    `install -d -o ${SCANNER_DAEMON_USER} -g ${SCANNER_DAEMON_USER} -m 0700 ${SCANNER_TEMP_DIR}`,
  ].join("\n");
  return ["/bin/sh", "-c", script];
}

/** Starts clamd as root (it drops to SCANNER_DAEMON_USER); returns once the signatures are loaded and it has daemonized. */
export const CLAMD_START_ARGV = [CLAMD_BINARY, `--config-file=${SCANNER_CONFIG_FILE}`];

/** The daemon's own report of what it loaded: `ClamAV <engine>/<daily version>/<signature date>`. */
export const CLAMD_VERSION_ARGV = ["clamdscan", `--config-file=${SCANNER_CONFIG_FILE}`, "--version"];

/**
 * Self-test as root against an authored EICAR file outside every job tree: the daemon must answer and detect it, or the
 * snapshot is never taken. The test file is removed before the snapshot.
 */
export const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
export const SELF_TEST_FILE = `${SCANNER_CONFIG_DIR}/self-test.txt`;
export const CLAMD_SELF_TEST_ARGV = clamdSelfTestArgv(SELF_TEST_FILE);

/** clamdscan of one root-owned self-test file through the scanner VM's daemon. */
export function clamdSelfTestArgv(file: string): string[] {
  return ["clamdscan", `--config-file=${SCANNER_CONFIG_FILE}`, "--fdpass", "--no-summary", "--infected", file];
}

/**
 * Lists every entry under the job roots (path, full mode, owner, group, size), sorted, as root. Taken right after the
 * build VM is hardened and locked (the state of any fresh parser VM) and again right before its snapshot: the two must
 * match exactly, so the snapshot's job trees are a fresh parser VM's, and the build provably left nothing in them.
 */
export function jobRootsListingArgv(jobRoots: readonly string[]): string[] {
  const script = [
    "import os, stat, sys",
    "out = []",
    "for root in sys.argv[1:]:",
    "    if not os.path.lexists(root): out.append('absent ' + root); continue",
    "    for base, dirs, files in os.walk(root):",
    "        for name in [None] + dirs + files:",
    "            p = base if name is None else os.path.join(base, name)",
    "            try: st = os.lstat(p)",
    "            except OSError: continue",
    "            out.append('%r %o %d %d %d' % (p, st.st_mode, st.st_uid, st.st_gid, st.st_size if stat.S_ISREG(st.st_mode) else 0))",
    "print('\\n'.join(sorted(set(out))))",
  ].join("\n");
  return ["python3", "-I", "-c", script, ...jobRoots];
}

/**
 * Every line two job-root listings disagree on (added, removed or changed), compared exactly: nothing is exempt, not
 * the control directory nor any ancestor of it, so a changed mode or owner of, say, /tmp is reported (council L5).
 */
export function jobRootsChanged(before: string, after: string): string[] {
  const lines = (text: string) => new Set(text.split("\n").filter(Boolean));
  const was = lines(before);
  const now = lines(after);
  return [...[...now].filter((line) => !was.has(line)), ...[...was].filter((line) => !now.has(line))];
}

/**
 * Root-side egress check for a VM restored from a snapshot: connecting to public addresses must fail (exit 0). Exit 3 when
 * any connection succeeds. A blocked network refuses at once (measured: OSError, not a timeout), so this costs one exec.
 */
export const RESTORED_EGRESS_CHECK_ARGV = [
  "python3", "-I", "-c",
  [
    "import socket, sys",
    "for family, addr in ((socket.AF_INET, ('1.1.1.1', 443)), (socket.AF_INET, ('8.8.8.8', 53)), (socket.AF_INET6, ('2606:4700:4700::1111', 443))):",
    "    try:",
    "        s = socket.socket(family, socket.SOCK_STREAM); s.settimeout(2); s.connect(addr)",
    "    except OSError:",
    "        continue",
    "    print('egress open', addr[0]); sys.exit(3)",
    "print('egress blocked')",
  ].join("\n"),
];

/** The daily version and date a clamd/clamscan version line reports, or null when it is not one. */
export function parseClamVersionLine(line: string): { version: number; date: string } | null {
  const parts = line.trim().split("/");
  if (parts.length !== 3 || !/^ClamAV [0-9.]+$/.test(parts[0]!) || !/^\d+$/.test(parts[1]!)) return null;
  return { version: Number(parts[1]), date: parts[2]!.trim() };
}

/** The signature files of a staged definitions directory, in name order, read for upload into the snapshot VM. */
export async function readDefinitionFiles(dir: string, limitBytes = 512 * 1024 * 1024): Promise<Array<{ name: string; data: Buffer }>> {
  const files: Array<{ name: string; data: Buffer }> = [];
  let total = 0;
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !/^(?:main|daily|bytecode)\.(?:cvd|cld)$/.test(entry.name)) continue;
    const data = await readFile(path.join(dir, entry.name));
    total += data.byteLength;
    if (total > limitBytes) throw new Error("ClamAV signature assets exceed transfer limit");
    files.push({ name: entry.name, data });
  }
  if (!files.some((file) => file.name.startsWith("daily."))) throw new Error("ClamAV daily signatures missing; refusing to build a scanner snapshot");
  return files;
}

/**
 * Version of the scanner VM's hardening and build policy (image lock, control directory, clamd config, self-tests,
 * restore checks). Bump it whenever any of those change: snapshots built under another policy are never reused.
 */
export const SCANNER_POLICY_VERSION = "scanner-policy@3";

/** Cache key of a scanner snapshot: one per policy version, image, VM size, region and signature set. */
export function scannerSnapshotKey(image: { image: string; imageId?: string }, size: { cpu: number; cpuLimit: number; memoryMiB: number; memoryLimitMiB: number }, regions: readonly string[], spec: Pick<ScannerSessionSpec, "signatureSetHash" | "expectedVersion">): string {
  return [SCANNER_POLICY_VERSION, image.imageId ?? image.image, size.cpu, size.cpuLimit, size.memoryMiB, size.memoryLimitMiB, regions.join(","), spec.signatureSetHash, spec.expectedVersion].join("|");
}

/** The sha256 of a job-root listing (jobRootsListingArgv output), carried with a snapshot and checked after each restore. */
export function jobRootsListingDigest(listing: string): string {
  return createHash("sha256").update([...new Set(listing.split("\n").filter(Boolean))].sort().join("\n")).digest("hex");
}

/**
 * A detection name clamd may hand back: a strict, short charset (council #602 H1). A name outside it may be text a
 * hijacked daemon chose (another document's bytes), so it is an error verdict and the VM is recycled, never relayed.
 */
export const CLAM_SIGNATURE_NAME = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Scanner output is plain printable ASCII lines, and every detection record (read by clamFoundLines, the parser the
 * verdict uses) names a signature in the strict form (council #602 r3 H1). A tab, CR, U+2028/2029 or any other control
 * or non-ASCII character fails: no second parser can read a record the gate did not see.
 */
export function clamOutputNamesValid(output: string, maxRecords = CLAM_MAX_RECORDS): boolean {
  if (!/^[\x20-\x7e\n]*$/.test(output)) return false;
  let records = 0;
  for (const { signature } of clamFoundLines(output)) {
    if (++records > maxRecords || !CLAM_SIGNATURE_NAME.test(signature)) return false;
  }
  return true;
}

/** The detection names in scanner output, by the verdict's own parser. */
export function clamOutputNames(output: string): string[] {
  return [...clamFoundLines(output)].map((record) => record.signature);
}

/**
 * Root integrity probe of a scanner VM (council #602 H1): clamd's identity (pid, start time, executable) and every other
 * process (pid, start time, executable), as JSON. Kernel threads and the probe's own ancestry are left out. Taken after
 * restore as the baseline and after every scan: any difference recycles the VM.
 */
export function scannerIntegrityArgv(definitionsDir: string): string[] {
  return ["python3", "-I", "-c", [
    "# docslurp-clamd-integrity",
    "import json, os, sys",
    `CLAMD = ${JSON.stringify(CLAMD_BINARY)}`,
    "me = os.getpid(); skip = set(); p = me",
    "while p > 1:",
    "    skip.add(p)",
    "    try: p = int(open('/proc/%d/stat' % p).read().rsplit(')', 1)[1].split()[1])",
    "    except Exception: break",
    "procs = []; clamd = []",
    "for name in os.listdir('/proc'):",
    "    if not name.isdigit(): continue",
    "    pid = int(name)",
    "    try:",
    "        fields = open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()",
    "        exe = os.readlink('/proc/%d/exe' % pid)",
    "    except Exception: continue",
    // Kernel threads, the probe's own ancestry, and exited (zombie, dead) processes are not running code.
    "    if pid in skip or int(fields[1]) == 2 or fields[0] in ('Z', 'X'): continue",
    "    entry = [pid, int(fields[19]), exe]",
    "    procs.append(entry)",
    "    if exe == CLAMD:",
    "        try:",
    "            threads = len(os.listdir('/proc/%d/task' % pid))",
    // File-backed executable mappings (a memfd or a deleted file shows its own path): anonymous ones (bytecode JIT) are not compared.
    "            maps = sorted({l.split(None, 5)[5].strip() for l in open('/proc/%d/maps' % pid) if len(l.split(None, 5)) == 6 and l.split()[1][2] == 'x'})",
    "        except Exception: threads = -1; maps = []",
    "        clamd.append(entry + [threads, maps])",
    "print(json.dumps({'clamd': clamd, 'procs': sorted(procs), 'defs': os.path.isdir(sys.argv[1]) and not os.path.islink(sys.argv[1])}))",
  ].join("\n"), definitionsDir];
}

/** clamd: pid, start time, executable, thread count, file-backed executable mappings. */
export type ClamdIdentity = [number, number, string, number, string[]];

export interface ScannerIntegrity { clamd: ClamdIdentity[]; procs: Array<[number, number, string]>; defs: boolean }

/**
 * Threads clamd may run: its main and service threads plus the scan pool (clamdConfig MaxThreads 4), which grows and
 * shrinks with load. More than this is not clamd's own doing.
 */
export const CLAMD_MAX_THREADS = 12;

/** Parse the probe's output; null when malformed, when clamd is not exactly one process, or the signature set is absent. */
export function parseScannerIntegrity(stdout: string): ScannerIntegrity | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as ScannerIntegrity;
    const proc = (entry: unknown) => Array.isArray(entry) && Number.isSafeInteger(entry[0]) && Number.isSafeInteger(entry[1]) && typeof entry[2] === "string";
    const okProcs = Array.isArray(parsed.procs) && parsed.procs.every((entry) => proc(entry) && entry.length === 3);
    const okClamd = Array.isArray(parsed.clamd) && parsed.clamd.every((entry) => proc(entry) && entry.length === 5 && Number.isSafeInteger(entry[3]) && Array.isArray(entry[4]) && entry[4].every((map) => typeof map === "string"));
    if (!okProcs || !okClamd || parsed.clamd.length !== 1 || parsed.defs !== true) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Why `now` differs from the restore baseline, or null. A tripwire, not proof (council #602 r2): it runs in a guest a
 * compromised daemon may influence, and code injected into clamd's own process without a new mapping or thread passes.
 */
export function scannerIntegrityChanged(baseline: ScannerIntegrity, now: ScannerIntegrity): string | null {
  const [was, is] = [baseline.clamd[0]!, now.clamd[0]!];
  if (was[0] !== is[0] || was[1] !== is[1] || was[2] !== is[2]) return "clamd-replaced";
  if (is[3] < 1 || is[3] > CLAMD_MAX_THREADS) return `clamd-threads:${is[3]}`;
  if (JSON.stringify(was[4]) !== JSON.stringify(is[4])) return "clamd-mappings";
  const known = new Set(baseline.procs.map((entry) => JSON.stringify(entry)));
  const added = now.procs.filter((entry) => !known.has(JSON.stringify(entry)));
  return added.length ? `unexpected-processes:${added.length}` : null;
}

/**
 * Process-wide scanner snapshots by key. One build at a time per key. The two most recently used keys are kept, so two
 * signature sets staged side by side during an update (A, B, A, B) build twice, not four times (council L3). A failed
 * build is remembered for `failureBackoffMs`: scans in that window fail at once (an error verdict, fail closed) instead
 * of each paying for another full build that would fail the same way; the first scan after it retries.
 *
 * Builds in flight live in their own map and are never evicted, so the LRU bound (completed snapshots only) cannot start
 * a second build of a key that is still building (council re-check L1: A, B, C, A built A twice). A build's completion or
 * failure updates the cache only while it is still that key's current build: one dropped by `forget` changes nothing.
 *
 * Every map is bounded (council re-check 2, L1): failures expire after their backoff and at most `maxFailures` are held
 * (oldest dropped: that key may then retry early, never pass); at most `maxBuilding` builds run at once, and a scan that
 * would start another fails at once (an error verdict, fail closed) rather than growing the map.
 */
export class ScannerSnapshotCache<T> {
  private readonly entries = new Map<string, Promise<T>>();
  private readonly building = new Map<string, Promise<T>>();
  private readonly failures = new Map<string, { until: number; error: unknown }>();
  /** Keys prepared for an upcoming switch: never evicted by the LRU bound (the two most recent pins). */
  private readonly pinned: string[] = [];

  constructor(
    private readonly keep = 2,
    private readonly failureBackoffMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly maxBuilding = 4,
    private readonly maxFailures = 16,
  ) {}

  get(key: string, build: () => Promise<T>): Promise<T> {
    const now = this.now();
    for (const [failedKey, failure] of this.failures) if (failure.until <= now) this.failures.delete(failedKey);
    const failed = this.failures.get(key);
    if (failed) return Promise.reject(failed.error);
    const entry = this.entries.get(key);
    if (entry) {
      // Most recently used last.
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry;
    }
    const pending = this.building.get(key);
    if (pending) return pending;
    if (this.building.size >= Math.max(1, this.maxBuilding)) {
      return Promise.reject(new Error(`scanner snapshot builds in flight are at their limit (${this.maxBuilding}); refusing to start another`));
    }
    const started = build();
    this.building.set(key, started);
    started.then(
      () => {
        if (this.building.get(key) !== started) return;
        this.building.delete(key);
        this.failures.delete(key);
        this.entries.delete(key);
        this.entries.set(key, started);
        this.evict();
      },
      (error: unknown) => {
        if (this.building.get(key) !== started) return;
        this.building.delete(key);
        this.failures.delete(key);
        this.failures.set(key, { until: this.now() + this.failureBackoffMs, error });
        while (this.failures.size > Math.max(1, this.maxFailures)) this.failures.delete(this.failures.keys().next().value!);
      },
    );
    return started;
  }

  /** Keep `key` cached until two newer keys are pinned (a background-prepared snapshot waiting for its switch). */
  pin(key: string): void {
    const index = this.pinned.indexOf(key);
    if (index >= 0) this.pinned.splice(index, 1);
    this.pinned.push(key);
    while (this.pinned.length > 2) this.pinned.shift();
  }

  private evict(): void {
    for (const key of [...this.entries.keys()]) {
      if (this.entries.size <= Math.max(1, this.keep)) break;
      if (!this.pinned.includes(key)) this.entries.delete(key);
    }
  }

  /** Drop `key`'s snapshot and hold the failure for the backoff window: scans in it fail at once, then one rebuild. */
  fail(key: string, entry: Promise<T> | undefined, error: unknown): void {
    this.forget(key, entry);
    this.failures.delete(key);
    this.failures.set(key, { until: this.now() + this.failureBackoffMs, error });
    while (this.failures.size > Math.max(1, this.maxFailures)) this.failures.delete(this.failures.keys().next().value!);
  }

  /** Drop a snapshot that failed to restore, so the next scan builds a new one (no backoff: the build itself worked). */
  forget(key: string, entry?: Promise<T>): void {
    if (!entry || this.entries.get(key) === entry) this.entries.delete(key);
    if (!entry || this.building.get(key) === entry) this.building.delete(key);
  }

  /** Completed snapshots held (builds in flight are not counted). */
  get size(): number {
    return this.entries.size;
  }

  /** Builds in flight. */
  get pendingBuilds(): number {
    return this.building.size;
  }

  /** Failed keys still held (expired ones are dropped on the next `get`). */
  get failedKeys(): number {
    return this.failures.size;
  }
}

/** DOCSLURP_QUARANTINE_SCAN_SNAPSHOT: scan in VMs restored from a clean, signature-loaded snapshot (default off). */
export function quarantineScanSnapshotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DOCSLURP_QUARANTINE_SCAN_SNAPSHOT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Regions scanner snapshot VMs run in (DOCSLURP_MODAL_SCANNER_REGIONS, comma list; default "us": memory snapshots of VM
 * sandboxes need a region). Read only when the snapshot flag is on: with it off the variable is ignored, as it was before
 * scanner snapshots existed, so a bad value cannot take the parser sandbox down (council L4).
 */
export function modalScannerRegions(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  if (!quarantineScanSnapshotEnabled(env)) return undefined;
  const raw = (env.DOCSLURP_MODAL_SCANNER_REGIONS ?? "us").split(",").map((item) => item.trim()).filter(Boolean);
  for (const region of raw) if (!/^[a-z0-9-]{1,32}$/.test(region)) throw new Error(`invalid DOCSLURP_MODAL_SCANNER_REGIONS entry: ${region}`);
  return raw.length ? raw : ["us"];
}

/**
 * DOCSLURP_QUARANTINE_SCANNER_REUSE (default on, read only with the snapshot flag on): one worker-wide scanner session per
 * signature set, whose restored VMs scan many documents of any run or organization (AGENTS.md, owner 2026-11-17: compute
 * is shared). `off` restores the earlier path: one scanner session, and fresh restored VMs, per document.
 */
export function quarantineScannerReuseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DOCSLURP_QUARANTINE_SCANNER_REUSE?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

function boundedInteger(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw?.trim() ?? "";
  if (!/^\d{1,6}$/.test(value)) return fallback;
  const number = Number(value);
  return number >= min && number <= max ? number : fallback;
}

/** DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS (default 50, 1 to 100000): scans one restored VM runs before it is replaced. */
export function quarantineScannerVmMaxScans(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.DOCSLURP_QUARANTINE_SCANNER_VM_MAX_SCANS, 50, 1, 100_000);
}

/** DOCSLURP_QUARANTINE_SCANNER_VMS (default 4, 1 to 32): restored VMs the worker's shared scanner session runs at once. */
export function quarantineScannerVms(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.DOCSLURP_QUARANTINE_SCANNER_VMS, 4, 1, 32);
}

/**
 * DOCSLURP_QUARANTINE_SCANNER_SESSION_MAX_MINUTES (default 60, 1 to 1440): a shared scanner session takes no new document
 * after this long; a new one opens (its VMs restored afresh), and the old one closes when its last document is done.
 */
export function quarantineScannerSessionMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.DOCSLURP_QUARANTINE_SCANNER_SESSION_MAX_MINUTES, 60, 1, 1440) * 60_000;
}

/**
 * DOCSLURP_MODAL_SCANNER_REGISTRY (default `docslurp-scanner-snapshots-<environment>`, from DOCSLURP_ENVIRONMENT, else
 * NODE_ENV, else `development`; `off` disables): the named Modal Queue in which workers publish built scanner snapshots by
 * cache key, so one build serves every worker process of that environment instead of one each.
 */
export function modalScannerRegistryName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.DOCSLURP_MODAL_SCANNER_REGISTRY?.trim() ?? "";
  if (raw.toLowerCase() === "off") return undefined;
  if (!raw) {
    const environment = (env.DOCSLURP_ENVIRONMENT?.trim() || env.NODE_ENV?.trim() || "development").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32);
    return `docslurp-scanner-snapshots-${environment}`;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw)) throw new Error("invalid DOCSLURP_MODAL_SCANNER_REGISTRY");
  return raw;
}

/**
 * DOCSLURP_MODAL_SCANNER_REGISTRY_KEY: the HMAC key that signs registry records (worker hosts only; never sent to a VM).
 * Unset or shorter than 32 characters: the registry is off (each process builds its own snapshot), logged at startup.
 */
export function modalScannerRegistryKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.DOCSLURP_MODAL_SCANNER_REGISTRY_KEY?.trim() ?? "";
  return raw.length >= 32 ? raw : undefined;
}

/** A registry record: the snapshot built for one cache key (scannerSnapshotKey), HMAC-signed by a worker. */
export interface ScannerRegistryRecord {
  v: 2;
  key: string;
  snapshotId: string;
  builtAt: number;
  /** jobRootsListingDigest of the snapshot's job roots: every restore must list the same. */
  listing: string;
  mac: string;
}

/** The registry partition of a cache key: a hash, so the key (image, regions) never shapes a partition name. */
export function scannerRegistryPartition(key: string): string {
  // A fresh partition keeps older, truncated records from filling the bounded lookup window.
  return `s${createHash("sha256").update("decimal-ms:").update(key).digest("hex").slice(0, 40)}`;
}

/** Registry records live a day: a signature set is replaced about daily, and an older snapshot is rebuilt on demand. */
export const SCANNER_REGISTRY_TTL_MS = 24 * 3_600_000;

/**
 * `scope` binds a record to one registry: the queue name and the Modal environment (council #602 r2 M2), so a record
 * signed elsewhere never verifies here even under a shared key. Each environment still needs its own key.
 */
function recordMac(secret: string, scope: string, record: Omit<ScannerRegistryRecord, "mac">): string {
  return createHmac("sha256", secret).update(JSON.stringify([record.v, SCANNER_POLICY_VERSION, scope, record.key, record.snapshotId, record.builtAt, record.listing])).digest("hex");
}

/** The registry scope of a queue: its name and the Modal environment (MODAL_ENVIRONMENT, default empty). */
export function scannerRegistryScope(queue: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${queue}|${env.MODAL_ENVIRONMENT?.trim() ?? ""}`;
}

export function scannerRegistryRecord(secret: string, scope: string, key: string, snapshotId: string, listing: string, builtAt = Date.now()): Omit<ScannerRegistryRecord, "builtAt"> & { builtAt: string } {
  const record = { v: 2 as const, key, snapshotId, builtAt, listing };
  // Modal Queue encodes integer numbers as signed 32-bit values. Sign the original milliseconds
  // and transport them as canonical decimal text so every worker verifies the same timestamp.
  return { ...record, builtAt: String(builtAt), mac: recordMac(secret, scope, record) };
}

/**
 * The newest well-formed record for exactly `key`, built no longer than SCANNER_REGISTRY_TTL_MS ago and not in `skip`
 * (snapshots that failed to restore here). Anything else in the partition is ignored.
 */
export function pickScannerRegistryRecord(secret: string, scope: string, items: readonly unknown[], key: string, now = Date.now(), skip: ReadonlySet<string> = new Set()): ScannerRegistryRecord | undefined {
  let best: ScannerRegistryRecord | undefined;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    // Only own, authenticated fields belong in the selected record.
    if (!["v", "key", "snapshotId", "builtAt", "listing", "mac"].every(field => Object.hasOwn(item, field))) continue;
    const wire = item as Record<string, unknown>;
    if (typeof wire.builtAt !== "string" || !/^(0|[1-9][0-9]{0,14})$/.test(wire.builtAt)) continue;
    if (wire.v !== 2 || wire.key !== key || typeof wire.snapshotId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(wire.snapshotId)) continue;
    if (typeof wire.listing !== "string" || !/^[0-9a-f]{64}$/.test(wire.listing) || typeof wire.mac !== "string" || !/^[0-9a-f]{64}$/.test(wire.mac)) continue;
    const record: ScannerRegistryRecord = {
      v: 2, key, snapshotId: wire.snapshotId, builtAt: Number(wire.builtAt), listing: wire.listing, mac: wire.mac,
    };
    // Unsigned or wrongly signed records (anyone else with access to the queue) are never used (council #602 H2).
    const expected = Buffer.from(recordMac(secret, scope, record), "hex");
    if (!timingSafeEqual(expected, Buffer.from(record.mac, "hex"))) continue;
    if (record.builtAt > now + 3_600_000 || now - record.builtAt > SCANNER_REGISTRY_TTL_MS) continue;
    if (skip.has(record.snapshotId)) continue;
    if (!best || record.builtAt > best.builtAt) best = record;
  }
  return best;
}

/** Drain hooks of the worker's shared scanner sessions (tools/scanner-pool.ts), run by the provider's drain(). */
const scannerDrainHooks = new Set<() => Promise<void>>();

export function registerScannerDrain(hook: () => Promise<void>): void {
  scannerDrainHooks.add(hook);
}

export async function drainScannerHooks(): Promise<void> {
  await Promise.all([...scannerDrainHooks].map((hook) => hook().catch((error: unknown) =>
    console.warn(`[quarantine] status=scanner-pool-drain-failed: ${error instanceof Error ? error.message : String(error)}`))));
}

/** DOCSLURP_QUARANTINE_SCANNER_CANARY_RATE (default 0.05, 0 to 1): share of scans followed by an EICAR canary on that VM. */
export function quarantineScannerCanaryRate(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOCSLURP_QUARANTINE_SCANNER_CANARY_RATE?.trim();
  if (!raw || !/^(?:0|1|0?\.\d{1,6}|1\.0+)$/.test(raw)) return 0.05;
  return Number(raw);
}

/** DOCSLURP_QUARANTINE_SCANNER_MAX_WAITERS (default 64, 1 to 10000): scans queued for the shared session's VMs before more are refused (retryable). */
export function quarantineScannerMaxWaiters(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.DOCSLURP_QUARANTINE_SCANNER_MAX_WAITERS, 64, 1, 10_000);
}

/**
 * Detection names libclamav's heuristics report (no database entry). Everything else a scanner VM reports must be a name
 * in the loaded signature set (council #602 r2 H1): a name a hijacked daemon made up carries no data back.
 */
export const CLAM_HEURISTIC_NAMES = new Set([
  ...["MaxFileSize", "MaxScanSize", "MaxFiles", "MaxRecursion", "MaxScanTime", "MaxEmbeddedPE", "MaxHTMLNormalize", "MaxHTMLNoTags", "MaxScriptNormalize", "MaxZipTypeRcg", "MaxPartitions", "MaxIconsPE", "MaxRecHWP3", "PCREMaxCalls", "PCREMaxRecMatch", "PCREMaxFileSize"].map((name) => `Heuristics.Limits.Exceeded.${name}`),
  ...["PDF", "Zip", "RAR", "7Zip", "Doc", "OLE2", "XLS", "PPT"].map((name) => `Heuristics.Encrypted.${name}`),
  "Heuristics.Broken.Executable", "Heuristics.Broken.Media.JPEG.EXIFHeaderLength", "Heuristics.OLE2.ContainsMacros", "Heuristics.Structured.CreditCardNumber",
  "Heuristics.Structured.SSN", "Heuristics.Phishing.Email.SpoofedDomain", "Heuristics.Phishing.Email.Cloaked.Null", "Heuristics.PDF.ObfuscatedNameObject",
  "Heuristics.Email.ExceedsMax.MaxMailParts", "Heuristics.Zip.ExceededFileSize",
]);

/**
 * Detection names of a signature database (.cvd or .cld: a 512-byte header, then a tar, gzip-compressed for .cvd), as
 * 53-bit hashes in a sorted Float64Array (about 30 MB for 3.6 million names). Text databases name a signature in a known
 * field (hash databases: the third; body, logical, container and icon databases: the first; YARA: `rule <name>`).
 */
/** Name hashes per database file, keyed by its name, size and 512-byte header (version and digest): main.cvd and bytecode.cvd rarely change. */
const fileNameHashes = new Map<string, Float64Array>();

export async function signatureNameHashes(files: readonly string[]): Promise<Float64Array> {
  const parts: Float64Array[] = [];
  for (const file of files) {
    if (!/\.(?:cvd|cld)$/.test(file)) continue;
    const handle = await open(file, "r");
    let key: string;
    try {
      const header = Buffer.alloc(512);
      await handle.read(header, 0, 512, 0);
      key = `${path.basename(file)}|${(await handle.stat()).size}|${header.toString("latin1")}`;
    } finally {
      await handle.close();
    }
    let hashes = fileNameHashes.get(key);
    if (!hashes) {
      try {
        hashes = await fileSignatureNameHashes(file);
      } catch (error) {
        // Never a partial index (council #602 r4 M-2): the whole build fails, is not cached, and is retried.
        console.error(`[quarantine] status=signature-names-unreadable file=${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
      fileNameHashes.set(key, hashes);
      while (fileNameHashes.size > 6) fileNameHashes.delete(fileNameHashes.keys().next().value!);
    }
    parts.push(hashes);
  }
  return mergeSorted(parts);
}

/** Merge sorted arrays into one exact-length sorted array (linear; no synchronous re-sort of millions of entries). */
function mergeSorted(parts: Float64Array[]): Float64Array {
  const out = new Float64Array(parts.reduce((sum, part) => sum + part.length, 0));
  const at = parts.map(() => 0);
  for (let i = 0; i < out.length; i++) {
    let best = -1;
    for (let p = 0; p < parts.length; p++) if (at[p]! < parts[p]!.length && (best < 0 || parts[p]![at[p]!]! < parts[best]![at[best]!]!)) best = p;
    out[i] = parts[best]![at[best]!++]!;
  }
  return out;
}

async function fileSignatureNameHashes(file: string): Promise<Float64Array> {
  const files = [file];
  const { createReadStream } = await import("node:fs");
  const { createGunzip } = await import("node:zlib");
  let hashes = new Float64Array(1 << 20);
  let count = 0;
  const add = (name: string) => {
    if (!CLAM_SIGNATURE_NAME.test(name)) return;
    if (count === hashes.length) { const grown = new Float64Array(hashes.length * 2); grown.set(hashes); hashes = grown; }
    hashes[count++] = nameHash(name);
  };
  const HASH = new Set(["hdb", "hsb", "mdb", "msb", "imp", "hdu", "hsu", "mdu", "msu"]);
  const FIRST = new Set(["ndb", "ndu", "ldb", "ldu", "cdb", "idb"]);
  const nameOf = (ext: string, line: string): void => {
    if (!line || line.charCodeAt(0) === 35) return;
    if (ext === "yar" || ext === "yara") { const match = /^\s*(?:private\s+|global\s+)*rule\s+([A-Za-z0-9_]+)/.exec(line); if (match) { add(`YARA.${match[1]}`); add(match[1]!); } return; }
    if (HASH.has(ext)) {
      const first = line.indexOf(":"), second = first < 0 ? -1 : line.indexOf(":", first + 1);
      if (second < 0) return;
      const third = line.indexOf(":", second + 1);
      add(line.slice(second + 1, third < 0 ? undefined : third).trim());
      return;
    }
    const cut = line.indexOf(ext === "ldb" || ext === "ldu" ? ";" : ":");
    add((cut < 0 ? line : line.slice(0, cut)).trim());
  };
  for (const file of files) {
    if (!/\.(?:cvd|cld)$/.test(file)) continue;
    // Streamed (council #602 r2): never the whole inflated database in memory.
    const head = Buffer.alloc(2);
    const handle = await open(file, "r");
    try { await handle.read(head, 0, 2, 512); } finally { await handle.close(); }
    const gzipped = file.endsWith(".cvd") || (head[0] === 0x1f && head[1] === 0x8b);
    const source = createReadStream(file, { start: 512, highWaterMark: 1 << 20 });
    const stream = gzipped ? source.pipe(createGunzip()) : source;
    let pending: Buffer = Buffer.alloc(0);
    // Tar state: in a header (remaining < 0), or in an entry body with `remaining` bytes (then `pad` bytes of padding).
    let remaining = -1, pad = 0, ext = "", wanted = false, carry = "";
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let at = 0;
      for (;;) {
        if (remaining < 0) {
          if (pad > 0) { const skip = Math.min(pad, pending.length - at); pad -= skip; at += skip; if (pad > 0) break; }
          if (pending.length - at < 512) break;
          const header = pending.subarray(at, at + 512);
          at += 512;
          const entry = header.subarray(0, 100).toString("latin1").replace(/\0.*$/s, "");
          if (!entry) { remaining = -2; break; }
          const size = parseInt(header.subarray(124, 136).toString("latin1").replace(/\0.*$/s, "").trim() || "0", 8);
          ext = entry.slice(entry.lastIndexOf(".") + 1);
          wanted = HASH.has(ext) || FIRST.has(ext) || ext === "yar" || ext === "yara";
          remaining = size;
          pad = Math.ceil(size / 512) * 512 - size;
          carry = "";
          continue;
        }
        const take = Math.min(remaining, pending.length - at);
        if (wanted && take > 0) {
          const text = carry + pending.toString("latin1", at, at + take);
          const lines = text.split("\n");
          carry = lines.pop() ?? "";
          for (const line of lines) nameOf(ext, line);
        }
        at += take;
        remaining -= take;
        if (remaining > 0) break;
        if (wanted && carry) nameOf(ext, carry);
        carry = "";
        remaining = -1;
      }
      if (remaining === -2) { (source as { destroy(): void }).destroy(); break; }
      pending = pending.subarray(at);
    }
  }
  return hashes.slice(0, count).sort();
}

/** A 53-bit hash of a detection name (two FNV-1a lanes): collisions among millions of names are negligible. */
export function nameHash(name: string): number {
  let a = 0x811c9dc5, b = 0x050c5d1f;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 ^ 0x2f) >>> 0;
  }
  return (a & 0x1fffff) * 0x100000000 + b;
}

/** Whether a detection name is a heuristic or one of the loaded set's names (`hashes` from signatureNameHashes). */
/**
 * Names libclamav sets at run time rather than from a database line (council #602 r3 M-1): its heuristics, bytecode
 * signatures and phishing checks. Short and prefix-bound, so a made-up name carries little.
 */
export const CLAM_RUNTIME_NAME = /^(?:Heuristics\.(?:Limits|Encrypted|Broken|OLE2|Structured|Phishing|PDF|Email|Zip|RAR|Macros|PE|ELF|Trusted|Exceeds|HTML|Safebrowsing|Win32|JPEG|PNG|GIF|TIFF|Media|SWF|Java|MachO|XLM|VBA|RTF|Doc|XLS|PPT|7Zip|CAB|Archive|Exploit)\.[A-Za-z0-9._-]{1,48}|BC\.[A-Za-z0-9._-]{1,40}|Phishing\.[A-Za-z0-9._-]{1,48})$/;

/** At most this many detection records in one scan's output; one file yields a few at most (council #602 r4 adv L1). */
export const CLAM_MAX_RECORDS = 8;

export function knownDetectionName(hashes: Float64Array, name: string): boolean {
  if (CLAM_HEURISTIC_NAMES.has(name) || CLAM_RUNTIME_NAME.test(name)) return true;
  // clamd may add a suffix for unofficial databases; the official sets carry none.
  const target = nameHash(name);
  let lo = 0, hi = hashes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const value = hashes[mid]!;
    if (value === target) return true;
    if (value < target) lo = mid + 1; else hi = mid - 1;
  }
  return false;
}

/** Accumulate only measured phases when a scan has to run again. */
export function addScannerVmTimings(
  first: ScannerVmTimings | undefined,
  next: ScannerVmTimings | undefined,
): ScannerVmTimings | undefined {
  if (!first || !next) return first ?? next;
  return {
    stagingMs: first.stagingMs + next.stagingMs,
    commandMs: first.commandMs + next.commandMs,
    controlMs: first.controlMs + next.controlMs,
  };
}
