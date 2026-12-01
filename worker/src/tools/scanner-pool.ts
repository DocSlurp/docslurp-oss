import { closeSandboxQuietly, SandboxSessionScope } from "../sandbox/session-context.js";
import type { SandboxSession, ScannerSessionSpec } from "../sandbox/types.js";

/**
 * Warm reuse of malware scanner sessions (quarantine, DOCSLURP_QUARANTINE_SCANNER_REUSE, default on).
 *
 * One worker-wide scanner session per signature set serves the quarantine of every document of any run or organization
 * (AGENTS.md, owner 2026-11-17: compute that touches customer bytes is shared and reused). Its restored VMs scan many
 * documents; the provider replaces a VM on any scan error and after a bounded number of scans, and wipes the previous
 * document's job tree before the next document's command stages anything. What is not shared: every command still
 * carries its organization and document (the provider refuses one without), and each result returns only over the
 * command's own exec to the caller that asked.
 *
 * A signature update builds the new snapshot in the background (`prepare`) while the current session keeps serving, as
 * long as the current signatures are within the age limit (`fresh`); stale ones are never served: the new set is then
 * opened in the foreground. A session takes no new document after `maxAgeMs` or once retired (a document's sandbox
 * failure or latched teardown), and closes when its last document is done.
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
  ) {
    this.scope = new SandboxSessionScope(() => open(spec));
  }

  /** Close once no document uses it (idempotent). */
  closeIfIdle(): Promise<void> | undefined {
    if (!this.retired || this.refs > 0) return undefined;
    this.closing ??= (async () => {
      await closeSandboxQuietly(() => this.scope.close(), `scanner-pool signature_set=${this.spec.signatureSetHash.slice(0, 16)}`);
      await this.staged.release();
    })();
    return this.closing;
  }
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
  private preparing: string | undefined;
  /** Signature sets whose snapshot was prepared in the background, newest last (bounded). */
  private readonly ready: string[] = [];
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

  /**
   * The pooled session for one document's quarantine, given the signature set staged on this host now. Synchronous, so
   * two documents arriving together never open two sessions. The caller must `release` the entry when done.
   */
  acquire(candidate: ScannerCandidate): PooledScanner {
    const spec: ScannerSessionSpec = { definitionsDir: candidate.staged.dir, signatureSetHash: candidate.staged.hash, expectedVersion: candidate.header.version };
    const key = scannerPoolKey(spec);
    let entry = this.current;
    if (entry && (entry.retired || this.now() - entry.openedAt >= this.deps.maxAgeMs)) {
      this.retire(entry, "max-age");
      entry = undefined;
    }
    if (entry && entry.key !== key) {
      // A new signature set. The current one keeps serving while its signatures are within the age limit and the new
      // snapshot is built in the background; stale signatures are never served, and a ready new set takes over at once.
      if (this.deps.prepare && this.deps.fresh(entry.header) && !this.ready.includes(key)) {
        this.startBackground(key, candidate, spec);
        return this.lease(entry);
      }
      this.retire(entry, this.deps.fresh(entry.header) ? "signatures-updated" : "signatures-stale");
      entry = undefined;
    }
    if (entry) {
      void candidate.staged.release();
      return this.lease(entry);
    }
    entry = new PooledScanner(key, candidate.header, spec, candidate.staged, this.deps.openSession, this.now());
    this.current = entry;
    this.log(`[quarantine] status=scanner-session-opened signature_version=${spec.expectedVersion} signature_set=${spec.signatureSetHash.slice(0, 16)}`);
    return this.lease(entry);
  }

  /** Done with one document. `failed`: its sandbox failed (or a teardown latched), so the session takes no new document. */
  async release(entry: PooledScanner, failed = false): Promise<void> {
    entry.refs = Math.max(0, entry.refs - 1);
    if (failed) this.retire(entry, "document-failure");
    await entry.closeIfIdle();
  }

  /** Stop taking documents on every session (worker shutdown); each closes when its last document is done. */
  async drain(): Promise<void> {
    const entry = this.current;
    if (entry) {
      this.retire(entry, "drain");
      await entry.closeIfIdle();
    }
  }

  private lease(entry: PooledScanner): PooledScanner {
    entry.refs += 1;
    entry.leases += 1;
    return entry;
  }

  private retire(entry: PooledScanner, reason: string): void {
    if (!entry.retired) {
      entry.retired = true;
      this.log(`[quarantine] status=scanner-session-retired reason=${reason} documents=${entry.leases} signature_set=${entry.spec.signatureSetHash.slice(0, 16)}`);
    }
    if (this.current === entry) this.current = undefined;
    void entry.closeIfIdle();
  }

  private startBackground(key: string, candidate: ScannerCandidate, spec: ScannerSessionSpec): void {
    if (this.preparing !== undefined) {
      // One background build at a time; a later document retries once it is done.
      void candidate.staged.release();
      return;
    }
    this.preparing = key;
    this.log(`[quarantine] status=scanner-snapshot-background-build signature_version=${spec.expectedVersion} signature_set=${spec.signatureSetHash.slice(0, 16)}`);
    void (async () => {
      try {
        await this.deps.prepare!(spec);
        this.ready.push(key);
        while (this.ready.length > 4) this.ready.shift();
        this.log(`[quarantine] status=scanner-snapshot-background-ready signature_set=${spec.signatureSetHash.slice(0, 16)}`);
      } catch (error) {
        // The current set keeps serving while fresh; the next document retries (the provider backs off failed builds).
        this.log(`[quarantine] status=scanner-snapshot-background-failed signature_set=${spec.signatureSetHash.slice(0, 16)}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.preparing = undefined;
        await candidate.staged.release();
      }
    })();
  }
}
