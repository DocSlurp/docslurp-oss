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

export type BatchScan = (items: Array<{ source: string; budgetMs?: number }>) => Promise<MalwareScanResult[]>;

interface Pending {
  item: { source: string; budgetMs?: number };
  resolve: (result: MalwareScanResult) => void;
  reject: (error: unknown) => void;
}

export class MalwareScanBatcher {
  private pending: Pending[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly scanMany: BatchScan, private readonly settings: Pick<ScanBatchSettings, "maxFiles" | "windowMs">) {}

  /**
   * This file's own verdict, from the batch it joins. The batch is sent from the async context of the scan that fills it
   * or, after the window, of the scan that opened it: either one is a document of this run inside its scanner context.
   */
  scan(source: string, budgetMs?: number): Promise<MalwareScanResult> {
    return new Promise<MalwareScanResult>((resolve, reject) => {
      this.pending.push({ item: { source, ...(budgetMs === undefined ? {} : { budgetMs }) }, resolve, reject });
      if (this.pending.length >= this.settings.maxFiles) this.flush();
      else this.timer ??= setTimeout(() => this.flush(), this.settings.windowMs);
    });
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending.splice(0, this.settings.maxFiles);
    if (this.pending.length) this.timer = setTimeout(() => this.flush(), this.settings.windowMs);
    if (!batch.length) return;
    void (async () => {
      try {
        const results = await this.scanMany(batch.map((entry) => entry.item));
        // One verdict per file, in order: anything else is an internal error, never a verdict for some other file.
        if (results.length !== batch.length) throw new Error(`batched scan returned ${results.length} verdicts for ${batch.length} files`);
        batch.forEach((entry, index) => entry.resolve(results[index]!));
      } catch (error) {
        for (const entry of batch) entry.reject(error);
      }
    })();
  }
}
