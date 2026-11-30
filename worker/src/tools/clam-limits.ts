/**
 * ClamAV scan limits, shared by the per-command `clamscan` path and the scanner VMs' clamd (providers/modal/scanner.ts).
 *
 * libclamav's defaults skip what they cannot afford and report it clean: a file over MaxFileSize (100 MB) is not scanned
 * at all, and a scan that hits MaxScanSize, MaxFiles, MaxRecursion or MaxScanTime stops and returns "clean" for the
 * rest. Uploads reach 500 MiB (MAX_UPLOAD_BYTES) and quarantine downloads up to 512 MiB, so an EICAR inside a 110 MB
 * ZIP scanned clean (council M2). Two changes close that:
 *
 * - The size limits sit above anything quarantine will download, so every accepted byte is scanned.
 * - AlertExceedsMax turns any limit that is still hit into a `Heuristics.Limits.Exceeded.<limit>` detection (exit 1),
 *   which quarantine refuses like malware (isClamLimitAlert), never a clean verdict.
 *
 * Encrypted content is the same gap: by default libclamav cannot decrypt a password-protected ZIP/RAR/7z member or a PDF
 * that needs a user password, skips it and reports the file clean (council re-check H1; an EICAR in an encrypted ZIP
 * nested in a plain ZIP scanned clean on both paths). AlertEncryptedArchive and AlertEncryptedDoc turn that into a
 * `Heuristics.Encrypted.<kind>` detection, which the runner reports as "unscannable" and quarantine refuses whatever the
 * fail-open policy says. A PDF encrypted with only an owner password (an empty user password: the common "permissions"
 * PDF) is decrypted and scanned by libclamav and stays clean (clam-limits.docker.test.ts).
 *
 * Measured with ClamAV 1.4.3 (2 vCPU, 4 GiB; performance/quarantine-latency-2026-11-11/results.md): a 510 MB file scans
 * in 56–123 s with about 1.07 GB peak RSS (the signatures are about 0.96 GB of it). Files and scan sizes past 2 GiB are
 * outside what libclamav supports, and quarantine never downloads them.
 */
export const CLAM_SCAN_LIMITS = {
  /** Largest file scanned (quarantine downloads at most 512 MiB by default). */
  maxFileSize: "1024M",
  /** Most data scanned per file, archive members and decoded streams included. */
  maxScanSize: "2000M",
  /** Most embedded objects scanned per file: a 5,000-page PDF has about 10,000 streams (the default limit). */
  maxFiles: 50_000,
  /** libclamav's default; quarantine refuses archives nested deeper than 12 (QUARANTINE_MAX_ARCHIVE_DEPTH) anyway. */
  maxRecursion: 17,
  /**
   * The scan time ceiling: no file is scanned longer, whatever its measured size (CLAM_SCAN_BUDGET.ceilingMs). clamd reads
   * MaxScanTime from its config only, so the daemons carry this ceiling and each file's own budget (clamScanBudgetMs) is
   * enforced by the scan command's timeout; clamscan gets the file's budget as --max-scantime.
   */
  maxScanTimeMs: 600_000,
  /**
   * Council N-M2: the content limits that AlertExceedsMax does not cover. Past them libclamav silently stops normalizing
   * HTML or scripts (a `data:` URI past Debian's 10M MaxHTMLNormalize was never decoded), looking for embedded PE files or
   * matching PCRE signatures. They sit at maxFileSize, so nothing quarantine downloads is past them, on every scan path:
   * the clamscan arguments, the scanner VMs' clamd and the worker image's clamd (scripts/apply-clamd-policy.sh).
   */
  maxEmbeddedPe: "1024M",
  maxHtmlNormalize: "1024M",
  maxHtmlNoTags: "1024M",
  maxScriptNormalize: "1024M",
  pcreMaxFileSize: "1024M",
  /** Counts and recursion limits at libclamav 1.4's own defaults, set explicitly so a packaged config cannot lower them. */
  maxZipTypeRcg: "1M",
  maxPartitions: 50,
  maxIconsPe: 100,
  maxRecHwp3: 16,
  pcreMatchLimit: 100_000,
  pcreRecMatchLimit: 2_000,
} as const;

