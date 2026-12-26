import { dopplerFurnitureRequested } from "../lib/doppler-furniture.js";
import { authorizeComputeCohort, runBacklogHint } from "../extractors/plugins.js";
import { firstPassResultGlyphs, serveFirstPassResult } from "../pipeline/first-pass.js";
import { dopplerBinDir } from "./doppler.js";
import {
  acceptSandboxedPdfResult, noteSalvagedFigures, noteSandboxedPdfPoolMember, requireSandboxedOcrProvider, requireSandboxedPdfProvider, type SandboxedOcrJob, type SandboxedPdfJob,
  type SandboxedPdfRunContext,
} from "../extractors/plugins.js";
import { dopplerConverterPath } from "./doppler.js";
import { dopplerPageFactsRequest } from "../lib/doppler-page-facts.js";
import { localOcrCommandArgs, localOcrPaths } from "../ocr/local.js";
import { localOcrRefusal, resolveOcrMode, OcrRefusedError } from "../ocr/mode.js";
import { recordShardTimingInContext, type ShardCalibration } from "../pipeline/shard-calibration.js";
import { ensurePythonDistributions, parseMissingPythonDependency, parseMissingPythonModule } from "./python-deps.js";
import {
  ensureVendorBundle,
  findBundleForBinary,
  findBundleForPythonModule,
  vendorBundlesEnabled,
  type InstalledVendorBundle,
} from "./vendor-bundles.js";
import { recordUnrecordedUsageTelemetry, withObservation } from "@docslurp/shared/observability";
import { recordPoolServed } from "../lib/capability-pools.js";
import { isDevelopmentEnvironment, poolMemberForBackend, DEFAULT_LOCAL_OCR_MODEL, DEFAULT_IMAGE_CLASSIFICATION_MODEL } from "@docslurp/shared";
import { existsSync, readFileSync, readdirSync, readlinkSync, lstatSync, realpathSync, statSync } from "node:fs";
import { access, chmod, copyFile, lstat, mkdtemp, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import { platform, tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { finished } from "node:stream";
import type { Writable } from "node:stream";

import { interpreterRoots, resolveCommandPaths } from "../sandbox/paths.js";
import { closeSandboxQuietly, latchedTeardownError, noteSandboxInfrastructureError, runWithSandboxScope, SandboxSessionScope, sandboxScopeStorage } from "../sandbox/session-context.js";
import { addScannerVmTimings, CLAM_MAX_RECORDS, clamOutputNames, clamOutputNamesValid, knownDetectionName, signatureNameHashes, quarantineScanSnapshotEnabled, quarantineScannerReuseEnabled, registerScannerDrain, quarantineScannerSessionMaxAgeMs, quarantineScannerVms, SCANNER_CONFIG_FILE } from "../sandbox/providers/modal/scanner.js";
import { LeasedScannerScope, ScannerSessionPool, type ScannerLease } from "./scanner-pool.js";
import { admitCommandSource } from "../sandbox/source-quarantine.js";
import { assertTeardownBreakerClosed } from "../sandbox/teardown-breaker.js";
import { assertSandboxPolicy } from "../sandbox/policy.js";
import { defaultParserSandbox, registeredParserSandbox } from "../sandbox/startup.js";
import { findSandboxInfrastructureError, SandboxInfrastructureError, SandboxPolicyError, SandboxRunError, type SandboxCommand, type SandboxResult, type SandboxSession, type ScannerVmTimings } from "../sandbox/types.js";
import {
  CommandTeardownError,
  containmentOf,
  isCommandTeardownError,
  recordUnverifiedTeardown,
  spawnContained,
  superviseChild,
  teardownTimings,
  type SupervisedChild,
} from "../sandbox/teardown.js";
import { resolveScriptsDir } from "./scripts-dir.js";
import { createPool, type PythonPool } from "./python-pool.js";
import {
  buildAllowlistedEnv,
  defaultParserEnvAllowlist,
  defaultPythonPoolEnvAllowlist,
  vectorBackendEnvAllowlist,
} from "./process-env.js";
import { attributeToCurrentDocument, currentPerfContext, pushPerfMetric, pushUsageEvent } from "../lib/perf-context.js";
import { HungWorkError } from "../lib/hung-work.js";
import type { UsageEvent } from "../models.js";
import { noteWorkProgress, resolveCommandTimeoutMs } from "../lib/work-progress.js";
import {
  buildLocalComputeUsageEvent,
  resolveWorkerDeploymentProfile,
} from "../pipeline/local-compute-cost.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { requestedUnsafeOverrides, unsafeOverrideEnabled } from "../lib/unsafe-overrides.js";
import { CLAM_DAEMON_COMMAND_TIMEOUT_MS, clamScanCommandTimeoutMs, clamscanLimitArgs, isClamEncryptedAlert, normalizeClamScanBudgetMs } from "./clam-limits.js";
import { clamFoundLines, ClamdPolicyCache, type ClamdPolicyVerdict, type ClamdProbeResult } from "./clamd-policy.js";

export interface CommandPlan {
  /** Isolated-VM PDF extraction through the registered provider plugin; dispatched before any local provider or backend. */
  sandboxedPdf?: SandboxedPdfJob;
  /** Isolated-VM OCR through the registered provider plugin (DOCSLURP_OCR_MODE=vm); never runs on the worker host. */
  sandboxedOcr?: SandboxedOcrJob;
  binary: string;
  args: string[];
  available: boolean;
  /** Auxiliary regular files under a private DocSlurp temp project, staged read-only. */
  stagedInputs?: string[];
  /**
   * A host directory of read-only reference files the command reads (ClamAV definitions), named by its content's hash. A
   * remote provider stages it once per VM where the parser user can read but not change it, and maps paths under it; it
   * is never uploaded into the command's job tree (real-Modal P1).
   */
  readOnlyAssetDir?: string;
  /** Runs only in a malware scanner session (CommandRunner.withMalwareScanner); any other session refuses it. */
  requiresScanner?: boolean;
  /** This command needs the production VM boundary even in development. */
  requiresVm?: boolean;
  /** Page count for the wall-clock budget; defaults to the document in the perf context. */
  pages?: number;
  /** Explicit wall-clock budget, overriding the page-based one. */
  timeoutMs?: number;
  /** Vendor bundle (worker/vendor-bundles.json) that provides `binary`; fetched on first run. */
  vendorBundle?: string;
  /** Unpacked vendor bundles this command reads (bind-mounted read-only into the sandbox). */
  bundleRoots?: string[];
  /** site-packages directories prepended to PYTHONPATH (vendor bundles). */
  pythonPath?: string[];
  /** Extra environment from vendor bundles (worker/vendor-bundles.json `env`). */
  bundleEnv?: Record<string, string>;
  /**
   * Make creating a UNIX socket fail (bubblewrap's seccomp filter), so the command cannot meet a
   * concurrent command on a socket and pass file descriptors. Unset, it defaults to true for every
   * binary except the audited UNIX_SOCKET_CLIENTS. A local provider that cannot enforce it refuses
   * the command (see assertUnixSocketFilter).
   */
  denyUnixSockets?: boolean;
  /**
   * Existing file arguments are inputs only: their directories are not made writable. The command
   * writes only to the directories of its output arguments.
   */
  readOnlyInputs?: boolean;
  /** The most output bytes the command may hand back, per file and in total (SandboxLimits.maxOutputBytes). */
  maxOutputBytes?: number;
}

/**
 * Bounds of the in-VM qpdf encryption check and decryption (CommandRunner.decryptPdfForScan): address space, CPU time and
 * wall clock per qpdf run, and the largest decrypted copy (RLIMIT_FSIZE, then checked again). A copy at the limit is a
 * refusal, never a partial scan. The copy is scanned under the same ClamAV limits, whose MaxFileSize (1024 MiB) is above it.
 */
export const PDF_DECRYPT_LIMITS = {
  addressSpaceMiB: 3072,
  cpuSeconds: 120,
  wallMs: 180_000,
  maxOutputBytes: 768 * 1024 * 1024,
} as const;

const pdfQpdfLimitArgs = () => ["prlimit", `--as=${PDF_DECRYPT_LIMITS.addressSpaceMiB * 1024 * 1024}`, `--cpu=${PDF_DECRYPT_LIMITS.cpuSeconds}`];

/** `qpdf --requires-password` under PDF_DECRYPT_LIMITS: exit 0 a user password is needed, 3 none is, 2 not encrypted or an error. */
export function pdfEncryptionCheckArgv(source: string): string[] {
  const planned = planDocumentToolInvocation({ binary: "qpdf", args: ["--requires-password", source], fileArgIndexes: [1], supportsDoubleDash: false });
  return [...pdfQpdfLimitArgs(), "--", planned.binary, ...planned.args];
}

/**
 * `qpdf --show-encryption` under PDF_DECRYPT_LIMITS: whether the effective trailer names an encryption dictionary. Prints
 * `File is not encrypted` (exit 0) for a PDF that is not; asked only after `--requires-password` exited 2, which is both
 * "not encrypted" and "could not read the file".
 */
export function pdfShowEncryptionArgv(source: string): string[] {
  const planned = planDocumentToolInvocation({ binary: "qpdf", args: ["--show-encryption", source], fileArgIndexes: [1], supportsDoubleDash: false });
  return [...pdfQpdfLimitArgs(), "--", planned.binary, ...planned.args];
}

/** Whether a `qpdf --show-encryption` result says the file is not encrypted: exit 0 (or 3 with only benign warnings) and that line. */
export function qpdfReportsNotEncrypted(result: { exitCode: number | null; stdout: string; stderr: string }): boolean {
  const said = /^File is not encrypted$/m.test(result.stdout);
  return said && (result.exitCode === 0 || (result.exitCode === 3 && qpdfWarningsBenign(result.stderr)));
}

/**
 * `qpdf --decrypt` to a plaintext copy for the scanner: QDF, no object streams, every generalized filter decoded, under
 * PDF_DECRYPT_LIMITS (RLIMIT_FSIZE: qpdf is killed, SIGXFSZ, rather than write a copy past `maxOutputBytes`, by default
 * PDF_DECRYPT_LIMITS.maxOutputBytes; pdfRewriteOutputLimit for a PDF qpdf calls unencrypted).
 */
export function pdfDecryptArgv(source: string, output: string, maxOutputBytes: number = PDF_DECRYPT_LIMITS.maxOutputBytes): string[] {
  const planned = planDocumentToolInvocation({ binary: "qpdf", args: ["--decrypt", "--qdf", "--object-streams=disable", "--stream-data=uncompress", source, output], fileArgIndexes: [4, 5], supportsDoubleDash: false });
  return [...pdfQpdfLimitArgs(), `--fsize=${Math.min(maxOutputBytes, PDF_DECRYPT_LIMITS.maxOutputBytes)}`, "--", planned.binary, ...planned.args];
}

/**
 * Council N-L1: the rewrite of a PDF that only names /Encrypt (qpdf calls it unencrypted) is capped at a small multiple of
 * the input, so one literal `/Encrypt` cannot turn a 200 KB Flate bomb into a 200 MB copy and a second full scan. Ordinary
 * PDFs decompress well within it (text about 3-10x); a rewrite that would pass it is refused, never truncated.
 */
export const PDF_REWRITE_EXPANSION = { multiple: 16, floorBytes: 64 * 1024 * 1024 } as const;
export function pdfRewriteOutputLimit(inputBytes: number): number {
  return Math.min(PDF_DECRYPT_LIMITS.maxOutputBytes, Math.max(PDF_REWRITE_EXPANSION.floorBytes, PDF_REWRITE_EXPANSION.multiple * Math.max(0, inputBytes)));
}

/**
 * qpdf warnings (exit 3) that leave the decrypted copy complete: recoveries of a stream length every PDF reader performs
 * the same way, and of a damaged cross-reference table. Any other line, or no warning at all, is not benign.
 *
 * Council N-H1: a cross-reference table qpdf had to reconstruct is benign only for a PDF that is not encrypted. Rebuilding
 * an encrypted file's xref lets readers disagree on which trailer, and so which encryption dictionary and key, applies
 * (qpdf and poppler take the last trailer, pdf.js the first): the copy qpdf decrypts is then not what pdf.js decrypts.
 */
const QPDF_STREAM_RECOVERY_WARNINGS: readonly RegExp[] = [
  /: reported number of objects \(\d+\) is not one plus the highest object number \(\d+\)$/,
  /: expected endstream$/,
  /: attempting to recover stream length$/,
  /: recovered stream length: \d+$/,
];
const QPDF_XREF_RECONSTRUCTION_WARNINGS: readonly RegExp[] = [
  /: file is damaged$/,
  /: Attempting to reconstruct cross-reference table$/,
  /: xref not found$/,
  /: object has offset 0$/,
];
/** qpdf's closing line after warnings: `--decrypt` adds the "resulting file" clause, `--show-encryption` (12.2) does not (council N-L5). */
const QPDF_WARNINGS_TRAILERS = new Set([
  "qpdf: operation succeeded with warnings; resulting file may have some problems",
  "qpdf: operation succeeded with warnings",
]);

export function qpdfWarningsBenign(stderr: string, options: { encrypted?: boolean } = {}): boolean {
  const allowed = options.encrypted ? QPDF_STREAM_RECOVERY_WARNINGS : [...QPDF_STREAM_RECOVERY_WARNINGS, ...QPDF_XREF_RECONSTRUCTION_WARNINGS];
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).filter((line) => !QPDF_WARNINGS_TRAILERS.has(line));
  return lines.length > 0 && lines.length <= 1000 && lines.every((line) => line.startsWith("WARNING: ") && allowed.some((pattern) => pattern.test(line)));
}

/** Whether a `qpdf --decrypt` result is a complete copy: exit 0, or 3 with only benign warnings (strict for an encrypted PDF). */
export function qpdfDecryptComplete(result: { exitCode: number | null; stderr: string }, encrypted: boolean): boolean {
  return result.exitCode === 0 || (result.exitCode === 3 && qpdfWarningsBenign(result.stderr, { encrypted }));
}

/** What the in-VM decryption made of an encrypted PDF (CommandRunner.decryptPdfForScan); `ms` is the wall time it took. */
export type PdfDecryptOutcome =
  | { status: "requires-password"; ms: number }
  /** `encrypted: false`: the bytes name /Encrypt but qpdf found no encryption in the effective trailer; the copy is qpdf's normalised rewrite. */
  | { status: "decrypted"; path: string; bytes: number; ms: number; encrypted: boolean }
  | { status: "failed"; reason: string; ms: number };

/** Budgets for one `pdfpagecount` run (lib/pdf-page-count.ts PDF_PAGE_COUNT_LIMITS). */
export interface PdfPageCountLimits {
  maxPages: number;
  maxDepth: number;
  /** The tool's own address-space limit (`-max-memory`). */
  toolMemoryMiB: number;
  /** The external hard limit (`prlimit --as`), above the tool's own so the tool's clean refusal comes first. */
  addressSpaceMiB: number;
  cpuSeconds: number;
  wallMs: number;
}

/**
 * `-f first -l last` for a Poppler/Doppler utility that takes a page range. Every such call passes an explicit range ending at the
 * billed page count: without `-l` (or with `-l 0`, which the utilities read as "all pages") an inflated `/Count` makes them
 * process, render or list pages up to the number the file claims. Throws on anything but 1 <= first <= last.
 */
/**
 * Doppler converter settings for local mode: the superscript and subscript pass stays off. With it on, Doppler still moves
 * the reading order of some lines on science pages (DocSlurp/doppler#107); turn it back on only when that issue is closed.
 */
export const DOPPLER_MARKDOWN_PARAMS: readonly string[] = ["--params", JSON.stringify({ scripts: false })];

export function pdfPageRangeArgs(first: number, last: number): string[] {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
    throw new Error(`invalid PDF page range ${first}..${last}: a page-range utility needs 1 <= first <= last`);
  }
  return ["-f", String(first), "-l", String(last)];
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface CommandRunnerOptions {
  /**
   * Opens a sandbox session outside an activity scope. Omit to use the process default
   * (registered by the worker with setDefaultParserSandbox, else initialized from the env).
   */
  openSession?: (activityId: string) => Promise<SandboxSession>;
  /** Measured shard profiles (DB-backed); without it a provider's shards plan from its prior. */
  shardCalibration?: Pick<ShardCalibration, "profile">;
}

/** A started command: a local child process to monitor, or a remote run that completes on its own. */
export type LaunchedCommand =
  | { child: ChildProcess; supervised: SupervisedChild; release(): Promise<void> }
  | {
      remote: Promise<SandboxResult>;
      timeoutMs: number;
      release(): Promise<void>;
      /** Resolves when the provider admits the command (it may queue it first); absent means it starts at once. */
      started?: Promise<void>;
    };

const DEFAULT_SCRATCH_ROOT = "/tmp/docslurp-parser-sandbox";

export interface DocumentToolInvocation {
  binary: string;
  args: string[];
  fileArgIndexes?: number[];
  supportsDoubleDash?: boolean;
}
type ProcessSample = {
  cpuPercent: number;
  rssKb: number;
  processCount: number;
};

const DEFAULT_MAX_COMMAND_OUTPUT_BYTES = 10 * 1024 * 1024;
/** How often a pending remote command reports progress to the stage stall watchdog. */
const REMOTE_PROGRESS_INTERVAL_MS = 30_000;
export interface MalwareScanResult {
  engine: "clamscan" | "clamdscan" | null;
  available: boolean;
  /**
   * `unscannable`: the scanner exited with a detection that only says the content could not be scanned (encrypted archive
   * members, a PDF needing a user password; isClamEncryptedAlert). Neither malware nor clean; quarantine refuses it.
   */
  status: "clean" | "infected" | "unscannable" | "skipped-unavailable" | "error";
  signature: string | null;
  databaseStatus: "fresh" | "stale" | "missing" | "unknown";
  databaseUpdatedAt: string | null;
  databaseAgeHours: number | null;
  databaseSource: string | null;
  healthWarnings: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /**
   * Where the scan's wall time went, set only by the scanner-session paths (never serialized into an artifact; the
   * quarantine stage reads it into stats and drops it). Timings only: no file content or name.
   */
  timings?: MalwareScanTimings;
}

/** Sub-timings of one malware scan (all whole milliseconds except the batch size). */
export interface MalwareScanTimings {
  /** Time the scan waited in the batcher for more files before its batch was sent (lib/scan-batcher.ts). */
  batchWaitMs?: number;
  /** Scanner pool lease: waiting for a restored scanner VM. */
  leaseMs?: number;
  /** Staging, the clamdscan command and verdict mapping, inside the lease. */
  execMs?: number;
  /** Measured parts of execMs, available when the scanner VM reports them. */
  vm?: ScannerVmTimings;
  /** Files scanned by the one command this file's verdict came from (1 when scanned alone). */
  batchSize?: number;
}

export interface MalwareScanPolicy {
  requireDaemon: boolean;
  failOpenOnStaleDefinitions: boolean;
  maxSignatureAgeHours: number;
  databaseDirectory: string;
}

export interface ClamDatabaseHealth {
  status: MalwareScanResult["databaseStatus"];
  updatedAt: string | null;
  ageHours: number | null;
  source: string | null;
}

/** A command that ran to completion and exited non-zero (local or remote). The message keeps its historical shape. */
export class CommandExitError extends Error {
  constructor(message: string, readonly exitCode: number | null) {
    super(message);
    this.name = "CommandExitError";
  }
}

/** External limits on the layout walker (pdfLayoutFacts): generous for its own budgets (8-16 MiB windows), fatal for a bomb. */
export const PDF_LAYOUT_FACTS_LIMITS = Object.freeze({ addressSpaceMiB: 1024, cpuSeconds: 60, wallMs: 120_000 });

export class CommandRunner {
  private readonly scriptsDir: string;
  private readonly venvBin: string;
  private readonly pythonBinary: string;
  private readonly commandRssBudgetKb: number | null;
  private readonly containerMemoryLimitMb: number | null;
  private readonly openSession?: (activityId: string) => Promise<SandboxSession>;
  private readonly shardCalibration?: Pick<ShardCalibration, "profile">;
  private readonly warmedCommands = new Set<string>();
  private embedPool?: PythonPool;

  constructor(options: CommandRunnerOptions = {}) {
    this.openSession = options.openSession;
    this.shardCalibration = options.shardCalibration;
    this.scriptsDir = resolveScriptsDir();
    this.venvBin = resolveVenvBin(process.env.PYTHON_VENV);
    const preferred = path.join(this.venvBin, "python3");
    this.pythonBinary = existsSync(preferred) ? preferred : "python3";
    this.containerMemoryLimitMb = detectContainerMemoryLimitMb();
    const commandRssBudgetMb = resolveCommandRssBudgetMb({
      explicitMb: readPositiveNumber(process.env.WORKER_COMMAND_MAX_RSS_MB),
      cgroupLimitMb: this.containerMemoryLimitMb,
    });
    this.commandRssBudgetKb = commandRssBudgetMb
      ? commandRssBudgetMb * 1024
      : null;

    if (this.commandRssBudgetKb) {
      console.log(
        `[worker-memory] container_limit_mb=${this.containerMemoryLimitMb ?? "unknown"} ` +
          `command_rss_budget_mb=${Math.round(this.commandRssBudgetKb / 1024)}`,
      );
    }
  }

  async plan(binary: string, ...args: string[]): Promise<CommandPlan> {
    const available = await this.isAvailable(binary);
    if (!available && !binary.includes(path.sep) && vendorBundlesEnabled()) {
      // A published, enabled vendor bundle can provide the binary; it is fetched when the plan runs.
      const vendorBundle = findBundleForBinary(binary);
      if (vendorBundle && vendorBundlesEnabled(process.env, vendorBundle)) return { binary, args, available: true, vendorBundle };
    }
    return { binary, args, available };
  }

  async summary(plan: CommandPlan): Promise<string> {
    return `${plan.binary} (${plan.available ? "available" : "missing"}) ${plan.args.join(" ")}`.trim();
  }

  async run(plan: CommandPlan, signal?: AbortSignal): Promise<CommandResult> {
    if (plan.vendorBundle) {
      // Throws VendorBundleUnavailableError (a clear, per-candidate failure) when it cannot be fetched.
      const bundle = await ensureVendorBundle(plan.vendorBundle, { signal });
      plan = withVendorBundle({ ...plan, binary: path.join(bundle.binDir, path.basename(plan.binary)), vendorBundle: undefined }, bundle);
    }
    try {
      return await this.runOnce(plan, signal);
    } catch (error) {
      if (!isPythonPlan(plan) || !(error instanceof Error) || signal?.aborted) throw error;
      // A Python extractor missing a module that a vendor bundle provides runs
      // again with that bundle on PYTHONPATH (see tools/vendor-bundles.ts).
      const missingModule = parseMissingPythonModule(error.message);
      const candidate = missingModule && vendorBundlesEnabled() ? findBundleForPythonModule(missingModule) : null;
      const bundleName = candidate && vendorBundlesEnabled(process.env, candidate) ? candidate : null;
      if (bundleName && !plan.bundleRoots?.length) {
        const bundle = await ensureVendorBundle(bundleName, { signal });
        return await this.run(withVendorBundle(plan, bundle), signal);
      }
      // Otherwise a lazy pip install into the venv (off in images; see tools/python-deps.ts).
      const missing = parseMissingPythonDependency(error.message);
      // Outside development the command ran in the VM: its output is the guest's word, and a host venv could not help it.
      if (!missing || vmOnlyParsing()) throw error;
      // The caller's timeout signal bounds the install too: an optional
      // extractor must never hold a stage hostage while pip or a lock waits.
      const installed = await ensurePythonDistributions([missing], { venvBin: this.venvBin, signal });
      if (!installed || signal?.aborted) throw error;
      return await this.runOnce(plan, signal);
    }
  }

  private async runOnce(plan: CommandPlan, signal?: AbortSignal): Promise<CommandResult> {
    return withObservation(
      {
        name: "worker.command",
        metadata: {
          binary: path.basename(plan.binary),
          script: plan.args
            .find((arg) => arg.endsWith(".py"))
            ?.split("/")
            .pop(),
        },
        result: (result) => ({
          metadata: {
            stdoutBytes: Buffer.byteLength(result.stdout),
            stderrBytes: Buffer.byteLength(result.stderr),
          },
        }),
      },
      async () => {
        const launched = await this.launch(plan, signal);
        try {
          if ("remote" in launched) {
            const result = await this.settleRemote(plan, launched);
            if (result.exitCode === 0) return { stdout: result.stdout, stderr: result.stderr };
            throw new CommandExitError(`${plan.binary} (${result.exitCode ?? "unknown"}): ${result.stderr || result.stdout}`.trim(), result.exitCode);
          }
          const { child, supervised } = launched;
          return await new Promise<CommandResult>((resolve, reject) => {
          const monitor = this.startCommandMonitor(plan, child, supervised);

          let stdout = "";
          let stderr = "";
          let stdoutBytes = 0;
          let stderrBytes = 0;
          let outputLimitError: Error | null = null;
          const maxOutputBytes =
            readPositiveNumber(process.env.WORKER_COMMAND_MAX_OUTPUT_BYTES) ??
            DEFAULT_MAX_COMMAND_OUTPUT_BYTES;

          child.stdout!.on("data", (chunk) => {
            stdoutBytes += Buffer.byteLength(chunk);
            if (stdoutBytes > maxOutputBytes) {
              outputLimitError = new Error(
                `${plan.binary} stdout exceeded ${maxOutputBytes} bytes`,
              );
              supervised.terminate(outputLimitError, { immediate: true });
              return;
            }
            stdout += chunk.toString();
          });
          child.stderr!.on("data", (chunk) => {
            stderrBytes += Buffer.byteLength(chunk);
            if (stderrBytes > maxOutputBytes) {
              outputLimitError = new Error(
                `${plan.binary} stderr exceeded ${maxOutputBytes} bytes`,
              );
              supervised.terminate(outputLimitError, { immediate: true });
              return;
            }
            stderr += chunk.toString();
          });
          // Settles only after every process of the command is gone (see sandbox/teardown.ts).
          supervised.done.then(({ code, reason }) => {
            if (reason && reason.name === "AbortError") {
              reject(monitor.finish(code) ?? reason);
              return;
            }
            if (outputLimitError) {
              reject(outputLimitError);
              return;
            }
            const budgetError = monitor.finish(code);
            if (budgetError) {
              reject(budgetError);
              return;
            }
            if (code === 0) {
              resolve({ stdout, stderr });
              return;
            }

            reject(
              new CommandExitError(
                `${plan.binary} (${code ?? "unknown"}): ${stderr || stdout}`.trim(),
                code ?? null,
              ),
            );
          }, (error: Error) => reject(commandFailure(error, monitor.finish())));
          });
        } finally {
          await launched.release();
        }
      },
    );
  }

  async runToWritable(
    plan: CommandPlan,
    destination: Writable,
    signal?: AbortSignal,
  ): Promise<{ stderr: string }> {
    return withObservation(
      {
        name: "worker.command.stream",
        metadata: { binary: path.basename(plan.binary) },
      },
      async () => {
        const launched = await this.launch(plan, signal);
        try {
          if ("remote" in launched) {
            const result = await this.settleRemote(plan, launched);
            if (result.exitCode !== 0) {
              throw new Error(`${plan.binary} (${result.exitCode ?? "unknown"}): ${result.stderr}`.trim());
            }
            await pipeline(Readable.from([result.stdout]), destination);
            return { stderr: result.stderr };
          }
          return await this.streamToWritable(plan, launched.child, launched.supervised, destination, signal);
        } finally {
          await launched.release();
        }
      },
    );
  }

  private async streamToWritable(
    plan: CommandPlan,
    child: ChildProcess,
    supervised: SupervisedChild,
    destination: Writable,
    signal?: AbortSignal,
  ): Promise<{ stderr: string }> {
    const monitor = this.startCommandMonitor(plan, child, supervised);
    // The command's wall-clock deadline also bounds its output: the monitor stops counting when the
    // command exits, but the destination (an upload) must still finish by then, or within
    // WORKER_COMMAND_OUTPUT_FINISH_MS of the exit if that is later.
    const outputDeadlineAt = Date.now() + (plan.timeoutMs ?? resolveCommandTimeoutMs(plan.pages ?? currentPerfContext()?.pageCount));
    let stderr = "";
    let stderrBytes = 0;
    let outputLimitError: Error | null = null;
    const maxOutputBytes =
      readPositiveNumber(process.env.WORKER_COMMAND_MAX_OUTPUT_BYTES) ??
      DEFAULT_MAX_COMMAND_OUTPUT_BYTES;

    const exitPromise = new Promise<void>((resolve, reject) => {
      supervised.done.then(({ code, reason }) => {
        if (reason && reason.name === "AbortError") {
          reject(monitor.finish(code) ?? reason);
          return;
        }
        if (outputLimitError) {
          reject(outputLimitError);
          return;
        }
        const budgetError = monitor.finish(code);
        if (budgetError) {
          reject(budgetError);
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }

        reject(
          new Error(
            `${plan.binary} (${code ?? "unknown"}): ${stderr}`.trim(),
          ),
        );
      }, (error: Error) => reject(commandFailure(error, monitor.finish())));
    });

    child.stderr!.on("data", (chunk) => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > maxOutputBytes) {
        outputLimitError = new Error(
          `${plan.binary} stderr exceeded ${maxOutputBytes} bytes`,
        );
        supervised.terminate(outputLimitError, { immediate: true });
        return;
      }
      stderr += chunk.toString();
    });

    // Never fail fast: a destination failure (a full disk) stops the command, and the call settles
    // only after its teardown is verified. An unverified teardown wins over every other error.
    // The output is cancelled as soon as the command is being stopped (timeout, abort, budget) or
    // its root exits non-zero, and whenever the command's exit fails, so a destination that never
    // calls back (a stalled upload) can keep neither the command's stdio nor this call open. A
    // command that succeeded waits for its destination: a slow final upload part is legitimate.
    // Cancelling destroys only the destination. The command's stdout is unpiped and drained to its
    // real EOF: teardown verification counts only an EOF as closed stdio, never our own destroy.
    const source = child.stdout!;
    let outputSettled = false;
    let outputCancelled = false;
    let cancelReason: unknown = null;
    let onOutputCancelled: (() => void) | null = null;
    // Why we stopped waiting on a destination after a successful exit (deadline, caller abort).
    let outputStopError: Error | null = null;
    const discardRest = () => {
      source.unpipe(destination);
      source.resume();
    };
    const cancelOutput = (why: unknown) => {
      if (outputSettled || outputCancelled) return;
      outputCancelled = true;
      cancelReason = why;
      discardRest();
      const error = new Error("command output cancelled", { cause: why });
      error.name = "AbortError";
      destination.destroy(error);
      onOutputCancelled?.();
    };
    const piped = new Promise<void>((resolve, reject) => {
      finished(destination, (error) => {
        outputSettled = true;
        if (error) reject(error);
        else resolve();
      });
      // pipe() does not forward a source error; without this the destination would wait forever.
      source.once("error", (error) => cancelOutput(error));
      source.pipe(destination);
    }).catch((error: Error) => {
      discardRest();
      const failure = monitor.peekBudgetError() ?? error;
      if (!outputCancelled) supervised.terminate(failure, { immediate: true });
      throw failure;
    });
    // Observed now and awaited after the exit: it can settle first, and must not count as unhandled.
    piped.catch(() => {});
    const onTerminated = () => cancelOutput(supervised.terminated.reason);
    if (supervised.terminated.aborted) onTerminated();
    else supervised.terminated.addEventListener("abort", onTerminated, { once: true });
    void supervised.exited.then(({ code, signal }) => {
      if (code !== 0 || signal) cancelOutput(new Error(`${plan.binary} exited with ${code ?? signal}`));
    });
    const exit = await exitPromise.then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );
    supervised.terminated.removeEventListener("abort", onTerminated);
    if (exit.status === "rejected") cancelOutput(exit.reason);
    type Settled = { status: "fulfilled" } | { status: "rejected"; reason: unknown };
    const outputDone = piped.then(
      (): Settled => ({ status: "fulfilled" }),
      (reason: unknown): Settled => ({ status: "rejected", reason }),
    );
    // Bounded: a successful command's destination gets until the output deadline (and no longer
    // than the caller's signal); a cancelled destination gets OUTPUT_CANCEL_GRACE_MS to finish
    // destroying, so neither a stalled write nor a stalled _final or _destroy holds this call.
    const output = await new Promise<Settled>((resolve) => {
      const timers: NodeJS.Timeout[] = [];
      const onAbort = () => {
        outputStopError ??= abortReasonOf(signal!);
        cancelOutput(outputStopError);
      };
      const done = (value: Settled) => {
        for (const timer of timers) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        onOutputCancelled = null;
        resolve(value);
      };
      const armCancelGrace = () =>
        timers.push(setTimeout(() => done({ status: "rejected", reason: cancelReason }), OUTPUT_CANCEL_GRACE_MS));
      if (outputCancelled) armCancelGrace();
      else onOutputCancelled = armCancelGrace;
      if (exit.status === "fulfilled" && !outputSettled && !outputCancelled) {
        const waitMs = Math.max(outputDeadlineAt - Date.now(), outputFinishFloorMs());
        timers.push(setTimeout(() => {
          outputStopError ??= Object.assign(
            new Error(`${path.basename(plan.binary)} output did not finish within ${waitMs} ms after the command exited`),
            { name: "CommandOutputTimeoutError" },
          );
          cancelOutput(outputStopError);
        }, waitMs));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }
      void outputDone.then(done);
    });
    if (exit.status === "rejected" && isCommandTeardownError(exit.reason)) {
      throw commandFailure(exit.reason, output.status === "rejected" && !outputCancelled ? (output.reason as Error) : null);
    }
    // A successful command whose destination did not finish in time, or whose caller gave up on it.
    if (outputStopError) throw outputStopError;
    // The output failing first (a full disk) is the cause; its cancellation by a stopped or failed command is not.
    if (output.status === "rejected" && !(outputCancelled && exit.status === "rejected")) throw output.reason;
    if (exit.status === "rejected") throw exit.reason;

    return { stderr };
  }

  async pdfInfo(source: string): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfinfo",
      args: [source],
      fileArgIndexes: [0],
      supportsDoubleDash: true,
    });
  }

  /**
   * Whether page `page` exists in the PDF's page tree as Poppler walks it: `pdftotext -f page -l page` exits 0 for an existing
   * page; past the last page it exits 99 with Poppler's own "Wrong page range given" line (pdf-page-count.ts reads only that
   * tool-authored line and the exit code, never the document's text or metadata). The page's text goes to /dev/null.
   */
  /**
   * Doppler's `pdfpagecount` (the page tree walked as Poppler builds its page list; never `/Count`, Info or XMP) under an external
   * hard limit on top of its own: `prlimit` caps its address space and CPU time, the plan its wall clock, and the tool gets explicit
   * page, depth and memory budgets. Stdout is one integer on success; lib/pdf-page-count.ts maps every exit code.
   */
  async pdfPageCount(source: string, limits: PdfPageCountLimits): Promise<CommandPlan> {
    const tool = path.join(dopplerBinDir(), "pdfpagecount");
    const planned = planDocumentToolInvocation({
      binary: tool,
      args: ["-max-pages", String(limits.maxPages), "-max-depth", String(limits.maxDepth), "-max-memory", String(limits.toolMemoryMiB), source],
      fileArgIndexes: [6],
      supportsDoubleDash: true,
    });
    const plan = await this.plan("prlimit", `--as=${limits.addressSpaceMiB * 1024 * 1024}`, `--cpu=${limits.cpuSeconds}`, "--", planned.binary, ...planned.args);
    return { ...plan, available: plan.available && existsSync(tool), timeoutMs: limits.wallMs, readOnlyInputs: true };
  }

  /**
   * Whether Poppler (Doppler's pdftotext, the extractor's own) can open page 1 after pdfpagecount walked the tree: exit 99
   * means it sees no pages (a claimed /Count beyond the file's objects makes it refuse the tree), so extraction would read
   * nothing. Output is discarded; only the exit code is read.
   */
  async pdfPopplerAcceptance(source: string): Promise<CommandPlan> {
    const plan = await this.planDocumentTool({
      binary: path.join(dopplerBinDir(), "pdftotext"),
      args: ["-q", ...pdfPageRangeArgs(1, 1), source, "/dev/null"],
      fileArgIndexes: [5],
      supportsDoubleDash: true,
    });
    return { ...plan, available: plan.available && existsSync(plan.binary), timeoutMs: 60_000, readOnlyInputs: true };
  }

  async splitPages(source: string, pattern: string, pages: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfseparate",
      args: [...pdfPageRangeArgs(1, pages), source, pattern],
      fileArgIndexes: [4, 5],
      supportsDoubleDash: true,
    });
  }

  async splitPdfPageRange(
    source: string,
    pattern: string,
    firstPage: number,
    lastPage: number,
  ): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfseparate",
      args: [...pdfPageRangeArgs(firstPage, lastPage), source, pattern],
      fileArgIndexes: [4, 5],
      supportsDoubleDash: true,
    });
  }

  async extractPdfPageRange(
    source: string,
    output: string,
    range: string,
  ): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "qpdf",
      args: ["--empty", "--pages", source, range, "--", output],
      fileArgIndexes: [2, 5],
      supportsDoubleDash: false,
    });
  }

  async unitePdfs(sources: string[], output: string): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfunite",
      args: [...sources, output],
      fileArgIndexes: sources.map((_, index) => index).concat(sources.length),
      supportsDoubleDash: false,
    });
  }

  async renderPageImages(source: string, prefix: string, pages: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdftoppm",
      args: ["-png", "-r", "150", ...pdfPageRangeArgs(1, pages), source, prefix],
      fileArgIndexes: [7, 8],
      supportsDoubleDash: true,
    });
  }

  async renderPdfPageRange(
    source: string,
    prefix: string,
    firstPage: number,
    lastPage: number,
    dpi = 150,
    maxEdgePx = 4000,
  ): Promise<CommandPlan> {
    // pdfinfo reports CropBox size. Select that same box, and scale before
    // Splash allocates pixels rather than trusting DPI/metadata alone.
    if (!Number.isInteger(maxEdgePx) || maxEdgePx < 1 || maxEdgePx > 4000) {
      throw new Error("Invalid bounded PDF raster edge");
    }
    return await this.planDocumentTool({
      binary: "pdftoppm",
      args: [
        "-png",
        "-cropbox",
        "-scale-to",
        String(maxEdgePx),
        "-r",
        String(dpi),
        ...pdfPageRangeArgs(firstPage, lastPage),
        source,
        prefix,
      ],
      fileArgIndexes: [10, 11],
      supportsDoubleDash: true,
    });
  }

  async renderPdfPageWebp(source: string, output: string, page: number, dpi: number, maxEdgePx: number, effort: 1 | 6): Promise<CommandPlan> {
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(maxEdgePx) || maxEdgePx < 1 || maxEdgePx > 4000 ||
        !Number.isFinite(dpi) || dpi <= 0 || dpi > 300 || (effort !== 1 && effort !== 6)) {
      throw new Error("Invalid WebP page raster options");
    }
    // Poppler writes the same opaque RGB pixels as the PNG render, directly as PPM to the encoder.
    // Only the WebP crosses the VM boundary. Shell operands are positional arguments, never script text.
    const encode = [
      'log=$(mktemp) || exit 1',
      `trap 'rm -f -- "$log"' EXIT`,
      'pdftoppm -cropbox -scale-to "$1" -r "$2" -f "$3" -l "$3" -singlefile -- "$4" | ' +
        'prlimit --as=536870912 --cpu=30 --fsize=67108864 -- cwebp -lossless -exact -z "$5" -o "$6" -- - 2>"$log"',
      'status=("${PIPESTATUS[@]}")',
      // Poppler can receive SIGPIPE when cwebp reaches a resource cap. Only the encoder's capacity failures retry.
      'if [[ ${status[1]} == 137 || ${status[1]} == 152 || ${status[1]} == 153 ]] || ' +
        'grep -Eq "OUT_OF_MEMORY|BITSTREAM_OUT_OF_MEMORY" "$log"; then exit 75; fi',
      'if (( status[0] != 0 || status[1] != 0 )); then cat "$log" >&2; exit 1; fi',
    ].join("\n");
    // Bound the whole encode pipeline: cwebp may be waiting on Poppler, or both can be CPU-throttled.
    // GNU timeout signals their process group. The outer guest shell stays alive to report capacity.
    const pipeline = [
      'timeout --kill-after=2s 25s bash -o pipefail -c "$6" encode-pdf-webp "${@:1:5}" "$7"',
      'status=$?',
      'if (( status == 75 || status == 124 || status == 137 )); then rm -f -- "$7" || exit 1; exit 75; fi',
      'exit "$status"',
    ].join("\n");
    return {
      binary: "bash",
      args: ["-o", "pipefail", "-c", pipeline, "render-pdf-webp", String(maxEdgePx), String(dpi), String(page), source, String(effort), encode, output],
      available: await this.isAvailable("pdftoppm"),
      readOnlyInputs: true,
      requiresVm: true,
      pages: 1,
      timeoutMs: 60_000,
      maxOutputBytes: 64 * 1024 * 1024,
    };
  }

  /**
   * Pandoc to GFM. `reader` names the input format (PANDOC_READERS) so the bytes are never read by a reader the file
   * name picked; `--sandbox` keeps every reader from reading any other file or the network (LaTeX `\input`, EPUB and
   * HTML resources). A format Pandoc has no reader for (legacy .doc) plans as unavailable.
   */
  async extractMarkdown(source: string, reader?: string | null): Promise<CommandPlan> {
    if (reader === null) return { binary: "pandoc", args: [], available: false };
    if (reader !== undefined && !PANDOC_READERS.has(reader)) throw new Error(`unsupported pandoc reader ${reader}`);
    const args = ["--sandbox", ...(reader ? ["-f", reader] : []), "-t", "gfm", "--wrap=none", source];
    return await this.planDocumentTool({
      binary: "pandoc",
      args,
      fileArgIndexes: [args.length - 1],
      supportsDoubleDash: true,
    });
  }

  /**
   * PDF to Markdown with Doppler's `pdftomarkdown` (it runs the fork's own `pdftotext -bbox-layout` from beside itself and
   * converts the XHTML), pages joined by form feeds. A separate executable in the parser sandbox, at its absolute path off PATH
   * (tools/doppler.ts); customer-owned local PDF mode only.
   */
  async dopplerMarkdown(source: string, pages: number): Promise<CommandPlan> {
    return await this.planDocumentTool({ binary: dopplerConverterPath(), args: [...DOPPLER_MARKDOWN_PARAMS, ...pdfPageRangeArgs(1, pages), source], fileArgIndexes: [6], supportsDoubleDash: true });
  }

  /** Markdown from a .docx, .pptx or .xlsx file (scripts/office_markdown.py, run in the parser sandbox). */
  async officeMarkdown(kind: "docx" | "pptx" | "xlsx", source: string, output: string): Promise<CommandPlan> {
    return await this.planScript("python3", "office_markdown.py", "--kind", kind, "--input", source, "--output", output);
  }

  /** A provider's PDF tools execute only in its fresh, offline VM; never probe or load them on the host. */
  async sandboxedPdfMarkdown(source: string, output: string): Promise<CommandPlan> {
    if (!path.isAbsolute(source) || !path.isAbsolute(output) || source === output) {
      throw new Error("The VM PDF extractor requires distinct absolute input and output paths");
    }
    const provider = requireSandboxedPdfProvider();
    provider.assertConfigured();
    const pageFacts = dopplerPageFactsRequest();
    return { binary: provider.id, args: [], available: true, sandboxedPdf: { input: source, output, ...(pageFacts ? { pageFacts } : {}), ...(dopplerFurnitureRequested() ? { furniture: true as const } : {}) } };
  }

  async extractText(source: string, pages: number, preservePageBreaks = false): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdftotext",
      args: [
        ...pdfPageRangeArgs(1, pages),
        "-layout",
        "-enc",
        "UTF-8",
        "-eol",
        "unix",
        ...(preservePageBreaks ? [] : ["-nopgbrk"]),
        source,
        "-",
      ],
      fileArgIndexes: [preservePageBreaks ? 9 : 10],
      supportsDoubleDash: true,
    });
  }

  async extractHtml(source: string, pages: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdftohtml",
      args: ["-stdout", "-hidden", "-nodrm", ...pdfPageRangeArgs(1, pages), source],
      fileArgIndexes: [7],
      supportsDoubleDash: true,
    });
  }

  async extractImages(source: string, prefix: string, pages: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfimages",
      args: ["-png", "-j", ...pdfPageRangeArgs(1, pages), source, prefix],
      fileArgIndexes: [6, 7],
      supportsDoubleDash: true,
    });
  }

  /** Lists embedded images per page without decoding them (ingest report page facts). */
  async listImages(source: string, lastPage: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfimages",
      args: ["-list", ...pdfPageRangeArgs(1, lastPage), source],
      fileArgIndexes: [5],
      supportsDoubleDash: true,
    });
  }

  /** `pdfimages -list` for a page range: one row per image drawn (size and placement ppi), no extraction. */
  async listPdfImages(source: string, firstPage: number, lastPage: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfimages",
      args: ["-list", ...pdfPageRangeArgs(firstPage, lastPage), source],
      fileArgIndexes: [5],
      supportsDoubleDash: true,
    });
  }

  /**
   * `pdftotext -bbox-layout` for a page range: the text layer's word boxes, as XHTML, written to `output`. Doppler's build
   * (customer-owned local mode installs it) adds its ruling lines (`-rules`, ruled table grids); Debian's has no rules.
   */
  async pdfWordBoxes(source: string, firstPage: number, lastPage: number, output: string): Promise<CommandPlan> {
    const doppler = path.join(dopplerBinDir(), "pdftotext");
    const rules = existsSync(doppler);
    return await this.planDocumentTool({
      binary: rules ? doppler : "pdftotext",
      args: [...(rules ? ["-rules"] : []), "-bbox-layout", ...pdfPageRangeArgs(firstPage, lastPage), source, output],
      fileArgIndexes: rules ? [6, 7] : [5, 6],
      supportsDoubleDash: true,
    });
  }

  /**
   * The layout walker (scripts/pdf_layout_facts.py, pdf-layout-facts@1) over files this worker already produced: the PDF,
   * its `pdfimages -list` output, its word boxes and the extractor's Markdown. Prints JSON; reads only the named files. It
   * parses the customer's PDF in Python, so it runs under external limits (PDF_LAYOUT_FACTS_LIMITS: address space and CPU
   * through prlimit, and a wall-clock timeout) on top of its own decode budgets: a decode bomb it does not anticipate is
   * killed, not allowed to exhaust the worker. Unavailable without prlimit (the facts are optional evidence).
   */
  async pdfLayoutFacts(args: { source: string; lastPage: number; listing: string; wordBoxes: string; markdown: string }): Promise<CommandPlan> {
    const script = await this.planScript("python3", "pdf_layout_facts.py");
    const limits = PDF_LAYOUT_FACTS_LIMITS;
    const plan = await this.plan("prlimit", `--as=${limits.addressSpaceMiB * 1024 * 1024}`, `--cpu=${limits.cpuSeconds}`, "--",
      script.binary, ...script.args, "--input", args.source, "--first", "1", "--last", String(args.lastPage),
      "--listing", args.listing, "--xhtml", args.wordBoxes, "--markdown", args.markdown);
    return { ...plan, available: plan.available && script.available, timeoutMs: limits.wallMs, readOnlyInputs: true };
  }

  /** `pdfinfo -f -l`: per-page size lines ("Page N size: W x H pts") for a page range. */
  async pdfPageSizes(source: string, firstPage: number, lastPage: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdfinfo",
      args: [...pdfPageRangeArgs(firstPage, lastPage), source],
      fileArgIndexes: [4],
      supportsDoubleDash: true,
    });
  }

  /** Raw-order text layer with form-feed page breaks (ingest report page facts). */
  async pageText(source: string, lastPage: number): Promise<CommandPlan> {
    return await this.planDocumentTool({
      binary: "pdftotext",
      args: [...pdfPageRangeArgs(1, lastPage), "-enc", "UTF-8", "-eol", "unix", source, "-"],
      fileArgIndexes: [8],
      supportsDoubleDash: true,
    });
  }

  async unstructuredPartition(
    source: string,
    output: string,
    strategy: string,
  ): Promise<CommandPlan> {
    return await this.planScript(
      "python3",
      "unstructured_partition.py",
      "--input",
      source,
      "--output",
      output,
      "--strategy",
      strategy,
    );
  }

  // External comparison benchmarks only; Docling is not a production extractor or dependency.
  async doclingMarkdown(source: string, outdir: string): Promise<CommandPlan> {
    return await this.plan(
      "docling",
      "--from",
      "pdf",
      "--to",
      "md",
      "--output",
      outdir,
      source,
    );
  }

  async unpdfExtract(source: string, output: string): Promise<CommandPlan> {
    return await this.planScript(
      "node",
      "unpdf_extract.mjs",
      "--input",
      source,
      "--output",
      output,
    );
  }

  async dolphinMarkdown(
    source: string,
    output: string,
    configJson?: string,
  ): Promise<CommandPlan> {
    const args = ["--input", source, "--output", output];
    if (configJson) {
      args.push("--config-json", configJson);
    }
    return await this.planScript("python3", "dolphin_extract.py", ...args);
  }

  async transformersJsClip(
    image: string,
    output: string,
    labels: string,
    model = process.env.DOCSLURP_CLIP_MODEL?.trim() || DEFAULT_IMAGE_CLASSIFICATION_MODEL,
  ): Promise<CommandPlan> {
    return await this.planScript(
      "node",
      "transformers_js_classify.mjs",
      "--image",
      image,
      "--output",
      output,
      "--labels",
      labels,
      "--model",
      model,
    );
  }

  async florence2(
    image: string,
    output: string,
    prompt: string,
    model = process.env.DOCSLURP_LOCAL_OCR_MODEL?.trim() || DEFAULT_LOCAL_OCR_MODEL,
  ): Promise<CommandPlan> {
    return await this.planScript(
      "python3",
      "florence2_extract.py",
      "--input",
      image,
      "--output",
      output,
      "--prompt",
      prompt,
      "--model",
      model,
    );
  }

  async writeVectorBackend(
    input: string,
    output: string,
    backend: string,
    collection: string,
  ): Promise<CommandPlan> {
    if (backend === "orama") {
      return await this.planScript(
        "node",
        "orama_write.mjs",
        "--input",
        input,
        "--output",
        output,
        "--collection",
        collection,
      );
    }

    return await this.planScript(
      "python3",
      "vector_backend_write.py",
      "--input",
      input,
      "--output",
      output,
      "--backend",
      backend,
      "--collection",
      collection,
    );
  }

  async trafilaturaExtract(
    source: string,
    output: string,
  ): Promise<CommandPlan> {
    return await this.planScript(
      "python3",
      "trafilatura_extract.py",
      "--input",
      source,
      "--output",
      output,
    );
  }

  async latexToMarkdown(source: string): Promise<CommandPlan> {
    return await this.plan("pandoc", "--sandbox", "-f", "latex", "-t", "gfm", "--", source);
  }

  async epubExtract(source: string, output: string): Promise<CommandPlan> {
    return await this.planScript(
      "python3",
      "epub_extract.py",
      "--input",
      source,
      "--output",
      output,
    );
  }

  async pptxExtract(source: string, output: string): Promise<CommandPlan> {
    return await this.planScript(
      "python3",
      "pptx_extract.py",
      "--input",
      source,
      "--output",
      output,
    );
  }

  async officeToPdf(source: string, outdir: string): Promise<CommandPlan> {
    return await this.plan(
      "soffice",
      "--headless",
      "--convert-to",
      "pdf",
      source,
      "--outdir",
      outdir,
    );
  }

  async mammothMarkdown(source: string, output: string): Promise<CommandPlan> {
    return await this.planScript(
      "node",
      "mammoth_extract.mjs",
      "--input",
      source,
      "--output",
      output,
      "--format",
      "markdown",
    );
  }

  async mammothHtml(source: string, output: string): Promise<CommandPlan> {
    return await this.planScript(
      "node",
      "mammoth_extract.mjs",
      "--input",
      source,
      "--output",
      output,
      "--format",
      "html",
    );
  }

  async xlsxToCsv(source: string, output: string): Promise<CommandPlan> {
    return await this.plan("xlsx2csv", "-a", source, output);
  }

  async xlsxExtractPy(
    source: string,
    output: string,
    options: { structureOnly?: boolean } = {},
  ): Promise<CommandPlan> {
    return await this.planScript(
      "python3",
      "xlsx_extract.py",
      "--input",
      source,
      "--output",
      output,
      ...(options.structureOnly ? ["--structure-only"] : []),
    );
  }

  async rtfToHtml(source: string): Promise<CommandPlan> {
    return await this.plan("unrtf", "--html", source);
  }

  async docToText(source: string): Promise<CommandPlan> {
    return await this.plan("catdoc", source);
  }

  /**
   * OCR in a VM through the registered provider (DOCSLURP_OCR_MODE=vm). Refuses without one: VM OCR never falls back
   * to the worker host or to another reader.
   */
  async sandboxedOcrRead(job: SandboxedOcrJob): Promise<CommandPlan> {
    for (const value of [job.input, job.output, job.imageDir]) {
      if (!path.isAbsolute(value)) throw new Error("VM OCR requires absolute input, output and image paths");
    }
    if (new Set([job.input, job.output, job.imageDir]).size !== 3) throw new Error("VM OCR requires distinct input, output and image paths");
    const provider = requireSandboxedOcrProvider();
    provider.assertConfigured();
    return { binary: provider.id, args: [], available: true, sandboxedOcr: job, pages: job.pages?.length ?? job.maxFrames };
  }

  /**
   * The fixed OCR CLI under the parser sandbox (DOCSLURP_OCR_MODE=local). Customer-owned execution only: refused unless
   * DOCSLURP_SERVICE_PROFILE=self-hosted, so a service deployment can never run OCR on the worker host.
   */
  async localOcrRead(job: SandboxedOcrJob, env: NodeJS.ProcessEnv = process.env): Promise<CommandPlan> {
    if (resolveOcrMode(env) !== "local") throw new OcrRefusedError("local OCR is refused: DOCSLURP_OCR_MODE is not local", "mode");
    const refusal = localOcrRefusal(env);
    if (refusal) throw new OcrRefusedError(refusal, "profile");
    const paths = localOcrPaths(this.scriptsDir, env);
    const plan = await this.plan(paths.python, "-I", path.join(this.scriptsDir, "docslurp_ocr.py"), ...localOcrCommandArgs(job, paths, env));
    return {
      ...plan,
      available: plan.available && existsSync(paths.modelDir) && existsSync(path.join(this.scriptsDir, "docslurp_ocr.py")),
      // The venv's interpreter may be a symlink into a Python install outside the venv (uv, pyenv): bind its prefix too.
      bundleRoots: [...new Set([paths.venvRoot, paths.modelDir, ...interpreterRoots(paths.python)])],
      bundleEnv: { OMP_NUM_THREADS: "1", OMP_THREAD_LIMIT: "1" },
      // The CLI opens no sockets (it replaces socket creation before importing the engine).
      denyUnixSockets: true,
      readOnlyInputs: true,
      pages: job.pages?.length ?? job.maxFrames,
    };
  }

  async tiffSplit(source: string, outputPattern: string): Promise<CommandPlan> {
    return await this.plan("tiffcp", "-s", source, outputPattern);
  }

  /**
   * clamscan with CLAM_SCAN_LIMITS: files up to the quarantine download cap are scanned, and a limit hit is a detection.
   * The scan time limit is the file's budget (clamScanBudgetMs; the floor when none is given).
   */
  async clamScan(source: string, budgetMs?: number): Promise<CommandPlan> {
    const plan = await this.plan("clamscan", ...clamscanLimitArgs(normalizeClamScanBudgetMs(budgetMs)), "--no-summary", "--infected", source);
    plan.timeoutMs = clamScanCommandTimeoutMs(normalizeClamScanBudgetMs(budgetMs));
    return plan;
  }

  /**
   * clamdscan against the worker image's clamd. clamd takes MaxScanTime from its config only (the ceiling); the client
   * waits for clamd's verdict (CLAM_DAEMON_COMMAND_TIMEOUT_MS, council M1) so no scan outlives its refusal.
   */
  async clamDaemonScan(source: string, _budgetMs?: number): Promise<CommandPlan> {
    const plan = await this.plan(
      "clamdscan",
      "--no-summary",
      "--fdpass",
      `--config-file=${localClamdConfigFile()}`,
      source,
    );
    plan.timeoutMs = CLAM_DAEMON_COMMAND_TIMEOUT_MS;
    return plan;
  }

  /**
   * Whether the local clamd (clamdscan's config, outside production) may be trusted: its effective policy must report
   * encrypted content and limit hits as detections (clamd-policy.ts canaries), checked through the same plan a document
   * scan uses. Cached per config and signature version; null when no clamdscan is available. A refusal is logged loudly.
   */
  async verifyLocalClamDaemon(signal?: AbortSignal, databaseUpdatedAt?: string | null): Promise<ClamdPolicyVerdict | null> {
    const probePlan = await this.clamDaemonScan("/dev/null");
    if (!probePlan.available) return null;
    // The daemon's own identity is part of the key (council L3): `clamdscan --version` asks the daemon for its version and
    // signature version, and its socket's inode and change time differ after any restart, so a daemon restarted with a
    // weaker config is verified again rather than inheriting the cached verdict.
    let daemonVersion = "unknown";
    try {
      const version = await this.runScanPlan(await this.plan("clamdscan", `--config-file=${localClamdConfigFile()}`, "--version"), signal);
      if (version.exitCode === 0) daemonVersion = version.stdout.trim().slice(0, 200);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    const { key, cacheable } = await localClamdPolicyKey(databaseUpdatedAt ?? inspectClamDatabaseHealth(resolveMalwareScanPolicy()).updatedAt, daemonVersion);
    const verdict = await localClamdPolicy.verify(key, async (file): Promise<ClamdProbeResult> => {
      const outcome = await this.runScanPlan(await this.clamDaemonScan(file), signal);
      return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr };
    });
    if (!cacheable) localClamdPolicy.invalidate(key);
    if (signal?.aborted) {
      localClamdPolicy.invalidate(key);
      signal.throwIfAborted();
    }
    if (!verdict.trusted) {
      console.error(`[quarantine] status=clamd-policy-refused config=${JSON.stringify(localClamdConfigFile())} reason=${JSON.stringify(verdict.reason)}: the local clamd is not used`);
    }
    return verdict;
  }

  /** Launch a plan and collect its outcome (local child or remote session) whatever its exit code, releasing the launch either way. */
  private async runScanPlan(plan: CommandPlan, signal?: AbortSignal, metricPrefix = "malware-scan"): Promise<SandboxResult> {
    const launched = await this.launch(plan, signal);
    try {
      return "remote" in launched
        ? await this.settleRemote(plan, launched, metricPrefix)
        : await this.collectChild(plan, launched.child, launched.supervised, metricPrefix);
    } finally {
      await launched.release();
    }
  }

  /** A `prlimit`-bounded qpdf command (pdfEncryptionCheckArgv / pdfDecryptArgv); unavailable unless both tools are. */
  private async boundedQpdfPlan(argv: string[]): Promise<CommandPlan> {
    const plan = await this.plan(argv[0]!, ...argv.slice(1));
    return { ...plan, available: plan.available && await this.isAvailable("qpdf"), timeoutMs: PDF_DECRYPT_LIMITS.wallMs, readOnlyInputs: true };
  }

  /**
   * Owner-decision fix for libclamav's owner-password PDF gap (quarantine): a PDF with an empty user password opens for
   * anyone, and libclamav 1.4.3 decrypts it but scans an unfiltered stream's ciphertext, so content every PDF reader shows
   * is never scanned. In the parser VM, never on this host: `qpdf --requires-password` settles the encryption (exit 3: no
   * password needed), then `qpdf --decrypt` writes a plaintext copy with every stream decoded and no object streams, which
   * quarantine scans as well as the original. Called only for a PDF whose bytes name /Encrypt (pdfHasEncryptName, in the
   * VM). Anything qpdf cannot settle, any failure, timeout or limit hit, and a copy over PDF_DECRYPT_LIMITS.maxOutputBytes is
   * `failed`: quarantine refuses the file (malware-scan-pdf-decrypt-failed), never scans the original alone.
   */
  async decryptPdfForScan(source: string, outputDir: string, signal?: AbortSignal): Promise<PdfDecryptOutcome> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const check = await this.boundedQpdfPlan(pdfEncryptionCheckArgv(source));
    if (!check.available) return { status: "failed", reason: "qpdf unavailable", ms: elapsed() };
    let checked: SandboxResult;
    try {
      checked = await this.runScanPlan(check, signal, "pdf-decrypt");
    } catch (error) {
      if (signal?.aborted) throw error;
      return { status: "failed", reason: `encryption check did not complete: ${error instanceof Error ? error.message : String(error)}`, ms: elapsed() };
    }
    // qpdf --requires-password: 0 a user password is needed, 3 encrypted but no password is needed, 2 not encrypted or an
    // error. The bytes name /Encrypt, so "not encrypted" is a disagreement this cannot settle (a damaged file, or an
    // /Encrypt qpdf does not honour but another reader might): refused, never scanned as the original alone.
    if (checked.exitCode === 0) return { status: "requires-password", ms: elapsed() };
    let encrypted = true;
    if (checked.exitCode === 2) {
      // 2 is both "not encrypted" and "could not read": --show-encryption tells them apart (correctness council, High: a
      // literal /Encrypt in a comment, string or content stream of an ordinary PDF must not refuse it). A PDF qpdf calls
      // unencrypted is still rewritten and the rewrite scanned: libclamav may have honoured an /Encrypt that qpdf's
      // effective trailer does not (an incremental update that drops it), scanning plaintext streams as ciphertext.
      let shown: SandboxResult;
      try {
        shown = await this.runScanPlan(await this.boundedQpdfPlan(pdfShowEncryptionArgv(source)), signal, "pdf-decrypt");
      } catch (error) {
        if (signal?.aborted) throw error;
        return { status: "failed", reason: `encryption check did not complete: ${error instanceof Error ? error.message : String(error)}`, ms: elapsed() };
      }
      if (!qpdfReportsNotEncrypted(shown)) return { status: "failed", reason: `qpdf could not settle the encryption (exit ${checked.exitCode})${checked.stderr ? `: ${checked.stderr.trim().slice(0, 500)}` : ""}`, ms: elapsed() };
      encrypted = false;
    } else if (checked.exitCode !== 3) {
      return { status: "failed", reason: `qpdf could not settle the encryption (exit ${checked.exitCode ?? "none"})${checked.stderr ? `: ${checked.stderr.trim().slice(0, 500)}` : ""}`, ms: elapsed() };
    }
    const output = path.join(outputDir, "decrypted.pdf");
    // An unencrypted PDF's rewrite is capped at a small multiple of its size (council N-L1); an encrypted one at the full limit.
    let outputLimit: number = PDF_DECRYPT_LIMITS.maxOutputBytes;
    if (!encrypted) {
      try {
        outputLimit = pdfRewriteOutputLimit((await lstat(source)).size);
      } catch {
        return { status: "failed", reason: "source PDF missing", ms: elapsed() };
      }
    }
    const decrypt = await this.boundedQpdfPlan(pdfDecryptArgv(source, output, outputLimit));
    let decrypted: SandboxResult;
    try {
      decrypted = await this.runScanPlan(decrypt, signal, "pdf-decrypt");
    } catch (error) {
      if (signal?.aborted) throw error;
      return { status: "failed", reason: `decryption did not complete: ${error instanceof Error ? error.message : String(error)}`, ms: elapsed() };
    }
    // 3: written with warnings. Accepted only when every warning is a recovery on the benign allow-list (a stream length it
    // recounted; for an unencrypted PDF also a damaged cross-reference table qpdf rebuilt). A warning qpdf gives when it hit
    // its memory limit (bad_alloc), skipped a deeply nested object or left a stream undecoded means the copy is not all of
    // the file (council L2); an encrypted PDF whose xref was rebuilt may decrypt differently in other readers (N-H1).
    if (!qpdfDecryptComplete(decrypted, encrypted)) return { status: "failed", reason: `qpdf --decrypt failed (exit ${decrypted.exitCode ?? "none"})${decrypted.stderr ? `: ${decrypted.stderr.trim().slice(0, 500)}` : ""}`, ms: elapsed() };
    let size: number;
    try {
      const info = await lstat(output);
      if (!info.isFile()) return { status: "failed", reason: "decrypted copy is not a regular file", ms: elapsed() };
      size = info.size;
    } catch {
      return { status: "failed", reason: "decrypted copy missing", ms: elapsed() };
    }
    if (size >= outputLimit) return { status: "failed", reason: `decrypted copy reached the ${outputLimit}-byte limit`, ms: elapsed() };
    return { status: "decrypted", path: output, bytes: size, ms: elapsed(), encrypted };
  }

  private async clamVmDatabaseHealth(policy: MalwareScanPolicy, signal: AbortSignal | undefined, databaseArgs: string[], assetDir?: string): Promise<ClamDatabaseHealth> {
    try {
      const signatureFiles = databaseArgs.filter((_, index) => index % 2 === 1);
      if (!signatureFiles.length) throw new Error("No staged signature files");
      // ClamAV print_version accepts a directory and reads its daily.cvd/cld header: the same staged definitions the scan
      // uses, so the freshness check still covers what scans.
      const plan = await this.plan("clamscan", "--database", path.dirname(signatureFiles[0]!), "--version");
      if (assetDir) plan.readOnlyAssetDir = assetDir;
      else plan.stagedInputs = signatureFiles;
      plan.readOnlyInputs = true;
      const result = await this.run(plan, signal);
      return parseClamVmDatabaseHealth(result.stdout, policy.maxSignatureAgeHours);
    } catch (error) {
      // The sandbox's own verdict (a document's broken job tree, an infrastructure failure, an abort) is the outcome, never
      // "signature database is missing" (real-Modal S2c): only a check that ran and could not read the definitions is that.
      if (error instanceof SandboxRunError || signal?.aborted) throw error;
      return { status: "missing", updatedAt: null, ageHours: null, source: null };
    }
  }

  /**
   * Run `fn` (one document's quarantine) in a malware scanner session when DOCSLURP_QUARANTINE_SCAN_SNAPSHOT is on: its
   * VMs are restored from a clean snapshot in which clamd already holds the staged signatures (providers/modal/scanner.ts).
   * Signature freshness is read on this host from the staged daily header, so no VM runs `clamscan --version`. Off, or
   * without VM-only parsing, `fn` runs unchanged. A provider without scanner sessions keeps the per-command path (same VM isolation), loudly logged.
   */
  async withMalwareScanner<T>(fn: () => Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T> {
    if (!quarantineScanSnapshotEnabled(env) || !vmOnlyParsing(env)) return fn();
    const sandbox = registeredParserSandbox();
    if (!sandbox || sandbox.provider.id !== "modal") {
      console.error(`[quarantine] status=scanner-snapshot-unsupported provider=${sandbox?.provider.id ?? "none"}: DOCSLURP_QUARANTINE_SCAN_SNAPSHOT needs the modal parser sandbox; scanning per command`);
      return fn();
    }
    const policy = resolveMalwareScanPolicy(env);
    if (quarantineScannerReuseEnabled(env)) return this.withPooledScanner(sandbox, policy, fn, env);
    const staged = await stageClamDefinitions(policy.databaseDirectory);
    try {
      const header = await readClamDefinitionsHeader(staged.files);
      const parent = sandboxScopeStorage.getStore();
      const runId = currentPerfContext()?.runId ?? "none";
      const documentId = currentPerfContext()?.documentId ?? "none";
      const scope = new SandboxSessionScope(() => sandbox.provider.openSession(sandbox.config, {
        activityId: `scanner:${runId}:${documentId}`,
        scanner: { definitionsDir: staged.dir, signatureSetHash: staged.hash, expectedVersion: header.version, knownName: knownNameChecker(staged.hash, staged.dir) },
      }));
      try {
        return await runWithSandboxScope(scope, () => scannerDefinitionsStorage.run({ header, knownName: knownNameChecker(staged.hash, staged.dir) }, fn));
      } finally {
        await closeSandboxQuietly(() => scope.close(), `scanner run=${runId}`);
        // A teardown failure in the scanner session ends the activity like one in its own session.
        if (scope.teardownError) parent?.latchTeardown(scope.teardownError);
      }
    } finally {
      await staged.release();
    }
  }

  /**
   * Warm reuse (DOCSLURP_QUARANTINE_SCANNER_REUSE, default on): the document's malware scan runs on the worker's shared
   * scanner session for the signature set staged now (scanner-pool.ts); its other quarantine commands run on its
   * activity's own parser VMs, so no command that parses customer bytes runs beside the shared clamd (council #602 M3).
   * The scan carries the document's organization and document; its result comes back only to this caller.
   */
  private async withPooledScanner<T>(
    sandbox: NonNullable<ReturnType<typeof registeredParserSandbox>>,
    policy: MalwareScanPolicy,
    fn: () => Promise<T>,
    env: NodeJS.ProcessEnv,
  ): Promise<T> {
    if (!scannerPool) {
      scannerPool = new ScannerSessionPool({
        openSession: (spec) => sandbox.provider.openSession({ ...(sandbox.config as object), vmsPerActivity: quarantineScannerVms(env) }, {
          activityId: `scanner-pool:${spec.signatureSetHash.slice(0, 16)}`,
          // Detection names are checked against the loaded set's names, indexed on this host (council #602 r2 H1 a).
          scanner: { ...spec, knownName: knownNameChecker(spec.signatureSetHash, spec.definitionsDir) },
        }),
        // The next set's snapshot and its detection-name index are both built in the background (council #602 r4 L-4).
        ...(sandbox.provider.prepareScanner ? { prepare: async (spec) => { await Promise.all([sandbox.provider.prepareScanner!(sandbox.config, spec), signatureNameIndex(spec.signatureSetHash, spec.definitionsDir)]); } } : {}),
        fresh: (header) => signaturesWithinAge(header.signatureTimeMs, resolveMalwareScanPolicy(env).maxSignatureAgeHours),
        maxAgeMs: quarantineScannerSessionMaxAgeMs(env),
      });
      const pool = scannerPool;
      // The worker host's shutdown calls the provider's drain() after activities drain, which closes the shared sessions.
      registerScannerDrain(() => pool.drain());
    }
    const staged = await stageClamDefinitions(policy.databaseDirectory);
    let header: ClamDefinitionsHeader;
    try {
      header = await readClamDefinitionsHeader(staged.files);
    } catch (error) {
      await staged.release();
      throw error;
    }
    const pool = scannerPool;
    // Stale (or future-dated) signatures open nothing: the scan returns its stale error verdict without a VM.
    if (!signaturesWithinAge(header.signatureTimeMs, policy.maxSignatureAgeHours)) {
      await staged.release();
      return await scannerDefinitionsStorage.run({ header, knownName: async () => false }, fn);
    }
    // Each scan of the document takes its own lease; the first uses the set staged here, a later one stages afresh.
    let unused: StagedClamDefinitions | undefined = staged;
    const store: ScannerDefinitionsStore = {
      header,
      knownName: knownNameChecker(staged.hash, staged.dir),
      pool: async () => {
        const next = unused ?? await stageClamDefinitions(policy.databaseDirectory);
        const nextHeader = unused ? header : await readClamDefinitionsHeader(next.files).catch(async (error: unknown) => { await next.release(); throw error; });
        unused = undefined;
        return pool.acquire({ staged: next, header: nextHeader });
      },
    };
    try {
      return await scannerDefinitionsStorage.run(store, fn);
    } finally {
      // A document that never scanned (refused earlier) still releases its staged copy; clear first so a stale
      // closure can never hand an already-released staged directory into ScannerSessionPool.
      const stale = unused;
      unused = undefined;
      if (stale) await stale.release().catch(() => {});
    }
  }

  /**
   * `budgetMs` is the file's scan time budget from measured facts (clam-limits.ts clamScanBudgetMs); absent or malformed,
   * the floor (the conservative, pre-#842 limit). It is clamped to the ceiling the daemons are configured with.
   */
  async scanForMalware(source: string, signal?: AbortSignal, budgetMs?: number): Promise<MalwareScanResult> {
    const budget = normalizeClamScanBudgetMs(budgetMs);
    const scannerDefinitions = scannerDefinitionsStorage.getStore();
    if (scannerDefinitions) return this.scanWithScannerDaemon(source, scannerDefinitions, signal, budget);
    if (!vmOnlyParsing()) return this.scanForMalwareWithDefinitions(source, signal, [], undefined, budget);
    // Copy only named signature assets, never host configuration or credentials. The host
    // updater keeps these fresh; the VM verifies the same staged definitions it will scan with.
    const policy = resolveMalwareScanPolicy();
    // Staged once per definitions content and reused by every document (real-Modal P1): a remote VM receives them once.
    const staged = await stageClamDefinitions(policy.databaseDirectory);
    try {
      const databaseArgs = staged.files.flatMap((file) => ["--database", file]);
      return await this.scanForMalwareWithDefinitions(source, signal, databaseArgs, staged.dir, budget);
    } finally {
      await staged.release();
    }
  }

  /**
   * Scan in the scanner session's VM: clamdscan hands the file descriptor to the clamd the snapshot already loaded. The
   * verdict mapping is clamscan's (0 clean, 1 infected, anything else an error). Every failure is an error verdict, never
   * "skipped": the scanner path has no fail-open.
   */
  private async scanWithScannerDaemon(source: string, store: ScannerDefinitionsStore, signal?: AbortSignal, budgetMs?: number): Promise<MalwareScanResult> {
    // Pooled: one lease per scan. Measure from before pool acquire through VM admission (launched.started) as leaseMs.
    const startedAt = performance.now();
    const lease = store.pool ? await store.pool() : undefined;
    if (!lease) return this.scanOnScannerSession(source, store.header, store.knownName, signal, budgetMs, startedAt);
    const leased = new LeasedScannerScope(lease.entry);
    const parent = sandboxScopeStorage.getStore();
    let failed = false;
    try {
      return await runWithSandboxScope(leased, () => this.scanOnScannerSession(source, lease.entry.header, knownNameChecker(lease.entry.spec.signatureSetHash, lease.entry.spec.definitionsDir), signal, budgetMs, startedAt));
    } catch (error) {
      // Only a session-level failure retires the shared session (council #602 M4); an abort, a timeout or a failure of
      // one VM (the provider already replaced it) does not.
      const infrastructure = findSandboxInfrastructureError(error);
      if (infrastructure?.sessionLevel && !signal?.aborted) failed = true;
      throw error;
    } finally {
      if (leased.teardownError) {
        failed = true;
        parent?.latchTeardown(leased.teardownError);
      }
      await lease.release(failed).catch((error: unknown) => console.warn(`[quarantine] status=scanner-lease-release-failed: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /**
   * Several files of one run in one scan command on the shared scanner session (DOCSLURP_QUARANTINE_SCAN_BATCH, lib/
   * scan-batcher.ts): one lease, one staging and one clamdscan exec instead of one per file. Every file still gets only
   * its own verdict: the batch prints one line per file (no `--infected`), each line must name exactly one of the batch's
   * paths, and any file whose line is missing, repeated or not a plain clean or detection answer (an error, an untrusted
   * name, an exit other than 0 or 1, a thrown command) is scanned again on its own, as before. Outside a pooled scanner
   * session (reuse off, no snapshot, development) every file is scanned on its own.
   */
  async scanForMalwareBatch(items: ReadonlyArray<{ source: string; budgetMs?: number }>, signal?: AbortSignal): Promise<MalwareScanResult[]> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    }
    const store = scannerDefinitionsStorage.getStore();
    const sources = items.map((item) => path.resolve(item.source));
    const alone = (index: number) => this.scanForMalware(items[index]!.source, signal, items[index]!.budgetMs);
    if (items.length < 2 || !store?.pool || new Set(sources).size !== sources.length) {
      return await Promise.all(items.map(async (_, index) => {
        const result = await alone(index);
        return { ...result, timings: { ...result.timings, batchSize: 1 } };
      }));
    }
    const started = performance.now();
    let settled: Array<MalwareScanResult | null> = items.map(() => null);
    const timing: { admittedAt: number | null; vm?: ScannerVmTimings } = { admittedAt: null };
    const lease = await store.pool();
    const leased = new LeasedScannerScope(lease.entry);
    const parent = sandboxScopeStorage.getStore();
    let failed = false;
    let leaseMs = 0;
    let execMs = 0;
    try {
      settled = await runWithSandboxScope(leased, () => this.scanManyOnScannerSession(sources, lease.entry.header,
        knownNameChecker(lease.entry.spec.signatureSetHash, lease.entry.spec.definitionsDir), signal, timing));
    } catch (error) {
      if (signal?.aborted) throw error;
      const infrastructure = findSandboxInfrastructureError(error);
      if (infrastructure?.sessionLevel) failed = true;
      console.warn(`[quarantine] status=scan-batch-failed files=${items.length}: ${error instanceof Error ? error.message.slice(0, 160) : "error"}; scanning each file on its own`);
    } finally {
      const finishedAt = performance.now();
      const leaseEnd = timing.admittedAt ?? finishedAt;
      leaseMs = Math.max(0, Math.round(leaseEnd - started));
      execMs = timing.admittedAt !== null ? Math.max(0, Math.round(finishedAt - timing.admittedAt)) : 0;
      if (leased.teardownError) {
        failed = true;
        parent?.latchTeardown(leased.teardownError);
      }
      await lease.release(failed).catch((error: unknown) => console.warn(`[quarantine] status=scanner-lease-release-failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    const rescans = settled.filter((result) => result === null).length;
    console.log(`[quarantine] status=scan-batch metric=quarantine_scan_batch files=${items.length} settled=${items.length - rescans} rescans=${rescans} ms=${Math.max(0, Math.round(performance.now() - started))}`);
    const timings: MalwareScanTimings = { leaseMs, execMs, batchSize: items.length, ...(timing.vm && { vm: timing.vm }) };
    return await Promise.all(settled.map(async (result, index) => {
      if (result) return { ...result, timings };
      const fallback = await alone(index);
      const vm = addScannerVmTimings(timing.vm, fallback.timings?.vm);
      return {
        ...fallback,
        timings: {
          leaseMs: leaseMs + (fallback.timings?.leaseMs ?? 0),
          execMs: execMs + (fallback.timings?.execMs ?? 0),
          ...(vm && { vm }),
          batchSize: 1
        }
      };
    }));
  }

  /** The verdicts of one batched scan, in `sources` order; null for every file the batch did not settle exactly. */
  private async scanManyOnScannerSession(sources: string[], definitions: ClamDefinitionsHeader, knownName: (name: string) => Promise<boolean>, signal: AbortSignal | undefined, timing: { admittedAt: number | null; vm?: ScannerVmTimings }): Promise<Array<MalwareScanResult | null>> {
    const none = sources.map(() => null);
    const prepared = this.scannerScanBase(definitions);
    if ("refused" in prepared) return sources.map(() => prepared.refused);
    const { base } = prepared;
    // No `--infected`: every file prints its own line (`<path>: OK` or `<path>: <name> FOUND`).
    const plan = await this.plan("clamdscan", `--config-file=${SCANNER_CONFIG_FILE}`, "--fdpass", "--no-summary", ...sources);
    if (!plan.available) return none;
    plan.readOnlyInputs = true;
    plan.requiresScanner = true;
    plan.timeoutMs = CLAM_DAEMON_COMMAND_TIMEOUT_MS;
    const launched = await this.launch(plan, signal);
    if ("remote" in launched && launched.started) void launched.started.then(() => { timing.admittedAt = performance.now(); });
    else timing.admittedAt = performance.now();
    let outcome: SandboxResult;
    try {
      outcome = "remote" in launched
        ? await this.settleRemote(plan, launched, "malware-scan")
        : await this.collectChild(plan, launched.child, launched.supervised, "malware-scan");
    } finally {
      await launched.release();
    }
    if (outcome.scannerVmTimings) timing.vm = outcome.scannerVmTimings;
    const { exitCode: code, stdout, stderr } = outcome;
    if (code !== 0 && code !== 1) return none;
    const lines = batchScanLines(stdout, sources);
    // A line that names no file of this batch, or text outside the plain charset: nothing of this answer is used.
    if (!lines || !clamOutputNamesValid(`${stdout}\n${stderr}`, Math.max(CLAM_MAX_RECORDS, sources.length * 2))) return none;
    const results: Array<MalwareScanResult | null> = [];
    let detections = 0;
    for (const own of lines) {
      const line = own.length === 1 ? own[0] : null;
      if (!line) { results.push(null); continue; }
      if (line.endsWith(": OK")) {
        results.push({ ...base, stdout: "", stderr: "", exitCode: 0, status: "clean", signature: null });
        continue;
      }
      const names = clamOutputNames(line);
      let trusted = names.length === 1;
      for (const name of names) if (trusted && !(await knownName(name).catch(() => false))) trusted = false;
      // A name outside the loaded set may be text a hijacked daemon chose: nothing of this answer is used (as the provider).
      if (!trusted) return none;
      detections++;
      // Only this file's own line travels with its verdict.
      results.push({ ...base, stdout: `${line}\n`, stderr: "", exitCode: 1, ...clamDetection(`${line}\n`, "") });
    }
    // The exit code must agree with the lines: clean exits with no detection, a detection exits 1.
    if ((code === 0) !== (detections === 0)) return none;
    return results;
  }

  /** The scanner session's verdict fields from the staged header, or the error verdict stale signatures get. */
  private scannerScanBase(definitions: ClamDefinitionsHeader): { base: Omit<MalwareScanResult, "status" | "signature" | "stdout" | "stderr" | "exitCode"> } | { refused: MalwareScanResult } {
    const policy = resolveMalwareScanPolicy();
    const databaseHealth = assessClamDatabaseHealth({
      maxSignatureAgeHours: policy.maxSignatureAgeHours,
      entries: definitions.signatureTimeMs <= Date.now() + 3_600_000 ? [{ path: "host:staged-daily-header", updatedAtMs: definitions.signatureTimeMs }] : [],
    });
    const databaseWarning = describeClamDatabaseHealth(databaseHealth, policy.maxSignatureAgeHours);
    const base = {
      engine: "clamdscan" as const,
      available: true,
      databaseStatus: databaseHealth.status,
      databaseUpdatedAt: databaseHealth.updatedAt,
      databaseAgeHours: databaseHealth.ageHours,
      databaseSource: databaseHealth.source,
      healthWarnings: [] as string[],
    };
    if ((databaseHealth.status === "stale" || databaseHealth.status === "missing" || databaseHealth.status === "unknown") && !policy.failOpenOnStaleDefinitions) {
      return { refused: { ...base, status: "error", signature: null, stdout: "", stderr: databaseWarning ?? "clamav signature database is unavailable", exitCode: null } };
    }
    if (databaseWarning) base.healthWarnings.push(databaseWarning);
    return { base };
  }

  private async scanOnScannerSession(source: string, definitions: ClamDefinitionsHeader, knownName: (name: string) => Promise<boolean>, signal?: AbortSignal, budgetMs?: number, startedAt = performance.now()): Promise<MalwareScanResult> {
    const prepared = this.scannerScanBase(definitions);
    if ("refused" in prepared) return prepared.refused;
    const { base } = prepared;
    const plan = await this.plan("clamdscan", `--config-file=${SCANNER_CONFIG_FILE}`, "--fdpass", "--no-summary", "--infected", source);
    if (!plan.available) return { ...base, available: false, status: "error", signature: null, stdout: "", stderr: "clamdscan unavailable in the scanner VM", exitCode: null };
    plan.readOnlyInputs = true;
    plan.requiresScanner = true;
    // clamd applies CLAM_SCAN_LIMITS from its config (scanner.ts clamdConfig), MaxScanTime at the ceiling. clamd has no
    // per-scan limit and killing the client would orphan its thread (council M1), so the client waits for clamd's verdict.
    plan.timeoutMs = CLAM_DAEMON_COMMAND_TIMEOUT_MS;
    const launched = await this.launch(plan, signal);
    let admittedAt: number | null = "remote" in launched && launched.started ? null : performance.now();
    if ("remote" in launched && launched.started) void launched.started.then(() => { admittedAt = performance.now(); });
    let outcome: SandboxResult;
    try {
      outcome = "remote" in launched
        ? await this.settleRemote(plan, launched, "malware-scan")
        : await this.collectChild(plan, launched.child, launched.supervised, "malware-scan");
    } finally {
      await launched.release();
    }
    const finishedAt = performance.now();
    const leaseEnd = admittedAt ?? finishedAt;
    const timings: MalwareScanTimings = {
      leaseMs: Math.max(0, Math.round(leaseEnd - startedAt)),
      execMs: admittedAt !== null ? Math.max(0, Math.round(finishedAt - admittedAt)) : 0,
      ...(outcome.scannerVmTimings && { vm: outcome.scannerVmTimings }),
      batchSize: 1
    };
    const { exitCode: code, stdout, stderr } = outcome;
    const result = { ...base, stdout, stderr, exitCode: code, timings };
    if (code === 0) return { ...result, status: "clean", signature: null };
    if (code === 1) {
      // Checked again on this host, with the verdict's own parser (council #602 r3 H1): plain output only, and every
      // detection record names a signature of the loaded set or a known heuristic. Otherwise an error verdict, never relayed.
      const output = `${stdout}\n${stderr}`;
      const names = clamOutputNames(output);
      let trusted = clamOutputNamesValid(output);
      for (const name of names) if (trusted && !(await knownName(name).catch(() => false))) trusted = false;
      if (!trusted) return { ...result, stdout: "", stderr: "scanner returned a detection name outside the loaded signatures", status: "error", signature: null };
      return { ...result, ...clamDetection(stdout, stderr) };
    }
    return { ...result, status: "error", signature: null };
  }

  private async scanForMalwareWithDefinitions(
    source: string,
    signal?: AbortSignal,
    databaseArgs: string[] = [],
    assetDir?: string,
    budgetMs?: number,
  ): Promise<MalwareScanResult> {
    const policy = resolveMalwareScanPolicy();
    const databaseHealth = process.env.NODE_ENV === "production"
      ? await this.clamVmDatabaseHealth(policy, signal, databaseArgs, assetDir)
      : inspectClamDatabaseHealth(policy);
    let daemonPlan = process.env.NODE_ENV === "production"
      ? { binary: "clamdscan", args: [], available: false }
      : await this.clamDaemonScan(source, budgetMs);
    const directPlan = await this.clamScan(source, budgetMs);
    directPlan.args.unshift(...databaseArgs);
    directPlan.readOnlyInputs = true;
    if (assetDir) directPlan.readOnlyAssetDir = assetDir;
    const healthWarnings: string[] = [];

    // A running daemon's effective policy is unknown to its client: trust it only after the canaries (clamd-policy.ts).
    let daemonRefusal: string | null = null;
    if (daemonPlan.available) {
      const verdict = await this.verifyLocalClamDaemon(signal, databaseHealth.updatedAt);
      if (verdict && !verdict.trusted) {
        daemonRefusal = verdict.reason;
        daemonPlan = { ...daemonPlan, available: false };
        healthWarnings.push(`clamd refused: ${verdict.reason}`);
      }
    }

    const databaseWarning = describeClamDatabaseHealth(
      databaseHealth,
      policy.maxSignatureAgeHours,
    );
    const databaseBlocksScanning =
      (databaseHealth.status === "stale" ||
        databaseHealth.status === "missing") &&
      !policy.failOpenOnStaleDefinitions;

    if (databaseWarning && !databaseBlocksScanning) {
      healthWarnings.push(databaseWarning);
    }

    if ((policy.requireDaemon && !daemonPlan.available) || (daemonRefusal && !directPlan.available)) {
      // A refused daemon with no clamscan to fall back on is an error verdict, never "skipped" (which may fail open).
      return {
        engine: null,
        available: false,
        status: "error",
        signature: null,
        databaseStatus: databaseHealth.status,
        databaseUpdatedAt: databaseHealth.updatedAt,
        databaseAgeHours: databaseHealth.ageHours,
        databaseSource: databaseHealth.source,
        healthWarnings,
        stdout: "",
        stderr: daemonRefusal
          ? `clamd's effective policy could not be verified (${daemonRefusal}); refusing to scan with it`
          : "clamdscan is required but unavailable",
        exitCode: null,
      };
    }

    const selected = daemonPlan.available
      ? { engine: "clamdscan" as const, plan: daemonPlan }
      : directPlan.available
        ? { engine: "clamscan" as const, plan: directPlan }
        : null;

    if (!selected) {
      return {
        engine: null,
        available: false,
        status: "skipped-unavailable",
        signature: null,
        databaseStatus: databaseHealth.status,
        databaseUpdatedAt: databaseHealth.updatedAt,
        databaseAgeHours: databaseHealth.ageHours,
        databaseSource: databaseHealth.source,
        healthWarnings,
        stdout: "",
        stderr: "",
        exitCode: null,
      };
    }

    if (selected.engine === "clamscan" && daemonPlan.available === false && !daemonRefusal) {
      healthWarnings.push("clamdscan unavailable, falling back to clamscan");
    }

    if (databaseBlocksScanning) {
      return {
        engine: selected.engine,
        available: true,
        status: "error",
        signature: null,
        databaseStatus: databaseHealth.status,
        databaseUpdatedAt: databaseHealth.updatedAt,
        databaseAgeHours: databaseHealth.ageHours,
        databaseSource: databaseHealth.source,
        healthWarnings,
        stdout: "",
        stderr: databaseWarning ?? "clamav signature database is unavailable",
        exitCode: null,
      };
    }

    const outcome = await this.runScanPlan(selected.plan, signal);
    const { exitCode: code, stdout, stderr } = outcome;
    // The daemon did not answer as a scan (gone, restarted, reconnecting): verify it again before it is trusted next.
    if (selected.engine === "clamdscan" && code !== 0 && code !== 1) localClamdPolicy.invalidate();
    const base = {
      engine: selected.engine,
      available: true as const,
      databaseStatus: databaseHealth.status,
      databaseUpdatedAt: databaseHealth.updatedAt,
      databaseAgeHours: databaseHealth.ageHours,
      databaseSource: databaseHealth.source,
      healthWarnings,
      stdout,
      stderr,
      exitCode: code,
    };
    if (code === 0) return { ...base, status: "clean", signature: null };
    if (code === 1) {
      return { ...base, ...clamDetection(stdout, stderr) };
    }
    return { ...base, status: "error", signature: null };
  }

  /** Run a monitored local child to completion; rejects on spawn errors and budget or timeout kills. */
  private collectChild(
    plan: CommandPlan,
    child: ChildProcess,
    supervised: SupervisedChild,
    metricPrefix: string,
  ): Promise<SandboxResult> {
    return new Promise<SandboxResult>((resolve, reject) => {
      const monitor = this.startCommandMonitor(plan, child, supervised, { metricPrefix });
      const output = { stdout: "", stderr: "" };
      const bytes = { stdout: 0, stderr: 0 };
      const maxOutputBytes = readPositiveNumber(process.env.WORKER_COMMAND_MAX_OUTPUT_BYTES) ?? DEFAULT_MAX_COMMAND_OUTPUT_BYTES;
      let outputLimitError: Error | null = null;
      for (const stream of ["stdout", "stderr"] as const) {
        child[stream]?.on("data", (chunk: Buffer | string) => {
          if (outputLimitError) return;
          bytes[stream] += Buffer.byteLength(chunk);
          if (bytes[stream] > maxOutputBytes) {
            outputLimitError = new Error(`${plan.binary} ${stream} exceeded ${maxOutputBytes} bytes`);
            supervised.terminate(outputLimitError, { immediate: true });
            return;
          }
          output[stream] += chunk.toString();
        });
      }
      supervised.done.then(({ code, reason }) => {
        const budgetError = monitor.finish(code);
        const error = budgetError ?? reason ?? outputLimitError;
        if (error) reject(error);
        else resolve({ exitCode: code, ...output });
      }, (error: Error) => reject(commandFailure(error, monitor.finish())));
    });
  }

  async embedTextWithPool(args: {
    texts: string[];
    runtime: string;
    provider: string;
    model: string;
    dimensions: number;
    task?: string;
    batchSize: number;
    normalize: boolean;
    signal?: AbortSignal;
  }): Promise<{
    model: string;
    dimensions: number;
    vectors: number[][];
    usage?: Record<string, unknown>;
  }> {
    const pool = this.getEmbedPool();
    const workerId = await pool.acquire();

    try {
      return await pool.send(
        workerId,
        {
          mode: "embed",
          texts: args.texts,
          runtime: args.runtime,
          provider: args.provider,
          model: args.model,
          dimensions: args.dimensions,
          task: args.task ?? "document",
          batchSize: args.batchSize,
          normalize: args.normalize,
        },
        args.signal,
      );
    } finally {
      pool.release(workerId);
      noteWorkProgress("embed-pool");
    }
  }

  async close(): Promise<void> {
    if (this.embedPool) {
      await this.embedPool.shutdown();
      this.embedPool = undefined;
    }
  }

  async jsonExtract(
    source: string,
    output: string,
    chunkSize?: number,
  ): Promise<CommandPlan> {
    const args = ["--input", source, "--output", output];
    if (chunkSize !== undefined) args.push("--chunk-size", String(chunkSize));
    return await this.planScript("node", "json_extract.mjs", ...args);
  }

  private getEmbedPool(): PythonPool {
    if (!this.embedPool) {
      const size = Math.max(
        1,
        Number.parseInt(process.env.WORKER_PYTHON_POOL_SIZE ?? "2", 10) || 2,
      );
      const scriptPath = path.join(this.scriptsDir, "embed_text.py");
      this.embedPool = createPool(scriptPath, size, {
        binary: this.pythonBinary,
        args: ["--stdio-server"],
        env: buildAllowlistedEnv({
          defaultAllowlist: defaultPythonPoolEnvAllowlist,
          allowlistEnvVar: "DOCSLURP_PYTHON_POOL_ENV_ALLOWLIST",
          overrides: {
            PATH: `${this.venvBin}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        }),
      });
    }

    return this.embedPool;
  }

  async videoScan(source: string, duration: number, fps: number): Promise<CommandPlan> {
    const plan = await this.planScript("python3", "video_scan.py", "--source", source, "--duration", String(duration), "--fps", String(fps));
    plan.timeoutMs = 300000;
    return plan;
  }

  private async planScript(
    binary: string,
    script: string,
    ...args: string[]
  ): Promise<CommandPlan> {
    const resolvedBinary = binary === "python3" ? this.pythonBinary : binary;
    const scriptPath = path.join(this.scriptsDir, script);
    const plan = await this.plan(resolvedBinary, scriptPath, ...args);

    try {
      await access(scriptPath);
      return plan;
    } catch {
      return { ...plan, available: false };
    }
  }

  private async planDocumentTool(
    invocation: DocumentToolInvocation,
  ): Promise<CommandPlan> {
    const planned = planDocumentToolInvocation(invocation);
    return await this.plan(planned.binary, ...planned.args);
  }

  private async isAvailable(binary: string): Promise<boolean> {
    // Commands run in a remote VM: a bare tool name is available when the VM image reports it (the startup probe), never
    // because the worker host happens to have it on its PATH (validation N7).
    const vm = registeredParserSandbox();
    if (vm?.isolation.location === "remote" && vm.tools && !binary.includes(path.sep)) return vm.tools.includes(binary);
    if (binary.includes(path.sep)) {
      try {
        await access(binary);
        return true;
      } catch {
        return false;
      }
    }

    const paths = (process.env.PATH ?? "").split(path.delimiter);
    for (const base of [this.venvBin, ...paths]) {
      if (!base) {
        continue;
      }
      try {
        await access(path.join(base, binary));
        return true;
      } catch {}
    }
    return false;
  }

  private async acquireSession(): Promise<{ session: SandboxSession; release(): Promise<void> }> {
    const scope = sandboxScopeStorage.getStore();
    if (scope) return { session: await scope.get(), release: async () => {} };
    // Outside an activity scope (CLIs, tests): one short-lived session per command.
    const open = this.openSession
      ? (id: string) => this.openSession!(id)
      : async (id: string) => {
          const { provider, config } = await defaultParserSandbox();
          return provider.openSession(config, { activityId: id });
        };
    const session = await open("command");
    return { session, release: () => session.close() };
  }

  /**
   * Scratch and writable inputs come from the provider config when it declares them, else from
   * the shared env vars. A runner with its own opener never initializes a provider just for this.
   */
  private async sandboxPathConfig(): Promise<{ scratchRoot: string; writablePaths: string[] }> {
    const sandbox = registeredParserSandbox() ?? (this.openSession ? undefined : await defaultParserSandbox());
    const config = sandbox?.config as { scratchRoot?: unknown; writablePaths?: unknown } | undefined;
    const scratchRoot =
      typeof config?.scratchRoot === "string"
        ? config.scratchRoot
        : process.env.DOCSLURP_PARSER_SANDBOX_ROOT?.trim() || DEFAULT_SCRATCH_ROOT;
    const writablePaths = Array.isArray(config?.writablePaths)
      ? (config.writablePaths as string[])
      : (process.env.DOCSLURP_PARSER_SANDBOX_WRITABLE_PATHS ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
    return { scratchRoot, writablePaths };
  }

  /**
   * Start a command through the activity's sandbox session. Vector-writer commands hold
   * backend credentials and run outside the sandbox. Callers must `release()` when done.
   */
  private sandboxedPdfContext(pages: number, profileKey: string | undefined): SandboxedPdfRunContext {
    const calibration = this.shardCalibration;
    return {
      pages,
      ...(calibration && profileKey ? { profile: () => calibration.profile(profileKey) } : {}),
      recordTiming: (timing) => recordShardTimingInContext(timing),
      onProgress: () => noteWorkProgress("command:vm-pdf-shard"),
    };
  }

  async launch(plan: CommandPlan, signal?: AbortSignal): Promise<LaunchedCommand> {
    await admitCommand();
    if (plan.sandboxedOcr) {
      const provider = requireSandboxedOcrProvider();
      const frames = plan.pages ?? plan.sandboxedOcr.maxFrames;
      // Ownership hints come from trusted run state; only the live SQL grant (authorizeCohort, its orgId) lets a provider
      // reuse a VM across jobs, and only within that organization.
      const context = currentPerfContext();
      const scope = context?.orgId && context.projectId && context.documentId && context.executionGeneration !== undefined
        ? { orgId: context.orgId, projectId: context.projectId, runId: context.runId, documentId: context.documentId, executionGeneration: context.executionGeneration }
        : null;
      const ocrContext = {
        ...(context?.orgId ? { tenantKey: context.orgId } : {}), ...(context?.documentId ? { affinityKey: context.documentId } : {}),
        ...(scope ? { authorizeCohort: () => authorizeComputeCohort(scope) } : {}),
        // Read lazily (a provider asks only when it needs it), cached per run, scoped to the run's own organization.
        ...(context?.orgId && context.runId ? { runBacklog: () => runBacklogHint({ orgId: context.orgId!, runId: context.runId }) } : {}),
        ...(context?.ocrQueuedPages !== undefined ? { documentQueuedPages: context.ocrQueuedPages } : {}),
      };
      return { remote: provider.run(plan.sandboxedOcr, signal, ocrContext), timeoutMs: provider.timeoutMs(frames), release: async () => {} };
    }
    if (plan.sandboxedPdf) {
      const provider = requireSandboxedPdfProvider();
      const pages = plan.pages ?? currentPerfContext()?.pageCount ?? 0;
      // The first pass already converted this document in a batch VM: serve that result instead of booting another VM.
      const served = await serveFirstPassResult(currentPerfContext(), plan.sandboxedPdf);
      if (served) {
        // A math batch's facts are accepted as a math run's again (council #467): grids unknown, unmapped glyphs read.
        const glyphs = firstPassResultGlyphs(currentPerfContext());
        return { remote: Promise.resolve(acceptSandboxedPdfResult(plan.sandboxedPdf, served, pages, { glyphs })), timeoutMs: provider.timeoutMs(pages), release: async () => {} };
      }
      // The provider shards long documents itself and notes progress as shards finish.
      return {
        remote: provider.run(plan.sandboxedPdf, this.sandboxedPdfContext(pages, provider.shardProfile?.key), signal)
          .then((result) => {
            const accepted = acceptSandboxedPdfResult(plan.sandboxedPdf!, result, pages);
            // The text pool member that served it (the pool stamps failovers; a single provider is its own member).
            const poolMemberId = result.poolMemberId ?? poolMemberForBackend("text", provider.id)?.id;
            noteSandboxedPdfPoolMember(plan.sandboxedPdf!, poolMemberId);
            // A failover pool records its own serves; a single provider's is recorded here.
            if (!result.poolMemberId) recordPoolServed("text", poolMemberId ?? null, Math.max(1, pages));
            return poolMemberId ? { ...accepted, poolMemberId } : accepted;
          }, (error: unknown) => {
            // A failed job may still hand back the shards that finished (`error.figures`): kept for the stage to store.
            noteSalvagedFigures(plan.sandboxedPdf!, error, pages);
            throw error;
          }),
        timeoutMs: provider.timeoutMs(pages),
        release: async () => {},
      };
    }
    if (isVectorBackendCommand(plan.args, this.scriptsDir)) {
      const env = buildCommandEnv({ plan, venvBin: this.venvBin, isVectorBackend: true });
      // Trusted code that holds backend credentials, not a parser: a process group is enough.
      const child = spawnContained(plan.binary, plan.args, { env, containment: "process-group" });
      return { child, supervised: superviseCommand(plan, child, signal), release: async () => {} };
    }
    const { scratchRoot, writablePaths } = await this.sandboxPathConfig();
    const pages = plan.pages ?? currentPerfContext()?.pageCount;
    const command = buildSandboxCommand({
      plan,
      venvBin: this.venvBin,
      scriptsDir: this.scriptsDir,
      scratchRoot,
      configuredWritablePaths: writablePaths,
      limits: {
        timeoutMs: plan.timeoutMs ?? resolveCommandTimeoutMs(pages),
        ...(this.commandRssBudgetKb ? { rssBudgetMb: Math.round(this.commandRssBudgetKb / 1024) } : {}),
        ...(plan.maxOutputBytes !== undefined ? { maxOutputBytes: plan.maxOutputBytes } : {}),
      },
    });
    const { session, release } = await this.acquireSession();
    try {
      // Every command that runs in a sandbox session (Poppler, Doppler, pandoc, image tasks, guest scripts) passes here,
      // so the VM-only floor is enforced per command, not only when the process's provider was chosen at startup. The
      // sandboxed PDF and OCR providers above are remote jobs by contract and do not use a session.
      const vmOnly = plan.requiresVm || vmOnlyParsing();
      if (vmOnly) assertVmSession(session, plan);
      if (session.spawn && !vmOnly) {
        assertProcessTeardown(session);
        assertUnixSocketFilter(session, command);
        const child = session.spawn(command);
        const containment = containmentOf(child);
        if (containment !== "pid-namespace" && !(containment && allowsUnisolated(session))) {
          const refusal = new SandboxPolicyError(
            `parser sandbox provider '${session.providerId}' started a command ` +
              `${containment ? `with ${containment} containment instead of a PID namespace` : "without process containment"}; refusing to run it`,
          );
          await stopRefusedChild(plan, child, containment !== undefined, refusal);
        }
        return { child, supervised: superviseCommand(plan, child, signal), release };
      }
      if (session.run) {
        // Only a remote session (its own VM, terminated with the activity) may skip process
        // containment and the socket filter; a local provider offering `run` would run unchecked.
        if (session.isolation.location !== "remote") {
          throw new SandboxPolicyError(
            `parser sandbox provider '${session.providerId}' offers run() but is not remote; refusing to run a command it does not contain`,
          );
        }
        const documentId = currentPerfContext()?.documentId;
        let onStart!: () => void;
        const started = new Promise<void>((resolve) => (onStart = resolve));
        // Bound to this stage's context: a pooled VM's idle time is recorded in this stage's ledger when the VM is reaped.
        // That time follows the VM, not this document: the time after a pooled VM's last command is stage-level, so it is
        // recorded without naming a document (recordRemoteUsage `stageLevel`).
        const recordUsage = AsyncResource.bind((event: UsageEvent) => recordRemoteUsage(event, { stageLevel: true }));
        // The run's organization travels with every remote command: a scanner session runs only its own organization's.
        const orgId = currentPerfContext()?.orgId;
        const remote = session.run({ ...command, ...(documentId ? { affinityKey: documentId } : {}), ...(orgId ? { tenantKey: orgId } : {}) }, signal, { onStart, recordUsage });
        if (!session.reportsStart) return { remote, timeoutMs: command.limits.timeoutMs, release };
        void remote.then(onStart, onStart); // a run that settles without admission (closed, aborted) ends the wait
        return { remote, timeoutMs: command.limits.timeoutMs, release, started };
      }
      throw new Error(`Sandbox session '${session.providerId}' offers neither spawn nor run`);
    } catch (error) {
      await release();
      throw error;
    }
  }

  /**
   * Await a remote run in place of the local monitor: report progress to the stall watchdog
   * while it is pending (up to its time limit), record the provider's usage event in the
   * caller's usage scope, and apply the same output cap as local commands.
   */
  async settleRemote(
    plan: CommandPlan,
    launched: { remote: Promise<SandboxResult>; timeoutMs: number; started?: Promise<void> },
    metricPrefix = "command",
  ): Promise<SandboxResult> {
    const startedAt = Date.now();
    // The command's time limit runs from its admission: while the provider queues it (another command holds the VM),
    // it is healthy and waiting, and the stall watchdog must not fire on it (recheck Q #4).
    let windowStart: number | null = launched.started ? null : startedAt;
    void launched.started?.then(() => { windowStart = Date.now(); });
    // Bound to this stage's async context so the note reaches its progress tracker.
    const progress = setInterval(AsyncResource.bind(() => {
      if (windowStart !== null && Date.now() - windowStart > launched.timeoutMs) clearInterval(progress);
      else noteWorkProgress(`command${windowStart === null ? "-queued" : ""}:${path.basename(plan.binary)}`);
    }), REMOTE_PROGRESS_INTERVAL_MS);
    progress.unref();
    let result: SandboxResult;
    try {
      result = await launched.remote;
    } catch (error) {
      if (error instanceof SandboxRunError && error.usage) recordRemoteUsage(error.usage);
      noteSandboxInfrastructureError(error);
      throw error;
    } finally {
      clearInterval(progress);
    }
    if (result.usage) recordRemoteUsage(result.usage);
    noteWorkProgress(`command-exit:${path.basename(plan.binary)}`);
    const context = currentPerfContext();
    if (context) {
      const metadata = { binary: plan.binary, exitCode: result.exitCode, measurement: "provider-reported" };
      const tags = ["process", "subprocess", "remote", context.scope];
      pushPerfMetric({ metric: `${metricPrefix}-duration`, value: Date.now() - startedAt, unit: "ms", tags, metadata });
      if (result.cpuSeconds !== undefined) {
        const cpuMetadata = { ...metadata, measurement: result.cpuSecondsMeasurement ?? metadata.measurement };
        pushPerfMetric({ metric: `${metricPrefix}-cpu-time`, value: roundMetric(result.cpuSeconds), unit: "second", tags, metadata: cpuMetadata });
      }
      if (result.peakRssKb !== undefined) {
        pushPerfMetric({
          metric: `${metricPrefix}-rss-peak`,
          value: roundMetric(result.peakRssKb / 1024),
          unit: "mb",
          tags,
          metadata,
        });
      }
    }
    const maxOutputBytes = readPositiveNumber(process.env.WORKER_COMMAND_MAX_OUTPUT_BYTES) ?? DEFAULT_MAX_COMMAND_OUTPUT_BYTES;
    for (const stream of ["stdout", "stderr"] as const) {
      if (Buffer.byteLength(result[stream]) > maxOutputBytes) {
        throw new Error(`${plan.binary} ${stream} exceeded ${maxOutputBytes} bytes`);
      }
    }
    return result;
  }

  private startCommandMonitor(
    plan: CommandPlan,
    child: ReturnType<typeof spawn>,
    supervised: SupervisedChild,
    options?: { metricPrefix?: string },
  ) {
    const context = currentPerfContext();
    const startedAt = Date.now();
    const sampleEveryMs = 250;
    const pid = child.pid;
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    let peakCpuPercent = 0;
    let peakRssKb = 0;
    let peakProcessCount = 0;
    let budgetError: Error | null = null;
    // Wall-clock budget (OP-08): pages x per-page, hard max. A hung parser is
    // killed and fails as hung work instead of holding the slot for hours.
    const pages = plan.pages ?? context?.pageCount;
    const timeoutMs = plan.timeoutMs ?? resolveCommandTimeoutMs(pages);
    let timeoutError: Error | null = null;
    const wallClockTimer = pid
      ? setTimeout(() => {
          if (finished || budgetError) return;
          timeoutError = new HungWorkError(
            "command-timeout",
            `${path.basename(plan.binary)} exceeded its ${Math.round(timeoutMs / 1000)} s wall-clock budget ` +
              `(${pages ?? "unknown"} pages)`,
          );
          console.error(
            `[worker-command] status=timeout binary=${plan.binary} timeout_ms=${timeoutMs} pages=${pages ?? "unknown"} pid=${pid}`,
          );
          // The same verified teardown as an abort: TERM, then KILL, settling once all of it is gone.
          supervised.terminate(timeoutError);
        }, timeoutMs)
      : undefined;
    wallClockTimer?.unref?.();
    const metricPrefix = options?.metricPrefix ?? "command";
    const commandKey = plan.binary;
    const cold = !this.warmedCommands.has(commandKey);
    let sampledCpuSeconds = 0;
    let sampledMemoryGbSeconds = 0;
    let lastSampleAt = startedAt;

    const sample = async () => {
      if (!pid) {
        return;
      }
      const snapshot = await inspectProcessTree(pid);
      if (!snapshot) {
        return;
      }
      const sampledAt = Date.now();
      const elapsedSeconds = Math.max(0, sampledAt - lastSampleAt) / 1000;
      sampledCpuSeconds += (snapshot.cpuPercent / 100) * elapsedSeconds;
      sampledMemoryGbSeconds +=
        ((snapshot.rssKb * 1024) / 1024 ** 3) * elapsedSeconds;
      lastSampleAt = sampledAt;
      peakCpuPercent = Math.max(peakCpuPercent, snapshot.cpuPercent);
      // A subprocess burning CPU is progress; a deadlocked one is not.
      if (snapshot.cpuPercent >= 1) noteWorkProgress(`command:${path.basename(plan.binary)}`);
      peakRssKb = Math.max(peakRssKb, snapshot.rssKb);
      peakProcessCount = Math.max(peakProcessCount, snapshot.processCount);

      if (
        this.commandRssBudgetKb &&
        snapshot.rssKb > this.commandRssBudgetKb &&
        budgetError === null
      ) {
        budgetError = new Error(
          `${plan.binary} exceeded subprocess RSS budget ` +
            `(${formatMemoryMb(snapshot.rssKb)} MiB > ${formatMemoryMb(this.commandRssBudgetKb)} MiB)`,
        );
        console.error(
          `[worker-memory] status=budget-exceeded binary=${plan.binary} ` +
            `rss_mb=${formatMemoryMb(snapshot.rssKb)} limit_mb=${formatMemoryMb(this.commandRssBudgetKb)} ` +
            `pid=${pid} args=${JSON.stringify(plan.args)}`,
        );
        supervised.terminate(budgetError, { immediate: true });
      }
    };

    if (pid) {
      void sample();
      timer = setInterval(() => {
        void sample();
      }, sampleEveryMs);
    }

    return {
      peekBudgetError: () => budgetError ?? timeoutError,
      finish: (exitCode?: number | null) => {
        if (finished) {
          return budgetError ?? timeoutError;
        }
        finished = true;
        if (timer) {
          clearInterval(timer);
        }
        if (wallClockTimer) clearTimeout(wallClockTimer);
        noteWorkProgress(`command-exit:${path.basename(plan.binary)}`);
        this.warmedCommands.add(commandKey);
        if (!context) {
          return budgetError ?? timeoutError;
        }
        const durationMs = Date.now() - startedAt;
        const durationSeconds = durationMs / 1000;
        const cpuSeconds =
          sampledCpuSeconds > 0
            ? sampledCpuSeconds
            : Math.min(durationSeconds, 0.005);
        const memoryGbSeconds =
          sampledMemoryGbSeconds > 0
            ? sampledMemoryGbSeconds
            : ((peakRssKb * 1024) / 1024 ** 3) * durationSeconds;
        const deploymentProfile = resolveWorkerDeploymentProfile();
        pushPerfMetric({
          metric: `${metricPrefix}-duration`,
          value: durationMs,
          unit: "ms",
          tags: ["process", "subprocess", context.scope],
          metadata: {
            binary: plan.binary,
            args: plan.args,
            pid: pid ?? null,
            exitCode: exitCode ?? null,
          },
        });
        pushPerfMetric({
          metric: `${metricPrefix}-cpu-time`,
          value: roundMetric(cpuSeconds),
          unit: "second",
          tags: [
            "process",
            "cpu",
            "subprocess",
            context.scope,
            cold ? "cold" : "warm",
          ],
          metadata: {
            binary: plan.binary,
            measurement: sampledCpuSeconds > 0 ? "sampled" : "startup-floor",
            deploymentProfile: deploymentProfile.id,
          },
        });
        pushPerfMetric({
          metric: `${metricPrefix}-memory-time`,
          value: roundMetric(memoryGbSeconds),
          unit: "gb-second",
          tags: [
            "process",
            "memory",
            "subprocess",
            context.scope,
            cold ? "cold" : "warm",
          ],
          metadata: {
            binary: plan.binary,
            measurement:
              sampledMemoryGbSeconds > 0 ? "sampled" : "peak-rss-proxy",
            deploymentProfile: deploymentProfile.id,
          },
        });
        pushUsageEvent(
          attributeToCurrentDocument(buildLocalComputeUsageEvent({
            metric: "parser-process",
            profile: deploymentProfile,
            costRollup: "included",
            observation: {
              cpuSeconds,
              memoryGbSeconds,
              wallTimeMs: durationMs,
              cold,
            },
            metadata: {
              binary: plan.binary,
              exitCode: exitCode ?? null,
              cpuMeasurement:
                sampledCpuSeconds > 0 ? "sampled" : "startup-floor",
              memoryMeasurement:
                sampledMemoryGbSeconds > 0 ? "sampled" : "peak-rss-proxy",
            },
          })),
        );
        if (peakCpuPercent > 0) {
          pushPerfMetric({
            metric: `${metricPrefix}-cpu-peak`,
            value: roundMetric(peakCpuPercent),
            unit: "percent",
            tags: ["process", "cpu", "subprocess", context.scope],
            metadata: {
              binary: plan.binary,
              args: plan.args,
            },
          });
        }
        if (peakRssKb > 0) {
          pushPerfMetric({
            metric: `${metricPrefix}-rss-peak`,
            value: peakRssKb,
            unit: "kb",
            tags: ["process", "memory", "rss", "subprocess", context.scope],
            metadata: {
              binary: plan.binary,
              args: plan.args,
            },
          });
        }
        if (peakProcessCount > 0) {
          pushPerfMetric({
            metric: `${metricPrefix}-process-count-peak`,
            value: peakProcessCount,
            unit: "count",
            tags: ["process", "subprocess", "fanout", context.scope],
            metadata: {
              binary: plan.binary,
              args: plan.args,
            },
          });
        }
        if (budgetError && this.commandRssBudgetKb) {
          pushPerfMetric({
            metric: `${metricPrefix}-rss-budget-exceeded`,
            value: peakRssKb || this.commandRssBudgetKb,
            unit: "kb",
            tags: ["process", "memory", "rss", "budget", context.scope],
            metadata: {
              binary: plan.binary,
              args: plan.args,
              budgetKb: this.commandRssBudgetKb,
              pid: pid ?? null,
              exitCode: exitCode ?? null,
            },
          });
        }
        return budgetError ?? timeoutError;
      },
    };
  }
}

function parsePsRow(
  line: string,
): { pid: number; ppid: number; rssKb: number; cpuPercent: number } | null {
  const parts = line.trim().split(/\s+/, 4);
  if (parts.length !== 4) {
    return null;
  }
  const pid = Number.parseInt(parts[0] ?? "", 10);
  const ppid = Number.parseInt(parts[1] ?? "", 10);
  const rssKb = Number.parseInt(parts[2] ?? "", 10);
  const cpuPercent = Number.parseFloat(parts[3] ?? "");
  if (
    !Number.isFinite(pid) ||
    !Number.isFinite(ppid) ||
    !Number.isFinite(rssKb) ||
    !Number.isFinite(cpuPercent)
  ) {
    return null;
  }
  return { pid, ppid, rssKb, cpuPercent };
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

type ProcessTreeSnapshot = ProcessSample & {
  pids: number[];
};

async function inspectProcessTree(
  rootPid: number,
): Promise<ProcessTreeSnapshot | null> {
  const procPlatform = platform();
  if (procPlatform !== "darwin" && procPlatform !== "linux") {
    return null;
  }

  return await new Promise((resolve) => {
    const ps = spawn("ps", ["-axo", "pid=,ppid=,rss=,%cpu="], {
      stdio: ["ignore", "pipe", "ignore"],
    });

    let stdout = "";
    ps.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    ps.on("error", () => resolve(null));
    ps.on("close", (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }

      const rows = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map(parsePsRow)
        .filter(
          (
            row,
          ): row is {
            pid: number;
            ppid: number;
            rssKb: number;
            cpuPercent: number;
          } => row !== null,
        );

      const descendants = new Set<number>([rootPid]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const row of rows) {
          if (!descendants.has(row.pid) && descendants.has(row.ppid)) {
            descendants.add(row.pid);
            changed = true;
          }
        }
      }

      let rssKb = 0;
      let cpuPercent = 0;
      let processCount = 0;
      for (const row of rows) {
        if (!descendants.has(row.pid)) {
          continue;
        }
        processCount += 1;
        rssKb += row.rssKb;
        cpuPercent += row.cpuPercent;
      }

      resolve(
        processCount > 0
          ? { rssKb, cpuPercent, processCount, pids: Array.from(descendants) }
          : null,
      );
    });
  });
}

/**
 * Untrusted parser work needs a provider that guarantees every process a command starts dies with it
 * (a PID namespace). Without one, a parser's descendant can outlive the command, its slot and its
 * scratch. Refuse loudly, unless this is the explicitly unisolated `none` mode.
 */
/**
 * The error a failed command rejects with. An unverified teardown always wins over whatever was
 * stopping the command (a timeout, a budget, a failed destination), so its slot stays poisoned;
 * that error rides along as its cause.
 */
function commandFailure(error: unknown, stopping: Error | null): Error {
  if (isCommandTeardownError(error)) {
    if (stopping && stopping !== error && error.cause === undefined) {
      Object.defineProperty(error, "cause", { value: stopping, configurable: true, writable: true });
    }
    return error;
  }
  return stopping ?? (error as Error);
}

/** Only provider none, with the explicit development override, may run parser work without a PID namespace. */
function allowsUnisolated(session: SandboxSession): boolean {
  return session.providerId === "none" && unsafeOverrideEnabled("DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED");
}

/**
 * Stop a child the runner refuses to run. It always ends in CommandTeardownError (cause: the
 * refusal): it was refused because its containment cannot prove that its processes are gone (a
 * setsid'd descendant leaves the process group, and an uncontained child has no group we own), so
 * root exit or an empty group proves nothing. Its slot is poisoned, its scratch is kept for the
 * sweep, and the worker's teardown circuit breaker counts it.
 */
async function stopRefusedChild(plan: CommandPlan, child: ChildProcess, contained: boolean, refusal: Error): Promise<never> {
  const label = path.basename(plan.binary);
  if (contained) {
    const supervised = superviseCommand(plan, child, undefined, `${label} was refused (${refusal.message}); its teardown cannot be proven`);
    supervised.terminate(refusal, { immediate: true });
    try {
      await supervised.done;
    } catch (error) {
      throw commandFailure(error, refusal);
    }
    // superviseChild never resolves an unprovable command; fail closed if that ever changes.
    const error = new CommandTeardownError(`${label} (refused) teardown could not be verified`, { cause: refusal });
    recordUnverifiedTeardown(error, `label=${label} containment=${containmentOf(child)}`, { attribution: commandAttribution() });
    throw error;
  }
  // Not ours to supervise: kill its group (if it was spawned detached) and itself, and wait (bounded) for its exit.
  let detail = "it was started without process containment, so no descendant of it can be proven gone";
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* not a group leader */
    }
    child.kill("SIGKILL");
    const { verifyMs } = teardownTimings();
    let timer: NodeJS.Timeout | undefined;
    const gone = await Promise.race([exited, new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), verifyMs)))]);
    clearTimeout(timer);
    if (!gone) detail = `it did not exit within ${verifyMs} ms of SIGKILL`;
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
  const error = new CommandTeardownError(`${label} (refused, uncontained) teardown could not be verified: ${detail}`, { cause: refusal });
  recordUnverifiedTeardown(error, `label=${label} pid=${child.pid} containment=none`, { attribution: commandAttribution() });
  throw error;
}

/**
 * Outside development a command runs only in a session of the audited remote VM provider (the same allowlist startup applies,
 * sandbox/policy.ts), and only through its `run`: a local session (bubblewrap, landlock, none, or any session a caller opened
 * with its own `openSession`) would start the parser on this host, beside the worker's secrets. Refused before a command is
 * spawned or its inputs staged (the session is already open, and is released), and logged; never a fallback to the host.
 * The refusal is also noted as a sandbox infrastructure failure: a stage that catches it and carries on without the
 * command's output still fails the activity, so a wiring mistake never completes a document on degraded output.
 */
function assertVmSession(session: SandboxSession, plan: CommandPlan): void {
  let refusal: unknown = null;
  try {
    assertSandboxPolicy({
      providerId: session.providerId,
      isolation: session.isolation,
      env: process.env,
      requireVm: plan.requiresVm,
    });
    if (!session.run) throw new SandboxPolicyError(`parser sandbox provider '${session.providerId}' offers no remote run; refusing to start a parser on the worker host`);
  } catch (error) {
    refusal = error;
  }
  if (refusal === null) return;
  console.error(
    `[parser-sandbox] status=refused provider=${JSON.stringify(session.providerId)} location=${session.isolation.location} reason=no-vm-boundary ` +
      `binary=${JSON.stringify(path.basename(plan.binary))} detail=${JSON.stringify(refusal instanceof Error ? refusal.message : String(refusal))}`,
  );
  const policy = refusal instanceof SandboxPolicyError ? refusal : new SandboxPolicyError(refusal instanceof Error ? refusal.message : String(refusal));
  // The worker's wiring, never the document: no strike (afterCommand unset), and the watching stage cannot swallow it.
  noteSandboxInfrastructureError(new SandboxInfrastructureError(policy.message, undefined, { cause: policy }));
  throw policy;
}

function assertProcessTeardown(session: SandboxSession): void {
  if (session.isolation.processes) return;
  if (allowsUnisolated(session)) return;
  console.error(
    `[parser-sandbox] status=refused provider=${session.providerId} reason=no-process-teardown ` +
      "detail=provider cannot guarantee a parser's descendants die with it",
  );
  throw new SandboxPolicyError(
    `parser sandbox provider '${session.providerId}' cannot guarantee that a command's processes die with it ` +
      "(no PID namespace); refusing untrusted parser work",
  );
}

/**
 * Binaries that may need a UNIX socket, so they run without the AF_UNIX filter (sandbox/seccomp.ts);
 * every other command gets it. Audited 2026-10-29 against every binary the runner plans:
 * - clamdscan talks to clamd over its LocalSocket.
 * - LibreOffice (soffice, soffice.bin, libreoffice, unoconv) uses one for its own IPC.
 * - Python interpreters and Python entry points (docling, xlsx2csv): asyncio's self-pipe
 *   and multiprocessing (forkserver, Manager, duplex Pipe) use socketpair(AF_UNIX).
 * - node: libuv's child-process stdio and IPC use socketpair(AF_UNIX).
 * Poppler, qpdf, pandoc, unrtf, catdoc, tiffcp and clamscan do not use one. A tool not
 * listed here gets the filter: add it only after checking that it needs a socket.
 */
const UNIX_SOCKET_CLIENTS = new Set([
  "clamdscan", "soffice", "soffice.bin", "libreoffice", "unoconv",
  "docling", "xlsx2csv", "node",
]);

/** Pandoc input formats the worker uses (extractMarkdown). */
export const PANDOC_READERS: ReadonlySet<string> = new Set(["docx", "odt", "rtf", "epub", "html", "markdown", "csv", "tsv", "latex"]);

export function needsUnixSockets(binary: string): boolean {
  const name = path.basename(binary);
  return UNIX_SOCKET_CLIENTS.has(name) || /^python[0-9.]*$/.test(name);
}

/** Commands that must not create a UNIX socket, unless the plan says otherwise. */
export function deniesUnixSockets(plan: Pick<CommandPlan, "binary" | "denyUnixSockets">): boolean {
  return plan.denyUnixSockets ?? !needsUnixSockets(plan.binary);
}

let warnedUnfilteredSockets = false;

/**
 * A local provider that cannot enforce the AF_UNIX filter (landlock, none) must not run a command
 * that asks for it: two such commands could meet on a socket and trip the teardown breaker, or
 * worse. bubblewrap filters with seccomp, landlock with landrun's socket scoping (>= 0.1.17). DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS=1 runs them anyway in development and
 * tests; anywhere else the worker refuses to start with it set (lib/unsafe-overrides.ts), and it has no effect here. Remote providers are exempt: their commands run in the
 * session's own VM, terminated with the activity, and never hold a worker-side teardown.
 */
export function assertUnixSocketFilter(session: Pick<SandboxSession, "providerId" | "filtersUnixSockets">, command: Pick<SandboxCommand, "binary" | "denyUnixSockets">): void {
  if (session.filtersUnixSockets) return;
  // Landlock must scope even parsers that need sockets to their own domain.
  if (session.providerId !== "landlock" && !command.denyUnixSockets) return;
  const requested = requestedUnsafeOverrides().includes("DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS");
  if (unsafeOverrideEnabled("DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS")) {
    if (!warnedUnfilteredSockets) {
      warnedUnfilteredSockets = true;
      console.warn(
        `[parser-sandbox] status=degraded provider=${session.providerId} reason=unfiltered-unix-sockets ` +
          "detail=DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS runs commands without the UNIX-socket filter; development only",
      );
    }
    return;
  }
  console.error(
    `[parser-sandbox] status=refused provider=${session.providerId} reason=no-unix-socket-filter ` +
      `binary=${path.basename(command.binary)}${requested ? " detail=opt-in refused outside development" : ""}`,
  );
  throw new SandboxPolicyError(
    `parser sandbox provider '${session.providerId}' cannot stop '${path.basename(command.binary)}' from creating UNIX sockets; ` +
      "refusing to run it (use bubblewrap)",
  );
}

/** How long a cancelled command output may take to finish destroying before the call gives up on it. */
const OUTPUT_CANCEL_GRACE_MS = 1_000;

/** After a successful exit, the least time a command's destination gets to finish (a final upload part). */
function outputFinishFloorMs(): number {
  return readPositiveNumber(process.env.WORKER_COMMAND_OUTPUT_FINISH_MS) ?? 60_000;
}

function abortReasonOf(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), { name: "AbortError" });
}

/** Supervise a launched child with its run and document ids attached to every teardown log line. */
function superviseCommand(plan: CommandPlan, child: ChildProcess, signal?: AbortSignal, unprovable?: string): SupervisedChild {
  return superviseChild(child, {
    label: path.basename(plan.binary),
    signal,
    ...(unprovable ? { unprovable } : {}),
    context: commandAttribution(),
  });
}

/** Who a command runs for, on every teardown log line and quarantine record. */
function commandAttribution(): Record<string, string | undefined> {
  const context = currentPerfContext();
  return {
    org_id: context?.orgId ?? undefined,
    project_id: context?.projectId,
    run_id: context?.runId,
    document_id: context?.documentId,
    stage: context?.stageName,
  };
}

/**
 * Before any parser command: an activity whose command teardown already failed gets that failure
 * (it ends as a non-retryable teardown), any other activity on a quarantined worker a retryable
 * WorkerQuarantinedError, and a document whose source is quarantined a QuarantinedSourceError.
 */
async function admitCommand(): Promise<void> {
  const latched = latchedTeardownError();
  if (latched) throw latched;
  assertTeardownBreakerClosed();
  await admitCommandSource();
}

export { resolveScriptsDir };

export function planDocumentToolInvocation(
  invocation: DocumentToolInvocation,
): Pick<CommandPlan, "binary" | "args"> {
  const fileArgIndexes = new Set(invocation.fileArgIndexes ?? []);
  const args = invocation.args.map((arg, index) =>
    fileArgIndexes.has(index) ? sanitizeDocumentToolFileArg(arg) : arg,
  );

  if (!invocation.supportsDoubleDash || fileArgIndexes.size === 0) {
    return { binary: invocation.binary, args };
  }

  const firstFileArgIndex = Math.min(...fileArgIndexes);
  if (
    !Number.isFinite(firstFileArgIndex) ||
    firstFileArgIndex < 0 ||
    firstFileArgIndex >= args.length
  ) {
    return { binary: invocation.binary, args };
  }

  if (args.slice(0, firstFileArgIndex + 1).includes("--")) {
    return { binary: invocation.binary, args };
  }

  return {
    binary: invocation.binary,
    args: [
      ...args.slice(0, firstFileArgIndex),
      "--",
      ...args.slice(firstFileArgIndex),
    ],
  };
}

export function sanitizeDocumentToolFileArg(arg: string): string {
  if (
    arg === "-" ||
    !arg.startsWith("-") ||
    path.isAbsolute(arg) ||
    /^[a-z][a-z0-9+.-]*:/i.test(arg)
  ) {
    return arg;
  }

  return `.${path.sep}${arg}`;
}

export function buildCommandEnv(args: {
  plan: CommandPlan;
  venvBin: string;
  isVectorBackend: boolean;
  env?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const env = buildAllowlistedEnv({
    defaultAllowlist: args.isVectorBackend
      ? [...defaultParserEnvAllowlist, ...vectorBackendEnvAllowlist]
      : defaultParserEnvAllowlist,
    allowlistEnvVar: "DOCSLURP_PARSER_ENV_ALLOWLIST",
    overrides: {
      PATH: `${args.venvBin}${path.delimiter}${args.env?.PATH ?? process.env.PATH ?? ""}`,
      ...(args.plan.bundleEnv ?? {}),
      ...(args.plan.pythonPath?.length ? { PYTHONPATH: args.plan.pythonPath.join(path.delimiter) } : {}),
    },
    sourceEnv: args.env,
  });
  if (!args.isVectorBackend) stripNodeRuntimeEnv(env);
  return env;
}

/**
 * Parser commands (every guest that reads customer bytes) never get a `NODE_*` variable, whatever
 * `DOCSLURP_PARSER_ENV_ALLOWLIST` or a plan says (council r11 I2). Node acts on several of them before any guest code
 * runs: `NODE_OPTIONS` (`--require`, `--import`), `NODE_COMPILE_CACHE` (loads compiled code from a directory),
 * `NODE_PATH`. A guest can only refuse them after they have taken effect, so the host removes them. Parser commands run
 * without network, so `NODE_EXTRA_CA_CERTS` goes too.
 */
export function stripNodeRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("NODE_")) delete env[key];
  return env;
}

/** Provider-neutral description of a parser command: allowlisted env plus the paths it may read and write. */
/** The ClamAV definitions currently staged on this host, by the source files' name, size and mtime. */
let stagedDefinitions: { signature: string; staging: Promise<StagedClamDefinitions> } | null = null;
/** Users of each staged directory, and whether a newer staging replaced it (council W #8: removed only when unused). */
const stagedDefinitionUse = new Map<string, { refs: number; retired: boolean }>();

export interface StagedClamDefinitions {
  dir: string;
  files: string[];
  /** sha256 over the files' names and contents (the scanner snapshot's key). */
  hash: string;
  /** Done with the directory: a replaced one is removed once nobody uses it. Idempotent. */
  release: () => Promise<void>;
}

/** A staged directory is reused only while it is still the private, read-only copy this process made (council W #8). */
async function verifyStagedDefinitions(dir: string, names: string[], sourceDirectory: string): Promise<boolean> {
  try {
    const uid = process.getuid?.();
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700 || (uid !== undefined && info.uid !== uid)) return false;
    if ((await readdir(dir)).sort().join("\0") !== [...names].sort().join("\0")) return false;
    for (const name of names) {
      const file = await lstat(path.join(dir, name));
      const source = await stat(path.join(sourceDirectory, name));
      if (!file.isFile() || (file.mode & 0o777) !== 0o444 || (uid !== undefined && file.uid !== uid) || file.size !== source.size) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function removeIfUnused(dir: string): Promise<void> {
  const use = stagedDefinitionUse.get(dir);
  if (use && (!use.retired || use.refs > 0)) return;
  stagedDefinitionUse.delete(dir);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

function acquireStaged(staged: { dir: string; files: string[]; hash: string }): StagedClamDefinitions {
  const use = stagedDefinitionUse.get(staged.dir) ?? { refs: 0, retired: false };
  use.refs += 1;
  stagedDefinitionUse.set(staged.dir, use);
  let released = false;
  return {
    ...staged,
    release: async () => {
      if (released) return;
      released = true;
      use.refs -= 1;
      await removeIfUnused(staged.dir);
    },
  };
}

/**
 * Copy the named ClamAV definition files once into a private directory (mkdtemp, mode 0700, files 0444) named by their
 * content's sha256 plus a random suffix (real-Modal P1, council W #8), and reuse it while the host updater leaves them
 * unchanged and it still has that owner and those modes. A replaced directory is removed once no command still uses it
 * (each caller releases its copy). Only the signature databases travel, never host configuration or credentials.
 */
export async function stageClamDefinitions(directory: string): Promise<StagedClamDefinitions> {
  const names: string[] = [];
  const parts: string[] = [];
  let totalBytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^(?:main|daily|bytecode)\.(?:cvd|cld)$/.test(entry.name)) continue;
    const info = await stat(path.join(directory, entry.name));
    totalBytes += info.size;
    if (totalBytes > 512 * 1024 * 1024) throw new Error("ClamAV signature assets exceed transfer limit");
    names.push(entry.name);
    parts.push(`${entry.name}:${info.size}:${info.mtimeMs}`);
  }
  if (!names.length) throw new Error("ClamAV signature assets unavailable; refusing VM scan");
  names.sort();
  const signature = `${directory}|${parts.sort().join("|")}`;
  if (stagedDefinitions?.signature === signature) {
    const current = await stagedDefinitions.staging.catch(() => null);
    if (current && await verifyStagedDefinitions(current.dir, names, directory)) return acquireStaged(current);
  }
  const previous = stagedDefinitions;
  const staging = (async () => {
    const temporary = await mkdtemp(path.join(tmpdir(), "docslurp-clam-definitions-preparing-"));
    let dir: string;
    let digest: string;
    try {
      await chmod(temporary, 0o700);
      const hash = createHash("sha256");
      let copiedBytes = 0;
      for (const name of names) {
        const staged = path.join(temporary, name);
        await copyFile(path.join(directory, name), staged);
        await chmod(staged, 0o444);
        const info = await stat(staged);
        copiedBytes += info.size;
        if (copiedBytes > 512 * 1024 * 1024) throw new Error("ClamAV signature assets exceed transfer limit");
        hash.update(`${name}\0${info.size}\0`);
        for await (const chunk of createReadStream(staged)) hash.update(chunk as Buffer);
      }
      digest = hash.digest("hex");
      const suffix = temporary.slice(-6);
      dir = path.join(tmpdir(), `docslurp-clam-definitions-${digest}-${suffix}`);
      await rename(temporary, dir);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    stagedDefinitionUse.set(dir, { refs: 0, retired: false });
    return { dir, files: names.map((name) => path.join(dir, name)), hash: digest, release: async () => {} };
  })();
  stagedDefinitions = { signature, staging };
  const result = await staging;
  const old = await previous?.staging.catch(() => null);
  if (old && old.dir !== result.dir) {
    const use = stagedDefinitionUse.get(old.dir);
    if (use) use.retired = true;
    await removeIfUnused(old.dir);
  }
  return acquireStaged(result);
}

export function buildSandboxCommand(args: {
  plan: CommandPlan;
  venvBin: string;
  scriptsDir: string;
  scratchRoot: string;
  configuredWritablePaths: string[];
  limits: SandboxCommand["limits"];
  env?: NodeJS.ProcessEnv;
}): SandboxCommand {
  const paths = resolveCommandPaths({
    plan: args.plan,
    venvBin: args.venvBin,
    scratchRoot: args.scratchRoot,
    configuredWritablePaths: args.configuredWritablePaths,
    scriptsDir: args.scriptsDir,
  });
  const assetDir = args.plan.readOnlyAssetDir ? path.resolve(args.plan.readOnlyAssetDir) : null;
  const underAssets = (p: string) => assetDir !== null && (p === assetDir || p.startsWith(`${assetDir}${path.sep}`));
  return {
    binary: args.plan.binary,
    args: args.plan.args,
    env: buildCommandEnv({ plan: args.plan, venvBin: args.venvBin, isVectorBackend: false, env: args.env }),
    // Read-only assets are readable (local providers bind them) and never uploaded into the job tree (remote providers).
    readablePaths: assetDir ? [...paths.readablePaths.filter((p) => !underAssets(p)), assetDir] : paths.readablePaths,
    inputPaths: paths.inputPaths.filter((p) => !underAssets(p)),
    ...(assetDir ? { readOnlyAssetDir: assetDir } : {}),
    writablePaths: paths.writablePaths,
    limits: args.limits,
    ...(deniesUnixSockets(args.plan) ? { denyUnixSockets: true } : {}),
    ...(args.plan.requiresScanner ? { requiresScanner: true } : {}),
  };
}

/**
 * Record a remote provider's cost in the enclosing stage's usage ledger, tagged with its scope. Without a stage context
 * there is no ledger to hold it: the cost would vanish from `usage_events`, so it is logged loudly and counted
 * (`docslurp.usage.unrecorded`) for the provider-cost loss alert.
 *
 * The event also names the document whose stage code issued the command (`metadata.documentId`, attributeToCurrentDocument)
 * when the context is a single document's; that is a label on the measured event, never a split of it. `stageLevel` marks
 * cost that belongs to no one command (a pooled VM's idle and terminate time, delivered later through
 * `SandboxRunHooks.recordUsage`): it stays unattributed rather than land on whichever document ran last.
 */
export function recordRemoteUsage(usage: UsageEvent, options: { stageLevel?: boolean } = {}): void {
  const context = currentPerfContext();
  // A context without a usage ledger (an isolation-only context of a deferred activity) is as unrecorded as none.
  if (!context?.pushUsage) {
    console.error(
      `[usage-unrecorded] provider=${usage.provider} model=${usage.model} metric=${usage.metric} amount=${usage.amount} ` +
        `unit=${usage.unit} costCents=${usage.costCents}: remote usage outside a stage context has no usage ledger`,
    );
    // A sandbox meter carries its provider cost in metadata (costCents stays 0 on non-billable compute).
    const cents = Number(usage.costCents) || Number(usage.metadata?.providerCostCents) || 0;
    recordUnrecordedUsageTelemetry({ provider: usage.provider, model: usage.model, metric: usage.metric, costCents: cents, reason: "no-perf-context" });
    return;
  }
  const scoped = { ...usage, metadata: { ...usage.metadata, scope: context.scope, stage: context.stageName } };
  pushUsageEvent(options.stageLevel ? scoped : attributeToCurrentDocument(scoped));
}

export function isVectorBackendCommand(commandArgs: string[], scriptsDir: string): boolean {
  // Only trusted entrypoints receive backend credentials; input filenames are never capabilities.
  return ["vector_backend_write.py", "orama_write.mjs"].some((script) =>
    commandArgs[0] === path.join(scriptsDir, script));
}

/**
 * The verdict of a scan that exited 1. Encrypted-content alerts alone are "unscannable"; any other signature (malware, a
 * limit alert) is "infected" and reported in preference to an encryption alert. No signature at all stays "infected".
 */
export function clamDetection(stdout: string, stderr: string): { status: "infected" | "unscannable"; signature: string | null } {
  let encrypted: string | null = null;
  for (const { signature } of clamFoundLines(`${stdout}\n${stderr}`)) {
    if (!isClamEncryptedAlert(signature)) return { status: "infected", signature };
    encrypted ??= signature;
  }
  if (encrypted !== null) return { status: "unscannable", signature: encrypted };
  return { status: "infected", signature: parseClamSignature(stdout) ?? parseClamSignature(stderr) };
}

/**
 * A batched scan's output lines, grouped by the batch file each names (in `sources` order); null when any non-empty line
 * names no file of the batch, so no answer is ever attributed to the wrong file. A plain line is `<path>: OK` or
 * `<path>: <name> FOUND`; anything else (an ERROR line included) is a null entry, which leaves that file unsettled.
 */
export function batchScanLines(stdout: string, sources: readonly string[]): Array<Array<string | null>> | null {
  const grouped = sources.map((): Array<string | null> => []);
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    // The longest batch path the line starts with, followed by ": " (paths are this worker's own temporary names).
    let match = -1;
    for (const [i, source] of sources.entries()) {
      if (line.startsWith(`${source}: `) && (match < 0 || source.length > sources[match]!.length)) match = i;
    }
    if (match < 0) return null;
    const rest = line.slice(sources[match]!.length + 2);
    grouped[match]!.push(rest === "OK" || /^\S+ FOUND$/.test(rest) ? line : null);
  }
  return grouped;
}

export function parseClamSignature(output: string): string | null {
  for (const { signature } of clamFoundLines(output.trim())) return signature;
  return null;
}

/** clamdscan's config for the local daemon path (non-production). */
function localClamdConfigFile(): string {
  return process.env.DOCSLURP_CLAMAV_CLAMD_CONF?.trim() || "/etc/clamav/clamd.conf";
}

/** Verified policies of local daemons (clamd-policy.ts), process-wide. */
const localClamdPolicy = new ClamdPolicyCache();

/** Test hook: forget every verified daemon policy. */
export function resetLocalClamdPolicyCache(): void {
  localClamdPolicy.invalidate();
}

/**
 * One verification per config file (path and modification time), loaded signature version, daemon version and daemon
 * identity (localClamdSocketIdentity). A daemon whose identity cannot be read here is never cached: a unique key makes every
 * scan verify it again (prior council L3).
 */
async function localClamdPolicyKey(databaseUpdatedAt: string | null, daemonVersion = "unknown"): Promise<{ key: string; cacheable: boolean }> {
  const configFile = localClamdConfigFile();
  const mtime = await stat(configFile).then((info) => info.mtimeMs, () => "missing");
  const identity = await localClamdSocketIdentity(configFile);
  return { key: `${configFile}|${mtime}|${databaseUpdatedAt ?? "unknown"}|${identity ?? `uncached:${randomUUID()}`}|${daemonVersion}`, cacheable: identity !== null };
}

/**
 * The local daemon's identity, from operator-owned files (its config, the socket and /proc/net), never customer bytes: a
 * restarted daemon recreates its socket, so the identity changes.
 *
 * - `LocalSocket`: the socket file's inode and change time.
 * - `TCPSocket`: the inode of the listening socket on that port in /proc/net/tcp and tcp6 (`procNet`), which a restarted
 *   daemon also replaces. A daemon in another network namespace or on another host is not visible there: null.
 *
 * Null when no identity can be read (no socket configured, the socket missing, nothing listening here). Exported for tests.
 */
export async function localClamdSocketIdentity(configFile: string, procNet = "/proc/net"): Promise<string | null> {
  try {
    const config = (await readFile(configFile, "utf8")).slice(0, 256 * 1024);
    const socket = /^\s*LocalSocket\s+(\S+)/m.exec(config)?.[1];
    if (socket) {
      const info = await stat(socket);
      return `unix:${info.ino}:${info.ctimeMs}`;
    }
    const port = Number(/^\s*TCPSocket\s+(\d+)/m.exec(config)?.[1]);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null;
    const portHex = port.toString(16).toUpperCase().padStart(4, "0");
    const inodes: string[] = [];
    for (const table of ["tcp", "tcp6"]) {
      const text = await readFile(path.join(procNet, table), "utf8").catch(() => "");
      for (const line of text.split("\n").slice(1)) {
        const fields = line.trim().split(/\s+/);
        // sl local_address rem_address st ... inode (field 9); st 0A is LISTEN.
        if (fields.length > 9 && fields[1]?.endsWith(`:${portHex}`) && fields[3] === "0A" && /^[1-9]\d*$/.test(fields[9]!)) inodes.push(`${table}:${fields[1]}:${fields[9]}`);
      }
    }
    return inodes.length ? `tcp:${port}:${inodes.sort().join(",")}` : null;
  } catch {
    return null;
  }
}

export { quarantineScanSnapshotEnabled };

export interface ClamDefinitionsHeader {
  /** The daily signature version (the number `clamscan --version` prints second). */
  version: number;
  /** The daily signature time (`clamscan --version`'s date), epoch ms. */
  signatureTimeMs: number;
}

/** The definitions of the current scanner session (CommandRunner.withMalwareScanner). */
interface ScannerDefinitionsStore {
  header: ClamDefinitionsHeader;
  /** Warm reuse: take this document's lease on the shared scanner session (once). */
  pool?: (() => Promise<ScannerLease>) | undefined;
  /** Whether a detection name is in the loaded set or a known heuristic, checked on this host (council #602 r3 H1). */
  knownName: (name: string) => Promise<boolean>;
}
const scannerDefinitionsStorage = new AsyncLocalStorage<ScannerDefinitionsStore>();

/** The worker's shared scanner sessions (warm reuse), created on first use. */
let scannerPool: ScannerSessionPool | undefined;

/**
 * Worker shutdown, after activities drained: the shared scanner session takes no new document and closes once its last
 * one is done (its VMs are terminated). Call beside the parser sandbox provider's drain().
 */
export async function drainScannerPool(): Promise<void> {
  await scannerPool?.drain();
}

/** Tests only: forget the shared scanner pool (its sessions close when their documents are done). */
export async function resetScannerPoolForTests(): Promise<void> {
  const pool = scannerPool;
  scannerPool = undefined;
  await pool?.drain();
}

/** A host-side name check for one signature set; a failed index is rebuilt once per call (council #602 r3 L-2). */
function knownNameChecker(hash: string, dir: string): (name: string) => Promise<boolean> {
  return async (name) => {
    if (knownDetectionName(new Float64Array(0), name)) return true; // heuristics need no index
    let index: Float64Array;
    try {
      index = await signatureNameIndex(hash, dir);
    } catch {
      index = await signatureNameIndex(hash, dir);
    }
    return knownDetectionName(index, name);
  };
}

/** Detection-name indexes of staged signature sets, by set hash (the latest two). */
const signatureNameIndexes = new Map<string, Promise<Float64Array>>();

function signatureNameIndex(hash: string, dir: string): Promise<Float64Array> {
  let index = signatureNameIndexes.get(hash);
  if (!index) {
    const started = Date.now();
    index = (async () => {
      const files = (await readdir(dir)).filter((name) => /^(?:main|daily|bytecode)\.(?:cvd|cld)$/.test(name)).map((name) => path.join(dir, name));
      const hashes = await signatureNameHashes(files);
      console.log(`[quarantine] status=signature-names-indexed names=${hashes.length} ms=${Date.now() - started} signature_set=${hash.slice(0, 16)}`);
      return hashes;
    })();
    // A failed index is retried by the next session (its scans' detections are error verdicts meanwhile).
    index.catch(() => signatureNameIndexes.delete(hash));
    signatureNameIndexes.set(hash, index);
    while (signatureNameIndexes.size > 2) signatureNameIndexes.delete(signatureNameIndexes.keys().next().value!);
  }
  return index;
}

/** Whether signatures dated `signatureTimeMs` are within `maxAgeHours` (and not dated more than an hour ahead). */
export function signaturesWithinAge(signatureTimeMs: number, maxAgeHours: number, now = Date.now()): boolean {
  return Number.isFinite(signatureTimeMs) && signatureTimeMs <= now + 3_600_000 && now - signatureTimeMs <= maxAgeHours * 3_600_000;
}

/**
 * Parse a ClamAV database header: the first 512 bytes of a .cvd or .cld, `ClamAV-VDB:<built>:<version>:<signatures>:
 * <flevel>:<md5>:<dsig>:<builder>:<stime>`. `clamscan --version` prints the daily file's version and stime; these are
 * the worker's own signature files (freshclam's), never customer bytes. Null when malformed.
 */
export function parseClamDefinitionsHeader(header: Buffer | string): ClamDefinitionsHeader | null {
  const text = (typeof header === "string" ? header : header.subarray(0, 512).toString("latin1")).replace(/[\0 ]+$/, "");
  const fields = text.split(":");
  if (fields[0] !== "ClamAV-VDB" || fields.length < 9) return null;
  const version = Number(fields[2]);
  const stime = Number(fields[8]?.trim());
  if (!/^\d+$/.test(fields[2] ?? "") || !Number.isSafeInteger(version) || version <= 0) return null;
  if (!/^\d+$/.test(fields[8]?.trim() ?? "") || !Number.isSafeInteger(stime) || stime <= 0) return null;
  return { version, signatureTimeMs: stime * 1000 };
}

/**
 * The staged daily header ClamAV loads: of daily.cld and daily.cvd, the one with the higher version, as libclamav picks
 * it (council L3; a cld left behind next to a newer cvd must not pin the expected version to the old one). Throws when
 * none is staged or any staged daily header is malformed.
 */
export async function readClamDefinitionsHeader(files: readonly string[]): Promise<ClamDefinitionsHeader> {
  const dailies = files.filter((file) => path.basename(file) === "daily.cld" || path.basename(file) === "daily.cvd");
  if (!dailies.length) throw new Error("ClamAV daily signatures are not staged; refusing to scan");
  let newest: ClamDefinitionsHeader | undefined;
  for (const daily of dailies) {
    const handle = await open(daily, "r");
    try {
      const buffer = Buffer.alloc(512);
      const { bytesRead } = await handle.read(buffer, 0, 512, 0);
      const header = parseClamDefinitionsHeader(buffer.subarray(0, bytesRead));
      if (!header) throw new Error("ClamAV daily signature header is malformed; refusing to scan");
      if (!newest || header.version > newest.version) newest = header;
    } finally {
      await handle.close();
    }
  }
  return newest!;
}

/**
 * Oldest signature set a deployed worker may scan with, whatever the setting says.
 * Upstream publishes about once a day, so a 24-hour limit leaves a daily window
 * where the newest published set is already too old and no worker can start; 168
 * hours (seven days) also covers a holiday gap in publishing (none from 2026-11-25 to 2026-11-27). start-worker.sh and
 * unsafe-overrides.ts refuse a larger value at startup.
 */
export const MAX_DEPLOYED_SIGNATURE_AGE_HOURS = 168;

/** Deployed: a whole number from 1 to the cap, else the 24-hour default. A typo or an oversized value never selects the weakest limit. */
function deployedSignatureAgeHours(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (!/^[1-9][0-9]{0,2}$/.test(value)) return 24;
  const hours = Number(value);
  return hours <= MAX_DEPLOYED_SIGNATURE_AGE_HOURS ? hours : 24;
}

export function resolveMalwareScanPolicy(
  env: NodeJS.ProcessEnv = process.env,
): MalwareScanPolicy {
  return {
    requireDaemon: readBooleanFlag(
      env.DOCSLURP_CLAMAV_REQUIRE_DAEMON,
      false,
    ),
    // Fails closed by default everywhere; only an explicit development opt-in warns instead (#398).
    failOpenOnStaleDefinitions: unsafeOverrideEnabled("DOCSLURP_CLAMAV_FAIL_OPEN_ON_STALE_DB", env),
    maxSignatureAgeHours:
      isDevelopmentEnvironment(env)
        ? readPositiveNumber(env.DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS) ?? 24
        : deployedSignatureAgeHours(env.DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS),
    databaseDirectory: env.DOCSLURP_CLAMAV_DB_DIR?.trim() || "/var/lib/clamav",
  };
}

/** ClamAV reports the database version and signature timestamp from the scanner's own image. */
const CLAM_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * `clamscan --version`'s signature date (`Thu Nov  6 08:21:02 2026`), which the parser VM prints in UTC, as epoch ms; NaN
 * when malformed. Parsed explicitly as UTC: Date.parse reads it in the worker host's zone, so on a non-UTC host the date
 * landed hours in the future and every upload was quarantined as "definitions missing" (validation N6).
 */
export function parseClamSignatureDateUtc(text: string): number {
  const match = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text.trim());
  const month = match ? CLAM_MONTHS.indexOf(match[1]!) : -1;
  if (!match || month < 0) return NaN;
  return Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]));
}

export function parseClamVmDatabaseHealth(output: string, maxSignatureAgeHours: number): ClamDatabaseHealth {
  const parts = output.trim().split("/");
  const updatedAtMs = parts.length === 3 && /^ClamAV [0-9.]+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!) ? parseClamSignatureDateUtc(parts[2]!) : NaN;
  return assessClamDatabaseHealth({ maxSignatureAgeHours, entries: Number.isFinite(updatedAtMs) && updatedAtMs <= Date.now() + 3_600_000 ? [{ path: "parser-vm:clamav-signatures", updatedAtMs }] : [] });
}

export function assessClamDatabaseHealth(args: {
  maxSignatureAgeHours: number;
  entries: Array<{ path: string; updatedAtMs: number }>;
  nowMs?: number;
}): ClamDatabaseHealth {
  if (args.entries.length === 0) {
    return {
      status: "missing",
      updatedAt: null,
      ageHours: null,
      source: null,
    };
  }

  const newest = [...args.entries].sort(
    (left, right) => right.updatedAtMs - left.updatedAtMs,
  )[0];

  if (
    !newest ||
    !Number.isFinite(newest.updatedAtMs) ||
    newest.updatedAtMs <= 0
  ) {
    return {
      status: "unknown",
      updatedAt: null,
      ageHours: null,
      source: newest?.path ?? null,
    };
  }

  const nowMs = args.nowMs ?? Date.now();
  const ageHours = roundMetric(
    Math.max(0, nowMs - newest.updatedAtMs) / 3_600_000,
  );
  return {
    status: ageHours > args.maxSignatureAgeHours ? "stale" : "fresh",
    updatedAt: new Date(newest.updatedAtMs).toISOString(),
    ageHours,
    source: newest.path,
  };
}

function inspectClamDatabaseHealth(
  policy: MalwareScanPolicy,
): ClamDatabaseHealth {
  try {
    const entries = readdirSync(policy.databaseDirectory, {
      withFileTypes: true,
    })
      .filter(
        (entry) => entry.isFile() && /\.(?:cld|cvd|inc)$/i.test(entry.name),
      )
      .map((entry) => {
        const resolvedPath = path.join(policy.databaseDirectory, entry.name);
        return {
          path: resolvedPath,
          updatedAtMs: statSync(resolvedPath).mtimeMs,
        };
      });

    return assessClamDatabaseHealth({
      maxSignatureAgeHours: policy.maxSignatureAgeHours,
      entries,
    });
  } catch {
    return {
      status: "missing",
      updatedAt: null,
      ageHours: null,
      source: null,
    };
  }
}

function describeClamDatabaseHealth(
  health: ClamDatabaseHealth,
  maxAgeHours: number,
): string | null {
  if (health.status === "missing") {
    return "clamav signature database is missing";
  }
  if (health.status === "stale") {
    return `clamav signature database is stale (${health.ageHours ?? "unknown"} hours old, max ${maxAgeHours})`;
  }
  return null;
}

/** Run `plan` with an unpacked vendor bundle readable and its site-packages importable. */
export function withVendorBundle(plan: CommandPlan, bundle: InstalledVendorBundle): CommandPlan {
  return {
    ...plan,
    bundleRoots: [...new Set([...(plan.bundleRoots ?? []), bundle.root])],
    pythonPath: [...new Set([...(plan.pythonPath ?? []), bundle.sitePackages])],
    bundleEnv: { ...(plan.bundleEnv ?? {}), ...bundle.env },
  };
}

function isPythonPlan(plan: CommandPlan): boolean {
  return /^python(\d+(\.\d+)?)?$/.test(path.basename(plan.binary)) || plan.args.some((arg) => arg.endsWith(".py"));
}

export function resolveVenvBin(explicitVenv?: string): string {
  if (explicitVenv) {
    return path.join(explicitVenv, "bin");
  }

  const candidates = [
    path.join(process.cwd(), ".venv", "bin"),
    path.join(process.cwd(), "..", ".venv", "bin"),
  ];

  return (
    candidates.find((candidate) =>
      existsSync(path.join(candidate, "python3")),
    ) ?? candidates[0]
  );
}

export function resolveCommandRssBudgetMb(args: {
  explicitMb?: number | null;
  cgroupLimitMb?: number | null;
}): number | null {
  if (args.explicitMb && args.explicitMb > 0) {
    return args.explicitMb;
  }

  if (!args.cgroupLimitMb || args.cgroupLimitMb <= 0) {
    return null;
  }

  return Math.max(1024, Math.floor(args.cgroupLimitMb * 0.6));
}

export function resolveContainerMemoryLimitMb(args: {
  cgroupLimitRaw?: string | null;
  meminfoRaw?: string | null;
}): number | null {
  const cgroupBytes = parseMemoryLimitBytes(args.cgroupLimitRaw ?? "");
  if (cgroupBytes !== null) {
    return Math.floor(cgroupBytes / (1024 * 1024));
  }

  const memTotalKb = parseMemTotalKb(args.meminfoRaw ?? "");
  if (memTotalKb !== null) {
    return Math.floor(memTotalKb / 1024);
  }

  return null;
}

function detectContainerMemoryLimitMb(): number | null {
  for (const candidate of [
    "/sys/fs/cgroup/memory.max",
    "/sys/fs/cgroup/memory/memory.limit_in_bytes",
  ]) {
    try {
      const resolved = resolveContainerMemoryLimitMb({
        cgroupLimitRaw: readFileSync(candidate, "utf8"),
      });
      if (resolved !== null) {
        return resolved;
      }
    } catch {}
  }

  try {
    return resolveContainerMemoryLimitMb({
      meminfoRaw: readFileSync("/proc/meminfo", "utf8"),
    });
  } catch {}

  return null;
}

function parseMemoryLimitBytes(raw: string): number | null {
  if (!raw || raw === "max") {
    return null;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }

  if (parsed > 9_000_000_000_000_000) {
    return null;
  }

  return parsed;
}

function parseMemTotalKb(raw: string): number | null {
  const match = raw.match(/^MemTotal:\s+(\d+)\s+kB$/m);
  if (!match) {
    return null;
  }

  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }

  return parsed;
}

function readPositiveNumber(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function readBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) {
    return fallback;
  }

  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return fallback;
}

function formatMemoryMb(rssKb: number): number {
  return roundMetric(rssKb / 1024);
}
