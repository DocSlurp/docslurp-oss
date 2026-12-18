import { LANCEDB_KG_SEARCH_TABLE, LANCEDB_SUMMARIES_TABLE } from "@docslurp/shared";
import { vectorIndexConfig } from "./lancedb-vector-index.js";
import { Index, type Connection, type Table } from "@lancedb/lancedb";
import { performance } from "node:perf_hooks";
import { connectLanceDb } from "./lancedb-connection.js";
import { lanceMaintenancePool } from "./lancedb-maintenance-pool.js";

export type LanceDbMaintenanceOptions = {
  /** Build the first vector index once the table holds at least this many rows. */
  vectorIndexMinRows: number;
  /**
   * Versions older than this are deleted by optimize(). Lance's default is 7 days, which
   * keeps every pre-compaction fragment of a busy table in the bucket for a week.
   */
  versionRetentionMs?: number;
  /**
   * Every optimize() that indexes new rows appends one HNSW segment, and Lance never compacts
   * fragments that belong to different segments, so segments and fragments only grow. Past
   * this many segments the vector index is rebuilt into one (replace) and the table is
   * compacted afterwards. 0 or undefined disables consolidation.
   */
  maxIndexSegments?: number;
  /**
   * Skip consolidation above this many rows: a rebuild retrains HNSW over the whole table and
   * the following compaction rewrites every fragment. 0 or undefined means no cap.
   */
  consolidateMaxRows?: number;
};

/**
 * How documents reach a project table. `queued` (default): enqueue to the Postgres
 * outbox and let the table's single write-lease holder commit pending documents in one
 * batch. `direct`: every document commits its own merge-insert (optimistic, conflicts
 * under concurrency; kept as a fallback for setups without the worker database).
 */
export type LanceDbWriteMode = "queued" | "direct";

/**
 * `background` (default): the index stage returns once a document's rows are committed,
 * maintenance runs in the process maintenance pool on the cadence policy, and the vector index
 * is consolidated past maxIndexSegments. `inline`: the behaviour before 2026-10-14, exactly:
 * the stage awaits maintenance, queued mode uses the old trigger (optimizeEveryRows, default
 * 20,000, or optimizeIntervalSeconds; first run at min(rows, 1,000)), direct mode maintains after
 * every window, and there is no consolidation. The new cadence knobs do not apply in inline mode.
 */
export type LanceDbMaintenanceMode = "background" | "inline";

/** When a table is due for optimize() (index refresh + compaction + cleanup). */
export type LanceDbCadencePolicy = {
  /** Due once this many rows were written since the last optimize (unindexed tail size)... */
  optimizeEveryRows: number;
  /** ...or this many commits (each commit adds one small, separately scanned fragment)... */
  optimizeEveryCommits: number;
  /** ...or this long has passed since the last optimize with at least one row written... */
  optimizeIntervalMs: number;
  /** ...but never sooner than this after the previous optimize (each run adds one index segment). */
  optimizeMinIntervalMs: number;
};

export type LanceDbMaintenanceSettings = LanceDbMaintenanceOptions & LanceDbCadencePolicy & {
  enabled: boolean;
  mode: LanceDbMaintenanceMode;
  /** Max pages per write window (direct mode only). */
  reindexPages: number;
  writeMode: LanceDbWriteMode;
  versionRetentionMs: number;
  maxIndexSegments: number;
  consolidateMaxRows: number;
  /** Queued mode: max documents and records per merge-insert commit. */
  queueBatchDocuments: number;
  queueBatchRecords: number;
  /** Queued mode: how long a document waits for its rows to be committed before failing (retryable). */
  queueWaitTimeoutMs: number;
};