/**
 * Per-file scan time budget, from facts we measure ourselves, never from document-supplied metadata (a PDF's /Count,
 * docProps, a declared page count):
 *
 * - `bytes`: the size of the file the worker holds.
 * - `pages`: the page objects the parser VM's quarantine inspection counted in the bytes (quarantine-bytes.ts), or none.
 *
 * Measured (performance/quarantine-latency-2026-11-11/results.md, ClamAV 1.4, 2 vCPU / 4 GiB): a synthetic 5,000-page PDF
 * scans clean in 106 s with about 15 s of signature load, about 18 ms a page, so 20,000 pages need about 380 s; a 510 MB
 * file scans in 56–123 s, under 0.25 s a MiB. The budget is `baseMs` plus the larger of 25 ms a page and 0.5 s a MiB
 * (about 1.4x and 2x those rates), never below today's 300 s and never above the ceiling: a 20,000-page PDF gets 560 s.
 * Past the budget the scan stops and quarantine refuses the file as unscanned (AlertExceedsMax, or the command timeout on
 * the daemon path), never passes it.
 *
 * The ceiling (600 s) plus the command margin (90 s) stays inside a parser VM's 900 s lifetime
 * (DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS) and far inside the quarantine activity's 30-minute start-to-close timeout.
 * Inflating either input only moves a file toward the ceiling, which any 500 MiB upload reaches anyway; understating it
 * only gets the file refused.
 */
export const CLAM_SCAN_BUDGET = {
  baseMs: 60_000,
  perPageMs: 25,
  perMiBMs: 500,
  /** The pre-#842 fixed limit: no file gets less than it had. */
  floorMs: 300_000,
  ceilingMs: CLAM_SCAN_LIMITS.maxScanTimeMs,
} as const;

/** Signature load (15–30 s) and margin on top of a scan's time budget: the scan command's wall-clock timeout. */
export const CLAM_SCAN_COMMAND_MARGIN_MS = 90_000;

