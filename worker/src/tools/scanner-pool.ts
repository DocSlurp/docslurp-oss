import { closeSandboxQuietly, SandboxSessionScope } from "../sandbox/session-context.js";
import { SandboxInfrastructureError, type SandboxSession, type ScannerSessionSpec } from "../sandbox/types.js";

/**
 * Warm reuse of malware scanner sessions (quarantine, DOCSLURP_QUARANTINE_SCANNER_REUSE, default on).
 *
 * One worker-wide scanner session per signature set runs the malware scan of every document of any run or organization
 * (AGENTS.md, owner 2026-11-17: compute that touches customer bytes is shared and reused). Only the scan command runs
 * there; a document's other quarantine commands run on its activity's own parser VMs. The provider replaces a scanner
 * VM on any scan error, on any integrity-check mismatch and after a bounded number of scans, and wipes the previous
 * document's job tree before the next stages anything. Every command carries its organization and document (the
 * provider refuses one without), and each result returns only over the command's own exec to the caller that asked.
 *
 * A signature update builds the new snapshot in the background (`prepare`, with backoff after failures) while the
 * current session keeps serving, as long as its signatures are within the age limit (`fresh`); stale ones are never
 * served. A session takes no new document after `maxAgeMs`, once its signatures age out, once its open failed, or once
 * retired by a session-level failure, and closes when its last document is done.
 */

export interface ScannerCandidate {
  /** The staged signature set: this pool owns the reference from `acquire` on and releases it. */
  staged: { dir: string; hash: string; release(): Promise<void> };
  header: { version: number; signatureTimeMs: number };
}

export interface ScannerPoolDeps {
  openSession(spec: ScannerSessionSpec): Promise<SandboxSession>;
  /** Make a signature set's snapshot ready without opening a session (background build). Optional. */
  prepare?(spec: ScannerSessionSpec): Promise<void>;
  /** Whether signatures with this header may still be served (within the configured maximum age). */
  fresh(header: ScannerCandidate["header"]): boolean;
  maxAgeMs: number;
  now?: () => number;
  log?: (line: string) => void;
  /** First retry delay after a failed background build (doubles per failure, at most 30 minutes). Default 60 s. */
  backoffMs?: number;
}

/** Consecutive background build failures after which every further one is logged as an error (alertable). */
export const BACKGROUND_FAILURE_ALERT = 3;

function quietly(promise: Promise<unknown>, log: (line: string) => void, what: string): void {
  promise.catch((error: unknown) => log(`[quarantine] status=scanner-pool-${what}-failed: ${error instanceof Error ? error.message : String(error)}`));
}

export class PooledScanner {
  refs = 0;
  leases = 0;
  retired = false;
  private closing: Promise<void> | undefined;
  readonly scope: SandboxSessionScope;

  constructor(
    readonly key: string,
    readonly header: ScannerCandidate["header"],
    readonly spec: ScannerSessionSpec,
    private readonly staged: ScannerCandidate["staged"],
    open: (spec: ScannerSessionSpec) => Promise<SandboxSession>,
    readonly openedAt: number,
    onOpenFailed: (entry: PooledScanner, error: unknown) => void,
    private readonly log: (line: string) => void,
  ) {
    // A failed open retires the session at the source (council #602 M1): the next document opens a new one.
    this.scope = new SandboxSessionScope(() => open(spec).catch((error: unknown) => { onOpenFailed(this, error); throw error; }));
  }

  /** Close once retired and no document uses it (idempotent; never rejects). */
  closeIfIdle(): Promise<void> | undefined {
    if (!this.retired || this.refs > 0) return undefined;
    this.closing ??= (async () => {
      await closeSandboxQuietly(() => this.scope.close(), `scanner-pool signature_set=${this.spec.signatureSetHash.slice(0, 16)}`);
      try { await this.staged.release(); } catch (error) { this.log(`[quarantine] status=scanner-pool-release-failed: ${error instanceof Error ? error.message : String(error)}`); }
      this.log(`[quarantine] status=scanner-session-closed documents=${this.leases} age_s=${Math.round((Date.now() - this.openedAt) / 1000)} signature_set=${this.spec.signatureSetHash.slice(0, 16)}`);
    })();
    return this.closing;
  }
}

