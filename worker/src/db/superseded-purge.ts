import { formatLogError } from "@docslurp/shared/error-details";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import {
  DEFAULT_RETAINED_VERSIONS,
  isLanceDbVectorTable,
  LANCEDB_CHUNKS_TABLE,
  LANCEDB_SUMMARIES_TABLE,
  SUMMARY_TREE_BUILD_STALE_MS,
  SUMMARY_TREE_CLEANUP_KIND,
  MAX_RETAINED_VERSIONS,
  MIN_RETAINED_VERSIONS,
  resolveLanceDbConfig,
  resolveObjectStorageConfig,
  VectorNamespaceManager,
} from "@docslurp/shared";
import type { Sql } from "postgres";

import { lockProjectGraph, refreshGraphElements } from "../graph/graph-store.js";
import { appendProjectRunEvent } from "./run-event-store.js";
import { invalidateRunBriefsForDocument } from "./run-brief-ledger.js";
import { keyFromStorageUri } from "../tools/storage.js";
import { connectLanceDb } from "../stages/lancedb-connection.js";
import { deleteLanceDbRecords, isRetryableLanceCommitError } from "../stages/lancedb-writer.js";
import { legacyEmbeddingLocations, legacyOrgTable } from "../stages/lancedb-legacy-layout.js";
import { lanceDbMaintenanceSettings, requestLanceDbMaintenance, requireLanceDbMaintenance } from "../stages/lancedb-maintenance.js";
import { createErasureSharing } from "./shared-erasure.js";
import { LANCE_DELETE_LEASE_WAIT_MS, markLanceDbHistoryPruneDue, withLanceMaintenanceLease, withLanceWriteLease } from "../stages/lancedb-write-queue.js";

/**
 * Superseded-version purge.
 *
 * When a newer canonical version completes, the supersede trigger hides the
 * old version from search and corpus counts in the same transaction. The old
 * version then sits in a shadow state for a short grace period, so searches
 * already in flight can still read its chunks, before this sweep deletes its
 * derived data: object-storage artifacts, LanceDB rows, and chunk/page/summary
 * rows. The documents row stays as a tombstone for version history, and the raw
 * source upload is kept unless STORAGE_URI sets purgeSupersededSources=true.
 */

/** Per-document derived rows. Tags, corrections, stage states and events are history and stay. */
const DERIVED_TABLES = [
  "document_chunks", // cascades chunk_entities
  "kg_edge_evidence",
  "kg_document_state",
  "document_pages",
  "document_summaries",
  "document_propositions",
  "page_stage_states",
  "page_work_tasks",
  "pii_detections",
  // Operator-only PII findings (detector confidence) of the superseded version.
  "pii_page_findings",
  "search_index_staleness",
  "vector_indexes",
  // Deferred indexing: a superseded version is a tombstone, not a delete, so these do not cascade away.
  "document_page_states",
  "document_maps",
  "document_page_vectors",
  // Summary tree registry (no text); the summaries table rows go through deleteDocumentSummaries.
  "document_summary_tree_nodes",
  "document_summary_trees",
] as const;

/**
 * Search-only rows removed when a superseded version is archived instead of
 * purged. Archived versions stay browsable (pages, Markdown, page images,
 * summaries, PII detections and history are kept) but are never searchable.
 * Propositions are retrieval units, so they go; grounded summaries and
 * document summaries are reader-facing, so they stay.
 */
const ARCHIVE_TABLES = [
  "document_chunks", // cascades chunk_entities
  "kg_edge_evidence",
  "kg_document_state",
  "document_propositions",
  "search_index_staleness",
  "vector_indexes",
  "document_page_states",
  "document_maps",
  "document_page_vectors",
  // The summary tree is a search index: an archived version keeps none of it.
  "document_summary_tree_nodes",
  "document_summary_trees",
] as const;

const SAFE_DOCUMENT_ID = /^[A-Za-z0-9_-]+$/;

export interface PurgeStorage {
  bucket: string;
  listKeys(options: { prefix: string; maxKeys?: number }): Promise<{ keys: string[] }>;
  deleteKeys(keys: string[]): Promise<void>;
}

/** Deletes the rows of the given documents from one LanceDB table (one commit). */
export type DeleteVectorRows = (args: {
  uri: string;
  table: string;
  documentIds: string[];
  /**
   * Also compact the table and prune every older version now (cleanupOlderThan: now), so the
   * deleted rows' text and vectors leave the bucket instead of lingering in old fragments for
   * the version-retention window. Set for expired extracts and for every summaries-table delete.
   * Strict: the call rejects unless compaction and history pruning succeeded.
   */
  purgeHistory?: boolean;
  // Resolves "missing" when the table does not exist: nothing was deleted, no history to prune.
}) => Promise<void | "missing">;

/** Drops a whole LanceDB table (org deletion). Missing tables are not an error. */
export type DropVectorTable = (args: { uri: string; table: string }) => Promise<void>;

export interface SupersededPurgeOptions {
  /** Seconds a superseded version stays readable before its data is deleted. */
  graceSeconds: number;
  batchSize: number;
  deleteSources: boolean;
  lancedbRoot: string;
  deleteVectorRows?: DeleteVectorRows;
  dropVectorTable?: DropVectorTable;
  /**
   * Compacts a table and prunes every older version now, without deleting a current row (strict: rejects unless both
   * succeeded). Used when a queued summary-tree removal finds a tree rebuilt after it was asked for.
   */
  pruneVectorHistory?: (args: { uri: string; table: string }) => Promise<unknown>;
  /** Deletes LanceDB rows by id (`vector_rows` queue entries). Defaults to deleteLanceDbRecords. */
  deleteVectorIds?: (args: { uri: string; table: string; ids: string[] }) => Promise<void>;
  /** How long the deleted-document and storage sweeps' LanceDB work waits for a table's lease (default 60 s). */
  vectorLeaseWaitMs?: number;
  /** Cleanup-queue rows claimed per batch; vector and storage work is grouped per batch. */
  cleanupBatchSize?: number;
}

export interface SupersededPurgeResult {
  purged: number;
  failed: number;
  /** Superseded versions kept browsable (search data removed) within the retention window. */
  archived?: number;
  /** Queue rows deferred because their target is still in use (an earlier run's figure folder a row still vouches for). */
  deferred?: number;
}

type RetentionAction = "archive" | "purge";

/**
 * Chains worth ranking this sweep: those with a superseded version that is not archived yet (still to archive
 * or purge), plus chains in an organization or project whose retention setting changed since it was
 * last fully swept (archived versions may now exceed the keep count). Fully archived chains with unchanged
 * settings are never touched, so a sweep stays proportional to pending work, not to total history.
 */
export function retentionCandidateChains(sql: Sql<Record<string, unknown>>) {
  return sql`
    select distinct d.project_id, coalesce(d.canonical_id, 'legacy:' || d.id) as chain_key
    from documents d
    join organizations o on o.id = d.org_id
    left join projects w on w.id = d.project_id
    where d.superseded_at is not null and d.purged_at is null
      and (
        d.archived_at is null
        -- No live row left (the current version was deleted): archived predecessors still need purging.
        or not exists (
          select 1 from documents live
          where live.project_id = d.project_id
            and coalesce(live.canonical_id, 'legacy:' || live.id) = coalesce(d.canonical_id, 'legacy:' || d.id)
            and live.superseded_at is null and live.purged_at is null
        )
        or o.retention_changed_at > coalesce(o.retention_swept_at, '-infinity'::timestamptz)
        or w.retention_changed_at > coalesce(w.retention_swept_at, '-infinity'::timestamptz)
      )
  `;
}

/** Marks every retention setting change up to `sweptAt` as fully applied. */
export async function markRetentionSwept(sql: Sql<Record<string, unknown>>, sweptAt: Date): Promise<void> {
  await sql`
    update organizations set retention_swept_at = ${sweptAt}
    where retention_changed_at is not null and retention_changed_at <= ${sweptAt}
      and (retention_swept_at is null or retention_swept_at < retention_changed_at)`;
  await sql`
    update projects set retention_swept_at = ${sweptAt}
    where retention_changed_at is not null and retention_changed_at <= ${sweptAt}
      and (retention_swept_at is null or retention_swept_at < retention_changed_at)`;
}

/**
 * One query per sweep. Ranks unpurged completed versions per (project_id,
 * canonical_id) newest first (rank 1 is current), computes each chain's keep count
 * in SQL (same rule as `effectiveRetainedVersions`), and returns only
 * actionable superseded, past-grace rows, limited to `limit`. A superseded
 * rank-1 row has no live current in its chain and is purged. Only completed
 * rows take a slot: superseded failed/cancelled/pii_blocked rows are always
 * purged, and queued/processing/blocked rows (re-index children included) are
 * neither ranked nor evict anything.
 */
export async function retentionActions(
  sql: Sql<Record<string, unknown>>,
  graceSeconds: number,
  limit: number,
): Promise<{ id: string; action: RetentionAction }[]> {
  const rows = await sql<{ id: string; action: RetentionAction }[]>`
    with chains as (${retentionCandidateChains(sql)}),
    -- A version replaced by its own re-index (reindex_of) is purged and takes no retention slot:
    -- its replacement occupies the slot, so a config change never evicts an older archived version.
    reindexed as (
      select d.id, d.superseded_at
      from documents d
      join documents rep on rep.id = d.superseded_by_document_id and rep.reindex_of = d.id
      where d.purged_at is null and d.superseded_at is not null
    ),
    ranked as (
      select d.id, d.superseded_at, d.archived_at, d.org_id, d.project_id,
        row_number() over (
          partition by d.project_id, coalesce(d.canonical_id, 'legacy:' || d.id)
          order by d.created_at desc, d.id desc
        )::int as version_rank
      from documents d
      join chains c on c.project_id = d.project_id
        and c.chain_key = coalesce(d.canonical_id, 'legacy:' || d.id)
      where d.purged_at is null
        and d.status = 'completed'
        and not exists (select 1 from reindexed x where x.id = d.id)
    ),
    keep as (
      select r.id, r.version_rank, r.archived_at, r.superseded_at,
        least(${MAX_RETAINED_VERSIONS}::int, greatest(${MIN_RETAINED_VERSIONS}::int,
          coalesce(w.retain_document_versions, o.retain_document_versions, ${DEFAULT_RETAINED_VERSIONS}::int))) as keep_count
      from ranked r
      join organizations o on o.id = r.org_id
      left join projects w on w.id = r.project_id
    )
    select id, action from (
      select id, superseded_at,
        case when version_rank > 1 and version_rank <= keep_count then 'archive' else 'purge' end as action
      from keep
      where superseded_at is not null
        and superseded_at < now() - make_interval(secs => ${graceSeconds})
        and (
          version_rank = 1 or version_rank > keep_count
          or (version_rank <= keep_count and archived_at is null)
        )
      union
      select id, superseded_at, 'purge' as action
      from reindexed
      where superseded_at < now() - make_interval(secs => ${graceSeconds})
      union
      -- Superseded versions that never completed hold no slot and no value.
      select d.id, d.superseded_at, 'purge' as action
      from documents d
      join chains c on c.project_id = d.project_id
        and c.chain_key = coalesce(d.canonical_id, 'legacy:' || d.id)
      where d.purged_at is null and d.superseded_at is not null and d.status <> 'completed'
        and d.superseded_at < now() - make_interval(secs => ${graceSeconds})
    ) actionable
    order by superseded_at
    limit ${limit}
  `;
  return rows.map((row) => ({ id: row.id, action: row.action }));
}

type ClaimedDocument = {
  id: string;
  project_id: string;
  org_id: string;
  user_id: string;
  run_id: string | null;
  source_key: string;
  superseded_by_document_id: string | null;
  replacement_run_id: string | null;
  replacement_user_id: string | null;
  shared_with_dedup_copies: boolean;
  /**
   * A live dedup copy in the same project still serves this version's LanceDB
   * rows. Copies in other projects have their own rows in their own database.
   */
  vectors_shared: boolean;
  /** A partial reprocess still reads this version's storage artifacts. */
  artifacts_reused: boolean;
  source_shared: boolean;
};

type VectorIndexRow = { backend: string; embedding_model: string; dimension: number };

/**
 * Sweep cadence and grace are fixed: superseded versions stay readable for a
 * minute so in-flight searches can finish, then are purged within ~30s. Raw
 * source deletion is a storage policy: STORAGE_URI ?purgeSupersededSources=true.
 */
export function purgeConfig(): SupersededPurgeOptions & { intervalMs: number } {
  return {
    intervalMs: 30_000,
    graceSeconds: 60,
    batchSize: 25,
    deleteSources: resolveObjectStorageConfig().purgeSupersededSources,
    lancedbRoot: resolveLanceDbConfig().root,
  };
}

/** Deletes documents' rows from a LanceDB table, retrying commit conflicts with concurrent writers. */
export const deleteLanceDbDocumentRows: DeleteVectorRows = (args) => deleteDocumentRows(args);

/**
 * How long a superseded version's delete waits for the table's write lease: it holds the project graph lock that
 * extraction waits on, so it soon goes ahead without the lease.
 */
const SUPERSEDED_DELETE_LEASE_WAIT_MS = 5_000;

/**
 * The cleanup sweeps' delete: each table's delete commit takes the table's fleet-wide write lease, in turn with ingest.
 * `sql` is the root connection (see withLanceWriteLease).
 *
 * It runs no compaction of its own for an ordinary delete. The sweep notes every such table (scheduleHistoryPrune), and
 * the maintenance sweep compacts and prunes it once under the table's maintenance lease. Compacting here as well would
 * hold the cleanup transaction open for a full pass and preempt other workers' compactions and index builds.
 */
const leasedDocumentRowDelete = (sql: Sql<Record<string, unknown>>, waitMs = LANCE_DELETE_LEASE_WAIT_MS): DeleteVectorRows => (args) => {
  if (args.documentIds.length === 0) return Promise.resolve();
  if (args.purgeHistory) return eraseShared(sql, args, waitMs);
  // One wait budget for the delete and every retry: the cleanup transaction is idle throughout.
  const deadline = Date.now() + waitMs;
  return deleteDocumentRows(args, {
    write: (work) => withLanceWriteLease(sql, { uri: args.uri, table: args.table, waitMs: Math.max(0, deadline - Date.now()) }, work),
  });
};

const sharedErasures = createErasureSharing();

/**
 * Deletes the documents' rows (none: history only) and prunes the table's older versions now, in one pass with the
 * other sweeps' erasures of that table that are waiting. Strict: rejects unless the compaction and pruning succeeded.
 */
async function eraseShared(
  sql: Sql<Record<string, unknown>>, { uri, table, documentIds }: { uri: string; table: string; documentIds: string[] }, waitMs: number,
): Promise<void | "missing"> {
  // Before joining: a refused id must fail its own caller only.
  assertSafeDocumentIds(documentIds);
  return await sharedErasures.erase(`${uri}#${table}`, documentIds, waitMs, async (batch) => {
    const began = Date.now();
    // One wait budget for the delete, the compaction and every retry: the callers' cleanup transactions idle throughout.
    const target = () => ({ uri, table, waitMs: Math.max(0, began + batch.waitMs() - Date.now()) });
    let closed: string[] | undefined;
    const outcome = await deleteDocumentRows({ uri, table, documentIds: () => (closed ??= batch.close()), purgeHistory: true }, {
      write: (work) => withLanceWriteLease(sql, target(), work),
      compaction: (work) => withLanceMaintenanceLease(sql, target(), work),
    });
    if (outcome !== "missing") {
      console.log(`[lancedb] erasure table=${table} callers=${batch.callers()} documents=${closed?.length ?? 0} total_ms=${Date.now() - began}`);
    }
    return outcome;
  });
}

function assertSafeDocumentIds(documentIds: readonly string[]): void {
  for (const documentId of documentIds) {
    if (!SAFE_DOCUMENT_ID.test(documentId)) throw new Error(`Unsafe document id for LanceDB delete: ${documentId}`);
  }
}

type LeasedWork = (work: () => Promise<void>) => Promise<void>;

async function deleteDocumentRows(
  { uri, table: tableName, documentIds, purgeHistory }: Omit<Parameters<DeleteVectorRows>[0], "documentIds"> & {
    /** A function is read once the write lease is held, just before the delete. */
    documentIds: string[] | (() => string[]);
  },
  lease?: { write: LeasedWork; compaction?: LeasedWork },
): Promise<void | "missing"> {
  if (Array.isArray(documentIds)) {
    if (documentIds.length === 0) return;
    assertSafeDocumentIds(documentIds);
  }
  const db = await connectLanceDb(uri);
  try {
    // Nothing was deleted, so there is no history to prune.
    if (!(await db.tableNames()).includes(tableName)) return "missing";
    // Opened inside the lease: another writer may have committed while this one waited for its turn.
    const commit = async () => {
      const all = Array.isArray(documentIds) ? documentIds : documentIds();
      if (all.length === 0) return;
      const table = await db.openTable(tableName);
      try {
        // Deletes are visible to readers immediately (deletion vectors);
        // maintenance then compacts them out of the table and its index.
        for (let index = 0; index < all.length; index += VECTOR_DELETE_CHUNK) {
          const ids = all.slice(index, index + VECTOR_DELETE_CHUNK).map((id) => `'${id}'`).join(", ");
          await table.delete(`"documentId" IN (${ids})`);
        }
      } finally {
        table.close();
      }
    };
    // The write lease covers the commits only: compaction runs beside ingest and must not hold it up.
    await retryLanceCommit(() => lease ? lease.write(commit) : commit());
    const maintenance = lanceDbMaintenanceSettings(resolveLanceDbConfig().params);
    if (purgeHistory) {
      // Keep the durable cleanup row unless compaction and history pruning actually succeed. The delete is committed by
      // now, so a conflict repeats the compaction alone.
      const compact = () => requireLanceDbMaintenance(uri, tableName, { ...maintenance, versionRetentionMs: 0 });
      await retryLanceCommit(() => lease?.compaction ? lease.compaction(compact) : compact());
    } else if (maintenance.enabled && !lease) {
      await requestLanceDbMaintenance(uri, tableName, maintenance);
    }
  } finally {
    db.close();
  }
}

/** Writers that do not take a lease (summary rows, a delete that gave up waiting) can still conflict. */
async function retryLanceCommit(work: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= 7 || !isRetryableLanceCommitError(error)) throw error;
      await delay(50 * 2 ** Math.min(attempt, 5) * (0.5 + Math.random()));
    }
  }
}

/** The sweeps' LanceDB deletes under the write lease, unless the caller supplies its own. */
function withLeasedDeletes(sql: Sql<Record<string, unknown>>, options: SupersededPurgeOptions, waitMs = options.vectorLeaseWaitMs): SupersededPurgeOptions {
  return {
    ...options,
    deleteVectorRows: options.deleteVectorRows ?? leasedDocumentRowDelete(sql, waitMs),
    pruneVectorHistory: options.pruneVectorHistory ?? (({ uri, table }) =>
      eraseShared(sql, { uri, table, documentIds: [] }, waitMs ?? LANCE_DELETE_LEASE_WAIT_MS)),
    deleteVectorIds: options.deleteVectorIds ?? (({ uri, table, ids }) =>
      withLanceWriteLease(sql, { uri, table, ...(waitMs === undefined ? {} : { waitMs }) }, () => deleteLanceDbRecords(uri, table, ids))),
  };
}

export const dropLanceDbTable: DropVectorTable = async ({ uri, table }) => {
  const db = await connectLanceDb(uri);
  try {
    if ((await db.tableNames()).includes(table)) await db.dropTable(table);
  } finally {
    db.close();
  }
};

const VECTOR_DELETE_CHUNK = 500;

function belongsToDocument(key: string, documentId: string): boolean {
  const parts = key.split("/");
  // Artifacts live under `<user>/<run>/<kind>/<documentId>[./]...` (index >= 3)
  // or `extracts/<org>/<ext>/<kind>/<documentId>[./]...` (index >= 4).
  // Never match segment 0 (`<user>` / `extracts`), segment 1 (`<run>` / `<org>`), or `<kind>`.
  const startIdx = parts[0] === "extracts" ? 4 : 3;
  for (let i = startIdx; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    if (seg === documentId || seg.startsWith(`${documentId}.`)) return true;
  }
  return false;
}

/** Embedding artifact keys (`<user>/<run>/embeddings/<documentId>.json`) among deleted keys, as stored URIs. */
function embeddingArtifactUris(bucket: string, keys: readonly string[]): string[] {
  return keys.filter((key) => key.includes("/embeddings/")).map((key) => `s3://${bucket}/${key}`);
}

/**
 * Drops embedding_reuse_refs rows pointing into embedding artifacts that are
 * being deleted, so content-addressed lookups never find a stale pointer.
 * Refs are a cache: dropping them before the delete is safe if it then fails.
 * Always requires an explicit `orgScope` (single org_id or per-key org map) so
 * cache invalidation never widens across organizations, and locks matched rows
 * in canonical `(org_id ASC, embed_key ASC)` PK order to prevent 40P01 deadlocks.
 */