/** A measured count: a finite, non-negative number; anything else (absent, NaN, negative, a string) counts as unknown. */
function measured(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The scan time budget of one file (see CLAM_SCAN_BUDGET). Unknown or malformed inputs contribute nothing, so a file with
 * no measured facts gets the floor: the conservative, pre-#842 limit.
 */
export function clamScanBudgetMs(facts: { bytes?: number | null; pages?: number | null } = {}): number {
  const bytes = measured(facts.bytes);
  // Council L1: each `/Page` token takes at least 6 bytes, so a (guest-reported) count above bytes / 6 is capped there.
  const rawPages = measured(facts.pages);
  const pages = rawPages === null ? null : bytes === null ? rawPages : Math.min(rawPages, Math.floor(bytes / 6));
  const pageMs = pages === null ? 0 : Math.ceil(pages) * CLAM_SCAN_BUDGET.perPageMs;
  const sizeMs = bytes === null ? 0 : Math.ceil((bytes / (1024 * 1024)) * CLAM_SCAN_BUDGET.perMiBMs);
  const wanted = CLAM_SCAN_BUDGET.baseMs + Math.max(pageMs, sizeMs);
  return Math.min(CLAM_SCAN_BUDGET.ceilingMs, Math.max(CLAM_SCAN_BUDGET.floorMs, wanted));
}

/** A budget as passed by a caller, clamped to [floor, ceiling]; anything malformed is the floor. */
export function normalizeClamScanBudgetMs(budgetMs: unknown): number {
  const value = measured(budgetMs);
  if (value === null) return CLAM_SCAN_BUDGET.floorMs;
  return Math.min(CLAM_SCAN_BUDGET.ceilingMs, Math.max(CLAM_SCAN_BUDGET.floorMs, Math.ceil(value)));
}

/** Wall-clock timeout of one scan command with this budget: the budget plus the signature load and margin. */
export function clamScanCommandTimeoutMs(budgetMs: number = CLAM_SCAN_BUDGET.floorMs): number {
  return normalizeClamScanBudgetMs(budgetMs) + CLAM_SCAN_COMMAND_MARGIN_MS;
}

/** The largest scan command timeout: the ceiling plus the margin. */
export const CLAM_SCAN_COMMAND_TIMEOUT_MS = clamScanCommandTimeoutMs(CLAM_SCAN_BUDGET.ceilingMs);

/**
 * The clamdscan client's timeout (council M1). clamd has no per-request limit, and killing the client leaves clamd's
 * thread scanning until MaxScanTime (the ceiling), so the client waits for clamd's own verdict: a scan past the ceiling is
 * AlertExceedsMax (refused), and no orphaned scan holds a daemon thread after its file was refused.
 */
export const CLAM_DAEMON_COMMAND_TIMEOUT_MS = CLAM_SCAN_COMMAND_TIMEOUT_MS;

/** Encrypted archives and documents are detections (`Heuristics.Encrypted.*`), never skipped as clean (ClamAV 1.4 names). */
export const CLAMSCAN_ENCRYPTION_ALERT_ARGS = ["--alert-encrypted-archive=yes", "--alert-encrypted-doc=yes"] as const;
export const CLAMD_ENCRYPTION_ALERT_LINES = ["AlertEncryptedArchive yes", "AlertEncryptedDoc yes"] as const;

/**
 * clamscan arguments applying CLAM_SCAN_LIMITS, with limit hits and encrypted content reported as detections. The scan
 * time limit is the file's budget (clamScanBudgetMs; the floor when none is given), clamped to the ceiling.
 */
export function clamscanLimitArgs(budgetMs: number = CLAM_SCAN_BUDGET.floorMs): string[] {
  return [
    `--max-filesize=${CLAM_SCAN_LIMITS.maxFileSize}`,
    `--max-scansize=${CLAM_SCAN_LIMITS.maxScanSize}`,
    `--max-files=${CLAM_SCAN_LIMITS.maxFiles}`,
    `--max-recursion=${CLAM_SCAN_LIMITS.maxRecursion}`,
    `--max-scantime=${normalizeClamScanBudgetMs(budgetMs)}`,
    `--max-embeddedpe=${CLAM_SCAN_LIMITS.maxEmbeddedPe}`,
    `--max-htmlnormalize=${CLAM_SCAN_LIMITS.maxHtmlNormalize}`,
    `--max-htmlnotags=${CLAM_SCAN_LIMITS.maxHtmlNoTags}`,
    `--max-scriptnormalize=${CLAM_SCAN_LIMITS.maxScriptNormalize}`,
    `--max-ziptypercg=${CLAM_SCAN_LIMITS.maxZipTypeRcg}`,
    `--max-partitions=${CLAM_SCAN_LIMITS.maxPartitions}`,
    `--max-iconspe=${CLAM_SCAN_LIMITS.maxIconsPe}`,
    `--max-rechwp3=${CLAM_SCAN_LIMITS.maxRecHwp3}`,
    `--pcre-match-limit=${CLAM_SCAN_LIMITS.pcreMatchLimit}`,
    `--pcre-recmatch-limit=${CLAM_SCAN_LIMITS.pcreRecMatchLimit}`,
    `--pcre-max-filesize=${CLAM_SCAN_LIMITS.pcreMaxFileSize}`,
    "--alert-exceeds-max=yes",
    ...CLAMSCAN_ENCRYPTION_ALERT_ARGS,
  ];
}

/** clamd.conf lines applying CLAM_SCAN_LIMITS and the encryption alerts (StreamMaxLength too: an INSTREAM over it is an error, never clean). */
export function clamdLimitLines(): string[] {
  return [
    `MaxFileSize ${CLAM_SCAN_LIMITS.maxFileSize}`,
    `MaxScanSize ${CLAM_SCAN_LIMITS.maxScanSize}`,
    `StreamMaxLength ${CLAM_SCAN_LIMITS.maxFileSize}`,
    `MaxFiles ${CLAM_SCAN_LIMITS.maxFiles}`,
    `MaxRecursion ${CLAM_SCAN_LIMITS.maxRecursion}`,
    `MaxScanTime ${CLAM_SCAN_LIMITS.maxScanTimeMs}`,
    `MaxEmbeddedPE ${CLAM_SCAN_LIMITS.maxEmbeddedPe}`,
    `MaxHTMLNormalize ${CLAM_SCAN_LIMITS.maxHtmlNormalize}`,
    `MaxHTMLNoTags ${CLAM_SCAN_LIMITS.maxHtmlNoTags}`,
    `MaxScriptNormalize ${CLAM_SCAN_LIMITS.maxScriptNormalize}`,
    `MaxZipTypeRcg ${CLAM_SCAN_LIMITS.maxZipTypeRcg}`,
    `MaxPartitions ${CLAM_SCAN_LIMITS.maxPartitions}`,
    `MaxIconsPE ${CLAM_SCAN_LIMITS.maxIconsPe}`,
    `MaxRecHWP3 ${CLAM_SCAN_LIMITS.maxRecHwp3}`,
    `PCREMatchLimit ${CLAM_SCAN_LIMITS.pcreMatchLimit}`,
    `PCRERecMatchLimit ${CLAM_SCAN_LIMITS.pcreRecMatchLimit}`,
    `PCREMaxFileSize ${CLAM_SCAN_LIMITS.pcreMaxFileSize}`,
    "AlertExceedsMax yes",
    ...CLAMD_ENCRYPTION_ALERT_LINES,
  ];
}

/** True for ClamAV's limit alert (`Heuristics.Limits.Exceeded.MaxFileSize` etc.): the file was not fully scanned. */
export function isClamLimitAlert(signature: string | null | undefined): boolean {
  return typeof signature === "string" && /^Heuristics\.Limits\.Exceeded(?:\.|$)/.test(signature.trim());
}

/**
 * True for ClamAV's encrypted-content alert (`Heuristics.Encrypted.Zip`, `.PDF`, `.RAR`, ...): the engine could not decrypt
 * the content, so it was not scanned. Not malware, and never clean.
 */
export function isClamEncryptedAlert(signature: string | null | undefined): boolean {
  return typeof signature === "string" && /^Heuristics\.Encrypted(?:\.|$)/.test(signature.trim());
}