/** Defaults chosen from internal research notes */
export const DEFAULT_LANCEDB_CADENCE: LanceDbCadencePolicy & { maxIndexSegments: number; consolidateMaxRows: number } = {
  // A commit's rows land in one fragment; 2,000 rows (~1,000 pages) bounds the flat-scanned tail.
  optimizeEveryRows: 2_000,
  // Best measured trade-off between tail fragments (slower merge-insert and query) and index
  // segments (one per optimize): 20 commits beat 1, 4, 100 and "never" at 10k and 100k rows.
  optimizeEveryCommits: 20,
  // Staleness bound for trickle traffic (unchanged from the old interval).
  optimizeIntervalMs: 300_000,
  // Caps segment growth at 60 per hour per table under sustained load.
  optimizeMinIntervalMs: 60_000,
  // Query p50 rose from ~3 ms (1 segment) to 7-10 ms at ~30 and 15-20 ms at 60-76 segments.
  maxIndexSegments: 32,
  // A rebuild at 100k rows took 210 s wall / 380 s CPU and held a second table copy for the
  // retention window; larger tables keep their segments until a deliberate reindex.
  consolidateMaxRows: 100_000,
};

/** Inline (legacy) mode's queued-writer row trigger, the default before the cadence policy. */
export const LEGACY_OPTIMIZE_EVERY_ROWS = 20_000;

/**
 * Maintenance and write-path tuning from LANCEDB_URI, e.g.
 * s3://bucket/lancedb?vectorIndexMinRows=1000&versionRetentionMinutes=10&writeMode=queued.
 * Environment variables override the URI: LANCEDB_WRITE_MODE, LANCEDB_MAINTENANCE_MODE,
 * LANCEDB_OPTIMIZE_EVERY_ROWS, LANCEDB_OPTIMIZE_EVERY_COMMITS, LANCEDB_OPTIMIZE_INTERVAL_SECONDS,
 * LANCEDB_OPTIMIZE_MIN_INTERVAL_SECONDS, LANCEDB_MAX_INDEX_SEGMENTS, LANCEDB_CONSOLIDATE_MAX_ROWS.
 */
export function lanceDbMaintenanceSettings(
  params: URLSearchParams,
  env: Record<string, string | undefined> = process.env,
): LanceDbMaintenanceSettings {
  const read = (name: string, envName?: string) => (envName ? env[envName]?.trim() || null : null) ?? params.get(name);
  const positive = (name: string, fallback: number, envName?: string) => {
    const raw = read(name, envName);
    const value = Number(raw);
    return raw !== null && raw !== "" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
  };
  /** Like positive() but 0 is meaningful (disables the knob). */
  const nonNegative = (name: string, fallback: number, envName?: string) => {
    const raw = read(name, envName);
    const value = Number(raw);
    return raw !== null && raw !== "" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  };
  const mode = (env.LANCEDB_WRITE_MODE ?? params.get("writeMode") ?? "queued").trim().toLowerCase();
  const maintenanceMode = (read("maintenanceMode", "LANCEDB_MAINTENANCE_MODE") ?? "background").trim().toLowerCase();
  const d = DEFAULT_LANCEDB_CADENCE;
  const inline = maintenanceMode === "inline";
  return {
    enabled: !/^(0|false|no|off)$/i.test(params.get("maintenance") ?? ""),
    mode: inline ? "inline" : "background",
    reindexPages: positive("reindexPages", 20),
    vectorIndexMinRows: positive("vectorIndexMinRows", 1_000),
    writeMode: mode === "direct" ? "direct" : "queued",
    versionRetentionMs: positive("versionRetentionMinutes", 10) * 60_000,
    optimizeEveryRows: positive("optimizeEveryRows", inline ? LEGACY_OPTIMIZE_EVERY_ROWS : d.optimizeEveryRows, "LANCEDB_OPTIMIZE_EVERY_ROWS"),
    optimizeEveryCommits: positive("optimizeEveryCommits", d.optimizeEveryCommits, "LANCEDB_OPTIMIZE_EVERY_COMMITS"),
    optimizeIntervalMs: positive("optimizeIntervalSeconds", d.optimizeIntervalMs / 1_000, "LANCEDB_OPTIMIZE_INTERVAL_SECONDS") * 1_000,
    optimizeMinIntervalMs:
      nonNegative("optimizeMinIntervalSeconds", d.optimizeMinIntervalMs / 1_000, "LANCEDB_OPTIMIZE_MIN_INTERVAL_SECONDS") * 1_000,
    maxIndexSegments: inline ? 0 : nonNegative("maxIndexSegments", d.maxIndexSegments, "LANCEDB_MAX_INDEX_SEGMENTS"),
    consolidateMaxRows: nonNegative("consolidateMaxRows", d.consolidateMaxRows, "LANCEDB_CONSOLIDATE_MAX_ROWS"),
    queueBatchDocuments: positive("queueBatchDocuments", 256),
    queueBatchRecords: positive("queueBatchRecords", 20_000),
    queueWaitTimeoutMs: positive("queueWaitTimeoutSeconds", 600) * 1_000,
  };
}

