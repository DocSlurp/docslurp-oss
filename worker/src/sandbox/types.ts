import type { ChildProcess } from "node:child_process";

import type { UsageEvent } from "../models.js";

export type SandboxNetworkIsolation = "none" | "tcp-only" | "full";

export interface SandboxIsolation {
  filesystem: boolean;
  network: SandboxNetworkIsolation;
  /**
   * No process a command starts outlives it on the worker host, so teardown can be verified.
   * Local providers get it from a PID namespace; it covers what the command forks, not processes a
   * host service (a systemd user manager over the session bus) starts on its behalf outside the
   * namespace. Teardown fails closed on those: stdio still held past the bound poisons the slot.
   * Remote providers (modal) qualify because nothing runs on the host; a remote descendant can
   * outlive its command inside that activity's remote sandbox until the session ends.
   * Untrusted parser work refuses to run without it (see policy.ts and sandbox/teardown.ts).
   */
  processes: boolean;
  location: "local" | "remote";
}

export interface SandboxProbeResult {
  ok: boolean;
  isolation: SandboxIsolation;
  detail: string;
  /** A remote provider's tools, as the VM image reports them: command availability is decided from these, not the host PATH. */
  tools?: readonly string[];
  /**
   * Guest capabilities the VM image reports (parser-vm-contract.mjs `capabilities`), for features whose guest code ships in
   * the image rather than the worker host. Absent: an image that reports none.
   */
  capabilities?: readonly string[];
}

export interface SandboxLimits {
  timeoutMs: number;
  rssBudgetMb?: number;
  cpu?: number;
  /**
   * The most output bytes this command may hand back, per file and in total (a command-wide transfer budget). A remote
   * provider checks every changed file's declared size before reading any of it and stops each transfer at what is
   * left of the budget, so an oversized result is never buffered on the host (SandboxOutputLimitError). Unset: the
   * provider's general limits.
   */
  maxOutputBytes?: number;
  /**
   * An absolute wall-clock deadline (epoch ms) for the whole command: admission, staging, execution and output transfer. A
   * provider refuses to start or download past it and clamps the command's own timeout to what is left; the runner rejects
   * a result that arrives after it. Teardown gets a short grace on top. Unset: only `timeoutMs`.
   */
  deadlineAt?: number;
}

export interface SandboxCommand {
  binary: string;
  args: string[];
  /** Already allowlisted by the runner. */
  env: NodeJS.ProcessEnv;
  /**
   * Host paths a local provider exposes read-only: the parser runtime (scripts, node_modules,
   * venv, interpreter) plus the command's inputs. Remote providers ignore it; their image
   * supplies the runtime.
   */
  readablePaths: string[];
  /** The command's file inputs inside DocSlurp temp projects. Remote providers upload exactly these. */
  inputPaths: string[];
  /** Directories the command may write. Remote providers create them and copy them back. */
  writablePaths: string[];
  limits: SandboxLimits;
  /**
   * Make creating a UNIX socket fail inside the sandbox (seccomp, sandbox/seccomp.ts). Only a session
   * with `filtersUnixSockets` may run such a command; the runner refuses it on any other.
   */
  denyUnixSockets?: boolean;
  /**
   * Which unit of work the command belongs to (the document): a provider that pools VMs prefers the one that already
   * holds this key's inputs. Never a security boundary; any idle VM of the activity may run it.
   */
  affinityKey?: string;
  /**
   * A host directory of read-only reference files named by its content hash (CommandPlan.readOnlyAssetDir). A remote
   * provider stages it once per VM, readable but not writable by the command, and maps paths under it.
   */
  readOnlyAssetDir?: string;
  /** The organization the command's document belongs to: accounting and fairness only, never a placement restriction. */
  tenantKey?: string;
  /** The command needs the scanner VM's malware daemon: only a scanner session may run it; any other refuses. */
  requiresScanner?: boolean;
}

export interface SandboxResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  peakRssKb?: number;
  cpuSeconds?: number;
  cpuSecondsMeasurement?: "provider-estimate";
  /** Provider cost of a remote run; the runner records it in the caller's usage scope. */
  usage?: UsageEvent;
}