/** One document's hold on a pooled session; `release` is idempotent (council #602 L8). */
export interface ScannerLease {
  entry: PooledScanner;
  release(failed?: boolean): Promise<void>;
}

/**
 * One document's use of the pooled session: commands go to the shared session, but the stage's settle never reaps the
 * shared VMs and its close never closes them; a teardown failure is latched here, for this document's activity only.
 */
export class LeasedScannerScope extends SandboxSessionScope {
  constructor(entry: PooledScanner) {
    super(() => entry.scope.get());
  }
  override async settle(): Promise<void> {}
  override async close(): Promise<void> {}
}

export function scannerPoolKey(spec: Pick<ScannerSessionSpec, "signatureSetHash" | "expectedVersion">): string {
  return `${spec.signatureSetHash}|${spec.expectedVersion}`;
}

export class ScannerSessionPool {
  private current: PooledScanner | undefined;
  private drained = false;
  /** Retired sessions some document may still hold (gauge, drain). */
  private readonly draining = new Set<PooledScanner>();
  private preparing: string | undefined;
  /** Signature sets whose snapshot was prepared in the background, newest last (bounded). */
  private readonly ready: string[] = [];
  /** Background build backoff: the failing key, how many times in a row, and when it may be tried again. */
  private failure: { key: string; count: number; until: number } | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: ScannerPoolDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((line) => console.log(line));
  }

  /** The session currently taking new documents (tests and logs). */
  get active(): PooledScanner | undefined {
    return this.current;
  }

  get backgroundBuild(): string | undefined {
    return this.preparing;
  }

  /** Retired sessions still held by documents. */
  get retiredInUse(): number {
    return this.draining.size;
  }

  /**
   * The pooled session for one document's scan, given the signature set staged on this host now. Synchronous, so two
   * documents arriving together never open two sessions.
   */
  acquire(candidate: ScannerCandidate): ScannerLease {
    // After drain (worker shutdown) no session opens again: the scan fails retryably (council #602 r2 M-A).
    if (this.drained) {
      this.releaseStaged(candidate);
      throw new SandboxInfrastructureError("scanner sessions are draining (worker shutdown); retry on another worker");
    }
    const spec: ScannerSessionSpec = { definitionsDir: candidate.staged.dir, signatureSetHash: candidate.staged.hash, expectedVersion: candidate.header.version };
    const key = scannerPoolKey(spec);
    let entry = this.current;
    if (entry && entry.retired) entry = undefined;
    if (entry && this.now() - entry.openedAt >= this.deps.maxAgeMs) {
      this.retire(entry, "max-age");
      entry = undefined;
    }
    // Signatures that aged out while the session served are never served again (council #602 L4).
    if (entry && !this.deps.fresh(entry.header)) {
      this.retire(entry, "signatures-stale");
      entry = undefined;
    }
    // A document that staged an older set than the one serving uses the newer one (council #602 L3).
    // Equal version with another hash (a partly written update): keep the serving set rather than flip between them (L-5).
    if (entry && entry.key !== key && candidate.header.version <= entry.header.version) {
      this.releaseStaged(candidate);
      return this.lease(entry);
    }
    if (entry && entry.key !== key) {
      // A new signature set. The current one keeps serving while fresh and the new snapshot builds in the background; a
      // ready new set takes over at once.
      if (this.deps.prepare && !this.ready.includes(key)) {
        this.startBackground(key, candidate, spec);
        return this.lease(entry);
      }
      this.retire(entry, "signatures-updated");
      entry = undefined;
    }
    if (entry) {
      this.releaseStaged(candidate);
      return this.lease(entry);
    }
    entry = new PooledScanner(key, candidate.header, spec, candidate.staged, this.deps.openSession, this.now(), (failed, error) => {
      this.log(`[quarantine] status=scanner-session-open-failed metric=scanner_session_open_failed signature_set=${spec.signatureSetHash.slice(0, 16)}: ${error instanceof Error ? error.message : String(error)}`);
      this.retire(failed, "open-failed");
    }, this.log);
    this.current = entry;
    this.log(`[quarantine] status=scanner-session-opened metric=scanner_session_opened signature_version=${spec.expectedVersion} signature_set=${spec.signatureSetHash.slice(0, 16)}`);
    return this.lease(entry);
  }

  /** Stop taking documents (worker shutdown); every session closes when its last document is done. */
  async drain(): Promise<void> {
    this.drained = true;
    if (this.current) this.retire(this.current, "drain");
    await Promise.all([...this.draining].map((entry) => this.closeIfIdle(entry)));
  }

  private lease(entry: PooledScanner): ScannerLease {
    entry.refs += 1;
    entry.leases += 1;
    let released = false;
    return {
      entry,
      release: async (failed = false) => {
        if (released) return;
        released = true;
        entry.refs = Math.max(0, entry.refs - 1);
        if (failed) this.retire(entry, "session-failure");
        // The last document of a retired session never waits for its VMs to stop (L-9).
        quietly(this.closeIfIdle(entry), this.log, "close");
      },
    };
  }

  private async closeIfIdle(entry: PooledScanner): Promise<void> {
    const closing = entry.closeIfIdle();
    if (!closing) return;
    await closing;
    this.draining.delete(entry);
  }

  private retire(entry: PooledScanner, reason: string): void {
    if (!entry.retired) {
      entry.retired = true;
      this.draining.add(entry);
      this.log(`[quarantine] status=scanner-session-retired metric=scanner_session_retired reason=${reason} documents=${entry.leases} in_use=${entry.refs} signature_set=${entry.spec.signatureSetHash.slice(0, 16)}`);
    }
    if (this.current === entry) this.current = undefined;
    quietly(this.closeIfIdle(entry), this.log, "close");
  }

  private releaseStaged(candidate: ScannerCandidate): void {
    quietly(candidate.staged.release(), this.log, "release");
  }

  private startBackground(key: string, candidate: ScannerCandidate, spec: ScannerSessionSpec): void {
    // One background build at a time, and none for a key still in its failure backoff (council #602 L2).
    if (this.preparing !== undefined || (this.failure?.key === key && this.now() < this.failure.until)) {
      this.releaseStaged(candidate);
      return;
    }
    this.preparing = key;
    const started = this.now();
    this.log(`[quarantine] status=scanner-snapshot-background-build signature_version=${spec.expectedVersion} signature_set=${spec.signatureSetHash.slice(0, 16)}`);
    void (async () => {
      try {
        await this.deps.prepare!(spec);
        this.ready.push(key);
        while (this.ready.length > 2) this.ready.shift();
        if (this.failure?.key === key) this.failure = undefined;
        this.log(`[quarantine] status=scanner-snapshot-background-ready build_ms=${this.now() - started} signature_set=${spec.signatureSetHash.slice(0, 16)}`);
      } catch (error) {
        const count = this.failure?.key === key ? this.failure.count + 1 : 1;
        const delay = Math.min(30 * 60_000, (this.deps.backoffMs ?? 60_000) * 2 ** (count - 1));
        this.failure = { key, count, until: this.now() + delay };
        const line = `status=scanner-snapshot-background-failed metric=scanner_snapshot_background_failed failures=${count} retry_in_ms=${delay} signature_set=${spec.signatureSetHash.slice(0, 16)}: ${error instanceof Error ? error.message : String(error)}`;
        // The current set keeps serving while fresh; repeated failures are an alert (council #602 adversarial L1).
        if (count >= BACKGROUND_FAILURE_ALERT) console.error(`[quarantine] ${line} (new signatures are not being served)`);
        else this.log(`[quarantine] ${line}`);
      } finally {
        this.preparing = undefined;
        try { await candidate.staged.release(); } catch { /* removal of a retired copy is best effort */ }
      }
    })();
  }
}
