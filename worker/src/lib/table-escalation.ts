/**
 * Table escalation: a page vision reads whole with the run's own (cheaper) read, whose read turns out to hold a complex
 * table, is read again by the table page reader (lib/table-page-reader.ts: GPT-6 Luna at effort low, `page-table-grid`).
 *
 * Which pages may escalate (the cascade lane) is decided before the read, from routing evidence the run already has:
 * - pages with no text layer to route on (scans, full-page images): page facts cannot say whether they hold a table;
 * - a page next to a page routing marks table-bearing, when its own text layer reads as numeric rows (a table that runs on
 *   from the flagged page). One step only: a neighbour never makes its own neighbours candidates.
 * Pages routing already marks table-bearing go straight to the table page reader (the direct lane); every other page keeps
 * the run's own read (the plain lane). A candidate's read is checked, and escalated only when its tables have merged cells,
 * two or more header rows, or rows of different widths: the shapes a cheaper reader gets wrong most.
 *
 * The check reads model output, so it runs in the parser VM (pipeline/vision-tables-vm.ts readVisionTableShape): the
 * host gets counts only and never parses model HTML. A page with no table markup is never sent.
 *
 * Billing: the page bills once, as its first read. The escalated read is recorded for its provider cost and charges the
 * customer nothing, whichever read the page keeps (vision-extract readCascadePage). Escalation never adds a page to the
 * pages vision reads: it only changes the reader of a page the run reads anyway.
 */
import type { VisionTableShape } from "../pipeline/vision-tables-guest.js";

/**
 * DOCSLURP_TABLE_ESCALATION:
 * - `on`: candidates whose read holds a complex table are read again by the table page reader;
 * - `ruled`: as `on`, but only when the page image also shows a ruled grid (the raster ruling probe,
 *   pipeline/raster-ruling-vm.ts, run in the parser VM); other triggered candidates are logged and keep their read;
 * - `shadow` (the default): the check runs and its decision is logged; no second read is sent;
 * - `off`: no check.
 * Unknown values read as the default, logged once. DOCSLURP_TABLE_PAGE_READER=off also turns escalation off (there is no
 * table page reader to escalate to).
 */
export type TableEscalationSetting = "off" | "shadow" | "ruled" | "on";
export const TABLE_ESCALATION_ENV = "DOCSLURP_TABLE_ESCALATION";
/**
 * `shadow` by default (2026-12-06): on scanned pages the trigger cannot tell a ruled grid from a whitespace table, and
 * measured against the run's own read on a private table corpus, escalating every triggered page gained on ruled forms
 * and statements and lost more on whitespace financial, scientific and multilingual tables. `ruled` adds the ruling
 * signal a scan lacks, from its pixels.
 */
export const DEFAULT_TABLE_ESCALATION: TableEscalationSetting = "shadow";

const warned = new Set<string>();

