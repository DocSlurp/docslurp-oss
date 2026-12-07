/**
 * Table page reads: a page that page routing marks as table-bearing with a ruled grid (DOCSLURP_TABLE_PAGE_READER_PAGES), and
 * that is read whole by the hosted vision route anyway, is read by GPT-6 Luna at reasoning effort `low` with the `page-table-grid` prompt (and no temperature, which
 * OpenAI rejects above effort `none`). Every other page keeps the run's own read: the same model, prompt and effort.
 *
 * Measured against Luna's ordinary read (effort `none`, `page-markdown-latex`) on the production request shape: combined
 * table spans +2.9 / +4.9 / +5.2 (three table scorers, every 95% layout-bootstrap interval above zero) and page-OCR dev
 * composite +0.010, at about half the pages per $1 and twice the p50 latency, which is why only table pages take it.
 *
 * The reader is the active vision pool's own automatic GPT-6 Luna member (capability-pools.ts): Luna on OpenRouter's
 * measured US hosts, or on OpenAI's regional API under an attested data residency. Nothing here widens a host, region
 * or tenant rule; the read is admitted by the run's vision guard and the automatic-call margin gate like every page read.
 * When it fails, or the gate or a policy refuses it, the page is read again on the run's own route, with its own fallback
 * ladder (vision degrades gradually).
 *
 * Routing evidence only: the choice never changes what a page bills (one page read, as before).
 */
import { activeCapabilityPools, effectiveLadder, ladderSkipsOcr, type CapabilityPools, type LlmPoolMember, type OpenRouterReasoning, type VisionConfig } from "@docslurp/shared";

import { ENCODING_TABLE_READ_SIGNAL, RULED_GRID_SIGNAL, TABLE_UNRELIABLE_SIGNAL, TEXT_LAYER_INDEX_SIGNAL, TEXT_LAYER_TABLE_SIGNAL, TEXT_LAYER_TABLES_TRUSTED_SIGNAL, UNKNOWN_GRID_TABLE_SIGNAL } from "../stages/classify-route.js";
import { isPageTranscription } from "../tools/vision-runtime.js";

/**
 * DOCSLURP_TABLE_PAGE_READER: how table pages are read.
 * - `luna-low` (the default): GPT-6 Luna at effort low with page-table-grid.
 * - `off`: like every other page.
 * Unknown values read as the default, logged once.
 */
export type TablePageReaderSetting = "luna-low" | "off";
export const TABLE_PAGE_READER_ENV = "DOCSLURP_TABLE_PAGE_READER";
export const DEFAULT_TABLE_PAGE_READER: TablePageReaderSetting = "luna-low";

/** The prompt and reasoning a table page read sends. */
export const TABLE_PAGE_READ_PROMPT = "page-table-grid";
export const TABLE_PAGE_READ_REASONING: OpenRouterReasoning = Object.freeze({ effort: "low" }) as OpenRouterReasoning;

/** The engine of the vision pool members that read table pages (GPT-6 Luna on OpenRouter or on OpenAI's own API). */
const TABLE_READER_ENGINE = /^gpt-6-luna(\+|$)/;

const warned = new Set<string>();

