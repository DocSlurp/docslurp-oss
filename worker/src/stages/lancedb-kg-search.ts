import {
  kgCommunitySearchRow,
  kgNodeSearchRow,
  kgSearchEntityIdSchema,
  kgSearchRowId,
  resolveLanceDbConfig,
  VectorNamespaceManager,
  type KgSearchRow,
  type VectorLocation,
} from "@docslurp/shared";
import type { Sql } from "postgres";

import type { VectorBackendRecord } from "./embedding-runtime.js";
import { connectLanceDb } from "./lancedb-connection.js";
import type { VectorScope } from "./lancedb-location.js";
import {
  ensureChunkTextFtsIndex,
  lanceDbFtsIndexEnabled,
  lanceDbMaintenanceSettings,
  lanceMaintenanceKey,
  requireLanceDbMaintenance,
  scheduleLanceDbMaintenance,
} from "./lancedb-maintenance.js";
import { markLanceDbHistoryPruneDue } from "./lancedb-write-queue.js";
import { deleteLanceDbRecords, DirectMaintenanceCadence, writeLanceDbRecords, type LanceWriteRetryOptions } from "./lancedb-writer.js";

/**
 * Keeps a project's `kg_search` LanceDB table (@docslurp/shared kg-search.ts) in step with its knowledge graph.
 *
 * The table holds one text row per entity (`kg_nodes`: name and aliases) and per community (`kg_communities`: label
 * and summary) so keyword search can match the graph with the same full-text index chunks use. Postgres stays the
 * source of truth: every write here is derived from rows read from Postgres at write time, so a replayed or reordered
 * call converges on what Postgres holds, and an entity's row can be rebuilt at any time (`reconcileProjectKgSearch`
 * rewrites the whole project; `kg-search-backfill-cli.ts` runs it for every graph project). Writers in different
 * processes are not ordered: a node sync re-reads Postgres after its upsert and removes rows whose node is gone, and
 * purges apply their deletes after their Postgres transaction commits, so a concurrent upsert cannot outlive a delete.
 *
 * Tenant scope: the table lives at `<root>/<orgId>/<projectId>/kg` (VectorNamespaceManager.getKnowledgeGraphLocation),
 * one database per project, so a query cannot reach another project's rows and deleting the project's root deletes
 * it. Every entry point refuses without both ids and checks in Postgres that the project belongs to the organization
 * before it reads or writes anything. The table is created by the first write that has a row to store, never
 * empty. Deletes made for erasure (`strictErase`) compact the table and prune its older versions before returning, so
 * deleted names do not survive in history.
 *
 * Nothing here calls a model.
 */

type Client = Sql<Record<string, unknown>>;

/** Rows per merge-insert commit and per Postgres page: memory stays flat however large the project graph is. */
const WRITE_BATCH = 1_000;

export class KgSearchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KgSearchRefused";
  }
}

/**
 * The knowledge-graph search table of one project. Fails closed: without both ids there is no tenant boundary to
 * write inside.
 */
export function projectKgSearchLocation(scope: VectorScope, root: string = resolveLanceDbConfig().root): VectorLocation {
  if (!scope.orgId?.trim() || !scope.projectId?.trim()) {
    throw new KgSearchRefused("Knowledge-graph search storage requires the orgId and projectId for tenant isolation");
  }
  return VectorNamespaceManager.getKnowledgeGraphLocation(root, scope.orgId, scope.projectId);
}

/** Refuses unless the project exists in Postgres under exactly this organization. */
async function assertProjectInOrg(sql: Client, orgId: string, projectId: string): Promise<void> {
  const [project] = await sql<{ id: string }[]>`select id from projects where id = ${projectId} and org_id = ${orgId}`;
  if (!project) throw new KgSearchRefused("The project does not belong to this organization");
}

function assertSafeIds(ids: readonly string[]): void {
  for (const id of ids) {
    if (!kgSearchEntityIdSchema.safeParse(id).success) throw new KgSearchRefused("Unsafe knowledge-graph entity id");
  }
}

// --- serialization, memos and maintenance bookkeeping ------------------------------------------------------------------

/** Writers of one project's table take turns in this process: a stale read must not overwrite a newer write. */
const tails = new Map<string, Promise<unknown>>();