/** A remote run that failed or was aborted, with the provider cost it incurred. */
export class SandboxRunError extends Error {
  constructor(
    message: string,
    readonly usage?: UsageEvent,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SandboxRunError";
  }
}

/**
 * The document's own files broke a staging rule (recheck Q #1): an input or output over its size limit, too many output
 * entries or too deep a tree, an output that escapes its roots (a symlink), or output the job made unreadable. A verdict
 * on the document, never retried: a zip bomb or a PDF with tens of thousands of images fails that document once, and
 * the run's other documents go on (partial ingest).
 */
export class SandboxOutputError extends SandboxRunError {
  constructor(message: string, usage?: UsageEvent, options?: { cause?: unknown }) {
    super(message, usage, options);
    this.name = "SandboxOutputError";
  }
}

/** Output refused for its size (a per-file, command-wide or transfer limit): the job produced more than it may. */
export class SandboxOutputLimitError extends SandboxOutputError {
  constructor(message: string, usage?: UsageEvent, options?: { cause?: unknown }) {
    super(message, usage, options);
    this.name = "SandboxOutputLimitError";
  }
}

/**
 * The sandbox, not the document, failed: a VM that could not be created or hardened, a leftover kill that did not
 * verify, a control deadline, a transport error. Infrastructure (lib/document-failure.ts): retried, never a verdict on
 * the document (real-Modal check F1). The runner notes it per document (session-context.ts), so a stage that catches it
 * and falls back still fails the activity instead of failing or degrading the document.
 */
export class SandboxInfrastructureError extends SandboxRunError {
  /**
   * The running document caused the failure (council U #4, W #2): its own command ran on its VM, or the VM refused the
   * staging of its own inputs (no space, its staging timing out). Only then does it count toward the document's strike
   * limit. Session-open, VM creation and hardening, a closed session and Modal API or transport failures before the
   * command ran are plain retries, so a provider outage never fails documents.
   */
  readonly afterCommand: boolean;
  /**
   * Another document of the same run that caused this failure (council W #2): the previous command's document on a VM
   * whose job tree was found unusable. It takes the strike; the running document does not.
   */
  readonly blameDocumentId: string | undefined;

  /** The whole session is unusable (closed), not one VM: a shared session that reports it is retired. */
  readonly sessionLevel: boolean;

  constructor(message: string, usage?: UsageEvent, options?: { cause?: unknown; afterCommand?: boolean; blameDocumentId?: string; sessionLevel?: boolean }) {
    super(message, usage, options);
    this.name = "SandboxInfrastructureError";
    this.afterCommand = options?.afterCommand === true;
    this.blameDocumentId = options?.blameDocumentId;
    this.sessionLevel = options?.sessionLevel === true;
  }

  /** Whether this failure strikes some document (the running one, or the one it blames). */
  get strikes(): boolean {
    return this.afterCommand || this.blameDocumentId !== undefined;
  }
}

/** Parser-sandbox infrastructure failures a document's stage is retried for on fresh VMs before the document fails. */
export const SANDBOX_INFRASTRUCTURE_RETRIES = 2;

/**
 * The parser sandbox failed under one document on more fresh VMs than SANDBOX_INFRASTRUCTURE_RETRIES allows (recheck S #2):
 * whatever the cause, that document fails, once, and the run's other documents go on. A document-level failure: it
 * deliberately carries no SandboxInfrastructureError cause.
 */
export class SandboxRepeatedFailureError extends Error {
  constructor(readonly strikes: number, lastFailure: string) {
    super(`the parser sandbox failed under this document on ${strikes} fresh VMs (last: ${lastFailure}); failing the document`);
    this.name = "SandboxRepeatedFailureError";
  }
}

