import { randomUUID } from "node:crypto";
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
import { keyFromStorageUri } from "../tools/storage.js";
import { connectLanceDb } from "../stages/lancedb-connection.js";
import { deleteLanceDbRecords } from "../stages/lancedb-writer.js";
import { legacyEmbeddingLocations, legacyOrgTable } from "../stages/lancedb-legacy-layout.js";
import { lanceDbMaintenanceSettings, requestLanceDbMaintenance, requireLanceDbMaintenance } from "../stages/lancedb-maintenance.js";
import { markLanceDbHistoryPruneDue } from "../stages/lancedb-write-queue.js";
import { lexicalIndexKeyColumnPresent } from "./lexical-index-key.js";
import { deleteKgSearchRows, dropProjectKgSearch, syncProjectKgNodes } from "../stages/lancedb-kg-search.js";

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
export const deleteLanceDbDocumentRows: DeleteVectorRows = async ({ uri, table: tableName, documentIds, purgeHistory }) => {
  if (documentIds.length === 0) return;
  for (const documentId of documentIds) {
    if (!SAFE_DOCUMENT_ID.test(documentId)) throw new Error(`Unsafe document id for LanceDB delete: ${documentId}`);
  }
  const db = await connectLanceDb(uri);
  try {
    // Nothing was deleted, so there is no history to prune.
    if (!(await db.tableNames()).includes(tableName)) return "missing";
    for (let attempt = 0; ; attempt += 1) {
      const table = await db.openTable(tableName);
      try {
        // Deletes are visible to readers immediately (deletion vectors);
        // maintenance then compacts them out of the table and its index.
        for (let index = 0; index < documentIds.length; index += VECTOR_DELETE_CHUNK) {
          const ids = documentIds.slice(index, index + VECTOR_DELETE_CHUNK).map((id) => `'${id}'`).join(", ");
          await table.delete(`"documentId" IN (${ids})`);
        }
        const maintenance = lanceDbMaintenanceSettings(resolveLanceDbConfig().params);
        if (purgeHistory) {
          // Keep the durable cleanup row unless compaction and history pruning actually succeed.
          await requireLanceDbMaintenance(uri, tableName, { ...maintenance, versionRetentionMs: 0 });
        } else if (maintenance.enabled) {
          await requestLanceDbMaintenance(uri, tableName, maintenance);
        }
        return;
      } catch (error) {
        if (attempt >= 4 || !/incompatible transaction|commit conflict/i.test(String(error))) throw error;
        await delay(50 * 2 ** attempt);
      } finally {
        table.close();
      }
    }
  } finally {
    db.close();
  }
};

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
  return key.includes(`/${documentId}.`) || key.includes(`/${documentId}/`);
}

/** Embedding artifact keys (`<user>/<run>/embeddings/<documentId>.json`) among deleted keys, as stored URIs. */
function embeddingArtifactUris(bucket: string, keys: readonly string[]): string[] {
  return keys.filter((key) => key.includes("/embeddings/")).map((key) => `s3://${bucket}/${key}`);
}

/**
 * Drops embedding_reuse_refs rows pointing into embedding artifacts that are
 * being deleted, so content-addressed lookups never find a stale pointer.
 * Refs are a cache: dropping them before the delete is safe if it then fails.
 */
export async function forgetEmbeddingReuseRefsForKeys(
  sql: Sql<Record<string, unknown>>,
  bucket: string,
  keys: readonly string[],
): Promise<void> {
  const uris = embeddingArtifactUris(bucket, keys);
  if (uris.length === 0 || !(await tableExists(sql, "embedding_reuse_refs"))) return;
  await sql`delete from embedding_reuse_refs where artifact_uri = any(${sql.array(uris)}::text[])`;
}