export async function forgetEmbeddingReuseRefsForKeys(
  sql: Sql<Record<string, unknown>>,
  bucket: string,
  keys: readonly string[],
  orgScope: string | ReadonlyMap<string, string | null> | null | undefined,
): Promise<void> {
  const embeddingKeys = keys.filter((key) => key.includes("/embeddings/"));
  if (embeddingKeys.length === 0 || !orgScope || !(await tableExists(sql, "embedding_reuse_refs"))) return;
  if (typeof orgScope === "string") {
    const trimmedOrg = orgScope.trim();
    if (!trimmedOrg) return;
    const uris = embeddingArtifactUris(bucket, embeddingKeys);
    await sql`
      with locked as (
        select org_id, embed_key
        from embedding_reuse_refs
        where org_id = ${trimmedOrg}
          and artifact_uri = any(${sql.array(uris)}::text[])
        order by org_id asc, embed_key asc
        for update
      )
      delete from embedding_reuse_refs r
      using locked l
      where r.org_id = l.org_id
        and r.embed_key = l.embed_key
    `;
    return;
  }
  if (typeof orgScope === "object" && typeof orgScope.get === "function") {
    const pairs = new Map<string, { uri: string; orgId: string }>();
    for (const key of embeddingKeys) {
      const orgId = orgScope.get(key)?.trim();
      if (!orgId) continue;
      const uri = `s3://${bucket}/${key}`;
      pairs.set(`${orgId}\u0000${uri}`, { uri, orgId });
    }
    if (pairs.size === 0) return;
    const pairList = [...pairs.values()];
    await sql`
      with pairs as (
        select distinct t.org_id, t.artifact_uri
        from unnest(
          ${sql.array(pairList.map((p) => p.orgId))}::text[],
          ${sql.array(pairList.map((p) => p.uri))}::text[]
        ) as t(org_id, artifact_uri)
      ),
      locked as (
        select r.org_id, r.embed_key
        from embedding_reuse_refs r
        join pairs p on r.org_id = p.org_id and r.artifact_uri = p.artifact_uri
        order by r.org_id asc, r.embed_key asc
        for update of r
      )
      delete from embedding_reuse_refs r
      using locked l
      where r.org_id = l.org_id
        and r.embed_key = l.embed_key
    `;
    return;
  }
}

/** Purge storage whose deletes also forget embedding reuse refs into the deleted artifacts. */
function forgettingEmbeddingReuseRefs(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  purgingDocumentId: string | null = null,
  orgScope?: string | ReadonlyMap<string, string | null> | null,
): PurgeStorage {
  return {
    bucket: storage.bucket,
    listKeys: (options) => storage.listKeys(options),
    deleteKeys: async (keys) => {
      // A recovered upload may reuse its raw key in a new document after the
      // old run's cleanup was queued. Recheck ownership at deletion time.
      const sources = keys.filter(key => key.includes("/raw/"));
      const retained = new Set(sources.length ? (await sql<{ source_key: string }[]>`
        select source_key from documents where source_key = any(${sql.array(sources)})
          and purged_at is null and id is distinct from ${purgingDocumentId}
        union
        select f.source_key from upload_session_files f join upload_sessions s on s.id = f.session_id
        where f.source_key = any(${sql.array(sources)}) and s.status in ('initializing', 'pending', 'uploading', 'ingesting')
      `).map(row => row.source_key) : []);
      const deletable = keys.filter(key => !retained.has(key));
      await forgetEmbeddingReuseRefsForKeys(sql, storage.bucket, deletable, orgScope);
      await storage.deleteKeys(deletable);
    },
  };
}

async function existingTables(
  sql: Sql<Record<string, unknown>>,
  names: readonly string[] = DERIVED_TABLES,
): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    select name from unnest(${sql.array([...names])}::text[]) as name
    where to_regclass('public.' || name) is not null
  `;
  return rows.map((row) => row.name);
}

/**
 * Purges up to `batchSize` superseded versions whose grace period has passed.
 * Each document is claimed with FOR UPDATE SKIP LOCKED, so concurrent workers
 * never purge the same document, and the claim commits only after external
 * deletes succeed; a failure leaves the document for the next sweep.
 */
export async function purgeSupersededDocuments(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  sweepOptions: SupersededPurgeOptions,
): Promise<SupersededPurgeResult> {
  const options = withLeasedDeletes(sql, sweepOptions, SUPERSEDED_DELETE_LEASE_WAIT_MS);
  const deleteVectorRows = options.deleteVectorRows ?? deleteLanceDbDocumentRows;
  const tables = await existingTables(sql);
  const result: SupersededPurgeResult = { purged: 0, failed: 0 };
  const [started] = await sql<{ now: Date }[]>`select clock_timestamp() as now`;
  const actions = await retentionActions(sql, options.graceSeconds, options.batchSize);
  // Nothing left to do: every pending retention setting change is now applied.
  if (actions.length === 0) await markRetentionSwept(sql, started!.now);
  const archiveTables = await existingTables(sql, ARCHIVE_TABLES);

  for (const { id: candidateId, action } of actions) {
    try {
      await sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        const [doc] = await client<ClaimedDocument[]>`
          select d.id, d.project_id, coalesce(d.org_id, r.org_id, p.org_id) as org_id, d.user_id, d.run_id, d.source_key, d.superseded_by_document_id,
            replacement.run_id as replacement_run_id,
            replacement.user_id as replacement_user_id,
            exists (
              select 1 from documents copy
              left join projects cp on cp.id = copy.project_id
              where copy.deduped_from_document_id = d.id and copy.purged_at is null
                and (coalesce(d.org_id, r.org_id, p.org_id) is null
                  or coalesce(copy.org_id, cp.org_id) = coalesce(d.org_id, r.org_id, p.org_id))
            ) as shared_with_dedup_copies,
            exists (
              select 1 from documents copy
              left join projects cp on cp.id = copy.project_id
              where copy.deduped_from_document_id = d.id and copy.purged_at is null
                and copy.project_id = d.project_id
                and (coalesce(d.org_id, r.org_id, p.org_id) is null
                  or coalesce(copy.org_id, cp.org_id) = coalesce(d.org_id, r.org_id, p.org_id))
            ) as vectors_shared,
            exists (
              select 1 from documents copy
              left join projects cp on cp.id = copy.project_id
              where copy.reused_from_document_id = d.id and copy.purged_at is null
                and (coalesce(d.org_id, r.org_id, p.org_id) is null
                  or coalesce(copy.org_id, cp.org_id) = coalesce(d.org_id, r.org_id, p.org_id))
            ) as artifacts_reused,
            exists (
              select 1 from documents other
              left join projects op on op.id = other.project_id
              where other.source_key = d.source_key and other.id <> d.id and other.purged_at is null
                and (coalesce(d.org_id, r.org_id, p.org_id) is null
                  or coalesce(other.org_id, op.org_id) = coalesce(d.org_id, r.org_id, p.org_id))
            ) as source_shared
          from documents d
          left join project_runs r on r.id = d.run_id
          left join projects p on p.id = d.project_id
          left join documents replacement on replacement.id = d.superseded_by_document_id
          where d.id = ${candidateId}
            and d.superseded_at is not null
            and d.purged_at is null
            and (${action === "purge"} or d.archived_at is null)
          for update of d skip locked
        `;
        if (!doc) return;
        // Extraction holds the graph lock before its FK checks on documents.
        // We already hold this document row, so waiting for that lock would
        // invert the order. Defer this sweep before any external side effects.
        const [graphLock] = await client<{ acquired: boolean }[]>`
          select pg_try_advisory_xact_lock(hashtextextended(${`kg:${doc.project_id}`}, 0)) as acquired
        `;
        if (!graphLock?.acquired) return;

        if (action === "archive") {
          await archiveDocument(client, doc, options, deleteVectorRows, archiveTables);
          result.archived = (result.archived ?? 0) + 1;
          return;
        }

        // Deletes in this transaction also drop org-scoped embedding reuse refs into deleted artifacts.
        const txStorage = forgettingEmbeddingReuseRefs(client, storage, candidateId, doc.org_id ?? null);

        // Compute artifact cleanup plan (org resolution, foreign check, and temporary holds) BEFORE
        // deleting vectors/summaries or stamping `purged_at`, so held or unresolvable claims defer
        // cleanly and retry on a later sweep without losing external cleanup.
        let keysToDelete: string[] = [];
        if (!doc.shared_with_dedup_copies && !doc.artifacts_reused) {
          const plan = await artifactKeys(client, txStorage, doc, options.deleteSources);
          if (plan.heldKeys.length > 0) {
            result.deferred = (result.deferred ?? 0) + 1;
            return;
          }
          keysToDelete = plan.keys;
        }

        // Dedup copies reuse this version's artifacts (any project) and, in
        // its own project, its vectors; keep those until the last such copy
        // is gone. Its own derived rows are still removed.
        if (!doc.vectors_shared) await deleteDocumentVectors(client, doc, options, deleteVectorRows);
        await deleteDocumentSummaries(client, doc, options, deleteVectorRows);
        if (keysToDelete.length > 0) {
          await txStorage.deleteKeys(keysToDelete);
        }

        const kgNodeIds = await knowledgeGraphNodesForDocument(client, doc.id);
        for (const table of tables) {
          await client`delete from ${client(table)} where document_id = ${doc.id}`;
        }
        await refreshKnowledgeGraphNodes(client, kgNodeIds);
        await client`update documents set purged_at = now() where id = ${doc.id}`;
        // This version may have held the last live reference to artifacts it
        // reused from an older (possibly already purged) version.
        const inheritedUris = (await client<{ artifact_uri: string }[]>`
          select distinct artifact_uri from document_run_stage_states
          where document_id = ${doc.id} and artifact_uri is not null
        `).map((row) => row.artifact_uri).filter((uri) => {
          const key = keyFromStorageUri(uri, txStorage.bucket);
          return key !== null && !belongsToDocument(key, doc.id);
        });
        await reclaimReusedArtifacts(
          client,
          storage,
          inheritedUris.map((uri) => ({ uri, orgId: doc.org_id ?? null })),
        );
        // Withdraw after remote storage/vector cleanup so unrelated runs do not wait on external I/O.
        await invalidateRunBriefsForDocument(client, doc.id, { orgId: doc.org_id });

        if (doc.replacement_run_id && doc.replacement_user_id) {
          await appendProjectRunEvent({
            sql: client,
            event: {
              userId: doc.replacement_user_id,
              runId: doc.replacement_run_id,
              documentId: doc.superseded_by_document_id ?? undefined,
              eventType: "document.purged",
              status: "completed",
              message: "Removed derived data for a replaced version",
              progress: { purgedDocumentId: doc.id },
              payload: { purgedDocumentId: doc.id, artifactsKept: doc.shared_with_dedup_copies || doc.artifacts_reused },
            },
          });
        }
        result.purged += 1;
      });
    } catch (error) {
      result.failed += 1;
      console.warn(
        `[superseded-purge] failed error=${formatLogError(error)}`,
      );
    }
    await flushHistoryPrunes(sql);
  }

  if (result.purged > 0 || result.failed > 0 || (result.archived ?? 0) > 0) {
    console.log(`[superseded-purge] purged=${result.purged} archived=${result.archived ?? 0} failed=${result.failed}`);
  }
  return result;
}

/** Deletes a document's rows from its project's LanceDB database(s). */
async function deleteDocumentVectors(
  client: Sql<Record<string, unknown>>,
  doc: ClaimedDocument,
  options: SupersededPurgeOptions,
  deleteVectorRows: DeleteVectorRows,
): Promise<void> {
  const vectors = await client<VectorIndexRow[]>`
    select distinct backend, embedding_model, dimension from vector_indexes where document_id = ${doc.id}
  `;
  for (const vector of vectors) {
    if (vector.backend !== "lancedb") continue;
    const location = VectorNamespaceManager.getEmbeddingLocation(
      options.lancedbRoot, doc.org_id, doc.project_id, vector.embedding_model, vector.dimension,
    );
    const outcome = await deleteVectorRows({ uri: location.uri, table: location.table, documentIds: [doc.id] });
    if (outcome !== "missing") scheduleHistoryPrune(location);
  }
}

/**
 * Deletes a document's summary-tree rows (text and vector) from the `summaries` table of its project's database(s).
 *
 * Unlike chunk rows, summary rows are never shared with a dedup copy (one node belongs to one document, and its
 * registry rows are deleted with it), so this runs whether or not the chunk vectors stay. The delete is strict
 * (`purgeHistory`): the table is compacted and its older versions pruned now, and a failure rejects, so the purge
 * transaction rolls back and the document is retried. A project that never built a tree has no such table; that is
 * "missing", not an error.
 *
 * The table is looked up beside every chunks table the document is indexed in, plus the embedding space its tree
 * state names, so no Postgres flag has to be right for the rows to be found.
 */
async function deleteDocumentSummaries(
  client: Sql<Record<string, unknown>>,
  doc: ClaimedDocument,
  options: SupersededPurgeOptions,
  deleteVectorRows: DeleteVectorRows,
): Promise<void> {
  const spaces = await client<{ embedding_model: string; dimension: number }[]>`
    select distinct embedding_model, dimension from vector_indexes where document_id = ${doc.id} and backend = 'lancedb'
  `;
  if (await tableExists(client, "document_summary_trees")) {
    spaces.push(...await client<{ embedding_model: string; dimension: number }[]>`
      select embedding_model, dimension from document_summary_trees
      where document_id = ${doc.id} and embedding_model is not null and dimension is not null
    `);
  }
  const seen = new Set<string>();
  for (const space of spaces) {
    const location = VectorNamespaceManager.getEmbeddingLocation(
      options.lancedbRoot, doc.org_id, doc.project_id, space.embedding_model, space.dimension, LANCEDB_SUMMARIES_TABLE,
    );
    if (seen.has(location.uri)) continue;
    seen.add(location.uri);
    await deleteVectorRows({ uri: location.uri, table: location.table, documentIds: [doc.id], purgeHistory: true });
  }
}

/**
 * The delete above only hides rows. Their bytes leave object storage when a maintenance pass
 * prunes the table's history after the retention window; this makes that pass due even when the
 * table is never written again.
 *
 * Only noted here. The purge transaction is long (other tables, storage listings) and the write
 * queue updates the same vector_index_tables row on every lease renewal, so the row is written
 * by `flushHistoryPrunes` on the root connection once the transaction has ended. The Lance
 * delete is not transactional, so the note is kept even when the transaction rolls back.
 */
const pendingHistoryPrunes = new Map<string, { uri: string; table: string }>();

function scheduleHistoryPrune(location: { uri: string; table: string }): void {
  pendingHistoryPrunes.set(`${location.uri}#${location.table}`, { uri: location.uri, table: location.table });
}

/** Writes the history prunes noted since the last flush. A failure keeps them for the next one. */
export async function flushHistoryPrunes(sql: Sql<Record<string, unknown>>): Promise<void> {
  if (pendingHistoryPrunes.size === 0) return;
  const { versionRetentionMs } = lanceDbMaintenanceSettings(resolveLanceDbConfig().params);
  for (const [key, location] of [...pendingHistoryPrunes]) {
    try {
      await markLanceDbHistoryPruneDue(sql, location.uri, location.table, versionRetentionMs);
      pendingHistoryPrunes.delete(key);
    } catch (error) {
      console.warn(`[lancedb] history prune not scheduled table=${location.table} error=${formatLogError(error)}`);
    }
  }
}

/**
 * Archives a retained superseded version: removes everything search reads
 * (chunks, vectors, graph evidence, staleness, deferred page vectors/maps)
 * and keeps pages, artifacts and page images for browsing. Vector rows shared
 * with live dedup copies in the same project stay until the last copy is gone.
 */
async function archiveDocument(
  client: Sql<Record<string, unknown>>,
  doc: ClaimedDocument,
  options: SupersededPurgeOptions,
  deleteVectorRows: DeleteVectorRows,
  archiveTables: readonly string[],
): Promise<void> {
  if (!doc.vectors_shared) await deleteDocumentVectors(client, doc, options, deleteVectorRows);
  await deleteDocumentSummaries(client, doc, options, deleteVectorRows);
  await invalidateRunBriefsForDocument(client, doc.id, { orgId: doc.org_id });
  const kgNodeIds = await knowledgeGraphNodesForDocument(client, doc.id);
  for (const table of archiveTables) {
    await client`delete from ${client(table)} where document_id = ${doc.id}`;
  }
  await refreshKnowledgeGraphNodes(client, kgNodeIds);
  await client`update documents set archived_at = now() where id = ${doc.id}`;
}

async function artifactKeys(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  doc: ClaimedDocument,
  deleteSources: boolean,
): Promise<{ keys: string[]; heldKeys: string[] }> {
  const stageUris = await sql<{ artifact_uri: string }[]>`
    select artifact_uri from document_run_stage_states
    where document_id = ${doc.id} and artifact_uri is not null
  `;
  const orgId = doc.org_id?.trim() || null;
  if (!orgId) {
    if (stageUris.length > 0 || (deleteSources && !doc.source_shared && doc.source_key)) {
      throw new Error(`Cannot safely purge superseded document ${doc.id}: organization scope could not be resolved`);
    }
    return { keys: [], heldKeys: [] };
  }
  const runOwnedByOrg = doc.run_id
    ? (await sql<{ ok: boolean }[]>`
        select (coalesce(r.org_id, p.org_id) = ${orgId}) as ok
        from project_runs r
        left join projects p on p.id = r.project_id
        where r.id = ${doc.run_id}
      `)[0]?.ok === true
    : false;
  const rawCandidates = await documentArtifactKeys(storage, {
    documentId: doc.id,
    userId: doc.user_id,
    runId: runOwnedByOrg ? doc.run_id : null,
    sourceKey: doc.source_key,
    artifactUris: stageUris.map((row) => row.artifact_uri),
    deleteSource: deleteSources && !doc.source_shared,
  });
  if (rawCandidates.length === 0) return { keys: [], heldKeys: [] };
  const allowedRootsByOrg = await loadAllowedCleanupRootsByOrg(sql, [orgId]);
  const allowedRoots = allowedRootsByOrg.get(orgId);
  const orgChecked = rawCandidates.filter((k) => isDocumentCleanupKeyAllowedForOrg(k, orgId, allowedRoots));
  if (orgChecked.length === 0) return { keys: [], heldKeys: [] };
  const { foreignKeys, verifiedSameOrgKeys } = await classifyCleanupKeyOwnership(
    sql,
    orgChecked.map((key) => ({ key, orgId })),
  );
  const nonForeign = orgChecked.filter((k) => !foreignKeys.has(k));
  if (nonForeign.length === 0) return { keys: [], heldKeys: [] };
  const { durableProtectedKeys, temporaryHeldKeys } = await findLiveOwnedStorageKeys(sql, {
    bucket: storage.bucket,
    rawKeys: nonForeign,
    artifactUris: [],
    excludeRunId: null,
    excludeDocumentId: doc.id,
    ownerOrgId: orgId,
    verifiedSameOrgKeys,
  });
  return {
    keys: nonForeign.filter((k) => !durableProtectedKeys.has(k) && !temporaryHeldKeys.has(k)),
    heldKeys: nonForeign.filter((k) => !durableProtectedKeys.has(k) && temporaryHeldKeys.has(k)),
  };
}

/** Storage keys of one document's artifacts; the raw source only when asked. */
async function documentArtifactKeys(
  storage: PurgeStorage,
  doc: {
    documentId: string;
    userId: string;
    runId: string | null;
    sourceKey: string | null;
    artifactUris: string[];
    deleteSource: boolean;
  },
): Promise<string[]> {
  const keys = new Set<string>();
  for (const uri of doc.artifactUris) {
    // Dedup copies inherit the source document's artifact URIs; never delete
    // files that belong to another document.
    const key = keyFromStorageUri(uri, storage.bucket);
    if (key && belongsToDocument(key, doc.documentId)) keys.add(key);
  }
  // Artifacts live under `${userId}/${runId}/<kind>/${documentId}...`.
  if (doc.runId) {
    const listed = await storage.listKeys({ prefix: `${doc.userId}/${doc.runId}/`, maxKeys: 100_000 });
    for (const key of listed.keys) {
      if (belongsToDocument(key, doc.documentId)) keys.add(key);
    }
  }
  const sourceKey = doc.sourceKey ? keyFromStorageUri(doc.sourceKey, storage.bucket) : null;
  if (sourceKey) {
    if (doc.deleteSource) keys.add(sourceKey);
    else keys.delete(sourceKey);
  }
  return [...keys];
}

/** Knowledge-graph nodes a document supports: chunk mentions and edge evidence endpoints. */
export async function knowledgeGraphNodesForDocument(
  sql: Sql<Record<string, unknown>>,
  documentId: string,
): Promise<string[]> {
  if (!(await tableExists(sql, "chunk_entities"))) return [];
  const rows = await sql<{ node_id: string }[]>`
    select ce.node_id
    from chunk_entities ce
    join document_chunks c on c.id = ce.chunk_id
    where c.document_id = ${documentId}
    union
    select e.source_node_id from kg_edge_evidence ev join kg_edges e on e.id = ev.edge_id
    where ev.document_id = ${documentId}
    union
    select e.target_node_id from kg_edge_evidence ev join kg_edges e on e.id = ev.edge_id
    where ev.document_id = ${documentId}
  `;
  return rows.map((row) => row.node_id);
}