/**
 * The cadence decision, from counters that are cheap to keep (no Lance call): rows and
 * commits written since the last optimize and when it ran. The queued writer evaluates the
 * same predicate in SQL (LanceDbWriteQueue.maybeMaintain); direct mode keeps the counters in
 * memory (DirectMaintenanceCadence).
 */
export function lanceDbMaintenanceDue(
  counters: { rowsSince: number; commitsSince: number; lastOptimizedAt: number | null },
  policy: LanceDbCadencePolicy,
  now = Date.now(),
): boolean {
  if (counters.rowsSince <= 0) return false;
  if (counters.lastOptimizedAt === null) return true;
  const elapsed = now - counters.lastOptimizedAt;
  if (elapsed < policy.optimizeMinIntervalMs) return false;
  return counters.rowsSince >= policy.optimizeEveryRows
    || counters.commitsSince >= policy.optimizeEveryCommits
    || elapsed >= policy.optimizeIntervalMs;
}

export type LanceDbMaintenanceResult = {
  ok: boolean;
  rows: number | null;
  optimizedMs: number | null;
  indexCreated: boolean;
  /** Whether the vector index was rebuilt into one segment (maxIndexSegments exceeded). */
  consolidated?: boolean;
  /** Vector index segments and rows not yet covered by it, after this run. */
  indexSegments?: number | null;
  unindexedRows?: number | null;
  /** The chunk-text FTS index was (re)built by this pass, and how long that took. */
  ftsRebuilt?: boolean;
  ftsMs?: number;
  /** The FTS build failed (the older index keeps serving) or is waiting out its back-off. */
  ftsError?: string;
  /** The vector index build or consolidation failed; everything else in the pass succeeded and the next pass retries. */
  vectorIndexError?: string;
  /** Fragments merged away by compaction and old versions / bytes removed by cleanup. */
  fragmentsRemoved?: number;
  versionsRemoved?: number;
  bytesRemoved?: number;
  error?: string;
};

// listIndices() reads index statistics; opt into the lighter centroid-free statistics (the
// upcoming Lance default) so per-window maintenance neither loads centroids nor logs a warning.
process.env.LANCE_INCLUDE_VECTOR_CENTROIDS ??= "false";

/** Pool / coordinator key of one Lance table (shared by every maintenance path). */
export const lanceMaintenanceKey = (uri: string, tableName: string) => `${uri}\u0000${tableName}`;

type MaintenanceTask = () => Promise<void>;
type Slot = { tail: Promise<void>; pending: Promise<void> | null };

/** Serialize every run; ordinary requests coalesce, strict erasure requests keep their own options. */
export function createMaintenanceCoordinator() {
  const slots = new Map<string, Slot>();
  return {
    request(key: string, task: MaintenanceTask, coalesce = true): Promise<void> {
      const existing = slots.get(key);
      if (coalesce && existing?.pending) return existing.pending;
      const slot = existing ?? { tail: Promise.resolve(), pending: null };
      slots.set(key, slot);
      let queued: Promise<void>;
      const run = async () => {
        if (slot.pending === queued) slot.pending = null;
        await task();
      };
      // Start the first task immediately, preserving the inline maintenance behaviour.
      const work = existing ? slot.tail.then(run) : run();
      queued = work.catch(() => undefined).finally(() => {
        if (slot.tail === queued) slots.delete(key);
      });
      slot.tail = queued;
      if (existing) slot.pending = queued;
      return queued;
    },
    activeKeys(): number { return slots.size; },
  };
}

const coordinator = createMaintenanceCoordinator();

/**
 * Request optimize + vector-index maintenance for one LanceDB table and wait for it. Runs are
 * serialized per table within this process and coalesced while busy. Never rejects: failures
 * (for example commit conflicts with other workers' writes) are logged and swallowed.
 */