/** Purge storage whose deletes also forget embedding reuse refs into the deleted artifacts. */
function forgettingEmbeddingReuseRefs(sql: Sql<Record<string, unknown>>, storage: PurgeStorage, purgingDocumentId: string | null = null): PurgeStorage {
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
      await forgetEmbeddingReuseRefsForKeys(sql, storage.bucket, deletable);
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
  options: SupersededPurgeOptions,
): Promise<SupersededPurgeResult> {
  const deleteVectorRows = options.deleteVectorRows ?? deleteLanceDbDocumentRows;
  const tables = await existingTables(sql);
  const result: SupersededPurgeResult = { purged: 0, failed: 0 };
  const [started] = await sql<{ now: Date }[]>`select clock_timestamp() as now`;
  const actions = await retentionActions(sql, options.graceSeconds, options.batchSize);
  // Nothing left to do: every pending retention setting change is now applied.
  if (actions.length === 0) await markRetentionSwept(sql, started!.now);
  const archiveTables = await existingTables(sql, ARCHIVE_TABLES);

  for (const { id: candidateId, action } of actions) {
    // `kg_search` follow-up of this document, applied only once its transaction has committed.
    let kgFollowUp: { doc: ClaimedDocument; targets: KgSearchTarget[] } | null = null;
    try {
      await sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        // Deletes in this transaction also drop embedding reuse refs into deleted artifacts.
        const txStorage = forgettingEmbeddingReuseRefs(client, storage, candidateId);
        const [doc] = await client<ClaimedDocument[]>`
          select d.id, d.project_id, d.org_id, d.user_id, d.run_id, d.source_key, d.superseded_by_document_id,
            replacement.run_id as replacement_run_id,
            replacement.user_id as replacement_user_id,
            exists (
              select 1 from documents copy
              where copy.deduped_from_document_id = d.id and copy.purged_at is null
            ) as shared_with_dedup_copies,
            exists (
              select 1 from documents copy
              where copy.deduped_from_document_id = d.id and copy.purged_at is null
                and copy.project_id = d.project_id
            ) as vectors_shared,
            exists (
              select 1 from documents copy
              where copy.reused_from_document_id = d.id and copy.purged_at is null
            ) as artifacts_reused,
            exists (
              select 1 from documents other
              where other.source_key = d.source_key and other.id <> d.id and other.purged_at is null
            ) as source_shared
          from documents d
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
          kgFollowUp = { doc, targets: await archiveDocument(client, doc, options, deleteVectorRows, archiveTables) };
          result.archived = (result.archived ?? 0) + 1;
          return;
        }

        // Dedup copies reuse this version's artifacts (any project) and, in
        // its own project, its vectors; keep those until the last such copy
        // is gone. Its own derived rows are still removed.
        if (!doc.vectors_shared) await deleteDocumentVectors(client, doc, options, deleteVectorRows);
        await deleteDocumentSummaries(client, doc, options, deleteVectorRows);
        if (!doc.vectors_shared) await forgetDocumentVectorWrites(client, doc);
        // Partial reprocesses copy stage outputs but point at this version's
        // storage artifacts; their vectors are their own, so only the
        // artifacts stay.
        if (!doc.shared_with_dedup_copies && !doc.artifacts_reused) {
          await txStorage.deleteKeys(await artifactKeys(client, txStorage, doc, options.deleteSources));
        }

        const kgNodeIds = await knowledgeGraphNodesForDocument(client, doc.id);
        for (const table of tables) {
          await client`delete from ${client(table)} where document_id = ${doc.id}`;
        }
        const kgTargets = await refreshKnowledgeGraphNodes(client, kgNodeIds, documentKgSearch(doc, options));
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
        await reclaimReusedArtifacts(client, txStorage, inheritedUris);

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
        kgFollowUp = { doc, targets: kgTargets };
      });
    } catch (error) {
      kgFollowUp = null;
      result.failed += 1;
      console.warn(
        `[superseded-purge] failed error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
      );
    }
    if (kgFollowUp) await applyDocumentKgSearchFollowUp(sql, kgFollowUp);
    await flushHistoryPrunes(sql);
  }

  if (result.purged > 0 || result.failed > 0 || (result.archived ?? 0) > 0) {
    console.log(`[superseded-purge] purged=${result.purged} archived=${result.archived ?? 0} failed=${result.failed}`);
  }
  return result;
}