export function findSandboxInfrastructureError(error: unknown): SandboxInfrastructureError | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth++) {
    if (current instanceof Error && current.name === "SandboxInfrastructureError") return current as SandboxInfrastructureError;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export interface SandboxSession {
  readonly providerId: string;
  readonly isolation: SandboxIsolation;
  /**
   * The session keeps a command from meeting another (or a host service) on a UNIX socket:
   * bubblewrap with its seccomp filter (`SandboxCommand.denyUnixSockets`), landlock with landrun's
   * scoping (abstract and pathname connects outside the command's domain are refused). Without it
   * the runner refuses those commands unless DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS opts in
   * (development only).
   */
  readonly filtersUnixSockets?: boolean;
  /**
   * Local providers return a child started by `spawnContained` (sandbox/teardown.ts); the runner
   * refuses any other. The caller owns abort, limits and teardown through `superviseChild`.
   */
  spawn?(command: SandboxCommand): ChildProcess;
  /**
   * Remote providers run to completion and enforce limits provider-side. A provider that may queue the command calls
   * `hooks.onStart` when it is admitted (the runner's stall window starts there, recheck Q #4).
   */
  run?(command: SandboxCommand, signal?: AbortSignal, hooks?: SandboxRunHooks): Promise<SandboxResult>;
  /** `run` calls `hooks.onStart` on admission (it may queue commands); without it the window starts at launch. */
  readonly reportsStart?: boolean;
  /**
   * The stage is done with the session for now: a pooling provider terminates idle VMs and records their remaining time
   * (through `SandboxRunHooks.recordUsage`) before the stage's final checkpoint. The session stays usable.
   */
  settle?(): Promise<void>;
  close(): Promise<void>;
}

export interface SandboxRunHooks {
  /** Called when a provider that may queue the command admits it (`reportsStart`). */
  onStart?(): void;
  /**
   * Records provider cost that belongs to this command's stage but is known only later: a pooled VM's time after its
   * last command, metered when the VM is reaped or settled. Bound to the command's stage context by the runner.
   */
  recordUsage?(event: UsageEvent): void;
}

export interface SandboxConfigProperty {
  type: "string" | "number" | "boolean";
  description: string;
  default?: string | number | boolean;
  secret?: boolean;
  /** Environment variable this property is read from. */
  env: string;
}

export interface SandboxConfigSchema {
  type: "object";
  properties: Record<string, SandboxConfigProperty>;
  required?: string[];
}

export interface ParserSandboxProvider<C = Record<string, unknown>> {
  id: string;
  name: string;
  description: string;
  configSchema: SandboxConfigSchema;
  readConfig(env: NodeJS.ProcessEnv): C;
  probe(config: C): Promise<SandboxProbeResult>;
  /**
   * `unmetered`: the session's VM time is never recorded (the startup probe), so it is not priced; pricing may not be
   * loaded yet, and under the service profile pricing() refuses until it is.
   */
  openSession(config: C, context: SandboxSessionContext): Promise<SandboxSession>;
  /** Stop warm compute the provider keeps between sessions (worker shutdown, after activities drained). Optional. */
  drain?(): Promise<void>;
  /**
   * Make the scanner snapshot for `scanner` ready (built, or found where workers share them) without opening a session:
   * the background build when the signature set changes, while the previous snapshot keeps serving. Optional.
   */
  prepareScanner?(config: C, scanner: ScannerSessionSpec): Promise<void>;
}

/**
 * A malware scanner session (quarantine fast path): its VMs are restored from a clean memory snapshot in which the malware
 * daemon has already loaded the named signature set. The snapshot is taken before any job input exists; a session may
 * scan documents of any run or organization (AGENTS.md: no per-organization or per-job compute isolation).
 */
export interface ScannerSessionSpec {
  /** Host directory holding exactly the signature files to load (stageClamDefinitions), read by the snapshot build only. */
  definitionsDir: string;
  /** sha256 over the signature files' names and contents: the snapshot's cache key. */
  signatureSetHash: string;
  /** The daily signature version read on the host from the staged header; the daemon must report the same. */
  expectedVersion: number;
  /**
   * Whether a detection name is in the loaded signature set (or a known heuristic), checked on the host. A scan reporting
   * any other name is an error verdict and its VM is recycled. Absent: only the strict name charset applies.
   */
  knownName?: (name: string) => Promise<boolean>;
}

export interface SandboxSessionContext {
  activityId: string;
  unmetered?: boolean;
  /** Open a scanner session instead of a plain parser session. Providers that cannot must refuse (fail closed). */
  scanner?: ScannerSessionSpec;
}

export class SandboxConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxConfigError";
  }
}

export class SandboxPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxPolicyError";
  }
}