/**
 * Re-derives graph elements after a document's chunks and edge evidence were
 * removed (see `refreshGraphElements`): nodes and edges no current document
 * supports are deleted.
 *
 * A community summary is written from its member entities and the relations
 * between them, so a community that lost a member or a relation here still
 * describes the removed document. Those communities are deleted, not
 * recounted: community search must not serve them, and the next community
 * refresh rebuilds them from what remains. A community whose members and
 * relations all survive (other documents still support them) is kept.
 */
export async function refreshKnowledgeGraphNodes(
  sql: Sql<Record<string, unknown>>,
  nodeIds: string[],
): Promise<void> {
  if (nodeIds.length === 0 || !(await tableExists(sql, "kg_nodes"))) return;
  const ids = sql.array([...new Set(nodeIds)]);
  const memberships = await sql<{ community_id: string; node_id: string }[]>`
    select community_id, node_id from kg_community_members where node_id = any(${ids})
  `;
  // Relations inside a community: both endpoints are members of it.
  const relations = memberships.length === 0 ? [] : await sql<{ community_id: string; edge_id: string }[]>`
    select distinct source_member.community_id, e.id as edge_id
    from kg_edges e
    join kg_community_members source_member on source_member.node_id = e.source_node_id
    join kg_community_members target_member
      on target_member.node_id = e.target_node_id and target_member.community_id = source_member.community_id
    where e.source_node_id = any(${ids}) or e.target_node_id = any(${ids})
  `;
  await refreshGraphElements(sql, { nodeIds });
  if (memberships.length === 0) return;

  const survivingNodes = new Set(
    (await sql<{ id: string }[]>`select id from kg_nodes where id = any(${ids})`).map((row) => row.id),
  );
  const edgeIds = [...new Set(relations.map((row) => row.edge_id))];
  const survivingEdges = new Set(edgeIds.length === 0 ? [] : (
    await sql<{ id: string }[]>`select id from kg_edges where id = any(${sql.array(edgeIds)})`
  ).map((row) => row.id));
  const stale = new Set<string>();
  for (const row of memberships) if (!survivingNodes.has(row.node_id)) stale.add(row.community_id);
  for (const row of relations) if (!survivingEdges.has(row.edge_id)) stale.add(row.community_id);
  if (stale.size === 0) return;
  // Memberships cascade.
  await sql`delete from kg_communities where id = any(${sql.array([...stale])})`;
}

async function tableExists(sql: Sql<Record<string, unknown>>, name: string): Promise<boolean> {
  const [row] = await sql<{ exists: boolean }[]>`select to_regclass(${`public.${name}`}) is not null as exists`;
  return row?.exists ?? false;
}

type VectorTarget =
  // `table` names one of the project database's tables (chunks when absent).
  | { backend: string; embeddingModel: string; dimension: number; table?: string }
  | { backend: string; uri: string; table: string };

type CleanupRow = {
  document_id: string;
  org_id: string;
  user_id: string;
  project_id: string;
  run_id: string | null;
  source_key: string | null;
  delete_source: boolean;
  keep_shared_artifacts: boolean;
  shares_vectors: boolean;
  vector_targets: VectorTarget[];
  artifact_uris: string[];
  kg_node_ids: string[];
  user_root_authorized?: boolean;
};

type VectorLocation = { uri: string; table: string };

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