export function requestLanceDbMaintenance(
  uri: string,
  tableName: string,
  options: LanceDbMaintenanceOptions,
): Promise<void> {
  return coordinator.request(lanceMaintenanceKey(uri, tableName), async () => {
    await runLanceDbMaintenance(uri, tableName, options);
  });
}

/** Erasure must observe success and must never join a run with weaker retention options. */
export async function requireLanceDbMaintenance(
  uri: string,
  tableName: string,
  options: LanceDbMaintenanceOptions,
): Promise<void> {
  let failure: unknown;
  await coordinator.request(lanceMaintenanceKey(uri, tableName), async () => {
    try {
      const result = await runLanceDbMaintenance(uri, tableName, options);
      if (!result.ok) throw new Error(result.error ?? "LanceDB erasure maintenance failed");
    } catch (error) { failure = error; }
  }, false);
  if (failure !== undefined) throw failure;
}

/**
 * Background maintenance: hand the run to the process maintenance pool without waiting. The
 * pool keeps it referenced until it settles, runs one per table, bounds concurrency across
 * tables and drains on graceful shutdown. Returns false once the pool is closing. The run itself
 * is serialized with every other maintenance run of the table through the process coordinator.
 */
export function scheduleLanceDbMaintenance(uri: string, tableName: string, options: LanceDbMaintenanceOptions): boolean {
  const key = lanceMaintenanceKey(uri, tableName);
  // The run goes through the same per-table coordinator as awaited and strict (erasure) runs, so a background pass
  // never optimizes or prunes a table at the same time as an erasure pass in this process.
  return lanceMaintenancePool().schedule(key, () => coordinator.request(key, async () => {
    await runLanceDbMaintenance(uri, tableName, options);
  }));
}

/** Below this many rows a merge-insert scan is cheap and a btree on "id" is not worth building. */
const ID_INDEX_MIN_ROWS = 1_000;

/**
 * LANCEDB_FTS_INDEX (on unless 0/false): maintenance also keeps a native
 * full-text (BM25) index on the chunk `text` column, which native search
 * queries instead of Postgres FTS. optimize() folds new rows into it like the
 * vector index; rows written since are still searched, by a flat scan.
 */
export function lanceDbFtsIndexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "false", "off", "no"].includes((env.LANCEDB_FTS_INDEX ?? "").trim().toLowerCase());
}

/**
 * Name of the chunk-text FTS index for the language-neutral (ICU) analyzer. An index under any other name was built
 * with another analyzer and is replaced by maintenance, once the current one exists.
 */
export const CHUNK_TEXT_FTS_INDEX_NAME = "text_fts_icu_v2";

/**
 * Version suffix of the current chunk-text index. v1 had no token positions, so it could not answer a quoted phrase;
 * v2 stores them. A reader can tell which one a table has from the index name (`chunkTextFtsIndexHasPositions`).
 */
export const CHUNK_TEXT_FTS_INDEX_VERSION = 2;

/** True when an index of this name stores token positions (v2 and later), so phrase queries may be sent to it. */
export function chunkTextFtsIndexHasPositions(name: string | null | undefined): boolean {
  const match = /^text_fts_.+_v(\d+)$/.exec(name ?? "");
  return match !== null && Number(match[1]) >= 2;
}

/**
 * LANCEDB_FTS_LANGUAGE selects the analyzer of the chunk-text index. Unset (or
 * `auto`) is the language-neutral default: ICU dictionary word segmentation
 * (Japanese, Chinese, Thai and every other script), lower-casing and accent
 * folding, no stemming and no stop-word list, since either one is per-language
 * and silently damages every other language in the table (an English stemmer
 * and stop list on German text). Naming a language (`English`, `German`, ...)
 * restores stemming and stop words for a deployment whose documents are in
 * that one language.
 */
export function chunkTextFtsLanguage(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env.LANCEDB_FTS_LANGUAGE ?? "").trim();
  return !value || value.toLowerCase() === "auto" ? null : value;
}