async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(work, work);
  const settled = run.then(() => undefined, () => undefined);
  tails.set(key, settled);
  try {
    return await run;
  } finally {
    if (tails.get(key) === settled) tails.delete(key);
  }
}

const tableKey = (location: Pick<VectorLocation, "uri" | "table">) => `${location.uri}#${location.table}`;

/** Tables this process has seen with their current full-text index: asked once per table, not once per write. */
const ftsEnsured = new Set<string>();
let cadence = new DirectMaintenanceCadence();

export function resetKgSearchMemoForTests(): void {
  ftsEnsured.clear();
  tails.clear();
  cadence = new DirectMaintenanceCadence();
}

async function tableExists(location: VectorLocation): Promise<boolean> {
  const db = await connectLanceDb(location.uri);
  try {
    return (await db.tableNames()).includes(location.table);
  } finally {
    db.close();
  }
}

/** Every row id of one kind, ids only. Resolves empty when the table does not exist. */
async function readKindIds(location: VectorLocation, kind: "node" | "community"): Promise<string[]> {
  const db = await connectLanceDb(location.uri);
  try {
    if (!(await db.tableNames()).includes(location.table)) return [];
    const table = await db.openTable(location.table);
    try {
      const rows = await table.query().where(`kind = '${kind}'`).select(["id"]).toArray();
      return rows.map((row) => String((row as { id: unknown }).id));
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
}

/**
 * Makes the current full-text index exist on a table that holds rows. A failure is logged and retried on the next
 * write (and by maintenance), never failing the write that committed the rows.
 */
export async function ensureKgSearchFtsIndex(location: Pick<VectorLocation, "uri" | "table">): Promise<boolean> {
  if (!lanceDbFtsIndexEnabled()) return false;
  const key = tableKey(location);
  if (ftsEnsured.has(key)) return false;
  const db = await connectLanceDb(location.uri);
  try {
    if (!(await db.tableNames()).includes(location.table)) return false;
    const table = await db.openTable(location.table);
    try {
      const result = await ensureChunkTextFtsIndex(table, await table.listIndices(), { key: lanceMaintenanceKey(location.uri, location.table) });
      if (result.error) {
        console.warn(`[kg-search] fts index not built table=${location.table} error=${result.error.split("\n")[0]}`);
        return false;
      }
      if (!result.backedOff) ftsEnsured.add(key);
      return result.rebuilt;
    } finally {
      table.close();
    }
  } catch (error) {
    console.warn(`[kg-search] fts index not built table=${location.table} error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return false;
  } finally {
    db.close();
  }
}

/** Table bookkeeping a caller inside a transaction may defer (the write queue updates this same row under its lease). */
async function recordTableWrite(sql: Client, location: VectorLocation, rows: number): Promise<void> {
  try {
    await sql`
      insert into vector_index_tables (table_key, lance_uri, lance_table, rows_since_optimize, commits_since_optimize)
      values (${tableKey(location)}, ${location.uri}, ${location.table}, ${rows}, 1)
      on conflict (table_key) do update set
        rows_since_optimize = vector_index_tables.rows_since_optimize + excluded.rows_since_optimize,
        commits_since_optimize = vector_index_tables.commits_since_optimize + 1,
        lance_uri = coalesce(vector_index_tables.lance_uri, excluded.lance_uri),
        lance_table = coalesce(vector_index_tables.lance_table, excluded.lance_table),
        updated_at = now()`;
  } catch (error) {
    console.warn(`[kg-search] maintenance counters not recorded table=${location.table} error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
}

/** Hands the table to the process maintenance pool when the cadence says it is due (burst of small commits => one run). */
function scheduleMaintenanceWhenDue(location: VectorLocation, rows: number): void {
  const settings = lanceDbMaintenanceSettings(resolveLanceDbConfig().params);
  if (!settings.enabled) return;
  if (cadence.recordWrite(tableKey(location), rows, settings)) scheduleLanceDbMaintenance(location.uri, location.table, settings);
}

export type KgSearchEffects = {
  location: VectorLocation;
  /** Rows written (inserted or updated). */
  upserted: number;
  /** Rows removed (rows asked for that did not exist count as removed only when the table did). */
  deleted: number;
};

type CommonArgs = {
  sql: Client;
  orgId: string;
  projectId: string;
  /** LanceDB root; defaults to the deployment's. */
  root?: string;
  signal?: AbortSignal;
  retry?: LanceWriteRetryOptions;
  /**
   * Erasure: compact the table and prune every older version before returning, and reject unless that succeeded.
   * Without it, deletes are recorded for the maintenance sweep's history prune.
   */
  strictErase?: boolean;
  /**
   * Set false when the caller is inside a transaction: the table's counters in `vector_index_tables` are not written
   * (the caller records history prunes from the returned `deleted` after its commit).
   */
  recordMaintenance?: boolean;
  /**
   * Default true: the first row written creates the table. False keeps an existing table in step without ever
   * creating one (a purge must not turn a project that has no `kg_search` table into one holding a few nodes).
   */
  createTable?: boolean;
};

/**
 * Writes the effects of one operation: FTS index, counters, history prune or strict compaction. `eraseRequested`: the
 * call asked to delete something under `strictErase`. Erasure then compacts and prunes whenever the table exists,
 * even when the rows were already gone: a retry after a failed compaction must still prune the history that holds them.
 */
async function settle(args: CommonArgs, effects: KgSearchEffects, eraseRequested = false): Promise<void> {
  const { location } = effects;
  const settings = lanceDbMaintenanceSettings(resolveLanceDbConfig().params);
  if (effects.upserted > 0) {
    await ensureKgSearchFtsIndex(location);
    if (args.recordMaintenance !== false) await recordTableWrite(args.sql, location, effects.upserted);
    scheduleMaintenanceWhenDue(location, effects.upserted);
  }
  if (args.strictErase && (effects.deleted > 0 || (eraseRequested && await tableExists(location)))) {
    // Compaction and version pruning in the same call; a failure rejects so the caller's cleanup row stays queued.
    await requireLanceDbMaintenance(location.uri, location.table, { ...settings, vectorIndexMinRows: 0, versionRetentionMs: 0 });
  } else if (effects.deleted > 0 && !args.strictErase && args.recordMaintenance !== false) {
    try {
      await markLanceDbHistoryPruneDue(args.sql, location.uri, location.table, settings.versionRetentionMs);
    } catch (error) {
      console.warn(`[kg-search] history prune not scheduled table=${location.table} error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
}

async function upsertRows(args: CommonArgs, location: VectorLocation, rows: KgSearchRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  if (args.createTable === false && !(await tableExists(location))) return 0;
  let written = 0;
  for (let index = 0; index < rows.length; index += WRITE_BATCH) {
    const batch = rows.slice(index, index + WRITE_BATCH);
    // The writer is typed for chunk records; it upserts any rows keyed by "id", creating the table from the first batch.
    await writeLanceDbRecords(location.uri, location.table, batch as unknown as VectorBackendRecord[], args.signal, args.retry);
    written += batch.length;
  }
  return written;
}

/**
 * Deletes rows by id and returns how many existed: a missing table or ids that were never indexed are nothing to
 * delete, compact or prune. Ids reaching here passed the strict entity-id alphabet (or were read back from the table).
 */
async function deleteRows(args: CommonArgs, location: VectorLocation, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const present = await countRowsById(location, ids);
  if (present === 0) return 0;
  await deleteLanceDbRecords(location.uri, location.table, ids, args.retry);
  return present;
}

/** Rows of the table whose id is in `ids`; 0 when the table does not exist. */
async function countRowsById(location: VectorLocation, ids: string[]): Promise<number> {
  const db = await connectLanceDb(location.uri);
  try {
    if (!(await db.tableNames()).includes(location.table)) return 0;
    const table = await db.openTable(location.table);
    try {
      let count = 0;
      for (let index = 0; index < ids.length; index += WRITE_BATCH) {
        const list = ids.slice(index, index + WRITE_BATCH).map((id) => `'${id.replaceAll("'", "''")}'`).join(", ");
        count += await table.countRows(`id IN (${list})`);
      }
      return count;
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
}

// --- nodes -------------------------------------------------------------------------------------------------------------

type NodeRow = {
  id: string;
  run_id: string | null;
  canonical_name: string;
  aliases: unknown;
  mention_count: number;
  source_document_count: number;
};

function nodeSearchRow(projectId: string, row: NodeRow): KgSearchRow | null {
  return kgNodeSearchRow({
    id: row.id,
    projectId,
    runId: row.run_id,
    canonicalName: row.canonical_name,
    aliases: row.aliases,
    mentionCount: Number(row.mention_count),
    sourceDocumentCount: Number(row.source_document_count),
  });
}

export type SyncProjectKgNodesArgs = CommonArgs & {
  /**
   * The nodes to reconcile: each surviving node is upserted from Postgres, each one that no longer exists is removed
   * from the table. Omitted: every node of the project is upserted and every row without a node is removed
   * (a backfill or repair; it reads all node ids of the table).
   */
  nodeIds?: readonly string[];
};

/**
 * Reconciles `node:<id>` rows with `kg_nodes`. Refuses before touching anything unless the project belongs to the
 * organization. The table is created by the first row written, never empty.
 */
export async function syncProjectKgNodes(args: SyncProjectKgNodesArgs): Promise<KgSearchEffects> {
  const location = projectKgSearchLocation(args, args.root);
  const requested = args.nodeIds ? [...new Set(args.nodeIds)] : null;
  if (requested) assertSafeIds(requested);
  args.signal?.throwIfAborted();
  await assertProjectInOrg(args.sql, args.orgId, args.projectId);
  if (requested?.length === 0) return { location, upserted: 0, deleted: 0 };

  const effects = await serialized(tableKey(location), async (): Promise<KgSearchEffects> => {
    let upserted = 0;
    let deleted = 0;
    if (requested) {
      for (let index = 0; index < requested.length; index += WRITE_BATCH) {
        args.signal?.throwIfAborted();
        const batch = requested.slice(index, index + WRITE_BATCH);
        const nodes = await args.sql<NodeRow[]>`
          select id, run_id, canonical_name, aliases, mention_count, source_document_count
          from kg_nodes where project_id = ${args.projectId} and id = any(${args.sql.array(batch)})
        `;
        const rows = nodes.flatMap((node) => nodeSearchRow(args.projectId, node) ?? []);
        const written = await upsertRows(args, location, rows);
        upserted += written;
        // Another worker may have deleted a node between the read above and the upsert (its own delete of the row
        // can land before this write). Re-read after the write: a node gone by now loses its row here, so the
        // table cannot keep an entity Postgres no longer has.
        const live = written === 0 ? new Set<string>() : new Set((await args.sql<{ id: string }[]>`
          select id from kg_nodes where project_id = ${args.projectId} and id = any(${args.sql.array(rows.map((row) => row.entityId))})
        `).map((row) => row.id));
        const keep = new Set(rows.filter((row) => written === 0 || live.has(row.entityId)).map((row) => row.entityId));
        deleted += await deleteRows(args, location, batch.filter((id) => !keep.has(id)).map((id) => kgSearchRowId("node", id)));
      }
      return { location, upserted, deleted };
    }

    // Whole project: page through the nodes by id, then drop the rows whose node is gone.
    let last = "";
    for (;;) {
      args.signal?.throwIfAborted();
      const nodes = await args.sql<NodeRow[]>`
        select id, run_id, canonical_name, aliases, mention_count, source_document_count
        from kg_nodes where project_id = ${args.projectId} and id > ${last}
        order by id limit ${WRITE_BATCH}
      `;
      if (nodes.length === 0) break;
      last = nodes[nodes.length - 1]!.id;
      upserted += await upsertRows(args, location, nodes.flatMap((node) => nodeSearchRow(args.projectId, node) ?? []));
    }
    const tableIds = await readKindIds(location, "node");
    for (let index = 0; index < tableIds.length; index += WRITE_BATCH) {
      const rowIds = tableIds.slice(index, index + WRITE_BATCH);
      const entityIds = rowIds.map((id) => id.slice("node:".length));
      const live = new Set((await args.sql<{ id: string }[]>`
        select id from kg_nodes where project_id = ${args.projectId} and id = any(${args.sql.array(entityIds)})
      `).map((row) => row.id));
      deleted += await deleteRows(args, location, rowIds.filter((_, offset) => !live.has(entityIds[offset]!)));
    }
    return { location, upserted, deleted };
  });
  await settle(args, effects, Boolean(requested?.length));
  return effects;
}

// --- communities -------------------------------------------------------------------------------------------------------

type CommunityRow = { id: string; run_id: string | null; label: string; summary: string | null; member_count: number };

/**
 * Replaces the project's `community:<id>` rows with the current `kg_communities`: the current ones are written
 * first, then every row whose community is no longer in Postgres is removed, so a reader never sees the table without communities in
 * between. When no community remains, only the community rows are deleted (node rows stay).
 */
export async function replaceProjectKgCommunities(args: CommonArgs): Promise<KgSearchEffects> {
  const location = projectKgSearchLocation(args, args.root);
  args.signal?.throwIfAborted();
  await assertProjectInOrg(args.sql, args.orgId, args.projectId);

  const effects = await serialized(tableKey(location), async (): Promise<KgSearchEffects> => {
    let upserted = 0;
    let last = "";
    for (;;) {
      args.signal?.throwIfAborted();
      const communities = await args.sql<CommunityRow[]>`
        select id, run_id, label, summary, member_count
        from kg_communities where project_id = ${args.projectId} and id > ${last}
        order by id limit ${WRITE_BATCH}
      `;
      if (communities.length === 0) break;
      last = communities[communities.length - 1]!.id;
      const rows = communities.flatMap((community) => kgCommunitySearchRow({
        id: community.id,
        projectId: args.projectId,
        runId: community.run_id,
        label: community.label,
        summary: community.summary,
        memberCount: Number(community.member_count),
      }) ?? []);
      upserted += await upsertRows(args, location, rows);
    }
    // Stale rows are decided against Postgres after the upserts, not against the ids read before them: a purge may
    // have deleted a community (and its row) between that read and the upsert, which wrote the row back. Re-reading
    // here removes it, so the table cannot keep a community Postgres no longer has.
    const deleted = await deleteOrphanCommunityRows(args, location);
    return { location, upserted, deleted };
  });
  await settle(args, effects);
  return effects;
}

// --- deletes and drops -------------------------------------------------------------------------------------------------

export type DeleteKgSearchRowsArgs = CommonArgs & {
  nodeIds?: readonly string[];
  communityIds?: readonly string[];
  /**
   * Also delete every community row whose community is gone from Postgres (ids only are read). A retried erasure
   * needs it: the community rows its first attempt deleted in Postgres are no longer reachable by membership.
   */
  orphanCommunities?: boolean;
};

/**
 * Deletes exactly the named node and community rows. Ids are checked against a strict alphabet before they are
 * quoted into a filter. With `strictErase` the table is compacted and its history pruned before this returns.
 */
export async function deleteKgSearchRows(args: DeleteKgSearchRowsArgs): Promise<KgSearchEffects> {
  const location = projectKgSearchLocation(args, args.root);
  const nodeIds = [...new Set(args.nodeIds ?? [])];
  const communityIds = [...new Set(args.communityIds ?? [])];
  assertSafeIds(nodeIds);
  assertSafeIds(communityIds);
  args.signal?.throwIfAborted();
  await assertProjectInOrg(args.sql, args.orgId, args.projectId);
  const ids = [...nodeIds.map((id) => kgSearchRowId("node", id)), ...communityIds.map((id) => kgSearchRowId("community", id))];
  if (ids.length === 0 && !args.orphanCommunities) return { location, upserted: 0, deleted: 0 };
  const effects = await serialized(tableKey(location), async (): Promise<KgSearchEffects> => {
    let deleted = await deleteRows(args, location, ids);
    if (args.orphanCommunities) deleted += await deleteOrphanCommunityRows(args, location);
    return { location, upserted: 0, deleted };
  });
  await settle(args, effects, true);
  return effects;
}

/** Deletes every `community:<id>` row whose community is gone from the project's `kg_communities` (ids only read). */
async function deleteOrphanCommunityRows(args: CommonArgs, location: VectorLocation): Promise<number> {
  let deleted = 0;
  const rowIds = await readKindIds(location, "community");
  for (let index = 0; index < rowIds.length; index += WRITE_BATCH) {
    const batch = rowIds.slice(index, index + WRITE_BATCH);
    const entityIds = batch.map((id) => id.slice("community:".length));
    const live = new Set((await args.sql<{ id: string }[]>`
      select id from kg_communities where project_id = ${args.projectId} and id = any(${args.sql.array(entityIds)})
    `).map((row) => row.id));
    deleted += await deleteRows(args, location, batch.filter((_, offset) => !live.has(entityIds[offset]!)));
  }
  return deleted;
}

export type KgSearchReconcileResult = { nodes: KgSearchEffects; communities: KgSearchEffects; ftsRebuilt: boolean };

/**
 * Backfill and repair: makes the project's `kg_search` table hold exactly what Postgres holds. Every node and
 * community is rewritten from Postgres, rows of entities that are gone are removed, and the full-text index is
 * ensured. Creates the table when the project has a graph and none exists (unless `createTable: false`). Run it for
 * every graph project before a reader relies on the table, and after any logged best-effort sync failure.
 */
export async function reconcileProjectKgSearch(args: CommonArgs): Promise<KgSearchReconcileResult> {
  const nodes = await syncProjectKgNodes({ ...args, nodeIds: undefined });
  const communities = await replaceProjectKgCommunities(args);
  // The memo may say "ensured" for a table rebuilt elsewhere; a repair asks the table itself.
  ftsEnsured.delete(tableKey(nodes.location));
  const ftsRebuilt = await ensureKgSearchFtsIndex(nodes.location);
  return { nodes, communities, ftsRebuilt };
}

/**
 * Drops the project's table (project deletion cleanup; deleting the project's whole LanceDB root removes it too).
 * A project row that still exists must belong to `orgId`; a project already deleted from Postgres is cleaned up all
 * the same, because its cleanup is what remains.
 */
export async function dropProjectKgSearch(args: {
  sql: Client;
  orgId: string;
  projectId: string;
  root?: string;
}): Promise<boolean> {
  const location = projectKgSearchLocation(args, args.root);
  const [project] = await args.sql<{ org_id: string }[]>`select org_id from projects where id = ${args.projectId}`;
  if (project && project.org_id !== args.orgId) throw new KgSearchRefused("The project does not belong to this organization");
  const dropped = await serialized(tableKey(location), async () => {
    const db = await connectLanceDb(location.uri);
    try {
      if (!(await db.tableNames()).includes(location.table)) return false;
      await db.dropTable(location.table);
      return true;
    } finally {
      db.close();
    }
  });
  ftsEnsured.delete(tableKey(location));
  await args.sql`delete from vector_index_tables where table_key = ${tableKey(location)}`;
  return dropped;
}

// --- the port the graph store and the stage write through --------------------------------------------------------------

/** What graph enrichment needs from the table: reconcile touched nodes, replace the communities. */
export interface KgSearchIndex {
  syncNodes(scope: { orgId: string; projectId: string }, nodeIds: readonly string[]): Promise<void>;
  replaceCommunities(scope: { orgId: string; projectId: string }): Promise<void>;
}

/**
 * Runs a derived-index write that must not fail the graph write it follows: the extraction was paid for and its
 * Postgres rows are committed, and a retry would skip a document already extracted. A failure is logged with its
 * project (never its text) and reported as false; `reconcileProjectKgSearch` repairs the table.
 * An abort is rethrown.
 */
export async function kgSearchBestEffort(label: string, scope: { projectId: string }, work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    console.warn(`[kg-search] ${label} failed project=${scope.projectId} error=${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return false;
  }
}

/** The LanceDB-backed index. `root` defaults to the deployment's LanceDB root. */
export function lanceKgSearchIndex(sql: Client, options: { root?: string; signal?: AbortSignal } = {}): KgSearchIndex {
  return {
    async syncNodes(scope, nodeIds) {
      await syncProjectKgNodes({ sql, ...scope, nodeIds, root: options.root, signal: options.signal });
    },
    async replaceCommunities(scope) {
      await replaceProjectKgCommunities({ sql, ...scope, root: options.root, signal: options.signal });
    },
  };
}