const CANONICAL_VECTOR_LEAF = /^vectors-([A-Za-z0-9._~%!'()*-]+)-([1-9][0-9]*)$/;

/**
 * True when a direct LanceDB target URI matches a canonical namespace anchored under
 * `<lancedbRoot>/<orgId>/` (either project-scoped `<projectId>/vectors-<encodedModel>-<dim>`
 * verified via `VectorNamespaceManager.getEmbeddingLocation` round-trip, or a legacy
 * pre-0082 org-level `<leaf>` without traversal, query strings, fragments, or whitespace).
 * When `requireProjectId` is true (document cleanup), a valid `SAFE_ID` `projectId` is required
 * across all URI shapes and must match the project segment on 2-segment project-scoped URIs.
 * When `requireProjectId` is false (`vector_table` drops & `droppedTables` suppression, where
 * existing production outbox payloads carry `{ uri, table }` without `projectId`), any non-empty
 * `projectId` must still be a valid matching `SAFE_ID`.
 */
function isOrgAnchoredLanceDbUri(
  lancedbRoot: string,
  orgId: string,
  projectId: string,
  uri: string,
  table: string,
  requireProjectId = false,
): boolean {
  if (!SAFE_ID.test(orgId) || !isLanceDbVectorTable(table)) return false;
  if (requireProjectId && (!projectId || !SAFE_ID.test(projectId))) return false;
  const trimmedRoot = lancedbRoot.trim().replace(/\/+$/, "");
  if (!trimmedRoot || !uri || uri !== uri.trim() || /[\x00-\x1f\x7f\\?#]/.test(uri)) return false;
  const prefix = `${trimmedRoot}/${orgId}/`;
  if (!uri.startsWith(prefix) || uri.length <= prefix.length) return false;
  const suffix = uri.slice(prefix.length);
  if (suffix.endsWith("/")) return false;
  const segs = suffix.split("/");
  if (segs.length === 2) {
    const [segProjectId, leaf] = segs as [string, string];
    if (!SAFE_ID.test(segProjectId)) return false;
    if (requireProjectId) {
      if (segProjectId !== projectId) return false;
    } else if (projectId !== "" && (!SAFE_ID.test(projectId) || segProjectId !== projectId)) {
      return false;
    }
    const match = CANONICAL_VECTOR_LEAF.exec(leaf);
    if (!match) return false;
    const [, encodedModel, dimRaw] = match;
    if (!encodedModel || !dimRaw || /%25/i.test(encodedModel)) return false;
    let decodedModel: string;
    try {
      decodedModel = decodeURIComponent(encodedModel);
    } catch {
      return false;
    }
    const dim = Number(dimRaw);
    if (
      !decodedModel.trim()
      || !Number.isSafeInteger(dim)
      || dim < 1
      || /[\x00-\x1f\x7f\\?#]/.test(decodedModel)
      || /(^|[\/\\])\.\.?([\/\\]|$)/.test(decodedModel)
    ) {
      return false;
    }
    try {
      return VectorNamespaceManager.getEmbeddingLocation(trimmedRoot, orgId, segProjectId, decodedModel, dim, table).uri === uri;
    } catch {
      return false;
    }
  }
  if (segs.length === 1) {
    const leaf = segs[0] ?? "";
    if (SAFE_ID.test(leaf)) return true;
    const match = CANONICAL_VECTOR_LEAF.exec(leaf);
    if (!match) return false;
    const [, encodedModel, dimRaw] = match;
    if (!encodedModel || !dimRaw || /%25/i.test(encodedModel)) return false;
    let decodedModel: string;
    try {
      decodedModel = decodeURIComponent(encodedModel);
    } catch {
      return false;
    }
    const dim = Number(dimRaw);
    if (
      !decodedModel.trim()
      || !Number.isSafeInteger(dim)
      || dim < 1
      || /[\x00-\x1f\x7f\\?#]/.test(decodedModel)
      || /(^|[\/\\])\.\.?([\/\\]|$)/.test(decodedModel)
    ) {
      return false;
    }
    const canonicalLeaf = `vectors-${encodeURIComponent(decodedModel).replace(/\./g, "%2E")}-${dim}`;
    return leaf === canonicalLeaf;
  }
  return false;
}

/** A queued vector target in its project's LanceDB database; null when it cannot be resolved safely. */
function resolveVectorLocation(
  lancedbRoot: string,
  orgId: string,
  projectId: string,
  target: VectorTarget,
  requireProjectId = false,
): VectorLocation | null {
  if (target.backend !== "lancedb") return null;
  if ("uri" in target && target.uri && target.table) {
    if (!isLanceDbVectorTable(target.table)) return null;
    if (!isOrgAnchoredLanceDbUri(lancedbRoot, orgId, projectId, target.uri, target.table, requireProjectId)) return null;
    return { uri: target.uri, table: target.table };
  }
  if (!("embeddingModel" in target) || !SAFE_ID.test(orgId) || !SAFE_ID.test(projectId)) return null;
  // A payload may name the table (the summaries table of a deleted project); an unknown name resolves to nothing.
  const table = target.table ?? LANCEDB_CHUNKS_TABLE;
  if (!isLanceDbVectorTable(table)) return null;
  return VectorNamespaceManager.getEmbeddingLocation(lancedbRoot, orgId, projectId, target.embeddingModel, target.dimension, table);
}

function legacyLocationsFor(lancedbRoot: string, orgId: string, payload: Record<string, unknown>): VectorLocation[] {
  if (!orgId.trim()) return [];
  const model = typeof payload.embeddingModel === "string" ? payload.embeddingModel : null;
  const dimension = typeof payload.dimension === "number" ? payload.dimension : null;
  return [
    ...(model && dimension ? legacyEmbeddingLocations(lancedbRoot, orgId, model, dimension) : []),
    legacyOrgTable(lancedbRoot, orgId),
  ];
}

/** vector_table queue payloads name the project whose database holds the table. */
function payloadProjectId(payload: object): string {
  const projectId = (payload as { projectId?: unknown }).projectId;
  return typeof projectId === "string" ? projectId : "";
}

const locationKey = (location: VectorLocation) => `${location.uri}#${location.table}`;

/**
 * Finishes cleanup for deleted documents. Their rows (and derived rows) are
 * already gone; the documents BEFORE DELETE trigger recorded what lives outside
 * Postgres in document_cleanup_queue. This deletes their LanceDB rows and
 * storage artifacts and refreshes graph counts.
 *
 * Rows are claimed in batches (FOR UPDATE SKIP LOCKED), so a project or org
 * deletion costs one LanceDB delete per table and one storage listing per run
 * prefix per batch, not per document. Vector tables queued for a whole drop and
 * runs whose prefix is queued for a purge are skipped here. A failed batch is
 * retried row by row so one poison row cannot block the rest; each row is
 * retried on later sweeps (up to 10 attempts).
 */
export async function drainDocumentCleanupQueue(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  sweepOptions: SupersededPurgeOptions,
): Promise<SupersededPurgeResult> {
  if (!(await tableExists(sql, "document_cleanup_queue"))) return { purged: 0, failed: 0 };
  const options = withLeasedDeletes(sql, sweepOptions);
  const result: SupersededPurgeResult = { purged: 0, failed: 0 };
  const claimSize = Math.max(1, options.cleanupBatchSize ?? 200);

  // Rows that fail are retried on a later sweep, not again in this one.
  const failedIds: string[] = [];
  for (let index = 0; index < options.batchSize; index += 1) {
    let claimed: string[] = [];
    try {
      await sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        const rows = await client<CleanupRow[]>`
          select * from document_cleanup_queue
          where attempts < 10 and not_before <= now()
            and document_id <> all(${client.array(failedIds)}::text[])
          order by created_at
          limit ${claimSize}
          for update skip locked
        `;
        claimed = rows.map((row) => row.document_id);
        if (rows.length === 0) return;
        const { purgedCount, deferredCount } = await cleanDeletedDocuments(client, storage, options, rows);
        result.purged += purgedCount;
        if (deferredCount > 0) result.deferred = (result.deferred ?? 0) + deferredCount;
      });
    } catch (error) {
      if (claimed.length <= 1) {
        result.failed += Math.max(1, claimed.length);
        failedIds.push(...claimed);
        await recordDocumentCleanupFailure(sql, claimed, error);
      } else {
        // Isolate the failing row(s).
        for (const documentId of claimed) {
          const single = await cleanOneDocument(sql, storage, options, documentId);
          if (single === "cleaned") result.purged += 1;
          else if (single === "deferred") result.deferred = (result.deferred ?? 0) + 1;
          else if (single === "failed") {
            result.failed += 1;
            failedIds.push(documentId);
          }
        }
      }
      if (claimed.length === 0) break;
    }
    await flushHistoryPrunes(sql);
    if (claimed.length < claimSize) break;
  }
  await flushHistoryPrunes(sql);

  if (result.purged > 0 || result.failed > 0) {
    console.log(`[document-cleanup] cleaned=${result.purged} failed=${result.failed}`);
  }
  return result;
}

async function cleanOneDocument(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  options: SupersededPurgeOptions,
  documentId: string,
): Promise<"cleaned" | "deferred" | "failed" | "skipped"> {
  try {
    let outcome: "cleaned" | "deferred" | "skipped" = "skipped";
    await sql.begin(async (tx) => {
      const client = tx as unknown as Sql<Record<string, unknown>>;
      const rows = await client<CleanupRow[]>`
        select * from document_cleanup_queue
        where document_id = ${documentId} and attempts < 10
        for update skip locked
      `;
      if (rows.length === 0) return;
      const { deferredCount } = await cleanDeletedDocuments(client, storage, options, rows);
      outcome = deferredCount > 0 ? "deferred" : "cleaned";
    });
    return outcome;
  } catch (error) {
    await recordDocumentCleanupFailure(sql, [documentId], error);
    return "failed";
  } finally {
    await flushHistoryPrunes(sql);
  }
}

/**
 * A cleanup queue row is tried this many times, then left in place and never claimed again. A row that stops here
 * holds data that should be gone (a deleted document's summary rows whose strict delete keeps failing, an artifact
 * folder that cannot be listed): `logCleanupAttemptLimit` says so once, at error level, with a fixed message to
 * alert on.
 */
export const CLEANUP_ATTEMPT_LIMIT = 10;

/** The stable error line for a cleanup row that reached `CLEANUP_ATTEMPT_LIMIT`. Ids only; never an error message. */
function logCleanupAttemptLimit(queue: "document_cleanup_queue" | "storage_cleanup_queue" | "run_artifact_cleanup_queue", row: { id: string; kind?: string; orgId?: string | null }): void {
  console.error(
    `[cleanup] status=attempt-limit-reached queue=${queue} id=${row.id}${row.kind ? ` kind=${row.kind}` : ""}${row.orgId ? ` org=${row.orgId}` : ""}` +
      ` attempts=${CLEANUP_ATTEMPT_LIMIT} action=manual-reconciliation-required`,
  );
}

async function recordDocumentCleanupFailure(sql: Sql<Record<string, unknown>>, documentIds: string[], error: unknown) {
  const message = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
  if (documentIds.length > 0) {
    const rows = await sql<{ document_id: string; org_id: string | null; attempts: number }[]>`
      update document_cleanup_queue
      set attempts = attempts + 1, last_error = ${message.slice(0, 2000)}
      where document_id = any(${sql.array(documentIds)})
      returning document_id, org_id, attempts
    `.catch(() => []);
    // Exactly at the limit: said once, when the row stops being retried.
    for (const row of rows) if (Number(row.attempts) === CLEANUP_ATTEMPT_LIMIT) logCleanupAttemptLimit("document_cleanup_queue", { id: row.document_id, orgId: row.org_id });
  }
  console.warn(`[document-cleanup] failed documents=${documentIds.join(",") || "?"} error=${message}`);
}

async function cleanDeletedDocuments(
  client: Sql<Record<string, unknown>>,
  rawStorage: PurgeStorage,
  options: SupersededPurgeOptions,
  rows: CleanupRow[],
): Promise<{ purgedCount: number; deferredCount: number }> {
  const storage = rawStorage;
  const deleteVectorRows = options.deleteVectorRows ?? deleteLanceDbDocumentRows;
  // Dedup copies share artifacts, and in the same project vectors too; a
  // partial reprocess shares only artifacts (its vectors are its own).
  const vectorOwners = rows.filter((row) => !row.shares_vectors);
  const owned = rows.filter((row) => !row.keep_shared_artifacts);

  // Tables queued for a whole drop (org deletion) need no row deletes.
  const orgIds = [...new Set(rows.map((row) => row.org_id))];
  const droppedTables = new Set(
    (await client<{ payload: VectorTarget; org_id: string | null }[]>`
      select payload, org_id from storage_cleanup_queue
      where kind = 'vector_table' and org_id = any(${client.array(orgIds)})
    `).flatMap((row) => {
      const location = resolveVectorLocation(options.lancedbRoot, row.org_id ?? "", payloadProjectId(row.payload), { ...row.payload, backend: "lancedb" });
      return location ? [locationKey(location)] : [];
    }),
  );
  const byTable = new Map<string, { location: VectorLocation; documentIds: Set<string>; purgeHistory: boolean }>();
  for (const row of vectorOwners) {
    for (const target of row.vector_targets) {
      const location = resolveVectorLocation(options.lancedbRoot, row.org_id, row.project_id, target, true);
      if (!location || droppedTables.has(locationKey(location))) continue;
      const group = byTable.get(locationKey(location)) ?? { location, documentIds: new Set<string>(), purgeHistory: false };
      group.documentIds.add(row.document_id);
      // An expired extract's text must not survive in the table's older versions.
      if (row.source_key?.startsWith("extracts/")) group.purgeHistory = true;
      byTable.set(locationKey(location), group);
    }
  }
  for (const { location, documentIds, purgeHistory } of byTable.values()) {
    const outcome = await deleteVectorRows({ uri: location.uri, table: location.table, documentIds: [...documentIds], ...(purgeHistory ? { purgeHistory } : {}) });
    if (outcome !== "missing") scheduleHistoryPrune(location);
  }

  // Summary-tree rows: the `summaries` table beside every chunks table a deleted document was indexed in. Every row
  // counts, sharing or not: summary rows are never shared with a dedup copy. Always strict (see deleteDocumentSummaries):
  // a failure rejects and the queue rows stay for the next sweep.
  const summaries = new Map<string, { location: VectorLocation; documentIds: Set<string> }>();
  for (const row of rows) {
    for (const target of row.vector_targets) {
      const chunks = resolveVectorLocation(options.lancedbRoot, row.org_id, row.project_id, target, true);
      if (!chunks) continue;
      const location = VectorNamespaceManager.summariesLocation(chunks);
      if (droppedTables.has(locationKey(location))) continue;
      const group = summaries.get(locationKey(location)) ?? { location, documentIds: new Set<string>() };
      group.documentIds.add(row.document_id);
      summaries.set(locationKey(location), group);
    }
  }
  for (const { location, documentIds } of summaries.values()) {
    await deleteVectorRows({ uri: location.uri, table: location.table, documentIds: [...documentIds], purgeHistory: true });
  }

  // Load allowed root segments per distinct org in the batch in ONE batched query, and verify every
  // candidate key passes segment safety, reserved-namespace exclusion (lancedb/system/exports),
  // org-scoped root / extract ownership, AND foreign second-segment (run/session) rejection before
  // any storage delete. Per-row `user_root_authorized` applies ONLY to its originating row and is
  // never pooled into `allowedRootsByOrg`.
  const distinctOrgs = [...new Set(rows.map((r) => r.org_id?.trim()).filter((v): v is string => Boolean(v)))];
  const allowedRootsByOrg = await loadAllowedCleanupRootsByOrg(client, distinctOrgs);

  // Track originating org per normalized key (null = missing or conflicting orgs -> fail closed in step 5c).
  const keyOwnerOrg = new Map<string, string | null>();
  const allCandidateKeys = new Set<string>();
  const addKeyForOrg = (
    orgId: string | null | undefined,
    rawKey: string,
    extraRowRoot?: string | null,
  ) => {
    const norm = keyFromStorageUri(rawKey.trim(), storage.bucket);
    const trimmedOrg = orgId?.trim() || null;
    if (!norm || !isDocumentCleanupKeyAllowedForOrg(norm, trimmedOrg, trimmedOrg ? allowedRootsByOrg.get(trimmedOrg) : undefined, extraRowRoot)) {
      return;
    }
    allCandidateKeys.add(norm);
    if (!keyOwnerOrg.has(norm)) {
      keyOwnerOrg.set(norm, trimmedOrg);
    } else if (keyOwnerOrg.get(norm) !== trimmedOrg) {
      keyOwnerOrg.set(norm, null);
    }
  };
  const foreignUrisByOrg = new Map<string, { uri: string; orgId: string | null; extraRowRoot: string | null }>();
  for (const row of rows) {
    const extraRowRoot = row.user_root_authorized === true ? (row.user_id?.trim() || null) : null;
    for (const uri of row.artifact_uris) {
      // Dedup copies and partial reprocesses inherit another document's
      // artifact URIs; those are reclaimed below only once unreferenced.
      const key = keyFromStorageUri(uri.trim(), storage.bucket);
      if (!key) continue;
      if (!belongsToDocument(key, row.document_id)) {
        foreignUrisByOrg.set(`${row.org_id ?? ""}\u0000${extraRowRoot ?? ""}\u0000${uri}`, {
          uri,
          orgId: row.org_id ?? null,
          extraRowRoot,
        });
      } else if (!row.keep_shared_artifacts) {
        addKeyForOrg(row.org_id, key, extraRowRoot);
      }
    }
  }
  // Artifacts live under `${userId}/${runId}/<kind>/${documentId}...`. List
  // each run prefix once per batch; a deleted run has its whole prefix queued
  // in storage_cleanup_queue instead.
  const runIds = [...new Set(owned.flatMap((row) => (row.run_id ? [row.run_id] : [])))];
  const liveRunOrgs = new Map<string, string | null>(
    runIds.length === 0
      ? []
      : (await client<{ id: string; org_id: string | null }[]>`
          select id, org_id from project_runs where id = any(${client.array(runIds)})
        `).map((row) => [row.id, row.org_id]),
  );
  const byPrefix = new Map<string, CleanupRow[]>();
  for (const row of owned) {
    if (!row.run_id || !liveRunOrgs.has(row.run_id)) continue;
    const liveRunOrg = liveRunOrgs.get(row.run_id);
    if (liveRunOrg && row.org_id && liveRunOrg !== row.org_id) continue;
    const prefix = `${row.user_id}/${row.run_id}/`;
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), row]);
  }
  for (const [prefix, prefixRows] of byPrefix) {
    const listed = await storage.listKeys({ prefix, maxKeys: 100_000 });
    for (const key of listed.keys) {
      const ownerRow = prefixRows.find((row) => belongsToDocument(key, row.document_id));
      if (ownerRow) {
        const extraRowRoot = ownerRow.user_root_authorized === true ? (ownerRow.user_id?.trim() || null) : null;
        addKeyForOrg(ownerRow.org_id, key, extraRowRoot);
      }
    }
  }

  // Raw sources go only when no remaining document still points at them.
  const sourceKeys = rows.flatMap((row) => (row.delete_source && row.source_key ? [row.source_key] : []));
  const shared = new Set(
    sourceKeys.length === 0
      ? []
      : (await client<{ source_key: string }[]>`
          select distinct source_key from documents where source_key = any(${client.array(sourceKeys)})
        `).map((row) => row.source_key),
  );
  for (const row of rows) {
    const sourceKey = row.source_key ? keyFromStorageUri(row.source_key.trim(), storage.bucket) : null;
    if (!sourceKey) continue;
    if (row.delete_source && !shared.has(row.source_key!)) {
      const extraRowRoot = row.user_root_authorized === true ? (row.user_id?.trim() || null) : null;
      addKeyForOrg(row.org_id, sourceKey, extraRowRoot);
    } else {
      allCandidateKeys.delete(sourceKey);
      keyOwnerOrg.delete(sourceKey);
    }
  }
  // Classify candidate keys into foreign-owned vs positively same-org verified in ONE batched query.
  // Unverified keys fail closed across ALL orgs in `findLiveOwnedStorageKeys` Steps 1-7.
  const { foreignKeys: foreignOwnedDocKeys, verifiedSameOrgKeys: verifiedDocKeys } = await classifyCleanupKeyOwnership(
    client,
    [...allCandidateKeys].map((k) => ({ key: k, orgId: keyOwnerOrg.get(k) ?? null })),
  );
  for (const fk of foreignOwnedDocKeys) {
    allCandidateKeys.delete(fk);
    keyOwnerOrg.delete(fk);
  }
  // Protect every key in ONE batched call (constant query count regardless of how many orgs share
  // this claim), carrying per-key originating org into step 5c's indexed upload_cleanup_owners lookup.
  const candidateDocKeys = [...allCandidateKeys];
  const { durableProtectedKeys, temporaryHeldKeys } = candidateDocKeys.length > 0
    ? await findLiveOwnedStorageKeys(client, {
        bucket: storage.bucket,
        rawKeys: candidateDocKeys,
        artifactUris: [],
        excludeRunId: null,
        rawKeyOwnerOrgs: keyOwnerOrg,
        verifiedSameOrgKeys: verifiedDocKeys,
      })
    : { durableProtectedKeys: new Set<string>(), temporaryHeldKeys: new Set<string>() };

  const deletableDocKeys = candidateDocKeys.filter((norm) => !durableProtectedKeys.has(norm) && !temporaryHeldKeys.has(norm));
  if (deletableDocKeys.length > 0) {
    await forgettingEmbeddingReuseRefs(client, rawStorage, null, keyOwnerOrg).deleteKeys(deletableDocKeys);
  }
  const heldReclaimUris = await reclaimReusedArtifacts(client, rawStorage, [...foreignUrisByOrg.values()], allowedRootsByOrg);

  // The graph lock guards only the refresh of shared nodes and edges, so it is taken here, after the LanceDB and storage
  // I/O above (seconds per batch: S3 listings and batch deletes). Taken first, it made every worker's sweep of the same
  // project queue behind that I/O: waits up to 342 s, each waiter holding a connection and an open transaction. Nothing
  // above touches the graph, and no graph-lock holder waits on the queue, reuse-ref or storage-queue rows this
  // transaction holds, so taking it late adds no wait cycle. Projects are locked in a stable order.
  for (const projectId of [...new Set(rows.map((row) => row.project_id))].sort()) {
    await lockProjectGraph(client, projectId);
  }
  await refreshKnowledgeGraphNodes(client, [...new Set(rows.flatMap((row) => row.kg_node_ids))]);

  const deferredDocIds: string[] = [];
  const completedDocIds: string[] = [];
  for (const row of rows) {
    const srcNorm = row.delete_source && row.source_key ? keyFromStorageUri(row.source_key.trim(), storage.bucket) : null;
    const heldSource = Boolean(srcNorm && !durableProtectedKeys.has(srcNorm) && temporaryHeldKeys.has(srcNorm));
    const heldArtifact = row.artifact_uris.some((uri) => {
      const norm = keyFromStorageUri(uri.trim(), storage.bucket);
      return Boolean(norm && !durableProtectedKeys.has(norm) && temporaryHeldKeys.has(norm));
    });
    const heldListed = [...temporaryHeldKeys].some((heldKey) => belongsToDocument(heldKey, row.document_id));
    const heldReclaim = row.artifact_uris.some((uri) => heldReclaimUris.has(uri));
    if (heldSource || heldArtifact || heldListed || heldReclaim) deferredDocIds.push(row.document_id);
    else completedDocIds.push(row.document_id);
  }
  if (deferredDocIds.length > 0) {
    await client`
      update document_cleanup_queue
      set not_before = now() + interval '5 minutes',
          vector_targets = '[]'::jsonb,
          kg_node_ids = '{}'::text[]
      where document_id = any(${client.array(deferredDocIds)})
    `;
  }
  if (completedDocIds.length > 0) {
    await client`delete from document_cleanup_queue where document_id = any(${client.array(completedDocIds)})`;
  }
  return { purgedCount: completedDocIds.length, deferredCount: deferredDocIds.length };
}

/**
 * The document a run artifact key belongs to: `<user>/<run>/<kind>/<documentId>[./]...`,
 * or `extracts/<org>/<extract>/<kind>/<documentId>[./]...` for an extract run, whose
 * root is three segments (read as two, `extracts/<org>/` would span every extract of the org).
 */
export function artifactOwner(key: string): { prefix: string; documentId: string } | null {
  if (key.startsWith("extracts/")) {
    const [, org, extract, , file] = key.split("/");
    const documentId = file?.split(".")[0];
    if (!org || !/^[A-Za-z0-9_-]{1,128}$/.test(org) || !extract || !/^ext_[0-9a-f]{32}$/.test(extract)) return null;
    if (!documentId || !SAFE_DOCUMENT_ID.test(documentId)) return null;
    return { prefix: `extracts/${org}/${extract}/`, documentId };
  }
  const [user, run, , file] = key.split("/");
  const documentId = file?.split(".")[0];
  if (!user || !run || !documentId || !SAFE_DOCUMENT_ID.test(documentId)) return null;
  return { prefix: `${user}/${run}/`, documentId };
}

/**
 * A deleted document that reused another version's artifacts (partial
 * reprocess, dedup copy) may have held the last reference to them. Once the
 * owning document is gone and no surviving stage state points at an artifact,
 * that document's artifacts are deleted. When the owning run's whole prefix is
 * queued, its purge is brought forward instead.
 */
async function reclaimReusedArtifacts(
  client: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  items: Array<{ uri: string; orgId: string | null; extraRowRoot?: string | null }>,
  preloadedAllowedRoots?: Map<string, Set<string>>,
): Promise<Set<string>> {
  const heldUris = new Set<string>();
  if (items.length === 0) return heldUris;
  const uris = [...new Set(items.map((item) => item.uri))];
  const referenced = new Set(
    (await client<{ artifact_uri: string }[]>`
      select distinct states.artifact_uri
      from document_run_stage_states states
      join documents d on d.id = states.document_id
      -- A purged version's stage states are history, not readers.
      where states.artifact_uri = any(${client.array(uris)}) and d.purged_at is null
    `).map((row) => row.artifact_uri),
  );
  const distinctOrgs = [...new Set(items.map((i) => i.orgId?.trim()).filter((v): v is string => Boolean(v)))];
  const allowedRootsByOrg = preloadedAllowedRoots ?? (await loadAllowedCleanupRootsByOrg(client, distinctOrgs));
  const owners = new Map<string, { prefix: string; documentId: string; uris: string[]; orgIds: Set<string>; extraRowRoots: Set<string> }>();
  for (const { uri, orgId, extraRowRoot } of items) {
    if (referenced.has(uri)) continue;
    const key = keyFromStorageUri(uri.trim(), storage.bucket);
    const trimmedOrg = orgId?.trim() || null;
    if (!key || !isDocumentCleanupKeyAllowedForOrg(key, trimmedOrg, trimmedOrg ? allowedRootsByOrg.get(trimmedOrg) : undefined, extraRowRoot)) {
      continue;
    }
    const owner = artifactOwner(key);
    if (owner) {
      const mapKey = `${trimmedOrg ?? ""}\u0000${owner.prefix}${owner.documentId}`;
      const existing = owners.get(mapKey);
      if (existing) {
        existing.uris.push(uri);
        if (trimmedOrg) existing.orgIds.add(trimmedOrg);
        if (extraRowRoot) existing.extraRowRoots.add(extraRowRoot);
      } else {
        owners.set(mapKey, {
          ...owner,
          uris: [uri],
          orgIds: trimmedOrg ? new Set([trimmedOrg]) : new Set(),
          extraRowRoots: extraRowRoot ? new Set([extraRowRoot]) : new Set(),
        });
      }
    }
  }
  if (owners.size === 0) return heldUris;
  const live = new Set(
    (await client<{ id: string }[]>`
      select id from documents
      where id = any(${client.array([...owners.values()].map((owner) => owner.documentId))})
        -- A superseded owner whose artifacts were kept for a reusing copy is a tombstone.
        and purged_at is null
    `).map((row) => row.id),
  );
  const candidateOrphaned = [...owners.values()].filter((owner) => !live.has(owner.documentId) && owner.orgIds.size === 1);
  if (candidateOrphaned.length === 0) return heldUris;
  // Refuse any prefix whose second segment (`run_id` / `session_id`) belongs to a different org
  // BEFORE touching `storage_cleanup_queue` or listing S3.
  const foreignPrefixes = await findForeignOwnedCleanupKeys(
    client,
    candidateOrphaned.map((owner) => ({
      key: `${owner.prefix}${owner.documentId}`,
      orgId: [...owner.orgIds][0] ?? null,
    })),
  );
  const orphaned = candidateOrphaned.filter((owner) => !foreignPrefixes.has(`${owner.prefix}${owner.documentId}`));
  if (orphaned.length === 0) return heldUris;

  const prefixOrgPairs = new Map<string, { prefix: string; orgId: string }>();
  for (const owner of orphaned) {
    const orgId = [...owner.orgIds][0]!;
    prefixOrgPairs.set(`${orgId}\u0000${owner.prefix}`, { prefix: owner.prefix, orgId });
  }
  const pairList = [...prefixOrgPairs.values()];
  // Lock matching storage_cleanup_queue rows in stable primary-key order before updating so
  // concurrent workers claiming overlapping inherited prefixes never deadlock (40P01).
  const queued = new Set(
    (await client<{ target: string; org_id: string }[]>`
      with locked as materialized (
        select q.id, q.target, q.org_id
        from storage_cleanup_queue q
        join unnest(
          ${client.array(pairList.map((p) => p.prefix))}::text[],
          ${client.array(pairList.map((p) => p.orgId))}::text[]
        ) as t(target, org_id)
          on q.target = t.target
         and q.org_id = t.org_id
        where q.kind = 'storage_prefix'
        order by q.id asc
        for update of q
      )
      update storage_cleanup_queue q
      set not_before = least(q.not_before, now())
      from locked
      where q.id = locked.id
      returning locked.target, locked.org_id
    `).map((row) => `${row.org_id}\u0000${row.target}`),
  );
  const keyOwnerOrg = new Map<string, string | null>();
  const keyToOwners = new Map<string, { prefix: string; documentId: string; uris: string[]; orgIds: Set<string>; extraRowRoots: Set<string> }[]>();
  const allKeys = new Set<string>();
  const prefixesToList = new Map<string, Set<string>>();
  for (const { prefix, orgId } of pairList) {
    if (queued.has(`${orgId}\u0000${prefix}`)) continue;
    const set = prefixesToList.get(prefix) ?? new Set<string>();
    set.add(orgId);
    prefixesToList.set(prefix, set);
  }
  const orphanedByPrefix = new Map<string, typeof orphaned>();
  for (const owner of orphaned) {
    const list = orphanedByPrefix.get(owner.prefix);
    if (list) list.push(owner);
    else orphanedByPrefix.set(owner.prefix, [owner]);
  }
  for (const [prefix, allowedOrgsForPrefix] of prefixesToList) {
    const prefixOwners = orphanedByPrefix.get(prefix) ?? [];
    if (prefixOwners.length === 0) continue;
    const listed = await storage.listKeys({ prefix, maxKeys: 100_000 });
    for (const key of listed.keys) {
      const matched = prefixOwners.filter(
        (owner) =>
          belongsToDocument(key, owner.documentId) &&
          allowedOrgsForPrefix.has([...owner.orgIds][0]!),
      );
      if (matched.length > 0) {
        const norm = keyFromStorageUri(key.trim(), storage.bucket);
        if (!norm) continue;
        // Preserve originating org scope (null -> fail closed if multiple/missing orgs).
        const distinctMatchedOrgs = new Set<string>();
        for (const m of matched) {
          for (const oid of m.orgIds) distinctMatchedOrgs.add(oid);
        }
        const scopeOrg = distinctMatchedOrgs.size === 1 ? ([...distinctMatchedOrgs][0] || null) : null;
        const allowedForAnyOwner = matched.some((m) => {
          if (isDocumentCleanupKeyAllowedForOrg(norm, scopeOrg, scopeOrg ? allowedRootsByOrg.get(scopeOrg) : undefined)) {
            return true;
          }
          for (const extra of m.extraRowRoots) {
            if (isDocumentCleanupKeyAllowedForOrg(norm, scopeOrg, scopeOrg ? allowedRootsByOrg.get(scopeOrg) : undefined, extra)) {
              return true;
            }
          }
          return false;
        });
        if (!allowedForAnyOwner) continue;
        allKeys.add(norm);
        keyToOwners.set(norm, [...(keyToOwners.get(norm) ?? []), ...matched]);
        if (!keyOwnerOrg.has(norm)) keyOwnerOrg.set(norm, scopeOrg);
        else if (keyOwnerOrg.get(norm) !== scopeOrg) keyOwnerOrg.set(norm, null);
      }
    }
  }
  if (allKeys.size === 0) return heldUris;
  const { foreignKeys: foreignListedKeys, verifiedSameOrgKeys: verifiedListedKeys } = await classifyCleanupKeyOwnership(
    client,
    [...allKeys].map((k) => ({ key: k, orgId: keyOwnerOrg.get(k) ?? null })),
  );
  for (const fk of foreignListedKeys) {
    allKeys.delete(fk);
    keyOwnerOrg.delete(fk);
    keyToOwners.delete(fk);
  }
  if (allKeys.size === 0) return heldUris;
  // ONE batched call across all orgs in this reclaim pass (zero per-org scan multiplication).
  const { durableProtectedKeys, temporaryHeldKeys } = await findLiveOwnedStorageKeys(client, {
    bucket: storage.bucket,
    rawKeys: [...allKeys],
    artifactUris: [],
    excludeRunId: null,
    rawKeyOwnerOrgs: keyOwnerOrg,
    verifiedSameOrgKeys: verifiedListedKeys,
  });
  for (const heldKey of temporaryHeldKeys) {
    for (const owner of keyToOwners.get(heldKey) ?? []) {
      for (const uri of owner.uris) heldUris.add(uri);
    }
  }
  const deletable = [...allKeys].filter((norm) => !durableProtectedKeys.has(norm) && !temporaryHeldKeys.has(norm));
  if (deletable.length > 0) {
    await forgettingEmbeddingReuseRefs(client, storage, null, keyOwnerOrg).deleteKeys(deletable);
  }
  return heldUris;
}

/** LIKE pattern matching artifact URIs (`s3://<bucket>/<key>`) under a storage prefix. */
function uriPrefixPattern(bucket: string, prefix: string): string {
  return `s3://${bucket}/${prefix}`.replace(/[\\%_]/g, (character) => `\\${character}`) + "%";
}

/**
 * Documents under a deleted run's prefix whose artifacts surviving versions
 * still reference: a partial reprocess seeds stage states and run artifacts
 * with the source version's URIs. Their artifacts are kept as a unit.
 */
async function referencedDocumentsUnderPrefix(
  client: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  projectId: string | null,
  prefix: string,
): Promise<Set<string>> {
  const pattern = uriPrefixPattern(storage.bucket, prefix);
  const rows = await client<{ uri: string }[]>`
    select stage.artifact_uri as uri
    from document_run_stage_states stage
    where stage.artifact_uri like ${pattern}
    union
    select artifact.value
    from project_runs r
    cross join lateral jsonb_each_text(coalesce(r.artifacts, '{}'::jsonb)) as artifact(key, value)
    where r.project_id = ${projectId ?? ""} and artifact.value like ${pattern}
  `;
  const documents = new Set<string>();
  for (const row of rows) {
    const key = keyFromStorageUri(row.uri, storage.bucket);
    const owner = key ? artifactOwner(key) : null;
    if (owner) documents.add(owner.documentId);
  }
  return documents;
}

type StorageCleanupRow = {
  id: string;
  kind: "storage_prefix" | "vector_table" | "vector_prefix" | "vector_rows" | "upload_original" | "upload_skipped" | "doppler_folder" | typeof SUMMARY_TREE_CLEANUP_KIND;
  org_id: string | null;
  target: string;
  payload: Record<string, unknown>;
  artifact_uris: string[];
  reason: string | null;
  prefix_authorized?: boolean | null;
};

/** A deferred-materialization vector id of one document: `${documentId}:p<page>:g<generation>:c<index>`. */
const DEFERRED_VECTOR_ID = /^([A-Za-z0-9_-]+):p[0-9]{1,9}(?::g[0-9a-f]{1,32})?:c[0-9]{1,9}$/;

/**
 * `vector_rows` (materialize-pages.ts queueOrphanVectors): vector ids of one document whose delete failed or whose
 * publication's COMMIT outcome was unknown. Deletes, in the queuing project's own LanceDB table, only well-formed
 * deferred ids of that document that no document_chunks row names: a commit that landed keeps its vectors.
 */
async function deleteOrphanVectorRows(client: Sql<Record<string, unknown>>, options: SupersededPurgeOptions, row: StorageCleanupRow) {
  const payload = row.payload as { documentId?: unknown; embeddingModel?: unknown; dimension?: unknown; ids?: unknown };
  const documentId = typeof payload.documentId === "string" ? payload.documentId : "";
  const ids = Array.isArray(payload.ids) ? payload.ids : [];
  if (!SAFE_DOCUMENT_ID.test(documentId) || typeof payload.embeddingModel !== "string" || typeof payload.dimension !== "number"
    || ids.some((id) => typeof id !== "string" || DEFERRED_VECTOR_ID.exec(id)?.[1] !== documentId)) {
    throw new Error(`Refusing malformed vector_rows entry: ${row.target}`);
  }
  const location = resolveVectorLocation(options.lancedbRoot, row.org_id ?? "", payloadProjectId(row.payload), {
    backend: "lancedb", embeddingModel: payload.embeddingModel, dimension: payload.dimension,
  } as VectorTarget);
  if (!location) throw new Error(`Unresolvable vector table: ${row.target}`);
  const live = new Set((await client<{ id: string }[]>`
    select id from document_chunks where document_id = ${documentId} and id = any(${ids as string[]}::text[])
  `).map((r) => r.id));
  const orphans = (ids as string[]).filter((id) => !live.has(id));
  const deleteIds = options.deleteVectorIds ?? (({ uri, table, ids: rows }) => deleteLanceDbRecords(uri, table, rows));
  if (orphans.length > 0) {
    await deleteIds({ uri: location.uri, table: location.table, ids: orphans });
    scheduleHistoryPrune(location);
  }
}

const SAFE_ROOT_SEGMENT = /^[A-Za-z0-9_.@-]+$/;

/** `<run root>/summary-tree/<documentId>` with a two- or three-segment run root, and nothing else. */
function safeSummaryTreeArtifactRoot(root: unknown, documentId: string): string | null {
  if (typeof root !== "string") return null;
  const segments = root.split("/");
  if (segments.length !== 4 && segments.length !== 5) return null;
  if (segments.some((segment) => !SAFE_ROOT_SEGMENT.test(segment) || segment === "." || segment === "..")) return null;
  return segments.at(-2) === "summary-tree" && segments.at(-1) === documentId ? root : null;
}

/**
 * `summary_tree_document` (state-store.ts enqueueSummaryTreeCleanup; the API's correction reindex and PII block):
 * removes one document's summary data: its rows in the summaries table of every embedding space it may have been
 * written in, strictly (compaction and history pruning must succeed, or the entry stays), and every object under its
 * text artifact folders. The entry names where a build wrote for a document that no longer exists; for a document
 * that still has rows in Postgres its tree state, vector indexes and stage states name the rest.
 *
 * The document's row is locked first (`for update`), which waits for a summary row write in flight
 * (lancedb-summaries.ts writeSummaryRows) and holds off the next one, so nothing is written behind this removal. A
 * tree state that still says `ready` or `building` afterwards would name rows that are gone: it becomes `partial`
 * (never served), its registry rows go, and a builder that still held it is refused at its next write.
 *
 * A tree rebuilt after the removal was asked for is not this entry's to delete. The entry carries the document's
 * build generation at the time it was queued (`payload.generation`); when the document's tree state is of a later
 * generation and is not `skipped`:
 * - a build that still reports (`building`, touched within the staleness window): `deferred`. Nothing is removed
 *   under a live build; the entry is looked at again in a few minutes.
 * - `ready`: `kept`. The finished build already replaced what the removal was asked about: its last step rewrote the
 *   text artifact with the current nodes only and deleted the rows of every node it did not produce. What is left of
 *   the earlier tree is in older versions of the table, so those are pruned (strict), and artifact folders other than
 *   the tree's own are emptied. The tree's rows, registry and state are untouched.
 * - anything else (`partial`, `pending`, an abandoned `building` row): removed as before. An unfinished rebuild may
 *   still sit beside rows and text of the earlier tree, and nothing of that may stay.
 * An entry without a generation (queued before the column existed) is removed as before.
 */
class SummaryTreeDocumentLockBusyError extends Error {
  constructor() {
    super("Summary tree document lock busy");
    this.name = "SummaryTreeDocumentLockBusyError";
  }
}

async function removeDocumentSummaryTree(
  client: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  options: SupersededPurgeOptions,
  row: StorageCleanupRow,
): Promise<"removed" | "kept" | "deferred"> {
  const payload = row.payload as { documentId?: unknown; spaces?: unknown; artifactRoots?: unknown; generation?: unknown };
  const documentId = typeof payload.documentId === "string" ? payload.documentId : "";
  const orgId = row.org_id ?? "";
  const projectId = payloadProjectId(row.payload);
  if (!SAFE_DOCUMENT_ID.test(documentId) || !SAFE_ID.test(orgId) || !SAFE_ID.test(projectId) || row.target !== `${orgId}|${projectId}|${documentId}`) {
    throw new Error(`Refusing malformed summary_tree_document entry: ${row.target}`);
  }
  let doc: { org_id: string | null; project_id: string | null } | undefined;
  try {
    [doc] = await client<{ org_id: string | null; project_id: string | null }[]>`
      select org_id, project_id from documents where id = ${documentId} for update nowait
    `;
  } catch (lockError) {
    if ((lockError as { code?: string } | null)?.code === "55P03") {
      throw new SummaryTreeDocumentLockBusyError();
    }
    throw lockError;
  }
  // A queue row never reaches into another tenant's document.
  if (doc && (doc.org_id !== orgId || doc.project_id !== projectId)) {
    throw new Error(`Refusing summary_tree_document entry for a document of another project: ${row.target}`);
  }

  const spaces = new Map<string, { embeddingModel: string; dimension: number }>();
  const addSpace = (embeddingModel: unknown, dimension: unknown) => {
    if (typeof embeddingModel !== "string" || !embeddingModel || typeof dimension !== "number" || !Number.isInteger(dimension) || dimension <= 0) return;
    spaces.set(`${embeddingModel}\u0000${dimension}`, { embeddingModel, dimension });
  };
  for (const space of Array.isArray(payload.spaces) ? payload.spaces : []) {
    addSpace((space as { embeddingModel?: unknown } | null)?.embeddingModel, (space as { dimension?: unknown } | null)?.dimension);
  }
  const queuedRoots = new Set<string>();
  for (const root of Array.isArray(payload.artifactRoots) ? payload.artifactRoots : []) {
    const safe = safeSummaryTreeArtifactRoot(root, documentId);
    if (!safe) throw new Error(`Refusing unsafe summary tree artifact folder: ${row.target}`);
    queuedRoots.add(safe);
  }
  const derivedRoots = new Set<string>();
  if (doc) {
    for (const space of await client<{ embedding_model: string; dimension: number }[]>`
      select embedding_model, dimension from vector_indexes where document_id = ${documentId} and backend = 'lancedb'
      union
      select embedding_model, dimension from document_summary_trees
      where document_id = ${documentId} and embedding_model is not null and dimension is not null
    `) addSpace(space.embedding_model, Number(space.dimension));
    for (const stage of await client<{ root: string | null }[]>`
      select distinct coalesce(r.storage_prefix, d.user_id || '/' || r.id) || '/summary-tree/' || d.id as root
      from documents d
      join project_runs r on r.id = d.run_id or r.id in (
        select s.run_id from document_run_stage_states s where s.document_id = d.id and s.stage_name = 'summary-tree'
      )
      where d.id = ${documentId}
    `) {
      const safe = safeSummaryTreeArtifactRoot(stage.root, documentId);
      if (safe && !queuedRoots.has(safe)) derivedRoots.add(safe);
    }
  }
  const roots = new Set<string>([...queuedRoots, ...derivedRoots]);
  if (roots.size > 0) {
    const rootKeys = [...roots].map((root) => `${root}/x`);
    const foreignRoots = await findForeignOwnedCleanupKeys(
      client,
      rootKeys.map((key) => ({ key, orgId })),
    );
    if (foreignRoots.size > 0) {
      throw new Error(`Refusing cross-organization summary tree artifact folder: ${row.target}`);
    }
    // Every root added outside the durably-verified payload always requires live affirmative
    // ownership verification; queued payload roots require it whenever `prefix_authorized !== true`.
    const rootsNeedingLiveAuth = row.prefix_authorized === true ? [...derivedRoots] : [...roots];
    if (rootsNeedingLiveAuth.length > 0) {
      const unverifiedKeys = rootsNeedingLiveAuth.map((root) => `${root}/x`);
      const [auth] = await client<{ all_verified: boolean }[]>`
        select not exists (
          select 1
          from unnest(${client.array(unverifiedKeys)}::text[]) as rk(key)
          where not coalesce(public.docslurp_storage_key_owned_by_org(rk.key, ${orgId}, null, null, null), false)
             or not public.docslurp_root_belongs_to_org(split_part(rk.key, '/', 1), ${orgId})
        ) as all_verified
      `;
      if (!auth?.all_verified) {
        throw new Error(`Refusing unverified summary tree artifact folder: ${row.target}`);
      }
    }
  }

  // A tree of a later build generation than the one this removal was asked at (see the note above).
  const queuedGeneration = typeof payload.generation === "number" && Number.isFinite(payload.generation) ? payload.generation : null;
  const [tree] = doc && queuedGeneration !== null ? await client<{ status: string; live: boolean; root: string | null }[]>`
    select t.status,
      (t.status = 'building' and t.updated_at > now() - ${`${SUMMARY_TREE_BUILD_STALE_MS} milliseconds`}::interval) as live,
      (select coalesce(r.storage_prefix, d.user_id || '/' || r.id) || '/summary-tree/' || d.id
        from documents d join project_runs r on r.id = t.run_id and r.project_id = d.project_id where d.id = t.document_id) as root
    from document_summary_trees t
    where t.document_id = ${documentId} and t.org_id = ${orgId} and t.project_id = ${projectId}
      and t.status <> 'skipped' and t.build_generation > ${queuedGeneration}
  ` : [];
  if (tree?.live) return "deferred";
  const rebuilt = tree?.status === "ready";
  const currentRoot = rebuilt ? safeSummaryTreeArtifactRoot(tree!.root, documentId) : null;
  // A rebuilt tree whose own folder cannot be named is not kept: nothing is skipped on a guess.
  const keep = rebuilt && currentRoot !== null;

  const deleteVectorRows = options.deleteVectorRows ?? deleteLanceDbDocumentRows;
  const pruneVectorHistory = options.pruneVectorHistory ?? pruneLanceDbHistory;
  const seen = new Set<string>();
  for (const space of spaces.values()) {
    const location = VectorNamespaceManager.getEmbeddingLocation(options.lancedbRoot, orgId, projectId, space.embeddingModel, space.dimension, LANCEDB_SUMMARIES_TABLE);
    if (seen.has(location.uri)) continue;
    seen.add(location.uri);
    if (keep) await pruneVectorHistory({ uri: location.uri, table: location.table });
    else await deleteVectorRows({ uri: location.uri, table: location.table, documentIds: [documentId], purgeHistory: true });
  }
  for (const root of roots) {
    if (keep && root === currentRoot) continue;
    await purgePrefix(storage, `${root}/`, () => false);
  }
  if (keep) {
    console.log(`[storage-cleanup] summary-tree kept=rebuilt document=${documentId} queued_generation=${queuedGeneration}`);
    return "kept";
  }

  if (doc) {
    await client`
      update document_summary_trees
      set status = 'partial', error = 'rows-removed', build_owner = null, built_at = null, root_node_id = null, node_count = 0, level_count = 0, updated_at = now()
      where document_id = ${documentId} and status in ('ready', 'building')
    `;
    await client`delete from document_summary_tree_nodes where document_id = ${documentId}`;
  }
  return "removed";
}

/** Compacts a LanceDB table and prunes every older version now; a missing table has no history. Strict. */
const pruneLanceDbHistory = async ({ uri, table }: { uri: string; table: string }): Promise<void> => {
  const db = await connectLanceDb(uri);
  try {
    if (!(await db.tableNames()).includes(table)) return;
  } finally {
    db.close();
  }
  await requireLanceDbMaintenance(uri, table, { ...lanceDbMaintenanceSettings(resolveLanceDbConfig().params), versionRetentionMs: 0 });
};

/**
 * A key with a `.`, `..` or empty path segment, a backslash or surrounding whitespace. Object keys are not paths, but
 * such a key could address another location once normalized. Only whole segments count: file names such as
 * `MVIDIA..Manifest.pdf` are ordinary.
 */
const unsafeCleanupKey = (key: string): boolean =>
  // Storage trims keys before deleting, so a padded key would delete one the ownership checks never matched.
  key !== key.trim() ||
  key.includes("\\") ||
  /[\x00-\x1f\x7f]/.test(key) ||
  key.split("/").some((segment) => segment === "" || segment === "." || segment === "..");

const RESERVED_CLEANUP_PREFIX_RE = /^(lancedb|system|exports|extracts)\//i;
const DOC_CLEANUP_RESERVED_PREFIX_RE = /^(lancedb|system|exports)\//i;

export function isRunDeletableStorageKey(key: string): boolean {
  return (
    key.length > 0 &&
    !unsafeCleanupKey(key) &&
    !/^s3:\/\//i.test(key) &&
    key.includes("/") &&
    !RESERVED_CLEANUP_PREFIX_RE.test(key)
  );
}

/**
 * Segment safety + reserved-namespace + tenant-root check for document/inherited cleanup keys.
 * Allows `<allowedRoot>/...` (plus an optional per-row DB-verified `extraRowRoot`) and exact
 * lowercase `<orgId>`-owned `extracts/<orgId>/ext_<32hex>/...`, while refusing `lancedb/`,
 * `system/`, `exports/`, mixed-case `Extracts/`, traversal segments, and foreign-org roots.
 */
function isDocumentCleanupKeyAllowedForOrg(
  key: string,
  orgId: string | null,
  allowedRoots: ReadonlySet<string> | undefined,
  extraRowRoot?: string | null,
): boolean {
  if (!key || !orgId || unsafeCleanupKey(key) || /^s3:\/\//i.test(key) || !key.includes("/")) return false;
  if (DOC_CLEANUP_RESERVED_PREFIX_RE.test(key)) return false;
  const parts = key.split("/");
  if (/^extracts$/i.test(parts[0] ?? "")) {
    return parts[0] === "extracts" && parts[1] === orgId && /^ext_[0-9a-f]{32}$/.test(parts[2] ?? "");
  }
  const root = parts[0] ?? "";
  return Boolean((allowedRoots && allowedRoots.has(root)) || (extraRowRoot && extraRowRoot === root));
}

/**
 * Loads trusted tenant root IDs for a set of organizations in one batched query.
 * Only authorizes `org_id` itself as a root when that organization actually exists in `organizations`.
 */
async function loadAllowedCleanupRootsByOrg(
  client: Sql<Record<string, unknown>>,
  orgIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const map = new Map<string, Set<string>>();
  for (const oid of orgIds) map.set(oid, new Set());
  if (orgIds.length === 0) return map;
  const orgArr = client.array([...orgIds]);
  const rows = await client<{ org_id: string; root: string }[]>`
    select o.id as org_id, o.id as root
    from organizations o
    where o.id = any(${orgArr}::text[])
    union
    select o.id as org_id, o.created_by_user_id as root
    from organizations o
    where o.id = any(${orgArr}::text[]) and o.created_by_user_id is not null
    union
    select p.org_id, p.user_id as root
    from projects p
    where p.org_id = any(${orgArr}::text[]) and p.user_id is not null
    union
    select us.org_id, us.user_id as root
    from upload_sessions us
    where us.org_id = any(${orgArr}::text[]) and us.user_id is not null
    union
    select r.org_id, r.user_id as root
    from project_runs r
    where r.org_id = any(${orgArr}::text[]) and r.user_id is not null
  `;
  for (const row of rows) {
    const set = map.get(row.org_id);
    if (set && row.root) set.add(row.root);
  }
  return map;
}

/**
 * Batch-verifies that no candidate cleanup key belongs to a DIFFERENT organization, checking:
 *   1. Deduplicated `(orgId, seg2, prefix)` scopes across `project_runs`, `upload_sessions`,
 *      `documents(run_id)`, `storage_cleanup_queue`, `run_artifact_cleanup_queue`, and `purged_source_keys`.
 *   2. Key-level (`documents_norm_source_key_idx`, `documents_norm_parse_key_idx`) and embedded
 *      `<docId>` (`documents(id)`) foreign ownership (protecting live detached foreign docs & assets).
 */
/**
 * Batch-classifies candidate cleanup keys into:
 * - `foreignKeys`: affirmatively owned by a DIFFERENT org (or shared-user unverified prefix).
 * - `verifiedSameOrgKeys`: affirmatively owned by the caller's `orgId` (`extracts/<orgId>/ext_<32hex>/...`,
 *   real `<orgId>/...` root, or `<seg2>` positively recorded for `orgId` in `project_runs`, `upload_sessions`,
 *   `run_artifact_cleanup_queue`, `storage_cleanup_queue(prefix_authorized)`, or `purged_source_keys`).
 *
 * Keys in neither set are unverified; callers pass `verifiedSameOrgKeys` into `findLiveOwnedStorageKeys`
 * so unverified keys fail closed across ALL organizations in Steps 1–7 while verified same-org keys remain
 * org-scoped (preventing cross-org retention erasure suppression).
 */
export async function classifyCleanupKeyOwnership(
  client: Sql<Record<string, unknown>>,
  entries: ReadonlyArray<{ key: string; orgId: string | null }>,
): Promise<{ foreignKeys: Set<string>; verifiedSameOrgKeys: Set<string> }> {
  const foreignKeys = new Set<string>();
  const verifiedSameOrgKeys = new Set<string>();
  const scopeToKeys = new Map<string, { orgId: string; root: string; seg2: string; prefix: string; keys: string[] }>();
  const candidateEntries: Array<{ key: string; orgId: string; scopeId: string }> = [];

  for (const { key, orgId } of entries) {
    const trimmedOrgId = orgId?.trim() ?? "";
    if (!trimmedOrgId) {
      foreignKeys.add(key);
      continue;
    }
    const parts = key.split("/");
    if ((parts[0] ?? "").toLowerCase() === "extracts") {
      // Canonical `extracts/<orgId>/ext_<32hex>/<rest>` carries authoritative org ownership in segment 1.
      if (
        parts[0] === "extracts"
        && parts[1] === trimmedOrgId
        && /^ext_[0-9a-f]{32}$/.test(parts[2] ?? "")
        && parts.length >= 4
        && (parts[3] ?? "") !== ""
      ) {
        verifiedSameOrgKeys.add(key);
      } else {
        foreignKeys.add(key);
      }
      continue;
    }
    const root = parts[0] ?? "";
    const seg2 = parts[1] ?? "";
    if (!root || !seg2) {
      foreignKeys.add(key);
      continue;
    }
    const prefix = `${root}/${seg2}/`;
    const scopeId = `${trimmedOrgId}\u0000${prefix}`;
    candidateEntries.push({ key, orgId: trimmedOrgId, scopeId });
    const existing = scopeToKeys.get(scopeId);
    if (existing) existing.keys.push(key);
    else scopeToKeys.set(scopeId, { orgId: trimmedOrgId, root, seg2, prefix, keys: [key] });
  }

  const verifiedScopeIds = new Set<string>();
  if (scopeToKeys.size > 0) {
    const scopes = [...scopeToKeys.values()];
    const hasRacq = await tableExists(client, "run_artifact_cleanup_queue");
    const hasPsk = await tableExists(client, "purged_source_keys");
    const hasScq = await tableExists(client, "storage_cleanup_queue");

    const evaluated = await client<{ scope_idx: number; is_foreign: boolean; is_verified_same_org: boolean }[]>`
      with scopes as (
        select
          idx::int as scope_idx,
          t.org_id,
          t.root,
          t.seg2,
          t.prefix
        from unnest(
          ${client.array(scopes.map((s) => s.orgId))}::text[],
          ${client.array(scopes.map((s) => s.root))}::text[],
          ${client.array(scopes.map((s) => s.seg2))}::text[],
          ${client.array(scopes.map((s) => s.prefix))}::text[]
        ) with ordinality as t(org_id, root, seg2, prefix, idx)
      ),
      assessed as (
        select
          s.*,
          (
            (s.root = s.org_id and exists (select 1 from organizations o where o.id = s.org_id))
            or exists (
              select 1 from project_runs sr
              left join projects sp on sp.id = sr.project_id
              where sr.id = s.seg2 and coalesce(sr.org_id, sp.org_id) = s.org_id
            )
            or exists (
              select 1 from upload_sessions sus
              where sus.id = s.seg2 and sus.org_id = s.org_id
            )
            or (
              ${hasRacq}::boolean
              and exists (
                select 1 from run_artifact_cleanup_queue sracq
                where sracq.run_id = s.seg2 and sracq.org_id = s.org_id
              )
            )
            or (
              ${hasScq}::boolean
              and exists (
                select 1 from storage_cleanup_queue sscq
                where sscq.kind = 'storage_prefix'
                  and sscq.target = s.prefix
                  and sscq.org_id = s.org_id
                  and sscq.seg2_verified = true
              )
            )
            or (
              ${hasPsk}::boolean
              and exists (
                select 1 from purged_source_keys spsk
                where spsk.source_run_id = s.seg2 and spsk.org_id = s.org_id
              )
            )
          ) as has_positive_same_org_seg2
        from scopes s
      )
      select
        s.scope_idx,
        (
          (
            s.root <> s.org_id
            and exists (
              select 1
              from organizations o
              where o.id = s.root
            )
          )
          or exists (
            select 1
            from project_runs r
            left join projects p on p.id = r.project_id
            where r.id = s.seg2
              and coalesce(r.org_id, p.org_id) is not null
              and coalesce(r.org_id, p.org_id) <> s.org_id
          )
          or exists (
            select 1
            from upload_sessions us
            where us.id = s.seg2
              and us.org_id is not null
              and us.org_id <> s.org_id
          )
          or (
            not s.has_positive_same_org_seg2
            and (
              (select d.org_id from documents d where d.run_id = s.seg2 and d.org_id is not null and d.org_id < s.org_id order by d.org_id desc limit 1) is not null
              or (select d.org_id from documents d where d.run_id = s.seg2 and d.org_id is not null and d.org_id > s.org_id order by d.org_id asc limit 1) is not null
            )
          )
          or (
            not s.has_positive_same_org_seg2
            and ${hasScq}::boolean
            and exists (
              select 1
              from storage_cleanup_queue scq
              where scq.kind = 'storage_prefix'
                and scq.target = s.prefix
                and (scq.org_id is null or scq.org_id <> s.org_id)
            )
          )
          or (
            ${hasRacq}::boolean
            and exists (
              select 1
              from run_artifact_cleanup_queue racq
              where racq.run_id = s.seg2
                and racq.org_id <> s.org_id
            )
          )
          or (
            ${hasPsk}::boolean
            and exists (
              select 1
              from purged_source_keys psk
              where psk.source_run_id = s.seg2
                and psk.org_id <> s.org_id
            )
          )
          -- Shared-user positive same-org seg2 requirement (closes deleted foreign run hijack)
          or (
            not s.has_positive_same_org_seg2
            and s.root <> s.org_id
            and (
              (select o.id from organizations o where o.created_by_user_id = s.root and o.id < s.org_id order by o.id desc limit 1) is not null
              or (select o.id from organizations o where o.created_by_user_id = s.root and o.id > s.org_id order by o.id asc limit 1) is not null
              or (select p.org_id from projects p where p.user_id = s.root and p.org_id is not null and p.org_id < s.org_id order by p.org_id desc limit 1) is not null
              or (select p.org_id from projects p where p.user_id = s.root and p.org_id is not null and p.org_id > s.org_id order by p.org_id asc limit 1) is not null
              or (select us.org_id from upload_sessions us where us.user_id = s.root and us.org_id is not null and us.org_id < s.org_id order by us.org_id desc limit 1) is not null
              or (select us.org_id from upload_sessions us where us.user_id = s.root and us.org_id is not null and us.org_id > s.org_id order by us.org_id asc limit 1) is not null
              or (select pr.org_id from project_runs pr where pr.user_id = s.root and pr.org_id is not null and pr.org_id < s.org_id order by pr.org_id desc limit 1) is not null
              or (select pr.org_id from project_runs pr where pr.user_id = s.root and pr.org_id is not null and pr.org_id > s.org_id order by pr.org_id asc limit 1) is not null
              or (select fd.org_id from documents fd where fd.user_id = s.root and fd.org_id is not null and fd.org_id < s.org_id order by fd.org_id desc limit 1) is not null
              or (select fd.org_id from documents fd where fd.user_id = s.root and fd.org_id is not null and fd.org_id > s.org_id order by fd.org_id asc limit 1) is not null
            )
            and not exists (
              select 1 from documents sd where sd.run_id = s.seg2 and sd.org_id = s.org_id
            )
          )
        ) as is_foreign,
        s.has_positive_same_org_seg2 as is_verified_same_org
      from assessed s
    `;
    for (const row of evaluated) {
      const scope = scopes[row.scope_idx - 1];
      if (!scope) continue;
      if (row.is_foreign) {
        for (const k of scope.keys) foreignKeys.add(k);
      } else if (row.is_verified_same_org) {
        const sid = `${scope.orgId}\u0000${scope.prefix}`;
        verifiedScopeIds.add(sid);
        for (const k of scope.keys) verifiedSameOrgKeys.add(k);
      }
    }
  }

  // Indexed key-level, artifact-ref, stage-URI, and upload-session probes for unverified scopes only
  // (plus `findLiveOwnedStorageKeys` fails closed across ALL orgs for every unverified key).
  const unverifiedEntries = candidateEntries.filter((e) => !foreignKeys.has(e.key) && !verifiedScopeIds.has(e.scopeId));
  if (unverifiedEntries.length > 0) {
    const hasArtRefs = await tableExists(client, "document_artifact_refs");
    const hasUploadFiles = await tableExists(client, "upload_session_files");
    const hasUco = await tableExists(client, "upload_cleanup_owners");
    const flaggedKeys = await client<{ k: string }[]>`
      with unverified_seg2 as (
        select t.k, t.org_id
        from unnest(
          ${client.array(unverifiedEntries.map((e) => e.key))}::text[],
          ${client.array(unverifiedEntries.map((e) => e.orgId))}::text[]
        ) as t(k, org_id)
      )
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select d.org_id, d.project_id
        from documents d
        where public.docslurp_normalize_storage_key(d.source_key) = u.k
        offset 0
      ) d
      left join lateral (
        select p.org_id from projects p where d.org_id is null and p.id = d.project_id offset 0
      ) dp on d.org_id is null
      where coalesce(d.org_id, dp.org_id) is not null and coalesce(d.org_id, dp.org_id) <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select d.org_id, d.project_id
        from documents d
        where d.parse_source_key is not null
          and public.docslurp_normalize_storage_key(d.parse_source_key) = u.k
        offset 0
      ) d
      left join lateral (
        select p.org_id from projects p where d.org_id is null and p.id = d.project_id offset 0
      ) dp on d.org_id is null
      where coalesce(d.org_id, dp.org_id) is not null and coalesce(d.org_id, dp.org_id) <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select ar.document_id
        from document_artifact_refs ar
        where ${hasArtRefs}::boolean
          and ar.active
          and public.docslurp_normalize_storage_key(ar.uri) = u.k
        offset 0
      ) ar
      join documents d on d.id = ar.document_id
      left join lateral (
        select p.org_id from projects p where d.org_id is null and p.id = d.project_id offset 0
      ) dp on d.org_id is null
      where coalesce(d.org_id, dp.org_id) is not null and coalesce(d.org_id, dp.org_id) <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select st.document_id
        from document_run_stage_states st
        where st.artifact_uri is not null
          and public.docslurp_normalize_storage_key(st.artifact_uri) = u.k
        offset 0
      ) st
      join documents d on d.id = st.document_id
      left join lateral (
        select p.org_id from projects p where d.org_id is null and p.id = d.project_id offset 0
      ) dp on d.org_id is null
      where coalesce(d.org_id, dp.org_id) is not null and coalesce(d.org_id, dp.org_id) <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select pst.run_id
        from project_run_stage_states pst
        where pst.artifact_uri is not null
          and public.docslurp_normalize_storage_key(pst.artifact_uri) = u.k
        offset 0
      ) pst
      join project_runs pr on pr.id = pst.run_id
      left join lateral (
        select p.org_id from projects p where pr.org_id is null and p.id = pr.project_id offset 0
      ) pp on pr.org_id is null
      where coalesce(pr.org_id, pp.org_id) is not null and coalesce(pr.org_id, pp.org_id) <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select usf.session_id
        from upload_session_files usf
        where ${hasUploadFiles}::boolean
          and usf.status not in ('aborted', 'rejected')
          and public.docslurp_normalize_storage_key(usf.source_key) = u.k
        offset 0
      ) usf
      join lateral (
        select us.org_id, us.status
        from upload_sessions us
        where us.id = usf.session_id
        offset 0
      ) us on true
      where us.status in ('initializing', 'pending', 'uploading', 'ingesting')
        and us.org_id is not null
        and us.org_id <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select uco.org_id
        from upload_cleanup_owners uco
        where ${hasUco}::boolean
          and public.docslurp_normalize_storage_key(uco.original_key) = u.k
        offset 0
      ) uco
      where uco.org_id is null or uco.org_id <> u.org_id
      union
      select distinct u.k
      from unverified_seg2 u
      cross join lateral (
        select uco.org_id
        from upload_cleanup_owners uco
        where ${hasUco}::boolean
          and public.docslurp_normalize_storage_key(uco.sealed_key) = u.k
        offset 0
      ) uco
      where uco.org_id is null or uco.org_id <> u.org_id
    `;
    for (const row of flaggedKeys) foreignKeys.add(row.k);
  }
  return { foreignKeys, verifiedSameOrgKeys };
}

export async function findForeignOwnedCleanupKeys(
  client: Sql<Record<string, unknown>>,
  entries: ReadonlyArray<{ key: string; orgId: string | null }>,
): Promise<Set<string>> {
  return (await classifyCleanupKeyOwnership(client, entries)).foreignKeys;
}

/** `<userId>/<runId>/`: two safe segments, never a bucket root or a whole user. */
const SAFE_RUN_PREFIX = /^[A-Za-z0-9_.@-]+\/[A-Za-z0-9_-]+\/$/;

/**
 * Shared bulk live-ownership resolver used by BOTH single-transaction artifact retention
 * (`maintenance.ts:purgeExpiredArtifacts`), dedicated recovery (`drainRunArtifactCleanupQueue`),
 * legacy prefix cleanup (`storage_prefix`), and document cleanup (`drainDocumentCleanupQueue`).
 * (`maintenance.ts:purgeExpiredArtifacts`) and crash/hold recovery (`drainRunArtifactCleanupQueue`).
 *
 * Normalizes every candidate raw key and URI into one canonical bucket-relative key set and
 * cross-checks both bare keys (`<k>`) and `s3://<bucket>/<k>` URI forms across all tables so
 * URI-prefix/raw-key formatting mismatches never delete live objects.
 *
 * Separates:
 * - `durableProtectedKeys`: owned by a surviving live document (`purged_at IS NULL AND NOT source_materialization_blocked`,
 *   attached to an unpurged run OR detached with `run_id IS NULL`) or an unpurged run stage state.
 *   Cleanup responsibility transfers to that surviving owner.
 * - `temporaryHeldKeys`: NOT durably owned, but temporarily held by an active `upload_sessions` row
 *   (`initializing | pending | uploading | ingesting`) or an unpurged run's `creation_source_keys`.
 *   Must stay queued in `run_artifact_cleanup_queue` and retry later rather than being dropped.
 */
export async function findLiveOwnedStorageKeys(
  client: Sql<Record<string, unknown>>,
  input: {
    bucket: string;
    rawKeys: readonly string[];
    artifactUris: readonly string[];
    excludeRunId: string | null;
    excludeDocumentId?: string | null;
    ownerOrgId?: string | null;
    rawKeyOwnerOrgs?: ReadonlyMap<string, string | null>;
    verifiedSameOrgKeys?: ReadonlySet<string>;
    hasUploadSessionFiles?: boolean;
    hasArtifactRefs?: boolean;
  },
): Promise<{ durableProtectedKeys: Set<string>; temporaryHeldKeys: Set<string> }> {
  const durableProtectedKeys = new Set<string>();
  const temporaryHeldKeys = new Set<string>();
  const normalizedSet = new Set<string>();

  for (const entry of [...input.rawKeys, ...input.artifactUris]) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const norm = keyFromStorageUri(trimmed, input.bucket);
    if (norm) normalizedSet.add(norm);
  }
  const normalizedKeys = [...normalizedSet];
  if (normalizedKeys.length === 0) {
    return { durableProtectedKeys, temporaryHeldKeys };
  }

  const normalizedKeysArr = client.array(normalizedKeys);
  const defaultOwnerOrgId = input.ownerOrgId ?? null;
  // `actualOwnerOrgFor(k)`: the caller's originating org for Step 5c and cross-org classification.
  // `scopedOwnerOrgFor(k)`: when `verifiedSameOrgKeys` is supplied, keys NOT positively verified for
  // the caller's org pass `null` into Steps 1-7 so unverified keys fail closed across ALL orgs, while
  // positively verified keys stay strictly org-scoped (preventing cross-org retention suppression).
  const actualOwnerOrgFor = (k: string): string | null =>
    input.rawKeyOwnerOrgs ? (input.rawKeyOwnerOrgs.get(k) ?? null) : defaultOwnerOrgId;
  const scopedOwnerOrgFor = (k: string): string | null => {
    const actual = actualOwnerOrgFor(k);
    if (!actual) return null;
    if (input.verifiedSameOrgKeys && !input.verifiedSameOrgKeys.has(k)) return null;
    return actual;
  };
  const normalizedOwnerOrgsArr = client.array(normalizedKeys.map(scopedOwnerOrgFor));
  const actualOwnerOrgsArr = client.array(normalizedKeys.map(actualOwnerOrgFor));
  const excludeRunId = input.excludeRunId;
  const excludeDocumentId = input.excludeDocumentId ?? null;
  const bucket = input.bucket;

  // 1. Live document raw source_key owners: target-driven LATERAL + OFFSET 0 forces
  //    `documents_norm_source_key_idx` in both custom and generic modes before exact bucket check.
  //    Scoped to the key's owning org (when known) so a foreign-org row can never suppress an
  //    organization's retention erasure of its own S3 object.
  const liveSourceRefs = await client<{ k: string }[]>`
    with target_keys as (
      select t.k, t.owner_org_id
      from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[]) as t(k, owner_org_id)
    )
    select distinct tk.k
    from target_keys tk
    cross join lateral (
      select other.id, other.source_key, other.org_id, other.project_id, other.run_id, other.purged_at, other.source_materialization_blocked
      from documents other
      where public.docslurp_normalize_storage_key(other.source_key) = tk.k
      offset 0
    ) other
    left join project_runs other_run on other_run.id = other.run_id
    where public.docslurp_normalize_storage_key_for_bucket(other.source_key, ${bucket}) = tk.k
      and (${excludeRunId}::text is null or other.run_id is distinct from ${excludeRunId}::text)
      and (${excludeDocumentId}::text is null or other.id is distinct from ${excludeDocumentId}::text)
      and other.purged_at is null
      and coalesce(other.source_materialization_blocked, false) = false
      and (other_run.id is null or other_run.artifacts_purged_at is null)
      and (
        tk.owner_org_id is null
        or other.org_id = tk.owner_org_id
        or (
          other.org_id is null
          and (
            other_run.org_id = tk.owner_org_id
            or exists (
              select 1 from projects p
              where p.id = other.project_id
                and (p.org_id = tk.owner_org_id or p.org_id is null)
            )
          )
        )
      )
  `;
  for (const r of liveSourceRefs) durableProtectedKeys.add(r.k);

  // 2. Live document parse_source_key owners: target-driven LATERAL + OFFSET 0 forces
  //    `documents_norm_parse_key_idx` in both custom and generic modes before exact bucket check.
  const liveParseRefs = await client<{ k: string }[]>`
    with target_keys as (
      select t.k, t.owner_org_id
      from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[]) as t(k, owner_org_id)
    )
    select distinct tk.k
    from target_keys tk
    cross join lateral (
      select other.id, other.parse_source_key, other.org_id, other.project_id, other.run_id, other.purged_at, other.source_materialization_blocked
      from documents other
      where other.parse_source_key is not null
        and public.docslurp_normalize_storage_key(other.parse_source_key) = tk.k
      offset 0
    ) other
    left join project_runs other_run on other_run.id = other.run_id
    where public.docslurp_normalize_storage_key_for_bucket(other.parse_source_key, ${bucket}) = tk.k
      and (${excludeRunId}::text is null or other.run_id is distinct from ${excludeRunId}::text)
      and (${excludeDocumentId}::text is null or other.id is distinct from ${excludeDocumentId}::text)
      and other.purged_at is null
      and coalesce(other.source_materialization_blocked, false) = false
      and (other_run.id is null or other_run.artifacts_purged_at is null)
      and (
        tk.owner_org_id is null
        or other.org_id = tk.owner_org_id
        or (
          other.org_id is null
          and (
            other_run.org_id = tk.owner_org_id
            or exists (
              select 1 from projects p
              where p.id = other.project_id
                and (p.org_id = tk.owner_org_id or p.org_id is null)
            )
          )
        )
      )
  `;
  for (const r of liveParseRefs) durableProtectedKeys.add(r.k);

  // 3. Active derived artifact references: liveness is governed strictly by the OWNING document `d`
  //    and its current run (when attached), NEVER by an earlier recording run (`ref.run_id`).
  //    Steps 3-5 and 7 probe the normalized-key indexes per target key (LATERAL + OFFSET 0, as in step 1) and then
  //    check the exact bucket. Joining on the bucket-aware function alone matches no index: it normalized and sorted
  //    every reference in the database on each cleanup and spilled gigabytes of temporary files per call.
  const hasRefs = input.hasArtifactRefs ?? (await tableExists(client, "document_artifact_refs"));
  if (hasRefs) {
    const liveArtRefs = await client<{ k: string }[]>`
      with target_keys as (
        select t.k, t.owner_org_id
        from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[]) as t(k, owner_org_id)
      )
      select distinct tk.k
      from target_keys tk
      cross join lateral (
        select r.uri, r.document_id
        from document_artifact_refs r
        where r.active
          and public.docslurp_normalize_storage_key(r.uri) = tk.k
        offset 0
      ) ref
      join documents d on d.id = ref.document_id
      left join project_runs other_run on other_run.id = d.run_id
      where public.docslurp_normalize_storage_key_for_bucket(ref.uri, ${bucket}) = tk.k
        and d.purged_at is null
        and coalesce(d.source_materialization_blocked, false) = false
        and (${excludeRunId}::text is null or d.run_id is distinct from ${excludeRunId}::text)
        and (${excludeDocumentId}::text is null or d.id is distinct from ${excludeDocumentId}::text)
        and (other_run.id is null or other_run.artifacts_purged_at is null)
        and (tk.owner_org_id is null or d.org_id = tk.owner_org_id or (d.org_id is null and (other_run.org_id = tk.owner_org_id or other_run.org_id is null)))
    `;
    for (const r of liveArtRefs) durableProtectedKeys.add(r.k);
  }

  // 4. Document stage state artifacts: governed by owning document `d` and its current run.
  const liveDocStageRefs = await client<{ k: string }[]>`
    with target_keys as (
      select t.k, t.owner_org_id
      from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[]) as t(k, owner_org_id)
    )
    select distinct tk.k
    from target_keys tk
    cross join lateral (
      select s.artifact_uri, s.document_id
      from document_run_stage_states s
      where s.artifact_uri is not null
        and public.docslurp_normalize_storage_key(s.artifact_uri) = tk.k
      offset 0
    ) st
    join documents d on d.id = st.document_id
    left join project_runs other_run on other_run.id = d.run_id
    where public.docslurp_normalize_storage_key_for_bucket(st.artifact_uri, ${bucket}) = tk.k
      and d.purged_at is null
      and coalesce(d.source_materialization_blocked, false) = false
      and (${excludeRunId}::text is null or d.run_id is distinct from ${excludeRunId}::text)
      and (${excludeDocumentId}::text is null or d.id is distinct from ${excludeDocumentId}::text)
      and (other_run.id is null or other_run.artifacts_purged_at is null)
      and (tk.owner_org_id is null or d.org_id = tk.owner_org_id or (d.org_id is null and (other_run.org_id = tk.owner_org_id or other_run.org_id is null)))
  `;
  for (const r of liveDocStageRefs) durableProtectedKeys.add(r.k);

  // 5. Run-level stage state artifacts and run-level `project_runs.artifacts` maps on other unpurged runs.
  const liveRunStageRefs = await client<{ k: string }[]>`
    with target_keys as (
      select t.k, t.owner_org_id
      from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[]) as t(k, owner_org_id)
    )
    select distinct tk.k
    from target_keys tk
    cross join lateral (
      select s.artifact_uri, s.run_id
      from project_run_stage_states s
      where s.artifact_uri is not null
        and public.docslurp_normalize_storage_key(s.artifact_uri) = tk.k
      offset 0
    ) st
    join project_runs other_run on other_run.id = st.run_id
    where public.docslurp_normalize_storage_key_for_bucket(st.artifact_uri, ${bucket}) = tk.k
      and (${excludeRunId}::text is null or other_run.id is distinct from ${excludeRunId}::text)
      and other_run.artifacts_purged_at is null
      and (tk.owner_org_id is null or other_run.org_id = tk.owner_org_id or other_run.org_id is null)
  `;
  for (const r of liveRunStageRefs) durableProtectedKeys.add(r.k);

  // One overlap test over all keys picks the candidate runs, so every map is read at most once whether the planner uses
  // the index or not. Each candidate's map is then expanded once and hash-joined to the keys, where organizations are
  // checked per key. Testing or expanding maps per key is quadratic on maps that hold tens of thousands of slots.
  const liveRunMapRefs = await client<{ k: string }[]>`
    with target_keys as (
      select t.k, t.owner_org_id
      from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[]) as t(k, owner_org_id)
    ), candidate_runs as materialized (
      select r.id
      from project_runs r
      where r.artifacts_purged_at is null
        and jsonb_typeof(r.artifacts) = 'object'
        and r.artifacts <> '{}'::jsonb
        and public.docslurp_normalized_artifact_uris(r.artifacts) && ${normalizedKeysArr}::text[]
        and (${excludeRunId}::text is null or r.id is distinct from ${excludeRunId}::text)
    ), map_keys as materialized (
      select distinct r.org_id, public.docslurp_normalize_storage_key_for_bucket(a.value, ${bucket}) as k
      from candidate_runs c
      join project_runs r on r.id = c.id
      cross join lateral jsonb_each_text(r.artifacts) as a(key, value)
      where (${excludeDocumentId}::text is null or not starts_with(a.key, ${excludeDocumentId}::text || ':'))
        and (a.value ~* '^s3://' or position('/' in a.value) > 0)
    )
    select distinct tk.k
    from target_keys tk
    join map_keys m on m.k = tk.k
    where tk.owner_org_id is null or m.org_id = tk.owner_org_id or m.org_id is null
  `;
  for (const r of liveRunMapRefs) durableProtectedKeys.add(r.k);

  // 5b. Live document figure assets, extraction level/shard manifests, and summary trees.
  //     Narrow strictly by the document ID encoded in the schema-constrained `/doppler/<docId>/`
  //     path so all three tables hit their document-leading primary keys (sub-millisecond on 100k+ rows).
  const dopplerDocIds = new Set<string>();
  const dopplerKeys: string[] = [];
  const dopplerOwnerOrgs: (string | null)[] = [];
  for (const k of normalizedKeys) {
    const m = /(?:^|\/)doppler\/([^/]+)\//.exec(k);
    if (m?.[1]) {
      dopplerDocIds.add(m[1]);
      dopplerKeys.push(k);
      dopplerOwnerOrgs.push(scopedOwnerOrgFor(k));
    }
  }
  if (dopplerDocIds.size > 0) {
    const dopplerDocArr = client.array([...dopplerDocIds]);
    const dopplerKeyArr = client.array(dopplerKeys);
    const dopplerOrgArr = client.array(dopplerOwnerOrgs);
    if (await tableExists(client, "document_assets")) {
      const liveAssetRefs = await client<{ k: string }[]>`
        with target_keys as (
          select t.k, t.owner_org_id
          from unnest(${dopplerKeyArr}::text[], ${dopplerOrgArr}::text[]) as t(k, owner_org_id)
        )
        select distinct tk.k
        from document_assets a
        join target_keys tk
          on a.storage_key is not null
         and public.docslurp_normalize_storage_key_for_bucket(a.storage_key, ${bucket}) = tk.k
        join documents d on d.id = a.document_id
        left join project_runs other_run on other_run.id = d.run_id
        where a.document_id = any(${dopplerDocArr}::text[])
          and d.purged_at is null
          and coalesce(d.source_materialization_blocked, false) = false
          and (${excludeRunId}::text is null or d.run_id is distinct from ${excludeRunId}::text)
          and (${excludeDocumentId}::text is null or d.id is distinct from ${excludeDocumentId}::text)
          and (other_run.id is null or other_run.artifacts_purged_at is null)
          and (tk.owner_org_id is null or d.org_id = tk.owner_org_id or (d.org_id is null and (other_run.org_id = tk.owner_org_id or other_run.org_id is null)))
      `;
      for (const r of liveAssetRefs) durableProtectedKeys.add(r.k);
    }
    if (await tableExists(client, "document_extraction_levels")) {
      const liveLevelRefs = await client<{ k: string }[]>`
        with target_keys as (
          select t.k, t.owner_org_id
          from unnest(${dopplerKeyArr}::text[], ${dopplerOrgArr}::text[]) as t(k, owner_org_id)
        )
        select distinct tk.k
        from document_extraction_levels l
        join target_keys tk
          on l.manifest_key is not null
         and public.docslurp_normalize_storage_key_for_bucket(l.manifest_key, ${bucket}) = tk.k
        join documents d on d.id = l.document_id
        left join project_runs other_run on other_run.id = d.run_id
        where l.document_id = any(${dopplerDocArr}::text[])
          and d.purged_at is null
          and coalesce(d.source_materialization_blocked, false) = false
          and (${excludeRunId}::text is null or d.run_id is distinct from ${excludeRunId}::text)
          and (${excludeDocumentId}::text is null or d.id is distinct from ${excludeDocumentId}::text)
          and (other_run.id is null or other_run.artifacts_purged_at is null)
          and (tk.owner_org_id is null or d.org_id = tk.owner_org_id or (d.org_id is null and (other_run.org_id = tk.owner_org_id or other_run.org_id is null)))
      `;
      for (const r of liveLevelRefs) durableProtectedKeys.add(r.k);
    }
    if (await tableExists(client, "document_extraction_shards")) {
      const liveShardRefs = await client<{ k: string }[]>`
        with target_keys as (
          select t.k, t.owner_org_id
          from unnest(${dopplerKeyArr}::text[], ${dopplerOrgArr}::text[]) as t(k, owner_org_id)
        )
        select distinct tk.k
        from document_extraction_shards sh
        join target_keys tk
          on public.docslurp_normalize_storage_key_for_bucket(sh.manifest_key, ${bucket}) = tk.k
        join documents d on d.id = sh.document_id
        left join project_runs other_run on other_run.id = d.run_id
        where sh.document_id = any(${dopplerDocArr}::text[])
          and d.purged_at is null
          and coalesce(d.source_materialization_blocked, false) = false
          and (${excludeRunId}::text is null or d.run_id is distinct from ${excludeRunId}::text)
          and (${excludeDocumentId}::text is null or d.id is distinct from ${excludeDocumentId}::text)
          and (other_run.id is null or other_run.artifacts_purged_at is null)
          and (tk.owner_org_id is null or d.org_id = tk.owner_org_id or (d.org_id is null and (other_run.org_id = tk.owner_org_id or other_run.org_id is null)))
      `;
      for (const r of liveShardRefs) durableProtectedKeys.add(r.k);
    }
  }
  const summaryTreeDocIds = new Map<string, Array<{ key: string; ownerOrgId: string | null }>>();
  for (const k of normalizedKeys) {
    const m = /(?:^|\/)summary-tree\/([^/]+)\//.exec(k);
    if (m?.[1]) {
      const list = summaryTreeDocIds.get(m[1]) ?? [];
      list.push({
        key: k,
        ownerOrgId: scopedOwnerOrgFor(k),
      });
      summaryTreeDocIds.set(m[1], list);
    }
  }
  if (summaryTreeDocIds.size > 0 && (await tableExists(client, "document_summary_trees"))) {
    const liveTrees = await client<{ document_id: string; org_id: string | null }[]>`
      select distinct t.document_id, coalesce(d.org_id, other_run.org_id) as org_id
      from document_summary_trees t
      join documents d on d.id = t.document_id
      left join project_runs other_run on other_run.id = d.run_id
      where t.document_id = any(${client.array([...summaryTreeDocIds.keys()])}::text[])
        and t.status <> 'skipped'
        and d.purged_at is null
        and coalesce(d.source_materialization_blocked, false) = false
        and (${excludeRunId}::text is null or d.run_id is distinct from ${excludeRunId}::text)
        and (${excludeDocumentId}::text is null or d.id is distinct from ${excludeDocumentId}::text)
        and (other_run.id is null or other_run.artifacts_purged_at is null)
    `;
    for (const { document_id, org_id } of liveTrees) {
      for (const entry of summaryTreeDocIds.get(document_id) ?? []) {
        if (!entry.ownerOrgId || !org_id || entry.ownerOrgId === org_id) {
          durableProtectedKeys.add(entry.key);
        }
      }
    }
  }
  // 5c. Sealed original uploads in `upload_cleanup_owners` (only queried for `/raw/` candidates).
  //     Split `sealed_key` and `original_key` into two indexed LATERAL equality branches so 20k raw
  //     misses probe `upload_cleanup_owners_norm_sealed_idx` and `upload_cleanup_owners_norm_orig_idx`
  //     in O(N) in ONE query across all organizations in the batch. Fail closed whenever either the
  //     ownership record's `org_id` OR the caller's `owner_org_id` is null or disagrees.
  const rawUploadKeys = normalizedKeys.filter((k) => k.includes("/raw/"));
  if (rawUploadKeys.length > 0 && (await tableExists(client, "upload_cleanup_owners"))) {
    const rawUploadArr = client.array(rawUploadKeys);
    const defaultOrgId = input.ownerOrgId ?? null;
    const rawUploadOrgsArr = client.array(
      rawUploadKeys.map((k) => (input.rawKeyOwnerOrgs ? (input.rawKeyOwnerOrgs.get(k) ?? null) : defaultOrgId)),
    );
    const liveSealedRefs = await client<{ k: string; cross_org: boolean }[]>`
      with target_keys as (
        select t.k, t.owner_org_id
        from unnest(${rawUploadArr}::text[], ${rawUploadOrgsArr}::text[]) as t(k, owner_org_id)
      ),
      matched_uco as (
        select tk.k, tk.owner_org_id, uco.original_key, uco.sealed_key, uco.org_id
        from target_keys tk
        cross join lateral (
          select uco.original_key, uco.sealed_key, uco.org_id
          from upload_cleanup_owners uco
          where public.docslurp_normalize_storage_key(uco.sealed_key) = tk.k
          offset 0
        ) uco
        where public.docslurp_normalize_storage_key_for_bucket(uco.sealed_key, ${bucket}) = tk.k
        union all
        select tk.k, tk.owner_org_id, uco.original_key, uco.sealed_key, uco.org_id
        from target_keys tk
        cross join lateral (
          select uco.original_key, uco.sealed_key, uco.org_id
          from upload_cleanup_owners uco
          where public.docslurp_normalize_storage_key(uco.original_key) = tk.k
          offset 0
        ) uco
        where public.docslurp_normalize_storage_key_for_bucket(uco.original_key, ${bucket}) = tk.k
      )
      select distinct
        m.k,
        (m.org_id is null or m.owner_org_id is null or m.org_id <> m.owner_org_id) as cross_org
      from matched_uco m
      where (m.org_id is null or m.owner_org_id is null or m.org_id <> m.owner_org_id)
         or exists (
           select 1
           from upload_session_files usf
           join upload_sessions us on us.id = usf.session_id
           where us.status in ('initializing', 'pending', 'uploading', 'ingesting')
             and usf.status not in ('aborted', 'rejected')
             and (usf.source_key = m.original_key or usf.source_key = m.sealed_key)
         )
    `;
    for (const r of liveSealedRefs) {
      if (r.cross_org) {
        durableProtectedKeys.add(r.k);
      } else if (!durableProtectedKeys.has(r.k)) {
        temporaryHeldKeys.add(r.k);
      }
    }
  }

  // 6. Temporary hold: unpurged creation manifests (hash-joined without `&&` pairwise array scan).
  //    Verified keys stay org-scoped; unverified keys fail closed across ALL orgs (foreign matches
  //    are classified as durableProtectedKeys so the caller skips deleting another org's key).
  const liveCreationRefs = await client<{ k: string; cross_org: boolean }[]>`
    with target_keys as (
      select t.k, t.owner_org_id, t.actual_org_id
      from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[], ${actualOwnerOrgsArr}::text[]) as t(k, owner_org_id, actual_org_id)
    ),
    live_creation_keys as (
      select cr.org_id, public.docslurp_normalize_storage_key_for_bucket(ck.val, ${bucket}) as k
      from project_runs cr
      cross join lateral unnest(cr.creation_source_keys) as ck(val)
      where (${excludeRunId}::text is null or cr.id is distinct from ${excludeRunId}::text)
        and cr.artifacts_purged_at is null
        and cardinality(cr.creation_source_keys) > 0
    )
    select distinct
      tk.k,
      (lc.org_id is not null and tk.actual_org_id is not null and lc.org_id <> tk.actual_org_id) as cross_org
    from live_creation_keys lc
    join target_keys tk
      on tk.k = lc.k
     and (tk.owner_org_id is null or lc.org_id = tk.owner_org_id or lc.org_id is null)
  `;
  for (const r of liveCreationRefs) {
    if (r.cross_org) durableProtectedKeys.add(r.k);
    else if (!durableProtectedKeys.has(r.k)) temporaryHeldKeys.add(r.k);
  }

  // 7. Temporary hold: active (non-confirmed, non-aborted) direct upload sessions.
  //    Verified keys stay org-scoped; unverified keys fail closed across ALL orgs.
  const hasUploads = input.hasUploadSessionFiles ?? (await tableExists(client, "upload_session_files"));
  if (hasUploads) {
    const liveUploadRefs = await client<{ k: string; cross_org: boolean }[]>`
      with target_keys as (
        select t.k, t.owner_org_id, t.actual_org_id
        from unnest(${normalizedKeysArr}::text[], ${normalizedOwnerOrgsArr}::text[], ${actualOwnerOrgsArr}::text[]) as t(k, owner_org_id, actual_org_id)
      )
      select distinct
        tk.k,
        (us.org_id is not null and tk.actual_org_id is not null and us.org_id <> tk.actual_org_id) as cross_org
      from target_keys tk
      cross join lateral (
        select f.source_key, f.session_id
        from upload_session_files f
        where f.status not in ('aborted', 'rejected')
          and public.docslurp_normalize_storage_key(f.source_key) = tk.k
        offset 0
      ) usf
      join upload_sessions us on us.id = usf.session_id
      where public.docslurp_normalize_storage_key_for_bucket(usf.source_key, ${bucket}) = tk.k
        and us.status in ('initializing', 'pending', 'uploading', 'ingesting')
        and (tk.owner_org_id is null or us.org_id = tk.owner_org_id or us.org_id is null)
    `;
    for (const r of liveUploadRefs) {
      if (r.cross_org) durableProtectedKeys.add(r.k);
      else if (!durableProtectedKeys.has(r.k)) temporaryHeldKeys.add(r.k);
    }
  }

  return { durableProtectedKeys, temporaryHeldKeys };
}

type RunArtifactCleanupRow = {
  id: number;
  org_id: string;
  project_id: string;
  run_id: string;
  storage_bucket: string;
  authorized_keys: string[];
  pending_keys: string[];
  attempts: number;
};

/**
 * Drains the dedicated, DB-authorized `run_artifact_cleanup_queue` populated by
 * `Maintenance.purgeExpiredArtifacts`. Kept strictly separate from `storage_cleanup_queue` so
 * older release drainers never misroute or exhaust new artifact-retention manifests.
 *
 * - Never drops a key held only by a temporary upload session or creation manifest: shrinks
 *   `pending_keys` to the still-held subset and defers `not_before` without consuming a failure attempt.
 * - Drops keys now owned by a surviving live document (`durableProtectedKeys`) because cleanup
 *   responsibility transferred to that surviving owner.
 * - Retries storage failures with capped exponential backoff (never permanently abandoned).
 */
export async function drainRunArtifactCleanupQueue(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  options: { batchSize: number },
): Promise<{ purged: number; failed: number; deferred: number }> {
  const result = { purged: 0, failed: 0, deferred: 0 };
  if (!(await tableExists(sql, "run_artifact_cleanup_queue"))) return result;
  const skippedIds: number[] = [];

  for (let i = 0; i < options.batchSize; i += 1) {
    let claimed: RunArtifactCleanupRow | null = null;
    try {
      await sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        const [row] = await client<RunArtifactCleanupRow[]>`
          select id, org_id, project_id, run_id, storage_bucket, authorized_keys, pending_keys, attempts
          from run_artifact_cleanup_queue
          where not_before <= now()
            and storage_bucket = ${storage.bucket}
            and not (id = any(${skippedIds}::bigint[]))
          order by not_before asc, id asc
          for update skip locked
          limit 1
        `;
        if (!row) return;
        claimed = row;

        const authorizedSet = new Set(row.authorized_keys ?? []);
        const pendingKeys = (row.pending_keys ?? []).filter(
          (key) => typeof key === "string" && isRunDeletableStorageKey(key) && authorizedSet.has(key),
        );
        if (pendingKeys.length !== (row.pending_keys ?? []).length) {
          throw new Error(`Refusing unauthorized or unsafe keys in run_artifact_cleanup_queue row ${row.id}`);
        }

        if (pendingKeys.length > 0) {
          const { foreignKeys: foreignPending, verifiedSameOrgKeys: verifiedPending } = await classifyCleanupKeyOwnership(
            client,
            pendingKeys.map((key) => ({ key, orgId: row.org_id })),
          );
          const safePending = pendingKeys.filter((key) => !foreignPending.has(key));
          const { durableProtectedKeys, temporaryHeldKeys } = safePending.length > 0
            ? await findLiveOwnedStorageKeys(client, {
                bucket: storage.bucket,
                rawKeys: safePending,
                artifactUris: [],
                excludeRunId: null,
                ownerOrgId: row.org_id,
                verifiedSameOrgKeys: verifiedPending,
              })
            : { durableProtectedKeys: new Set<string>(), temporaryHeldKeys: new Set<string>() };
          const toDelete = safePending.filter(
            (key) => !durableProtectedKeys.has(key) && !temporaryHeldKeys.has(key),
          );
          const stillHeld = safePending.filter(
            (key) => !durableProtectedKeys.has(key) && temporaryHeldKeys.has(key),
          );

          if (toDelete.length > 0) {
            await forgetEmbeddingReuseRefsForKeys(client, storage.bucket, toDelete, row.org_id);
            await storage.deleteKeys(toDelete);
          }

          if (stillHeld.length > 0) {
            await client`
              update run_artifact_cleanup_queue
              set pending_keys = ${client.array(stillHeld)}::text[],
                  last_error = null,
                  not_before = now() + interval '5 minutes',
                  updated_at = now()
              where id = ${row.id}
            `;
            skippedIds.push(row.id);
            result.deferred += 1;
            return;
          }
        }

        await client`delete from run_artifact_cleanup_queue where id = ${row.id}`;
        result.purged += 1;
      });
    } catch (error) {
      result.failed += 1;
      const message = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
      const row = claimed as RunArtifactCleanupRow | null;
      if (row) {
        skippedIds.push(row.id);
        const backoffSecs = Math.min(3600, 60 * Math.pow(2, Math.min(row.attempts, 6)));
        const updated = await sql<{ attempts: number }[]>`
          update run_artifact_cleanup_queue
          set attempts = attempts + 1,
              last_error = ${message.slice(0, 2000)},
              not_before = now() + make_interval(secs => ${backoffSecs}),
              updated_at = now()
          where id = ${row.id}
          returning attempts
        `.catch(() => []);
        if (Number(updated[0]?.attempts) === CLEANUP_ATTEMPT_LIMIT) {
          logCleanupAttemptLimit("run_artifact_cleanup_queue", { id: String(row.id), kind: "run_artifact_cleanup", orgId: row.org_id });
        }
      }
      console.warn(`[run-artifact-cleanup] failed run=${row?.run_id ?? "?"} error=${message}`, formatLogError(error));
    }
    if (!claimed) break;
  }

  return result;
}