export function readTablePageReader(env: NodeJS.ProcessEnv = process.env): TablePageReaderSetting {
  const value = env[TABLE_PAGE_READER_ENV]?.trim().toLowerCase();
  if (!value) return DEFAULT_TABLE_PAGE_READER;
  if (value === "off" || value === "0" || value === "false") return "off";
  if (value === "luna-low" || value === "on" || value === "1" || value === "true") return "luna-low";
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[table-page-reader] unknown ${TABLE_PAGE_READER_ENV}=${value.slice(0, 32)}; using ${DEFAULT_TABLE_PAGE_READER}`);
  }
  return DEFAULT_TABLE_PAGE_READER;
}

/**
 * DOCSLURP_UNKNOWN_GRID_TABLE_PAGES: whether a page whose grids are unknown but whose own table evidence makes it
 * table-heavy (UNKNOWN_GRID_TABLE_SIGNAL) is a table page (`on`, the default) or not (`off`: only its other evidence can
 * make it one, as before). Unknown values read as the default, logged once.
 *
 * Measured 2026-12-06 (pinned Doppler v0.1.3, grids from page facts as in production): 186 of 7,778 born-digital pages of
 * government, SEC and table-benchmark PDFs had unknown grids, nearly all from ruled grids Doppler counted but did not
 * list; 178 held a table, 130 with spans, several header rows or ragged rows. 43 were table pages already; the signal adds
 * 135 (1.7% of the pages), 6 of them forms or an infographic with no table, and leaves 6 small tables out. On the 24 with
 * gold tables, the table read lifts v5.1 tables 0.790 -> 0.933.
 */
export const UNKNOWN_GRID_TABLE_PAGES_ENV = "DOCSLURP_UNKNOWN_GRID_TABLE_PAGES";

export function readUnknownGridTablePages(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[UNKNOWN_GRID_TABLE_PAGES_ENV]?.trim().toLowerCase();
  if (!value) return true;
  if (value === "off" || value === "0" || value === "false") return false;
  if (value === "on" || value === "1" || value === "true") return true;
  if (!warned.has(`unknown-grid:${value}`)) {
    warned.add(`unknown-grid:${value}`);
    console.warn(`[table-page-reader] unknown ${UNKNOWN_GRID_TABLE_PAGES_ENV}=${value.slice(0, 32)}; using on`);
  }
  return true;
}

/**
 * Whether page routing marks the page as table-bearing:
 * - its route is `table-heavy` from table evidence (grids, the text's tables, a table encoding), not because its grids are
 *   unknown (`grids-unknown` takes the table path only so no document can steer a page out of it; it says nothing
 *   about a table being there);
 * - its grids are unknown and its other table evidence makes it table-heavy (UNKNOWN_GRID_TABLE_SIGNAL, any route), unless
 *   DOCSLURP_UNKNOWN_GRID_TABLE_PAGES is off;
 * - a table read authorized it (`ocr-authorized:table-unreliable`, `ocr-authorized:encoding-table-outlines`);
 * - or page facts found a table region on it (lib/table-region.ts).
 */
export function isTablePage(page: {
  route?: string;
  signals?: readonly string[];
  ocrDecision?: { signals: readonly string[] } | null;
  mixedRasterRegion?: { kind?: string } | null;
}, env: NodeJS.ProcessEnv = process.env): boolean {
  if (page.route === "table-heavy" && !(page.signals ?? []).includes("grids-unknown")) return true;
  if ((page.signals ?? []).includes(UNKNOWN_GRID_TABLE_SIGNAL) && readUnknownGridTablePages(env)) return true;
  const authorized = page.ocrDecision?.signals ?? [];
  if (authorized.includes(TABLE_UNRELIABLE_SIGNAL) || authorized.includes(ENCODING_TABLE_READ_SIGNAL)) return true;
  return page.mixedRasterRegion?.kind === "table";
}

/**
 * DOCSLURP_TABLE_PAGE_READER_PAGES: which table pages the table page reader reads.
 * - `ruled` (the default): table pages whose page facts know a ruled grid (RULED_GRID_SIGNAL: connected vertical and
 *   horizontal rules). Every other table page is read whole by the run's own read, the same model, prompt and effort.
 * - `all`: every table page (isTablePage).
 * Unknown values read as the default, logged once.
 *
 * Measured 2026-12-06 against the run's own read on a private table corpus (filings, government releases, invoices and
 * statements, forms, scientific and multilingual pages, born-digital and scanned; tuned on its training split, checked on
 * its validation split with two repeats): GPT-6 Luna reads ruled grids better (cell association and structure) and reads
 * whitespace and horizontal-rule financial statements and scientific tables worse (currency signs split into their own
 * columns, multi-level headers read into extra rows). Reading only ruled table pages with Luna lifts those pages and
 * leaves every other class of table page as it was.
 */
export type TablePageReaderPages = "ruled" | "all";
export const TABLE_PAGE_READER_PAGES_ENV = "DOCSLURP_TABLE_PAGE_READER_PAGES";
export const DEFAULT_TABLE_PAGE_READER_PAGES: TablePageReaderPages = "ruled";

export function readTablePageReaderPages(env: NodeJS.ProcessEnv = process.env): TablePageReaderPages {
  const value = env[TABLE_PAGE_READER_PAGES_ENV]?.trim().toLowerCase();
  if (!value) return DEFAULT_TABLE_PAGE_READER_PAGES;
  if (value === "ruled" || value === "all") return value;
  if (!warned.has(`reader-pages:${value}`)) {
    warned.add(`reader-pages:${value}`);
    console.warn(`[table-page-reader] unknown ${TABLE_PAGE_READER_PAGES_ENV}=${value.slice(0, 32)}; using ${DEFAULT_TABLE_PAGE_READER_PAGES}`);
  }
  return DEFAULT_TABLE_PAGE_READER_PAGES;
}

/** Whether the table page reader reads this page: a table page (isTablePage) the reader's page setting takes. */
export function isTableReaderPage(page: Parameters<typeof isTablePage>[0], env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isTablePage(page, env)) return false;
  return readTablePageReaderPages(env) === "all" || (page.signals ?? []).includes(RULED_GRID_SIGNAL);
}

/**
 * DOCSLURP_SMARTEST_TABLE_VISION: whether Smartest reads every table page whole with a vision model (`on`, the default),
 * born-digital pages included, or only the pages whose own evidence authorized a read (`off`). A table page read this
 * way is a vision read like any other: the table page reader reads it when it is on, the page keeps its text layer when
 * the read fails, and it bills as a vision read. Unknown values read as the default, logged once.
 */
export const SMARTEST_TABLE_VISION_ENV = "DOCSLURP_SMARTEST_TABLE_VISION";
/** DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES: the most table pages one document adds as whole-page reads (0 adds none). */
export const SMARTEST_TABLE_VISION_MAX_PAGES_ENV = "DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES";
/** Default per-document cap: room for a long financial report's table pages, bounded for a 20,000-page upload. */
export const DEFAULT_SMARTEST_TABLE_VISION_MAX_PAGES = 1_000;
/** Hard ceiling on the per-document setting. */
const SMARTEST_TABLE_VISION_MAX_PAGES_CEILING = 20_000;
/** The page read reason a table page added this way carries in routing stats (`pagesReadByReason`) and counters. */
export const TABLE_PAGE_READ_REASON = "table-page";

export function readSmartestTableVision(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SMARTEST_TABLE_VISION_ENV]?.trim().toLowerCase();
  if (!value) return true;
  if (value === "off" || value === "0" || value === "false") return false;
  if (value === "on" || value === "1" || value === "true") return true;
  if (!warned.has(`smartest:${value}`)) {
    warned.add(`smartest:${value}`);
    console.warn(`[table-page-reader] unknown ${SMARTEST_TABLE_VISION_ENV}=${value.slice(0, 32)}; using on`);
  }
  return true;
}

export function smartestTableVisionMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[SMARTEST_TABLE_VISION_MAX_PAGES_ENV]?.trim();
  if (!raw) return DEFAULT_SMARTEST_TABLE_VISION_MAX_PAGES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, SMARTEST_TABLE_VISION_MAX_PAGES_CEILING) : DEFAULT_SMARTEST_TABLE_VISION_MAX_PAGES;
}

/**
 * Whether this run reads table pages whole: Smartest (`auto` up to the intelligent rung) with no share caps, the setting
 * on and a cap above 0. Fastest, Fast and an Auto ladder with share caps (whose plan decides every page's rung) never do.
 */
export function smartestTableVisionAllowed(
  pipeline: Parameters<typeof effectiveLadder>[0],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!readSmartestTableVision(env) || smartestTableVisionMaxPages(env) === 0) return false;
  return ladderSkipsOcr(pipeline) && !effectiveLadder(pipeline).active;
}

/**
 * DOCSLURP_SMARTEST_TEXT_TABLE_PAGES: whether Smartest also reads, whole, the pages routing did not mark as table pages
 * whose extracted text holds a table (TEXT_LAYER_TABLE_SIGNAL) or reads as an index (TEXT_LAYER_INDEX_SIGNAL) (`on`, the
 * default; `off` reads only isTablePage pages). Routing can miss a born-digital table on a prose-led page or a form, and the
 * text layer's table is then served as extracted; a model read of the page restores split columns and multi-level headers.
 * A text-layer table Doppler states it is confident in (TEXT_LAYER_TABLES_TRUSTED_SIGNAL) keeps the text layer; a page
 * whose facts do not state it is read. Unknown values read as on.
 */
export const SMARTEST_TEXT_TABLE_PAGES_ENV = "DOCSLURP_SMARTEST_TEXT_TABLE_PAGES";

export function readSmartestTextTablePages(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SMARTEST_TEXT_TABLE_PAGES_ENV]?.trim().toLowerCase();
  if (!value) return true;
  if (value === "off" || value === "0" || value === "false") return false;
  if (value !== "on" && value !== "1" && value !== "true" && !warned.has(`text-table:${value}`)) {
    warned.add(`text-table:${value}`);
    console.warn(`[table-page-reader] unknown ${SMARTEST_TEXT_TABLE_PAGES_ENV}=${value.slice(0, 32)}; using on`);
  }
  return true;
}

/**
 * A page Smartest reads whole as a table page: isTablePage, or (DOCSLURP_SMARTEST_TEXT_TABLE_PAGES) a table in its text that
 * Doppler is not known to be confident in, or text that reads as an index.
 */
export function isSmartestTablePage(page: Parameters<typeof isTablePage>[0], env: NodeJS.ProcessEnv = process.env): boolean {
  if (isTablePage(page, env)) return true;
  if (!readSmartestTextTablePages(env)) return false;
  const signals = page.signals ?? [];
  return (signals.includes(TEXT_LAYER_TABLE_SIGNAL) && !signals.includes(TEXT_LAYER_TABLES_TRUSTED_SIGNAL)) || signals.includes(TEXT_LAYER_INDEX_SIGNAL);
}

/**
 * The table pages (isSmartestTablePage) a Smartest run adds as whole-page vision reads: pages no read was authorized for, not in
 * `exclude` (already selected), within the document's page count, in page order, at most the per-document cap. Pure.
 */
export function smartestTablePageReads(
  pages: ReadonlyArray<Parameters<typeof isTablePage>[0] & { pageNumber: number; ocrDecision?: { authorized?: boolean; signals: readonly string[] } | null }>,
  options: { exclude?: ReadonlySet<number>; pageCount?: number; env?: NodeJS.ProcessEnv } = {},
): number[] {
  const cap = smartestTableVisionMaxPages(options.env);
  const selected = new Set<number>();
  for (const page of [...pages].sort((a, b) => a.pageNumber - b.pageNumber)) {
    if (selected.size >= cap) break;
    if (page.ocrDecision?.authorized === true || options.exclude?.has(page.pageNumber)) continue;
    if (options.pageCount !== undefined && page.pageNumber > options.pageCount) continue;
    if (isSmartestTablePage(page, options.env)) selected.add(page.pageNumber);
  }
  return [...selected];
}

/**
 * The pool member that reads table pages: the active vision pool's first automatic GPT-6 Luna member (OpenAI's regional
 * API under an attested data residency, else OpenRouter's US hosts), or null when the pool has none.
 */
export function tablePageReaderMember(pools: CapabilityPools = activeCapabilityPools()): LlmPoolMember | null {
  for (const member of pools.vision) {
    if (member.kind === "llm" && member.stage === "read" && member.automaticFailover && TABLE_READER_ENGINE.test(member.engine)) return member;
  }
  return null;
}

/**
 * Consecutive failed table reads (sent and failed: an error, a refusal, a rejected output) after which this process pauses
 * table reads, and for how long. Each failure costs a request the run's vision attempt guard counts, so a systematic one
 * (a revoked key, a request shape a provider starts refusing) must not keep counting toward the run's rejection breaker,
 * which would stop every vision read of the run. While paused, table pages take the run's own read.
 */
export const TABLE_READ_PAUSE_AFTER_FAILURES = 5;
export const TABLE_READ_PAUSE_MS = 10 * 60_000;

let consecutiveFailures = 0;
let pausedUntil = 0;

/** Whether table reads are paused in this process after repeated failures. */
export function tablePageReaderPaused(now: number = Date.now()): boolean {
  return now < pausedUntil;
}

/** Records a sent table read's outcome; the TABLE_READ_PAUSE_AFTER_FAILURES-th failure in a row pauses table reads. */
export function recordTablePageReadOutcome(ok: boolean, now: number = Date.now()): void {
  if (ok) {
    consecutiveFailures = 0;
    return;
  }
  consecutiveFailures += 1;
  if (consecutiveFailures >= TABLE_READ_PAUSE_AFTER_FAILURES) {
    consecutiveFailures = 0;
    pausedUntil = now + TABLE_READ_PAUSE_MS;
    console.error(`[table-page-reader] paused minutes=${TABLE_READ_PAUSE_MS / 60_000} after=${TABLE_READ_PAUSE_AFTER_FAILURES} consecutive failed table reads; ` +
      "table pages take the run's own read meanwhile");
  }
}

export function resetTablePageReaderPauseForTests(): void {
  consecutiveFailures = 0;
  pausedUntil = 0;
}

/** A table page read: the member that reads it and the vision config it is sent with. */
export interface TablePageRead {
  member: LlmPoolMember;
  vision: VisionConfig;
}

/**
 * The table page read for a run's page read on `vision`, or null when the run keeps its own read for every page: the
 * setting is off; the read is not plain page transcription on the default prompt (an output schema, a chosen prompt);
 * the route is not a hosted pool member (a local, private or operator route keeps its own egress); a project fallback is
 * named; or the pool has no reader.
 */
export function tablePageRead(
  vision: VisionConfig,
  outputSchema: Record<string, unknown> | null | undefined,
  options: { env?: NodeJS.ProcessEnv; pools?: CapabilityPools } = {},
): TablePageRead | null {
  if (readTablePageReader(options.env) === "off") return null;
  const prompt = vision.prompt?.trim();
  if (prompt && prompt !== "<OCR>") return null;
  if (!isPageTranscription({ vision, outputSchema: outputSchema ?? null })) return null;
  if (vision.target !== "hosted" || vision.remoteFallbackModelUri) return null;
  const pools = options.pools ?? activeCapabilityPools();
  // Only a run reading on a built-in vision pool member (the default route, or a project's choice of one).
  const model = vision.modelUri?.trim().toLowerCase();
  if (!model || !pools.vision.some((member) => member.kind === "llm" && member.builtin && member.model.toLowerCase() === model)) return null;
  const member = tablePageReaderMember(pools);
  if (!member) return null;
  return {
    member,
    vision: { ...vision, modelUri: member.model, prompt: TABLE_PAGE_READ_PROMPT, remoteFallbackModelUri: null },
  };
}