/**
 * The current index's name, which carries its analyzer: `text_fts_icu_v2` for the language-neutral one,
 * `text_fts_<language>_v2` for a named language. Changing LANCEDB_FTS_LANGUAGE therefore changes the name, and
 * maintenance rebuilds under the new name instead of keeping an index built with the old analyzer.
 */
export function chunkTextFtsIndexName(env: NodeJS.ProcessEnv = process.env): string {
  const language = chunkTextFtsLanguage(env);
  if (!language) return CHUNK_TEXT_FTS_INDEX_NAME;
  const slug = language.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  return `text_fts_${slug || "language"}_v${CHUNK_TEXT_FTS_INDEX_VERSION}`;
}

/** The chunk-text FTS index, with token positions so quoted phrases are answered from it. */
export function chunkTextFtsIndex(env: NodeJS.ProcessEnv = process.env): Index {
  const language = chunkTextFtsLanguage(env);
  if (language) {
    return Index.fts({ withPosition: true, baseTokenizer: "simple", language, stem: true, removeStopWords: true, lowercase: true, asciiFolding: true });
  }
  return Index.fts({ withPosition: true, baseTokenizer: "icu", stem: false, removeStopWords: false, lowercase: true, asciiFolding: true });
}

type IndexInfo = { name?: string; indexType?: string; columns: string[] };

const isTextFtsIndex = (index: IndexInfo) => index.columns.includes("text") && /fts|inverted/i.test(index.indexType ?? "");

/** True when the table has an FTS index on `text`. */
export function hasChunkTextFtsIndex(indices: IndexInfo[]): boolean {
  return indices.some(isTextFtsIndex);
}

/** True when the table's FTS index on `text` is the current one (current analyzer and version). */
export function hasCurrentChunkTextFtsIndex(indices: IndexInfo[], env: NodeJS.ProcessEnv = process.env): boolean {
  const current = chunkTextFtsIndexName(env);
  return indices.some((index) => isTextFtsIndex(index) && index.name === current);
}

/** Failed rebuilds back off per table: a full FTS build is expensive and every maintenance pass would retry it. */
const FTS_RETRY_BASE_MS = 10 * 60_000;
const FTS_RETRY_MAX_MS = 6 * 60 * 60_000;
const ftsFailures = new Map<string, { failedAt: number; failures: number }>();

/** Milliseconds until a failed FTS rebuild of `key` may be tried again (0 when it may be tried now). */
export function ftsRebuildBackoffMs(key: string, now = Date.now()): number {
  const failure = ftsFailures.get(key);
  if (!failure) return 0;
  const wait = Math.min(FTS_RETRY_MAX_MS, FTS_RETRY_BASE_MS * 2 ** (failure.failures - 1));
  return Math.max(0, failure.failedAt + wait - now);
}

export function resetFtsRebuildBackoff(): void {
  ftsFailures.clear();
}

export interface FtsEnsureResult {
  /** The current index was built by this call. */
  rebuilt: boolean;
  /** Time spent building (and dropping the old index), 0 when nothing was built. */
  ms: number;
  /** A failed rebuild is waiting out its back-off; the older index, if any, keeps serving. */
  backedOff?: boolean;
  /** The build failed; the older index, if any, keeps serving. */
  error?: string;
}

/**
 * Makes the current FTS index exist. The new index is built under its own name first and the old one is dropped only
 * after the build succeeded, so search never has a gap and a failed build leaves the old index serving. A failed
 * build is not thrown (the rest of maintenance still counts) and is not retried until its back-off passes.
 */