/**
 * Drains storage_cleanup_queue: whole run prefixes (every artifact of a deleted
 * run in one listing loop, instead of one listing per document) and whole
 * LanceDB tables (a project's vector tables after project or org deletion). Entries for runs
 * that were still in flight wait out `not_before` so late writes are caught.
 */
export async function drainStorageCleanupQueue(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  sweepOptions: SupersededPurgeOptions,
): Promise<SupersededPurgeResult> {
  if (!(await tableExists(sql, "storage_cleanup_queue"))) return { purged: 0, failed: 0 };
  const options = withLeasedDeletes(sql, sweepOptions);
  const dropVectorTable = options.dropVectorTable ?? dropLanceDbTable;
  const result: SupersededPurgeResult = { purged: 0, failed: 0 };

  // A row that fails is retried on a later sweep, not again in this one.
  const failedIds: string[] = [];
  for (let index = 0; index < options.batchSize; index += 1) {
    let claimed: StorageCleanupRow | null = null;
    try {
      await sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        const [row] = await client<StorageCleanupRow[]>`
          select id::text, kind, org_id, target, payload, artifact_uris, reason, prefix_authorized
          from storage_cleanup_queue
          where (attempts < 10 or kind = 'upload_original' or (kind = 'summary_tree_document' and payload->'artifactWatch' = 'true'::jsonb)) and not_before <= now()
            and id::text <> all(${client.array(failedIds)}::text[])
          -- Upload tombstones are re-checked every day for as long as they exist, so with many uploads some are always due
          -- and older than any new row. They go last, or deleted runs and projects would never be reached.
          order by (kind = 'upload_original'), created_at, id
          limit 1
          for update skip locked
        `;
        if (!row) return;
        claimed = row;
        // Deletes in this transaction also drop org-scoped embedding reuse refs into deleted artifacts.
        const txStorage = forgettingEmbeddingReuseRefs(client, storage, null, row.org_id);
        if (row.kind === "upload_original") {
          const sealed = row.payload.sealedKey;
          const directory = row.target.slice(0, row.target.lastIndexOf("/") + 1);
          if (!directory.endsWith("/raw/") || typeof sealed !== "string" ||
              !sealed.startsWith(`${directory}sealed-`) || sealed === row.target ||
              row.target.endsWith("/") || unsafeCleanupKey(row.target) || unsafeCleanupKey(sealed)) {
            throw new Error("Refusing invalid original-upload cleanup target");
          }
          // Independent durable ownership cannot be changed by a malformed cleanup queue row.
          const [owner] = await client`select 1 from upload_cleanup_owners
            where original_key = ${row.target} and sealed_key = ${sealed} and org_id = ${row.org_id}`;
          if (!row.org_id || !owner) throw new Error("Original upload ownership cannot be verified");
          // Never delete a source still referenced by a document or an unfinished finalization.
          const [reference] = await client`select 1 from documents where source_key = ${row.target}
            union all select 1 from upload_session_files where source_key = ${row.target} limit 1`;
          if (reference) throw new Error("Original upload is still referenced");
          await txStorage.deleteKeys([row.target]);
          // Keep a tombstone: a PUT started before authorization expired may finish later.
          await client`update storage_cleanup_queue set attempts = 0, last_error = null,
            not_before = now() + interval '1 day' where id = ${row.id}`;
          result.purged += 1;
          return;
        } else if (row.kind === "upload_skipped") {
          // The stored object of a direct-upload file its confirmed session left out (aborted or rejected), queued after
          // every signed URL for it expired. Deleted only while a left-out file row of this organization's session still
          // names exactly this key, and nothing else does: no document, no other session file.
          if (!row.org_id || row.target.endsWith("/") || unsafeCleanupKey(row.target) || !row.target.slice(0, row.target.lastIndexOf("/") + 1).endsWith("/raw/")) {
            throw new Error("Refusing invalid skipped-upload cleanup target");
          }
          const [owner] = await client`select 1 from upload_session_files f join upload_sessions s on s.id = f.session_id
            where f.source_key = ${row.target} and f.status in ('aborted', 'rejected') and s.org_id = ${row.org_id} limit 1`;
          if (!owner) throw new Error("Skipped upload ownership cannot be verified");
          const [reference] = await client`select 1 from documents where source_key = ${row.target}
            union all select 1 from upload_session_files where source_key = ${row.target} and status not in ('aborted', 'rejected') limit 1`;
          if (reference) throw new Error("Skipped upload is still referenced");
          await txStorage.deleteKeys([row.target]);
        } else if (row.kind === "storage_prefix") {
          if (!SAFE_RUN_PREFIX.test(row.target)) throw new Error(`Refusing unsafe storage prefix: ${row.target}`);
          // Direct-upload recovery deliberately reuses the session ID as its
          // run ID. An old cleanup record must not remove the recovered run's
          // new artifacts, or sources while intake is between attempts.
          const runId = row.target.split("/")[1]!;
          const [owner] = await client`
            select 1 from project_runs where id = ${runId}
            union all
            select 1 from upload_sessions where id = ${runId}
              and status in ('initializing', 'pending', 'uploading', 'ingesting')
            limit 1
          `;
          if (owner) {
            await client`update storage_cleanup_queue set not_before = now() + interval '1 day' where id = ${row.id}`;
            result.purged += 1;
            return;
          }
          const projectId = typeof row.payload.projectId === "string" ? row.payload.projectId : null;
          const targetRoot = row.target.split("/")[0] ?? "";
          // Require non-empty organization scope and durable DB-verified authorization stamped at
          // enqueue time (`prefix_authorized = true`), so offboarding / non-creator project deletion
          // drains cleanly after supporting rows disappear while unscoped or forged rows fail closed
          // with zero storage I/O.
          if (!row.org_id || row.org_id.trim().length === 0 || !targetRoot || !isRunDeletableStorageKey(`${row.target}x`)) {
            throw new Error(`Refusing storage_prefix target ${row.target}: missing org scope or unsafe prefix`);
          }
          if (row.prefix_authorized !== true) {
            throw new Error(`Refusing storage_prefix target ${row.target}: root ${targetRoot} is not authorized for org ${row.org_id}`);
          }
          const foreignTarget = await findForeignOwnedCleanupKeys(client, [{ key: `${row.target}x`, orgId: row.org_id }]);
          if (foreignTarget.size > 0) {
            throw new Error(`Refusing storage_prefix target ${row.target}: prefix belongs to another organization`);
          }
          const kept = await referencedDocumentsUnderPrefix(client, txStorage, projectId, row.target);
          const keep = (key: string) => [...kept].some((documentId) => belongsToDocument(key, documentId));
          let sawTemporaryHold = false;
          const deletedByPrefix = new Set<string>();
          const filterProtectedBatch = async (keys: string[], requireTargetPrefix: boolean): Promise<string[]> => {
            const candidates = keys.filter((key) => {
              const norm = keyFromStorageUri(key.trim(), txStorage.bucket);
              if (!norm || keep(norm) || !isRunDeletableStorageKey(norm)) return false;
              if (requireTargetPrefix && !norm.startsWith(row.target)) return false;
              return true;
            });
            if (candidates.length === 0) return [];
            const { foreignKeys: foreignOwned, verifiedSameOrgKeys: verifiedBatch } = await classifyCleanupKeyOwnership(
              client,
              candidates.flatMap((key) => {
                const norm = keyFromStorageUri(key.trim(), txStorage.bucket);
                return norm ? [{ key: norm, orgId: row.org_id }] : [];
              }),
            );
            const nonForeignCandidates = candidates.filter((key) => {
              const norm = keyFromStorageUri(key.trim(), txStorage.bucket);
              return Boolean(norm && !foreignOwned.has(norm));
            });
            if (nonForeignCandidates.length === 0) return [];
            const { durableProtectedKeys, temporaryHeldKeys } = await findLiveOwnedStorageKeys(client, {
              bucket: txStorage.bucket,
              rawKeys: nonForeignCandidates,
              artifactUris: [],
              excludeRunId: null,
              ownerOrgId: row.org_id,
              verifiedSameOrgKeys: verifiedBatch,
            });
            if (temporaryHeldKeys.size > 0) sawTemporaryHold = true;
            return nonForeignCandidates.filter((key) => {
              const norm = keyFromStorageUri(key.trim(), txStorage.bucket);
              if (!norm) return false;
              return !durableProtectedKeys.has(norm) && !temporaryHeldKeys.has(norm);
            });
          };
          await purgePrefix(txStorage, row.target, keep, async (keys) => {
            const batch = await filterProtectedBatch(keys, true);
            for (const k of batch) deletedByPrefix.add(k);
            return batch;
          });
          const allowCreationRaw = row.reason === "run_creation";
          const explicitCandidates = row.artifact_uris.flatMap((uri) => {
            const key = keyFromStorageUri(uri.trim(), txStorage.bucket);
            if (!key || keep(key) || deletedByPrefix.has(key) || !isRunDeletableStorageKey(key)) return [];
            // Allow artifacts strictly inside the deleted run prefix; allow cross-session raw upload
            // source keys under `<targetRoot>/<session>/raw/<file>` ONLY for app-originated `run_creation` rows.
            const inRunPrefix = key.startsWith(row.target);
            const inSameOwnerRaw = allowCreationRaw && targetRoot.length > 0 && key.startsWith(`${targetRoot}/`) && /\/raw\/[^/]+$/.test(key);
            return inRunPrefix || inSameOwnerRaw ? [key] : [];
          });
          const explicitDeletable = await filterProtectedBatch(explicitCandidates, false);
          if (explicitDeletable.length > 0) {
            await txStorage.deleteKeys(explicitDeletable);
          }
          if (sawTemporaryHold) {
            await client`update storage_cleanup_queue set not_before = now() + interval '5 minutes' where id = ${row.id}`;
            result.deferred = (result.deferred ?? 0) + 1;
            return;
          }
          if (kept.size > 0) {
            // Still referenced by a newer version: re-check daily. Deleting the
            // last reference brings this forward (reclaimReusedArtifacts).
            await client`update storage_cleanup_queue set not_before = now() + interval '1 day' where id = ${row.id}`;
            result.purged += 1;
            return;
          }
        } else if (row.kind === "doppler_folder") {
          // An earlier run's figure folder of a document whose figures moved to a newer run (document-asset-ledger.ts).
          // Re-checked here: the folder must be exactly `<root>/doppler/<document>/`, owned by `row.org_id`,
          // not the document's current run's folder, and no ledger row may still vouch for a key under it.
          const orgId = row.org_id?.trim() ?? "";
          const documentId = typeof row.payload.documentId === "string" ? row.payload.documentId : "";
          if (!SAFE_ID.test(orgId) || !/^[A-Za-z0-9-]{1,64}$/.test(documentId) || !row.target.endsWith(`/doppler/${documentId}/`) || row.target.includes("..") ||
              row.target.startsWith("/") || row.target.includes("//")) {
            throw new Error(`Refusing unsafe figure folder: ${row.target}`);
          }
          const [docOwner] = await client<{ org_id: string | null }[]>`
            select coalesce(d.org_id, p.org_id) as org_id
            from documents d
            left join projects p on p.id = d.project_id
            where d.id = ${documentId}
          `;
          if (docOwner && docOwner.org_id !== orgId) {
            throw new Error(`Refusing cross-organization figure folder: ${row.target}`);
          }
          const foreignDoppler = await findForeignOwnedCleanupKeys(client, [{ key: `${row.target}x`, orgId }]);
          if (foreignDoppler.size > 0) {
            throw new Error(`Refusing cross-organization figure folder: ${row.target}`);
          }
          if (row.prefix_authorized !== true) {
            const [auth] = await client<{ verified: boolean }[]>`
              select (
                coalesce(public.docslurp_storage_key_owned_by_org(${`${row.target}x`}, ${orgId}, null, null, null), false)
                and public.docslurp_root_belongs_to_org(split_part(${row.target}, '/', 1), ${orgId})
              ) as verified
            `;
            if (!auth?.verified) {
              throw new Error(`Refusing unverified figure folder: ${row.target}`);
            }
          }
          const [inUse] = await client`
            select 1 from document_assets where document_id = ${documentId} and storage_key like ${`${row.target.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}
            union all
            select 1 from document_extraction_levels l join project_runs r on r.id = l.run_id
              join documents d on d.id = l.document_id
            where l.document_id = ${documentId} and coalesce(r.storage_prefix, d.user_id || '/' || r.id) || '/doppler/' || ${documentId} || '/' = ${row.target}
            limit 1`;
          if (inUse) {
            await client`update storage_cleanup_queue set not_before = now() + interval '1 day' where id = ${row.id}`;
            // Deferred, not purged (R2-L10).
            result.deferred = (result.deferred ?? 0) + 1;
            return;
          }
          await purgePrefix(txStorage, row.target, () => false);
        } else if (row.kind === "vector_prefix") {
          await purgeProjectVectorPrefix(client, storage, options.lancedbRoot, row.org_id ?? "", payloadProjectId(row.payload));
        } else if (row.kind === "vector_rows") {
          await deleteOrphanVectorRows(client, options, row);
        } else if (row.kind === SUMMARY_TREE_CLEANUP_KIND) {
          if (row.payload.artifactWatch === true) {
            const documentId = typeof row.payload.documentId === "string" ? row.payload.documentId : "";
            const orgId = row.org_id ?? "";
            const projectId = payloadProjectId(row.payload);
            if (!SAFE_DOCUMENT_ID.test(documentId) || !SAFE_ID.test(orgId) || !SAFE_ID.test(projectId)
              || row.target !== `${orgId}|${projectId}|${documentId}|artifact-watch`) throw new Error("Refusing malformed summary tree artifact watch");
            const roots = Array.isArray(row.payload.artifactRoots) ? row.payload.artifactRoots : [];
            if (roots.length === 0 || roots.some((root) => !safeSummaryTreeArtifactRoot(root, documentId))) throw new Error("Refusing unsafe summary tree artifact watch roots");
            const watchKeys = (roots as string[]).map((root) => `${root}/x`);
            const foreignWatchRoots = await findForeignOwnedCleanupKeys(
              client,
              watchKeys.map((key) => ({ key, orgId })),
            );
            if (foreignWatchRoots.size > 0) throw new Error("Refusing cross-organization summary tree artifact watch roots");
            if (row.prefix_authorized !== true) {
              const [auth] = await client<{ all_verified: boolean }[]>`
                select not exists (
                  select 1
                  from unnest(${client.array(watchKeys)}::text[]) as rk(key)
                  where not coalesce(public.docslurp_storage_key_owned_by_org(rk.key, ${orgId}, null, null, null), false)
                     or not public.docslurp_root_belongs_to_org(split_part(rk.key, '/', 1), ${orgId})
                ) as all_verified
              `;
              if (!auth?.all_verified) {
                throw new Error("Refusing unverified summary tree artifact watch roots");
              }
            }
            let doc: { org_id: string; project_id: string; withdrawn: boolean } | undefined;
            try {
              [doc] = await client<{ org_id: string; project_id: string; withdrawn: boolean }[]>`
                select d.org_id, d.project_id,
                  (d.purged_at is not null
                   or (d.metadata->'pii'->'blocked') is not distinct from 'true'::jsonb
                   or (d.metadata->'pii'->'redacted') is not distinct from 'true'::jsonb
                   or coalesce(jsonb_array_length(case when jsonb_typeof(d.metadata->'pii'->'withheldArtifactUris') = 'array'
                      then d.metadata->'pii'->'withheldArtifactUris' else '[]'::jsonb end), 0) > 0
                   or exists (select 1 from pii_detections pd where pd.document_id = d.id and pd.redacted)
                   or exists (select 1 from document_summary_trees t where t.document_id = d.id
                      and (t.skip_reason = 'corrected' or t.error = 'pii-withheld'))) as withdrawn
                from documents d where d.id = ${documentId} for update of d nowait`;
            } catch (lockError) {
              if ((lockError as { code?: string } | null)?.code === "55P03") {
                throw new SummaryTreeDocumentLockBusyError();
              }
              throw lockError;
            }
            if (doc && (doc.org_id !== orgId || doc.project_id !== projectId)) throw new Error("Artifact watch document belongs to another project");
            if (!doc || doc.withdrawn) {
              for (const root of roots) await purgePrefix(txStorage, `${root}/`, () => false);
              result.purged += 1;
            } else result.deferred = (result.deferred ?? 0) + 1;
            // Deliberately retain the tombstone: an S3 PUT can complete after a crashed
            // process loses its DB connection, including after the first erasure pass.
            await client`update storage_cleanup_queue set attempts = 0, last_error = null,
              not_before = now() + interval '1 day' where id = ${row.id}`;
            return;
          }
          if ((await removeDocumentSummaryTree(client, txStorage, options, row)) === "deferred") {
            // A build is writing this document's tree right now: decided again once it has ended.
            await client`update storage_cleanup_queue set not_before = now() + interval '2 minutes' where id = ${row.id}`;
            result.deferred = (result.deferred ?? 0) + 1;
            return;
          }
        } else {
          // Queued before projects had their own databases (migration 0082 marks them):
          // a deleted org's org-level tables, dropped with their legacy names.
          // Matches `droppedTables` eligibility (requireProjectId = false) so existing production
          // `data-deletion.ts` outbox rows (`{ uri, table }`, without `projectId`) drain cleanly;
          // direct worker INSERT and payload UPDATE on `vector_table` are blocked in PostgreSQL.
          const locations = row.payload.legacyLayout === true
            ? legacyLocationsFor(options.lancedbRoot, row.org_id ?? "", row.payload)
            : [resolveVectorLocation(options.lancedbRoot, row.org_id ?? "", payloadProjectId(row.payload), {
                ...(row.payload as VectorTarget),
                backend: "lancedb",
              }, false)];
          if (locations.length === 0 || locations.some((location) => !location)) throw new Error(`Unresolvable vector table: ${row.target}`);
          for (const location of locations as VectorLocation[]) {
            await dropVectorTable(location);
            await client`delete from vector_index_outbox where table_key = ${locationKey(location)}`;
            await client`delete from vector_index_tables where table_key = ${locationKey(location)}`;
          }
        }
        await client`delete from storage_cleanup_queue where id = ${row.id}`;
        result.purged += 1;
      });
    } catch (error) {
      if (error instanceof SummaryTreeDocumentLockBusyError) {
        const row = claimed as StorageCleanupRow | null;
        if (row) {
          failedIds.push(row.id);
          // Release the queue row lock on rollback so concurrent summary-tree publication
          // holding the document lock completes without a 40P01 deadlock, then defer briefly.
          await sql`
            update storage_cleanup_queue
            set not_before = greatest(not_before, now() + interval '1 minute')
            where id = ${row.id}
          `.catch(() => {});
        }
        result.deferred = (result.deferred ?? 0) + 1;
        continue;
      }
      result.failed += 1;
      const message = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
      const row = claimed as StorageCleanupRow | null;
      if (row) {
        failedIds.push(row.id);
        const updated = await sql<{ attempts: number }[]>`
          update storage_cleanup_queue
          set attempts = attempts + 1, last_error = ${message.slice(0, 2000)},
            not_before = case when kind = 'upload_original' and ${message === 'Original upload ownership cannot be verified'} then 'infinity'::timestamptz
              when kind = 'upload_original' or payload->'artifactWatch' = 'true'::jsonb then now() + interval '1 hour' else not_before end
          where id = ${row.id}
          returning attempts
        `.catch(() => []);
        // Original-upload and artifact-watch tombstones retry without a limit.
        if (row.kind !== "upload_original" && row.payload.artifactWatch !== true && Number(updated[0]?.attempts) === CLEANUP_ATTEMPT_LIMIT) {
          logCleanupAttemptLimit("storage_cleanup_queue", { id: row.id, kind: row.kind, orgId: row.org_id });
        }
      }
      if (row?.kind === "upload_original" && message === "Original upload ownership cannot be verified") {
        console.error(`[storage-cleanup] status=ownership-quarantined id=${row.id} org=${row.org_id} action=manual-reconciliation-required`, formatLogError(error));
      }
      console.warn(`[storage-cleanup] failed target=${row?.target ?? "?"} error=${message}`, formatLogError(error));
    }
    if (!claimed) break;
  }

  const artifactDrain = await drainRunArtifactCleanupQueue(sql, storage, { batchSize: options.batchSize });
  result.purged += artifactDrain.purged;
  result.failed += artifactDrain.failed;
  if (artifactDrain.deferred > 0) {
    result.deferred = (result.deferred ?? 0) + artifactDrain.deferred;
  }

  if (result.purged > 0 || result.failed > 0) {
    console.log(`[storage-cleanup] cleaned=${result.purged} failed=${result.failed}`);
  }
  await flushHistoryPrunes(sql);
  return result;
}

/**
 * Removes everything under a deleted project's LanceDB root
 * (`<root>/<orgId>/<projectId>/`): the vector_table drops before it cover the
 * tables Postgres knew about; this also takes tables of models no document
 * indexes any more and the directories. Object-storage roots must live in the
 * artifact bucket (the sweep has no client for another one); other roots are
 * left to their table drops with a warning.
 */
async function purgeProjectVectorPrefix(
  client: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  lancedbRoot: string,
  orgId: string,
  projectId: string,
): Promise<void> {
  const root = VectorNamespaceManager.getProjectRoot(lancedbRoot, orgId, projectId);
  const target = projectVectorPrefixTarget(root, storage.bucket);
  if (target.kind === "local") {
    await rm(target.path, { recursive: true, force: true });
  } else if (target.kind === "bucket") {
    await purgePrefix(storage, target.prefix, () => false);
  } else {
    console.warn(`[storage-cleanup] cannot purge ${root}: not a local path or the artifact bucket; known tables were dropped`);
  }
  // Their write and maintenance bookkeeping go with them.
  await client`delete from vector_index_outbox where lance_uri like ${`${root}/%`}`;
  await client`delete from vector_index_tables where lance_uri like ${`${root}/%`} or table_key like ${`${root}/%`}`;
}

/** Where a project root lives: a local directory, a key prefix in the artifact bucket, or elsewhere. */
export function projectVectorPrefixTarget(
  root: string,
  bucket: string,
): { kind: "local"; path: string } | { kind: "bucket"; prefix: string } | { kind: "unsupported" } {
  const scheme = /^([a-z0-9+]+):\/\//i.exec(root)?.[1]?.toLowerCase();
  if (!scheme) return { kind: "local", path: root };
  if (scheme === "file") return { kind: "local", path: decodeURIComponent(new URL(root).pathname) };
  if (scheme === "s3" || scheme === "s3a" || scheme === "s3+ddb") {
    const rest = root.slice(scheme.length + 3);
    const slash = rest.indexOf("/");
    const rootBucket = slash < 0 ? rest : rest.slice(0, slash);
    const key = slash < 0 ? "" : rest.slice(slash + 1).replace(/\/+$/, "");
    // Two safe segments at least (<org>/<project>), never a bucket root.
    if (rootBucket !== bucket || key.split("/").length < 2) return { kind: "unsupported" };
    return { kind: "bucket", prefix: `${key}/` };
  }
  return { kind: "unsupported" };
}

/** Lists and deletes every key under a prefix, except kept or live-protected ones, until none remain. */
async function purgePrefix(
  storage: PurgeStorage,
  prefix: string,
  keep: (key: string) => boolean,
  filterDeletable?: (keys: string[]) => Promise<string[]>,
): Promise<void> {
  let previous = "";
  for (let page = 0; page < 1_000; page += 1) {
    const { keys } = await storage.listKeys({ prefix, maxKeys: 100_000 });
    const deletable = filterDeletable
      ? await filterDeletable(keys)
      : keys.filter((key) => !keep(key));
    if (deletable.length === 0) return;
    const fingerprint = `${deletable.length}:${deletable[0]}:${deletable[deletable.length - 1]}`;
    if (fingerprint === previous) throw new Error(`Storage delete did not remove keys under ${prefix}`);
    previous = fingerprint;
    await storage.deleteKeys(deletable);
  }
  throw new Error(`Too many keys under ${prefix}; continuing on the next sweep`);
}