/** After a purge or archive committed: the `kg_search` follow-up, with a failed erasure kept durable for retry. */
async function applyDocumentKgSearchFollowUp(
  sql: Sql<Record<string, unknown>>,
  followUp: { doc: ClaimedDocument; targets: KgSearchTarget[] },
): Promise<void> {
  const failures = await applyKgSearchFollowUp(sql, followUp.targets);
  try {
    await queueKgSearchErasureRetry(sql, followUp.doc, failures);
  } catch (error) {
    console.error(
      `[kg-search] status=erasure-retry-not-queued document=${followUp.doc.id} project=${followUp.doc.project_id} ` +
        `action=manual-reconciliation-required error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
  }
}

/**
 * Deletes a document's rows from its project's LanceDB database(s), and forgets where they were written.
 *
 * The tables are found three ways, de-duplicated by `(uri, table)`: `vector_indexes` (written by the `index` stage),
 * the embedding space of `documents.lexical_index_key` (`<runId>:<model>:<dimensions>`, stamped by a keyword-only
 * run, which has no `index` stage and so no `vector_indexes` row), and the document's `vector_index_outbox` jobs (the
 * write queue keeps a written text job as the record of where its rows live). An expired extract's delete is strict
 * (`purgeHistory`): its text must not survive in the table's older versions.
 */
async function deleteDocumentVectors(
  client: Sql<Record<string, unknown>>,
  doc: ClaimedDocument,
  options: SupersededPurgeOptions,
  deleteVectorRows: DeleteVectorRows,
): Promise<void> {
  const purgeHistory = Boolean(doc.source_key?.startsWith("extracts/"));
  for (const location of await documentVectorLocations(client, doc, options)) {
    const outcome = await deleteVectorRows({ uri: location.uri, table: location.table, documentIds: [doc.id], ...(purgeHistory ? { purgeHistory } : {}) });
    if (outcome !== "missing") scheduleHistoryPrune(location);
  }
}

/**
 * After a document's own rows were deleted (and its summaries, which are looked up through the same records): a
 * queued write must not put them back, and nothing is left for the delete trigger to purge, so the records go.
 */
async function forgetDocumentVectorWrites(client: Sql<Record<string, unknown>>, doc: ClaimedDocument): Promise<void> {
  await client`delete from vector_index_outbox where document_id = ${doc.id} and (org_id is null or org_id = ${doc.org_id})`;
  if (await lexicalIndexKeyColumnPresent(client)) {
    await client`update documents set lexical_index_key = null where id = ${doc.id} and lexical_index_key is not null`;
  }
}

/** Every LanceDB chunks table that may hold a document's rows (see deleteDocumentVectors), de-duplicated. */
async function documentVectorLocations(
  client: Sql<Record<string, unknown>>,
  doc: ClaimedDocument,
  options: SupersededPurgeOptions,
): Promise<VectorLocation[]> {
  const found = new Map<string, VectorLocation>();
  const add = (location: VectorLocation) => found.set(locationKey(location), location);
  const space = (model: string, dimension: number) => VectorNamespaceManager.getEmbeddingLocation(
    options.lancedbRoot, doc.org_id, doc.project_id, model, dimension,
  );
  const vectors = await client<VectorIndexRow[]>`
    select distinct backend, embedding_model, dimension from vector_indexes where document_id = ${doc.id}
  `;
  for (const vector of vectors) if (vector.backend === "lancedb") add(space(vector.embedding_model, vector.dimension));
  if (await lexicalIndexKeyColumnPresent(client)) {
    const [row] = await client<{ lexical_index_key: string | null }[]>`select lexical_index_key from documents where id = ${doc.id}`;
    const lexical = parseLexicalIndexKey(row?.lexical_index_key ?? null);
    if (lexical) add(space(lexical.model, lexical.dimensions));
  }
  const outbox = await client<{ lance_uri: string; lance_table: string }[]>`
    select distinct lance_uri, lance_table from vector_index_outbox where document_id = ${doc.id} and (org_id is null or org_id = ${doc.org_id})
  `;
  for (const row of outbox) if (row.lance_uri && row.lance_table) add({ uri: row.lance_uri, table: row.lance_table });
  return [...found.values()];
}

/** `<runId>:<model>:<dimensions>` (lexicalIndexKey); the model may itself hold colons. Null when malformed. */
function parseLexicalIndexKey(key: string | null): { model: string; dimensions: number } | null {
  if (!key) return null;
  const first = key.indexOf(":");
  const last = key.lastIndexOf(":");
  if (first <= 0 || last <= first + 1) return null;
  const model = key.slice(first + 1, last);
  const dimensions = Number(key.slice(last + 1));
  if (!model || !Number.isInteger(dimensions) || dimensions <= 0) return null;
  return { model, dimensions };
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
  const locations = (await documentVectorLocations(client, doc, options)).map((chunks) => VectorNamespaceManager.summariesLocation(chunks));
  if (await tableExists(client, "document_summary_trees")) {
    const trees = await client<{ embedding_model: string; dimension: number }[]>`
      select embedding_model, dimension from document_summary_trees
      where document_id = ${doc.id} and embedding_model is not null and dimension is not null
    `;
    for (const tree of trees) {
      locations.push(VectorNamespaceManager.getEmbeddingLocation(
        options.lancedbRoot, doc.org_id, doc.project_id, tree.embedding_model, tree.dimension, LANCEDB_SUMMARIES_TABLE,
      ));
    }
  }
  const seen = new Set<string>();
  for (const location of locations) {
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
      console.warn(`[lancedb] history prune not scheduled table=${location.table} error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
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
): Promise<KgSearchTarget[]> {
  if (!doc.vectors_shared) await deleteDocumentVectors(client, doc, options, deleteVectorRows);
  await deleteDocumentSummaries(client, doc, options, deleteVectorRows);
  if (!doc.vectors_shared) await forgetDocumentVectorWrites(client, doc);
  const kgNodeIds = await knowledgeGraphNodesForDocument(client, doc.id);
  for (const table of archiveTables) {
    await client`delete from ${client(table)} where document_id = ${doc.id}`;
  }
  const kgTargets = await refreshKnowledgeGraphNodes(client, kgNodeIds, documentKgSearch(doc, options));
  await client`update documents set archived_at = now() where id = ${doc.id}`;
  return kgTargets;
}

async function artifactKeys(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  doc: ClaimedDocument,
  deleteSources: boolean,
): Promise<string[]> {
  const stageUris = await sql<{ artifact_uri: string }[]>`
    select artifact_uri from document_run_stage_states
    where document_id = ${doc.id} and artifact_uri is not null
  `;
  return await documentArtifactKeys(storage, {
    documentId: doc.id,
    userId: doc.user_id,
    runId: doc.run_id,
    sourceKey: doc.source_key,
    artifactUris: stageUris.map((row) => row.artifact_uri),
    deleteSource: deleteSources && !doc.source_shared,
  });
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
  search?: KgSearchRefresh,
): Promise<KgSearchTarget[]> {
  if (nodeIds.length === 0 || !(await tableExists(sql, "kg_nodes"))) return [];
  const ids = sql.array([...new Set(nodeIds)]);
  // What the keyword index needs is known only before the refresh deletes nodes and communities.
  const nodeTargets = search ? await kgSearchNodeTargets(sql, [...new Set(nodeIds)], search) : [];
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

  const staleCommunities: Array<{ id: string; org_id: string; project_id: string }> = [];
  if (memberships.length > 0) {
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
    if (stale.size > 0) {
      const staleIds = sql.array([...stale]);
      if (search) {
        staleCommunities.push(...await sql<{ id: string; org_id: string; project_id: string }[]>`
          select c.id, p.org_id, c.project_id from kg_communities c join projects p on p.id = c.project_id
          where c.id = any(${staleIds})
        `);
      }
      // Memberships cascade.
      await sql`delete from kg_communities where id = any(${staleIds})`;
    }
  }
  if (!search) return [];

  // The project's `kg_search` rows follow, but only after the caller commits (`applyKgSearchFollowUp`): LanceDB is
  // not transactional, and its object-storage I/O (and an erasure's compaction) must never run inside this
  // transaction or under the project graph lock. Here the targets are only collected, scoped and ownership-checked.
  const targets = new Map<string, KgSearchTarget>();
  const target = (orgId: string, projectId: string) => {
    const key = `${orgId}\u0000${projectId}`;
    const existing = targets.get(key) ?? {
      lancedbRoot: search.lancedbRoot, orgId, projectId, nodeIds: [], communityIds: [], strictErase: Boolean(search.strictErase),
    };
    targets.set(key, existing);
    return existing;
  };
  for (const nodes of nodeTargets) target(nodes.orgId, nodes.projectId).nodeIds.push(...nodes.nodeIds);
  for (const community of staleCommunities) {
    if (search.projectId && (community.project_id !== search.projectId || community.org_id !== search.orgId)) continue;
    target(community.org_id, community.project_id).communityIds.push(community.id);
  }
  const owned: KgSearchTarget[] = [];
  for (const candidate of targets.values()) {
    if (await projectBelongsToOrg(sql, candidate.orgId, candidate.projectId)) owned.push(candidate);
  }
  return owned;
}

/** One project's `kg_search` follow-up from a graph refresh, applied after its transaction commits. */
export type KgSearchTarget = {
  lancedbRoot: string;
  orgId: string;
  projectId: string;
  /** Nodes the refresh touched: survivors are rewritten from Postgres, deleted ones lose their rows. */
  nodeIds: string[];
  /** Communities the refresh deleted. */
  communityIds: string[];
  /** Erasure: compact the table and prune its history before returning; a failure is reported. */
  strictErase: boolean;
};

export type KgSearchFollowUpFailure = { target: KgSearchTarget; error: unknown };

/**
 * Applies `kg_search` follow-ups after the Postgres transaction that produced them committed, reading committed
 * state, with no transaction or graph lock held. Every target is attempted. A non-strict failure is logged and
 * dropped: the Postgres cleanup stands and `reconcileProjectKgSearch` repairs the table. Strict (erasure) failures
 * are returned so the caller keeps them durable and retries.
 */
export async function applyKgSearchFollowUp(
  sql: Sql<Record<string, unknown>>,
  targets: readonly KgSearchTarget[],
): Promise<KgSearchFollowUpFailure[]> {
  const failures: KgSearchFollowUpFailure[] = [];
  for (const target of targets) {
    try {
      const scope = { sql, orgId: target.orgId, projectId: target.projectId, root: target.lancedbRoot };
      if (target.nodeIds.length > 0) {
        // Never creates the table: a purge must not turn a project without `kg_search` into one holding a few nodes.
        await syncProjectKgNodes({ ...scope, nodeIds: [...new Set(target.nodeIds)], createTable: false });
      }
      if (target.communityIds.length > 0 || target.strictErase) {
        // Erasure also removes community rows whose community is gone (an earlier attempt may have deleted them in
        // Postgres already), then compacts and prunes the table's history once, for nodes and communities together.
        await deleteKgSearchRows({
          ...scope, communityIds: [...new Set(target.communityIds)],
          orphanCommunities: target.strictErase, strictErase: target.strictErase,
        });
      }
    } catch (error) {
      if (target.strictErase) failures.push({ target, error });
      console.warn(
        `[kg-search] follow-up failed project=${target.projectId} strict=${target.strictErase} ` +
          `error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
      );
    }
  }
  return failures;
}

/**
 * A strict (erasure) follow-up that failed after its purge committed is kept durable as a document cleanup row: the
 * cleanup sweep re-runs the graph refresh for those nodes (finding the deleted ones gone) and the strict follow-up,
 * and deletes the row only once both succeeded.
 *
 * The row is keyed by a synthetic id (`KG_ERASURE_RETRY_PREFIX`), never the document's: the documents delete trigger
 * upserts the document's own cleanup row by `document_id` and ORs its sharing flags, so a retry row under the
 * document's id (which must keep shared artifacts and vectors, touching nothing else) would make a later delete of
 * that document skip its own artifacts and LanceDB rows. The row has no run, source, vector targets or artifacts,
 * and the sweep treats it as strict.
 */
async function queueKgSearchErasureRetry(
  sql: Sql<Record<string, unknown>>,
  doc: Pick<ClaimedDocument, "id" | "org_id" | "user_id" | "project_id">,
  failures: readonly KgSearchFollowUpFailure[],
): Promise<void> {
  if (failures.length === 0) return;
  const nodeIds = [...new Set(failures.flatMap((failure) => failure.target.nodeIds))];
  const first = failures[0]!.error;
  const message = (first instanceof Error ? first.message : String(first)).split("\n")[0] ?? "";
  await sql`
    insert into document_cleanup_queue (
      document_id, org_id, user_id, project_id, run_id, source_key, delete_source, keep_shared_artifacts, shares_vectors,
      kg_node_ids, last_error
    ) values (
      ${kgErasureRetryId(doc.project_id)}, ${doc.org_id}, ${doc.user_id}, ${doc.project_id}, null, null, false, true, true,
      ${sql.array(nodeIds)}, ${message.slice(0, 2000)}
    )
  `;
}

/** Cleanup rows that only retry a `kg_search` erasure; no document has an id with a colon. */
const KG_ERASURE_RETRY_PREFIX = "kg-erase:";

function kgErasureRetryId(projectId: string): string {
  return `${KG_ERASURE_RETRY_PREFIX}${projectId}:${randomUUID()}`;
}

function isKgErasureRetryRow(row: { document_id: string }): boolean {
  return row.document_id.startsWith(KG_ERASURE_RETRY_PREFIX);
}

/**
 * Where a graph refresh also reconciles the project's `kg_search` table (lancedb-kg-search.ts). With `orgId` and
 * `projectId` the nodes are taken to belong to that project; without them each node's project and organization are
 * read from Postgres before the refresh. A project that is gone from Postgres, or is not this organization's, is
 * skipped: nothing is written for it (its whole LanceDB root is removed by project deletion).
 */
export interface KgSearchRefresh {
  lancedbRoot: string;
  orgId?: string;
  projectId?: string;
  /** Erasure (an expired extract): compact the table and prune its older versions before returning. */
  strictErase?: boolean;
}

/** The refresh options for one claimed document: its own project and organization; strict for an extract. */
function documentKgSearch(
  doc: { org_id: string; project_id: string; source_key: string | null },
  options: Pick<SupersededPurgeOptions, "lancedbRoot">,
): KgSearchRefresh {
  return {
    lancedbRoot: options.lancedbRoot,
    orgId: doc.org_id,
    projectId: doc.project_id,
    strictErase: Boolean(doc.source_key?.startsWith("extracts/")),
  };
}

async function projectBelongsToOrg(sql: Sql<Record<string, unknown>>, orgId: string, projectId: string): Promise<boolean> {
  const [row] = await sql<{ id: string }[]>`select id from projects where id = ${projectId} and org_id = ${orgId}`;
  return Boolean(row);
}

async function kgSearchNodeTargets(
  sql: Sql<Record<string, unknown>>,
  nodeIds: string[],
  search: KgSearchRefresh,
): Promise<Array<{ orgId: string; projectId: string; nodeIds: string[] }>> {
  if (search.orgId && search.projectId) return [{ orgId: search.orgId, projectId: search.projectId, nodeIds }];
  const rows = await sql<{ id: string; project_id: string; org_id: string }[]>`
    select n.id, n.project_id, p.org_id from kg_nodes n join projects p on p.id = n.project_id
    where n.id = any(${sql.array(nodeIds)})
  `;
  const targets = new Map<string, { orgId: string; projectId: string; nodeIds: string[] }>();
  for (const row of rows) {
    const key = `${row.org_id}\u0000${row.project_id}`;
    const target = targets.get(key) ?? { orgId: row.org_id, projectId: row.project_id, nodeIds: [] };
    target.nodeIds.push(row.id);
    targets.set(key, target);
  }
  return [...targets.values()];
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
};

type VectorLocation = { uri: string; table: string };

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** A queued vector target in its project's LanceDB database; null when it cannot be resolved safely. */
function resolveVectorLocation(lancedbRoot: string, orgId: string, projectId: string, target: VectorTarget): VectorLocation | null {
  if (target.backend !== "lancedb") return null;
  if ("uri" in target && target.uri && target.table) return { uri: target.uri, table: target.table };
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
  options: SupersededPurgeOptions,
): Promise<SupersededPurgeResult> {
  if (!(await tableExists(sql, "document_cleanup_queue"))) return { purged: 0, failed: 0 };
  const result: SupersededPurgeResult = { purged: 0, failed: 0 };
  const claimSize = Math.max(1, options.cleanupBatchSize ?? 200);

  // Rows that fail are retried on a later sweep, not again in this one.
  const failedIds: string[] = [];
  for (let index = 0; index < options.batchSize; index += 1) {
    let claimed: string[] = [];
    try {
      let followUps: CleanupKgFollowUp[] = [];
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
        followUps = await cleanDeletedDocuments(client, storage, options, rows);
      });
      // Committed: LanceDB `kg_search` I/O runs now, outside the transaction and the project graph locks.
      const kgFailed = await finishCleanupKgFollowUps(sql, followUps);
      failedIds.push(...kgFailed);
      result.failed += kgFailed.length;
      result.purged += claimed.length - kgFailed.length;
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
): Promise<"cleaned" | "failed" | "skipped"> {
  try {
    let outcome: "cleaned" | "skipped" = "skipped";
    let followUps: CleanupKgFollowUp[] = [];
    await sql.begin(async (tx) => {
      const client = tx as unknown as Sql<Record<string, unknown>>;
      const rows = await client<CleanupRow[]>`
        select * from document_cleanup_queue
        where document_id = ${documentId} and attempts < 10
        for update skip locked
      `;
      if (rows.length === 0) return;
      followUps = await cleanDeletedDocuments(client, storage, options, rows);
      outcome = "cleaned";
    });
    // Its failure is already recorded as an attempt on the row.
    if ((await finishCleanupKgFollowUps(sql, followUps)).length > 0) return "failed";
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
function logCleanupAttemptLimit(queue: "document_cleanup_queue" | "storage_cleanup_queue", row: { id: string; kind?: string; orgId?: string | null }): void {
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
): Promise<CleanupKgFollowUp[]> {
  // Queue rows are independent of graph writers; lock all project graphs
  // in a stable order before refreshing their shared nodes and edges.
  for (const projectId of [...new Set(rows.map((row) => row.project_id))].sort()) {
    await lockProjectGraph(client, projectId);
  }
  // Deletes in this transaction also drop embedding reuse refs into deleted artifacts.
  const storage = forgettingEmbeddingReuseRefs(client, rawStorage);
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
      const location = resolveVectorLocation(options.lancedbRoot, row.org_id, row.project_id, target);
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
      const chunks = resolveVectorLocation(options.lancedbRoot, row.org_id, row.project_id, target);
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

  const keys = new Set<string>();
  const foreignUris = new Set<string>();
  for (const row of rows) {
    for (const uri of row.artifact_uris) {
      // Dedup copies and partial reprocesses inherit another document's
      // artifact URIs; those are reclaimed below only once unreferenced.
      const key = keyFromStorageUri(uri, storage.bucket);
      if (!key) continue;
      if (!belongsToDocument(key, row.document_id)) foreignUris.add(uri);
      else if (!row.keep_shared_artifacts) keys.add(key);
    }
  }
  // Artifacts live under `${userId}/${runId}/<kind>/${documentId}...`. List
  // each run prefix once per batch; a deleted run has its whole prefix queued
  // in storage_cleanup_queue instead.
  const runIds = [...new Set(owned.flatMap((row) => (row.run_id ? [row.run_id] : [])))];
  const liveRuns = new Set(
    runIds.length === 0
      ? []
      : (await client<{ id: string }[]>`select id from project_runs where id = any(${client.array(runIds)})`).map((row) => row.id),
  );
  const byPrefix = new Map<string, CleanupRow[]>();
  for (const row of owned) {
    if (!row.run_id || !liveRuns.has(row.run_id)) continue;
    const prefix = `${row.user_id}/${row.run_id}/`;
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), row]);
  }
  for (const [prefix, prefixRows] of byPrefix) {
    const listed = await storage.listKeys({ prefix, maxKeys: 100_000 });
    for (const key of listed.keys) {
      if (prefixRows.some((row) => belongsToDocument(key, row.document_id))) keys.add(key);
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
    const sourceKey = row.source_key ? keyFromStorageUri(row.source_key, storage.bucket) : null;
    if (!sourceKey) continue;
    if (row.delete_source && !shared.has(row.source_key!)) keys.add(sourceKey);
    else keys.delete(sourceKey);
  }
  await storage.deleteKeys([...keys]);
  await reclaimReusedArtifacts(client, storage, [...foreignUris]);

  // One refresh per project: the keyword index of a project's graph is reconciled under that project's organization.
  const graphProjects = new Map<string, { orgId: string; projectId: string; nodeIds: Set<string>; strictErase: boolean }>();
  for (const row of rows) {
    const key = `${row.org_id}\u0000${row.project_id}`;
    const group = graphProjects.get(key) ?? { orgId: row.org_id, projectId: row.project_id, nodeIds: new Set<string>(), strictErase: false };
    for (const id of row.kg_node_ids) group.nodeIds.add(id);
    // An expired extract's entity names must not survive in the table's older versions; a retry row is always one.
    if (row.source_key?.startsWith("extracts/") || isKgErasureRetryRow(row)) group.strictErase = true;
    graphProjects.set(key, group);
  }
  const followUps: CleanupKgFollowUp[] = [];
  for (const group of graphProjects.values()) {
    const targets = await refreshKnowledgeGraphNodes(client, [...group.nodeIds], {
      lancedbRoot: options.lancedbRoot, orgId: group.orgId, projectId: group.projectId, strictErase: group.strictErase,
    });
    if (targets.length === 0) continue;
    const documentIds = rows.filter((row) => row.org_id === group.orgId && row.project_id === group.projectId).map((row) => row.document_id);
    followUps.push({ targets, documentIds, strict: group.strictErase });
  }
  // A strict (erasure) follow-up keeps its queue rows until it has succeeded after commit; they are held back from
  // other sweeps meanwhile. Every other row is done now.
  const held = new Set(followUps.filter((followUp) => followUp.strict).flatMap((followUp) => followUp.documentIds));
  const done = rows.map((row) => row.document_id).filter((id) => !held.has(id));
  if (done.length > 0) await client`delete from document_cleanup_queue where document_id = any(${client.array(done)})`;
  if (held.size > 0) {
    await client`
      update document_cleanup_queue set not_before = now() + ${KG_ERASURE_HOLD} * interval '1 second'
      where document_id = any(${client.array([...held])})
    `;
  }
  return followUps;
}

/** Seconds a cleanup row with a pending `kg_search` erasure is held back from other sweeps (and retried after). */
const KG_ERASURE_HOLD = 600;

/** The `kg_search` follow-up of one project's cleanup rows, applied after the cleanup transaction commits. */
type CleanupKgFollowUp = { targets: KgSearchTarget[]; documentIds: string[]; strict: boolean };

/**
 * After a cleanup transaction committed: applies its `kg_search` follow-ups. A strict follow-up's queue rows are
 * deleted once it succeeded; a failure counts as an attempt on them, and the sweep retries them later.
 */
async function finishCleanupKgFollowUps(sql: Sql<Record<string, unknown>>, followUps: readonly CleanupKgFollowUp[]): Promise<string[]> {
  const failed: string[] = [];
  for (const followUp of followUps) {
    const failures = await applyKgSearchFollowUp(sql, followUp.targets);
    if (!followUp.strict) continue;
    if (failures.length === 0) {
      await sql`delete from document_cleanup_queue where document_id = any(${sql.array(followUp.documentIds)})`;
    } else {
      failed.push(...followUp.documentIds);
      await recordDocumentCleanupFailure(sql, followUp.documentIds, failures[0]!.error);
    }
  }
  return failed;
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
async function reclaimReusedArtifacts(client: Sql<Record<string, unknown>>, storage: PurgeStorage, uris: string[]) {
  if (uris.length === 0) return;
  const referenced = new Set(
    (await client<{ artifact_uri: string }[]>`
      select distinct states.artifact_uri
      from document_run_stage_states states
      join documents d on d.id = states.document_id
      -- A purged version's stage states are history, not readers.
      where states.artifact_uri = any(${client.array(uris)}) and d.purged_at is null
    `).map((row) => row.artifact_uri),
  );
  const owners = new Map<string, { prefix: string; documentId: string }>();
  for (const uri of uris) {
    if (referenced.has(uri)) continue;
    const key = keyFromStorageUri(uri, storage.bucket);
    const owner = key ? artifactOwner(key) : null;
    if (owner) owners.set(`${owner.prefix}${owner.documentId}`, owner);
  }
  if (owners.size === 0) return;
  const live = new Set(
    (await client<{ id: string }[]>`
      select id from documents
      where id = any(${client.array([...owners.values()].map((owner) => owner.documentId))})
        -- A superseded owner whose artifacts were kept for a reusing copy is a tombstone.
        and purged_at is null
    `).map((row) => row.id),
  );
  const orphaned = [...owners.values()].filter((owner) => !live.has(owner.documentId));
  if (orphaned.length === 0) return;
  const prefixes = [...new Set(orphaned.map((owner) => owner.prefix))];
  const queued = new Set(
    (await client<{ target: string }[]>`
      update storage_cleanup_queue set not_before = least(not_before, now())
      where kind = 'storage_prefix' and target = any(${client.array(prefixes)})
      returning target
    `).map((row) => row.target),
  );
  const keys: string[] = [];
  for (const prefix of prefixes) {
    if (queued.has(prefix)) continue;
    const listed = await storage.listKeys({ prefix, maxKeys: 100_000 });
    for (const key of listed.keys) {
      if (orphaned.some((owner) => owner.prefix === prefix && belongsToDocument(key, owner.documentId))) keys.push(key);
    }
  }
  await storage.deleteKeys(keys);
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
  const [doc] = await client<{ org_id: string | null; project_id: string | null }[]>`
    select org_id, project_id from documents where id = ${documentId} for update
  `;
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
  const roots = new Set<string>();
  for (const root of Array.isArray(payload.artifactRoots) ? payload.artifactRoots : []) {
    const safe = safeSummaryTreeArtifactRoot(root, documentId);
    if (!safe) throw new Error(`Refusing unsafe summary tree artifact folder: ${row.target}`);
    roots.add(safe);
  }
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
      if (safe) roots.add(safe);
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

/** `<userId>/<runId>/`: two safe segments, never a bucket root or a whole user. */
const SAFE_RUN_PREFIX = /^[A-Za-z0-9_.@-]+\/[A-Za-z0-9_-]+\/$/;

/**
 * Drains storage_cleanup_queue: whole run prefixes (every artifact of a deleted
 * run in one listing loop, instead of one listing per document) and whole
 * LanceDB tables (a project's vector tables after project or org deletion). Entries for runs
 * that were still in flight wait out `not_before` so late writes are caught.
 */
export async function drainStorageCleanupQueue(
  sql: Sql<Record<string, unknown>>,
  storage: PurgeStorage,
  options: SupersededPurgeOptions,
): Promise<SupersededPurgeResult> {
  if (!(await tableExists(sql, "storage_cleanup_queue"))) return { purged: 0, failed: 0 };
  const dropVectorTable = options.dropVectorTable ?? dropLanceDbTable;
  const result: SupersededPurgeResult = { purged: 0, failed: 0 };

  // A row that fails is retried on a later sweep, not again in this one.
  const failedIds: string[] = [];
  for (let index = 0; index < options.batchSize; index += 1) {
    let claimed: StorageCleanupRow | null = null;
    try {
      await sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        // Deletes in this transaction also drop embedding reuse refs into deleted artifacts.
        const txStorage = forgettingEmbeddingReuseRefs(client, storage);
        const [row] = await client<StorageCleanupRow[]>`
          select id::text, kind, org_id, target, payload, artifact_uris from storage_cleanup_queue
          where (attempts < 10 or kind = 'upload_original' or (kind = 'summary_tree_document' and payload->>'artifactWatch' = 'true')) and not_before <= now()
            and id::text <> all(${client.array(failedIds)}::text[])
          order by created_at, id
          limit 1
          for update skip locked
        `;
        if (!row) return;
        claimed = row;
        if (row.kind === "upload_original") {
          const sealed = row.payload.sealedKey;
          const directory = row.target.slice(0, row.target.lastIndexOf("/") + 1);
          if (!directory.endsWith("/raw/") || typeof sealed !== "string" ||
              !sealed.startsWith(`${directory}sealed-`) || sealed === row.target ||
              row.target.endsWith("/") || row.target.includes("..")) {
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
          if (!row.org_id || row.target.endsWith("/") || row.target.includes("..") || !row.target.slice(0, row.target.lastIndexOf("/") + 1).endsWith("/raw/")) {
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
          const kept = await referencedDocumentsUnderPrefix(client, txStorage, projectId, row.target);
          const keep = (key: string) => [...kept].some((documentId) => belongsToDocument(key, documentId));
          await purgePrefix(txStorage, row.target, keep);
          await txStorage.deleteKeys(row.artifact_uris.flatMap((uri) => {
            const key = keyFromStorageUri(uri, txStorage.bucket);
            return key && !keep(key) ? [key] : [];
          }));
          if (kept.size > 0) {
            // Still referenced by a newer version: re-check daily. Deleting the
            // last reference brings this forward (reclaimReusedArtifacts).
            await client`update storage_cleanup_queue set not_before = now() + interval '1 day' where id = ${row.id}`;
            result.purged += 1;
            return;
          }
        } else if (row.kind === "doppler_folder") {
          // An earlier run's figure folder of a document whose figures moved to a newer run (document-asset-ledger.ts).
          // Re-checked here: the folder must be exactly `<root>/doppler/<document>/`, not the document's current run's
          // folder, and no ledger row may still vouch for a key under it. A folder that is still in use waits a day.
          const documentId = typeof row.payload.documentId === "string" ? row.payload.documentId : "";
          if (!/^[A-Za-z0-9-]{1,64}$/.test(documentId) || !row.target.endsWith(`/doppler/${documentId}/`) || row.target.includes("..") ||
              row.target.startsWith("/") || row.target.includes("//")) {
            throw new Error(`Refusing unsafe figure folder: ${row.target}`);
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
            const [doc] = await client<{ org_id: string; project_id: string; withdrawn: boolean }[]>`
              select d.org_id, d.project_id,
                (d.purged_at is not null or coalesce((d.metadata->'pii'->>'blocked')::boolean, false)
                 or coalesce((d.metadata->'pii'->>'redacted')::boolean, false)
                 or coalesce(jsonb_array_length(case when jsonb_typeof(d.metadata->'pii'->'withheldArtifactUris') = 'array'
                    then d.metadata->'pii'->'withheldArtifactUris' else '[]'::jsonb end), 0) > 0
                 or exists (select 1 from pii_detections pd where pd.document_id = d.id and pd.redacted)
                 or exists (select 1 from document_summary_trees t where t.document_id = d.id
                    and (t.skip_reason = 'corrected' or t.error = 'pii-withheld'))) as withdrawn
              from documents d where d.id = ${documentId} for update of d`;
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
          const locations = row.payload.legacyLayout === true
            ? legacyLocationsFor(options.lancedbRoot, row.org_id ?? "", row.payload)
            : [resolveVectorLocation(options.lancedbRoot, row.org_id ?? "", payloadProjectId(row.payload), {
                ...(row.payload as VectorTarget),
                backend: "lancedb",
              })];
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
      result.failed += 1;
      const message = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
      const row = claimed as StorageCleanupRow | null;
      if (row) {
        failedIds.push(row.id);
        const updated = await sql<{ attempts: number }[]>`
          update storage_cleanup_queue
          set attempts = attempts + 1, last_error = ${message.slice(0, 2000)},
            not_before = case when kind = 'upload_original' and ${message === 'Original upload ownership cannot be verified'} then 'infinity'::timestamptz
              when kind = 'upload_original' or payload->>'artifactWatch' = 'true' then now() + interval '1 hour' else not_before end
          where id = ${row.id}
          returning attempts
        `.catch(() => []);
        // Original-upload and artifact-watch tombstones retry without a limit.
        if (row.kind !== "upload_original" && row.payload.artifactWatch !== true && Number(updated[0]?.attempts) === CLEANUP_ATTEMPT_LIMIT) {
          logCleanupAttemptLimit("storage_cleanup_queue", { id: row.id, kind: row.kind, orgId: row.org_id });
        }
      }
      if (row?.kind === "upload_original" && message === "Original upload ownership cannot be verified") {
        console.error(`[storage-cleanup] status=ownership-quarantined id=${row.id} org=${row.org_id} action=manual-reconciliation-required`);
      }
      console.warn(`[storage-cleanup] failed target=${row?.target ?? "?"} error=${message}`);
    }
    if (!claimed) break;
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
  // The knowledge-graph search table holds entity names and community summaries and is not in vector_indexes, so no
  // vector_table drop covers it. Dropped by name on every root kind, before the prefix purge (which an unsupported
  // root skips).
  await dropProjectKgSearch({ sql: client, orgId, projectId, root: lancedbRoot });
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

/** Lists and deletes every key under a prefix, except kept ones, until none remain. */
async function purgePrefix(storage: PurgeStorage, prefix: string, keep: (key: string) => boolean): Promise<void> {
  let previous = "";
  for (let page = 0; page < 1_000; page += 1) {
    const { keys } = await storage.listKeys({ prefix, maxKeys: 100_000 });
    const deletable = keys.filter((key) => !keep(key));
    if (deletable.length === 0) return;
    const fingerprint = `${deletable.length}:${deletable[0]}:${deletable[deletable.length - 1]}`;
    if (fingerprint === previous) throw new Error(`Storage delete did not remove keys under ${prefix}`);
    previous = fingerprint;
    await storage.deleteKeys(deletable);
  }
  throw new Error(`Too many keys under ${prefix}; continuing on the next sweep`);
}