export async function ensureChunkTextFtsIndex(
  table: Table,
  indices: IndexInfo[],
  options: { key?: string; env?: NodeJS.ProcessEnv; now?: number } = {},
): Promise<FtsEnsureResult> {
  const env = options.env ?? process.env;
  if (hasCurrentChunkTextFtsIndex(indices, env)) return { rebuilt: false, ms: 0 };
  const key = options.key ?? "";
  const now = options.now ?? Date.now();
  if (ftsRebuildBackoffMs(key, now) > 0) return { rebuilt: false, ms: 0, backedOff: true };
  const name = chunkTextFtsIndexName(env);
  const started = performance.now();
  try {
    await table.createIndex("text", { config: chunkTextFtsIndex(env), name, replace: true });
  } catch (error) {
    const failures = (ftsFailures.get(key)?.failures ?? 0) + 1;
    ftsFailures.set(key, { failedAt: now, failures });
    return { rebuilt: false, ms: Math.round(performance.now() - started), error: error instanceof Error ? error.message : String(error) };
  }
  ftsFailures.delete(key);
  // Only now is the older analyzer's index redundant. A failed drop leaves a spare index and is retried next pass.
  for (const stale of indices.filter((index) => isTextFtsIndex(index) && index.name !== name)) {
    if (stale.name) await table.dropIndex(stale.name).catch((error: unknown) => console.warn(
      `[lancedb] could not drop the old fts index ${stale.name}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return { rebuilt: true, ms: Math.round(performance.now() - started) };
}

export async function runLanceDbMaintenance(
  uri: string,
  tableName: string,
  options: LanceDbMaintenanceOptions,
): Promise<LanceDbMaintenanceResult> {
  const started = performance.now();
  let db: Connection | undefined;
  let table: Table | undefined;
  let rows: number | null = null;
  let optimizedMs: number | null = null;
  let indexCreated = false;
  let consolidated = false;
  let fts: FtsEnsureResult | null = null;
  let vectorIndexError: string | undefined;
  try {
    db = await connectLanceDb(uri);
    table = await db.openTable(tableName);
    const retentionMs = options.versionRetentionMs;
    const optimizeOptions = () =>
      retentionMs !== undefined ? { cleanupOlderThan: new Date(Date.now() - Math.max(0, retentionMs)) } : undefined;
    // Compacts small write fragments, prunes versions older than the retention window,
    // and folds newly written rows into any existing indices (as one new index segment).
    const optimizeStarted = performance.now();
    const stats = await table.optimize(optimizeOptions());
    if (retentionMs !== undefined && retentionMs <= 0) {
      // Erasure: the pass above keeps the version it compacted from (versions the call itself
      // creates are newer than its cutoff), and that version still references the fragment
      // holding the deleted rows. A second pass prunes it.
      const pruned = await table.optimize(optimizeOptions());
      stats.compaction.fragmentsRemoved += pruned.compaction.fragmentsRemoved;
      stats.prune.oldVersionsRemoved += pruned.prune.oldVersionsRemoved;
      stats.prune.bytesRemoved += pruned.prune.bytesRemoved;
    }
    optimizedMs = Math.round(performance.now() - optimizeStarted);
    rows = await table.countRows();
    let indices = await table.listIndices();
    // The knowledge-graph search table holds text only: no vector column to index or consolidate, no documentId
    // column to filter by. It still gets optimize() (compaction, version pruning), the id btree and the FTS index.
    const textOnlyTable = tableName === LANCEDB_KG_SEARCH_TABLE;
    let vectorIndex = textOnlyTable ? undefined : indices.find((index) => index.columns.includes("vector"));
    // Scalar and full-text indexes first: a vector-index failure must never leave merge-insert, documentId prefilters,
    // purges or keyword search without their indexes.
    if (rows >= ID_INDEX_MIN_ROWS && !indices.some((index) => index.columns.includes("id"))) {
      // merge-insert joins on "id"; a btree lets it look keys up instead of scanning the table.
      await table.createIndex("id", { config: Index.btree(), replace: false });
    }
    // The summaries table is read only by documentId (every search prefilters on it), so it is indexed at any size.
    const documentIdIndexMinRows = tableName === LANCEDB_SUMMARIES_TABLE ? 1 : ID_INDEX_MIN_ROWS;
    if (!textOnlyTable && rows >= documentIdIndexMinRows && !indices.some((index) => index.columns.includes("documentId"))) {
      // Search scopes every query by documentId (an IN list, or NOT IN a few excluded documents)
      // and purges delete by it. BTREE rather than BITMAP: a large project holds thousands of
      // distinct documents, and LanceDB recommends BITMAP only below a few hundred distinct values.
      // Rows written later are folded into it by optimize(), like the other indexes.
      await table.createIndex("documentId", { config: Index.btree(), replace: false });
    }
    if (lanceDbFtsIndexEnabled() && rows > 0) {
      fts = await ensureChunkTextFtsIndex(table, indices, { key: lanceMaintenanceKey(uri, tableName) });
      if (fts.error) console.warn(`[lancedb] fts rebuild failed table=${tableName} fts_ms=${fts.ms} error=${fts.error.split("\n")[0]}`);
    }
    if (!textOnlyTable) {
      try {
        // Keyword-only (text) rows carry a null vector. Lance cannot train an index over zero vectors, so the
        // threshold counts rows that have one, not all rows.
        const vectorRows = !vectorIndex && rows >= Math.max(1, options.vectorIndexMinRows)
          ? await table.countRows("vector IS NOT NULL")
          : rows;
        if (!vectorIndex && vectorRows >= Math.max(1, options.vectorIndexMinRows)) {
          // replace=false: a concurrent worker that already built the index wins.
          await table.createIndex("vector", { config: vectorIndexConfig(vectorRows), replace: false });
          indexCreated = true;
        } else if (
          vectorIndex
          && options.maxIndexSegments
          && (vectorIndex.numSegments ?? 1) > options.maxIndexSegments
          && (!options.consolidateMaxRows || rows <= options.consolidateMaxRows)
        ) {
          // Collapse the delta segments into one index, then compact: fragments split by segment
          // boundaries become mergeable once a single segment covers them all.
          await table.createIndex("vector", { config: vectorIndexConfig(rows), replace: true });
          const compacted = await table.optimize(optimizeOptions());
          stats.compaction.fragmentsRemoved += compacted.compaction.fragmentsRemoved;
          stats.prune.oldVersionsRemoved += compacted.prune.oldVersionsRemoved;
          stats.prune.bytesRemoved += compacted.prune.bytesRemoved;
          consolidated = true;
        }
      } catch (error) {
        // Reported, not thrown: compaction, pruning and the other indexes already succeeded, and the next due pass
        // retries the vector index (writes keep being searched by flat scan meanwhile).
        vectorIndexError = error instanceof Error ? error.message : String(error);
        console.warn(`[lancedb] vector index failed table=${tableName} rows=${rows} error=${vectorIndexError.split("\n")[0]}`);
      }
    }
    if (indexCreated || consolidated) {
      indices = await table.listIndices();
      vectorIndex = indices.find((index) => index.columns.includes("vector"));
    }
    const indexSegments = vectorIndex ? vectorIndex.numSegments ?? null : null;
    const unindexedRows = vectorIndex ? vectorIndex.numUnindexedRows ?? null : null;
    const fragmentsRemoved = stats?.compaction?.fragmentsRemoved ?? 0;
    const versionsRemoved = stats?.prune?.oldVersionsRemoved ?? 0;
    const bytesRemoved = stats?.prune?.bytesRemoved ?? 0;
    console.log(
      `[lancedb] maintenance table=${tableName} rows=${rows} optimized_ms=${optimizedMs} ` +
        `fragments_removed=${fragmentsRemoved} versions_removed=${versionsRemoved} bytes_removed=${bytesRemoved} ` +
        `index_created=${indexCreated} consolidated=${consolidated} index_segments=${indexSegments ?? "-"} ` +
        `unindexed_rows=${unindexedRows ?? "-"} fts_rebuilt=${fts?.rebuilt ?? false} fts_ms=${fts?.ms ?? 0} ` +
        `total_ms=${Math.round(performance.now() - started)}`,
    );
    return {
      ok: true, rows, optimizedMs, indexCreated, consolidated, indexSegments, unindexedRows,
      fragmentsRemoved, versionsRemoved, bytesRemoved,
      ftsRebuilt: fts?.rebuilt ?? false, ftsMs: fts?.ms ?? 0,
      ...(fts?.error ? { ftsError: fts.error } : fts?.backedOff ? { ftsError: "rebuild backed off after a failure" } : {}),
      ...(vectorIndexError ? { vectorIndexError } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[lancedb] maintenance failed table=${tableName} rows=${rows ?? "?"} ` +
        `total_ms=${Math.round(performance.now() - started)} error=${message.split("\n")[0]}`,
    );
    return { ok: false, rows, optimizedMs, indexCreated, consolidated, error: message };
  } finally {
    table?.close();
    db?.close();
  }
}
