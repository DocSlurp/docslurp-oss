import { AsyncResource } from "node:async_hooks";
import type { MalwareScanResult } from "../tools/runner.js";

/**
 * One malware scan command for several files of a run (DOCSLURP_QUARANTINE_SCAN_BATCH, default on).
 *
 * The quarantine stage checks a run's documents a few at a time; each used to send its own scan command to the shared
 * scanner session (one lease, one staging, one clamdscan exec, one integrity probe per file). The batcher collects the
 * scans that arrive within `windowMs` of each other, up to `maxFiles`, and sends them as one command
 * (CommandRunner.scanForMalwareBatch), which returns each file only its own verdict and scans on its own any file the
 * batch did not settle exactly. A batcher belongs to one stage run, so every file it holds is the same run's (one
 * organization). Files larger than `maxFileBytes` are scanned on their own.
 */
export interface ScanBatchSettings {
  enabled: boolean;
  maxFiles: number;
  windowMs: number;
  maxFileBytes: number;
}

function bounded(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw?.trim() ?? "";
  if (!/^\d{1,9}$/.test(value)) return fallback;
  const number = Number(value);
  return number >= min && number <= max ? number : fallback;
}

/**
 * DOCSLURP_QUARANTINE_SCAN_BATCH (`on` by default; `off`, `0`, `false` or `no` scans every file in its own command),
 * DOCSLURP_QUARANTINE_SCAN_BATCH_MAX (files per command, 2 to 128, default 32), DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS
 * (how long the first scan waits for others, 0 to 5000, default 250) and DOCSLURP_QUARANTINE_SCAN_BATCH_MAX_MIB (largest
 * file a batch takes, 1 to 1024, default 32).
 */
export function quarantineScanBatchSettings(env: NodeJS.ProcessEnv = process.env): ScanBatchSettings {
  const raw = env.DOCSLURP_QUARANTINE_SCAN_BATCH?.trim().toLowerCase();
  return {
    enabled: !(raw === "off" || raw === "0" || raw === "false" || raw === "no"),
    maxFiles: bounded(env.DOCSLURP_QUARANTINE_SCAN_BATCH_MAX, 32, 2, 128),
    windowMs: bounded(env.DOCSLURP_QUARANTINE_SCAN_BATCH_WINDOW_MS, 250, 0, 5000),
    maxFileBytes: bounded(env.DOCSLURP_QUARANTINE_SCAN_BATCH_MAX_MIB, 32, 1, 1024) * 1024 * 1024,
  };
}

/**
 * DOCSLURP_QUARANTINE_CONCURRENCY (1 to 64): documents the quarantine stage checks at once, and so the most files one scan
 * batch can gather. Unset or invalid (logged once) it is `fallback`, the run's document concurrency
 * (WORKER_DOC_CONCURRENCY). Decoupled from that so scan batches (up to DOCSLURP_QUARANTINE_SCAN_BATCH_MAX files) can
 * fill while the heavier stages stay at their own concurrency.
 */
export function quarantineConcurrency(fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOCSLURP_QUARANTINE_CONCURRENCY?.trim();
  if (!raw) return fallback;
  if (/^\d{1,2}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 64) return Number(raw);
  if (!warnedConcurrency.has(raw)) {
    warnedConcurrency.add(raw);
    console.warn(`[quarantine] ALERT invalid DOCSLURP_QUARANTINE_CONCURRENCY=${JSON.stringify(raw.slice(0, 20))} (1 to 64); using ${fallback}`);
  }
  return fallback;
}
const warnedConcurrency = new Set<string>();

/** Files per scan command: never more than the stage runs at once (or the run's documents), never fewer than 2. */
export function quarantineBatchMaxFiles(batchMax: number, concurrency: number, documentCount?: number): number {
  const active = documentCount === undefined ? concurrency : Math.min(concurrency, documentCount);
  return Math.min(batchMax, Math.max(2, active));
}

export type BatchScan = (items: Array<{ source: string; budgetMs?: number }>) => Promise<MalwareScanResult[]>;

interface Pending {
  item: { source: string; budgetMs?: number };
  enqueuedAt: number;
  resolve: (result: MalwareScanResult) => void;
  reject: (error: unknown) => void;
  runInContext: <T>(fn: () => T) => T;
  cleanup?: () => void;
}

export class MalwareScanBatcher {
  private pending: Pending[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly scanMany: BatchScan, private readonly settings: Pick<ScanBatchSettings, "maxFiles" | "windowMs">) {}

  /**
   * This file's own verdict, from the batch it joins. The batch is sent from the async context of the scan that fills it
   * or, after the window, of the scan that opened it: either one is a document of this run inside its scanner context.
   * If `signal` aborts while the entry is still pending (pre-flush), it is removed and rejected immediately without
   * entering a shared batch; once flushed, the in-flight batch settles safely without breaking sibling files.
   */
  scan(source: string, budgetMs?: number, signal?: AbortSignal): Promise<MalwareScanResult> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    }
    return new Promise<MalwareScanResult>((resolve, reject) => {
      const entry: Pending = {
        enqueuedAt: performance.now(),
        item: { source, ...(budgetMs === undefined ? {} : { budgetMs }) },
        resolve,
        reject,
        runInContext: AsyncResource.bind(<T>(fn: () => T) => fn())
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.pending.indexOf(entry);
          if (idx < 0) return;
          this.pending.splice(idx, 1);
          if (this.pending.length === 0 && this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
          }
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        };
        entry.cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.push(entry);
      if (this.pending.length >= this.settings.maxFiles) this.flush();
      else this.timer ??= setTimeout(() => this.flush(), this.settings.windowMs);
    });
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending.splice(0, this.settings.maxFiles);
    for (const entry of batch) entry.cleanup?.();
    if (this.pending.length) this.timer = setTimeout(() => this.flush(), this.settings.windowMs);
    if (!batch.length) return;
    const sent = performance.now();
    void (async () => {
      try {
        // Run inside the first surviving entry's async context so a pre-flush abort of the timer opener never runs
        // scanMany inside an exited scanner-definitions AsyncLocalStorage.
        const results = await batch[0]!.runInContext(() => this.scanMany(batch.map((entry) => entry.item)));
        // One verdict per file, in order: anything else is an internal error, never a verdict for some other file.
        if (results.length !== batch.length) throw new Error(`batched scan returned ${results.length} verdicts for ${batch.length} files`);
        // Each caller's own wait and the batch size ride on its own copy of its own verdict.
        batch.forEach((entry, index) => {
          const result = results[index]!;
          entry.resolve({ ...result, timings: { batchSize: batch.length, ...result.timings, batchWaitMs: Math.max(0, Math.round(sent - entry.enqueuedAt)) } });
        });
      } catch (error) {
        for (const entry of batch) entry.reject(error);
      }
    })();
  }
}