export function readTableEscalation(env: NodeJS.ProcessEnv = process.env): TableEscalationSetting {
  const value = env[TABLE_ESCALATION_ENV]?.trim().toLowerCase();
  if (!value) return DEFAULT_TABLE_ESCALATION;
  if (value === "off" || value === "0" || value === "false") return "off";
  if (value === "shadow") return "shadow";
  if (value === "ruled") return "ruled";
  if (value === "on" || value === "1" || value === "true") return "on";
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[table-escalation] unknown ${TABLE_ESCALATION_ENV}=${value.slice(0, 32)}; using ${DEFAULT_TABLE_ESCALATION}`);
  }
  return DEFAULT_TABLE_ESCALATION;
}

/** Whether the setting can send escalated reads (purpose `table-escalation`): `on` and `ruled`. */
export function tableEscalationSends(setting: TableEscalationSetting = readTableEscalation()): boolean {
  return setting === "on" || setting === "ruled";
}

/** Routing signals (classify-route) of a page vision reads because it has no text layer to route on. */
export const NO_TEXT_LAYER_SIGNALS: readonly string[] = ["ocr-authorized:no-native-text", "ocr-authorized:full-page-image"];
/** classify-route's signal for a page whose text layer is dense with rows of figures. */
export const NUMERIC_ROWS_SIGNAL = "numeric-heavy";

/** Why a page is an escalation candidate. */
export type CascadeReason = "scan" | "neighbour";

/**
 * The cascade lane of a document's routed pages: page number to why it may escalate. Table pages (the direct lane) are
 * never candidates. A neighbour must sit next to a table page and carry its own numeric-rows signal.
 */
export function cascadePages(
  pages: ReadonlyArray<{ pageNumber: number; signals?: readonly string[]; ocrDecision?: { signals: readonly string[] } | null }>,
  tablePages: ReadonlySet<number>,
): Map<number, CascadeReason> {
  const out = new Map<number, CascadeReason>();
  for (const page of pages) {
    if (tablePages.has(page.pageNumber)) continue;
    const authorized = page.ocrDecision?.signals ?? [];
    if (NO_TEXT_LAYER_SIGNALS.some((signal) => authorized.includes(signal))) {
      out.set(page.pageNumber, "scan");
      continue;
    }
    const nextToTable = tablePages.has(page.pageNumber - 1) || tablePages.has(page.pageNumber + 1);
    if (nextToTable && (page.signals ?? []).includes(NUMERIC_ROWS_SIGNAL)) out.set(page.pageNumber, "neighbour");
  }
  return out;
}

/** What in a read's tables asks for the table page reader, or null when nothing does. */
export type EscalationTrigger = "spans" | "multi-header" | "ragged";

export function escalationTrigger(shape: VisionTableShape | null): EscalationTrigger | null {
  if (!shape || shape.tables === 0) return null;
  if (shape.spanCells > 0) return "spans";
  if (shape.multiHeader > 0) return "multi-header";
  if (shape.ragged > 0) return "ragged";
  return null;
}

/** Floor of the per-document escalation cap (distinct pages). */
export const TABLE_ESCALATION_MIN_PAGES = 25;
/** Share of a document's vision-read pages that may escalate, past the floor. */
export const TABLE_ESCALATION_PAGE_SHARE = 0.25;

/** The most distinct pages of a document that may escalate: max(25, 25% of its vision-read pages). */
export function tableEscalationPageCap(visionPages: number): number {
  const pages = Number.isFinite(visionPages) && visionPages > 0 ? Math.floor(visionPages) : 0;
  return Math.max(TABLE_ESCALATION_MIN_PAGES, Math.ceil(TABLE_ESCALATION_PAGE_SHARE * pages));
}

/**
 * Share of the org's daily uncharged vision budget escalations may fill (a quarter: the rest stays for the reads pages need). An escalated read is never charged, so without a
 * share a large scanned ingest could fill the budget and leave the org's own (billed) first reads refused for the day.
 */
export const TABLE_ESCALATION_ORG_SHARE = 0.25;

/**
 * An escalated read keeps less than this token F1 of the first read's words: the reader answered in another mode (a
 * refusal, a description, another page's layout), so the first read is kept.
 */
export const ESCALATION_MIN_TOKEN_F1 = 0.6;

/**
 * Consecutive failed shape checks (the parser VM unreachable, or a guest that does not know the check) after which this
 * process skips the check, and for how long. While paused, candidates keep their first read without paying a VM call.
 */
export const SHAPE_CHECK_PAUSE_AFTER_FAILURES = 5;
export const SHAPE_CHECK_PAUSE_MS = 10 * 60_000;

let checkFailures = 0;
let checkPausedUntil = 0;

export function shapeCheckPaused(now: number = Date.now()): boolean {
  return now < checkPausedUntil;
}

/** Records a shape check's outcome; the SHAPE_CHECK_PAUSE_AFTER_FAILURES-th failure in a row pauses checks. */
export function recordShapeCheckOutcome(ok: boolean, now: number = Date.now()): void {
  if (ok) {
    checkFailures = 0;
    return;
  }
  checkFailures += 1;
  if (checkFailures >= SHAPE_CHECK_PAUSE_AFTER_FAILURES) {
    checkFailures = 0;
    checkPausedUntil = now + SHAPE_CHECK_PAUSE_MS;
    console.error(`[table-escalation] check paused minutes=${SHAPE_CHECK_PAUSE_MS / 60_000} after=${SHAPE_CHECK_PAUSE_AFTER_FAILURES} ` +
      "consecutive failed shape checks; candidates keep their first read meanwhile");
  }
}

export function resetShapeCheckPauseForTests(): void {
  checkFailures = 0;
  checkPausedUntil = 0;
}
