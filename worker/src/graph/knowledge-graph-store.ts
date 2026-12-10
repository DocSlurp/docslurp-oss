import { graphFallbackScope, projectTemplates } from "@docslurp/shared";
import type { Sql } from "postgres";

import { kgSearchBestEffort, lanceKgSearchIndex, type KgSearchIndex } from "../stages/lancedb-kg-search.js";
import { refreshProjectCommunities, type CommunityRefreshResult, type CommunitySummaryContext } from "./communities.js";
import { replaceDocumentGraph, type ReplaceDocumentGraphInput, type ReplaceDocumentGraphResult } from "./graph-store.js";
import type { GraphChunk } from "./extract.js";

/** Documents per page when a retry re-syncs the nodes of documents an earlier attempt extracted. */
const KG_SEARCH_DOCUMENT_BATCH = 500;

/** Store surface graph enrichment writes through (pipeline CheckpointStore.graph). */
export interface KnowledgeGraphStore {
  /** Current relational chunks; reused embedding artifacts can contain old document IDs. */
  loadDocumentGraphChunks(projectId: string, documentId: string): Promise<GraphChunk[]>;
  replaceDocumentGraph(input: ReplaceDocumentGraphInput): Promise<Pick<ReplaceDocumentGraphResult, "nodes" | "edges"> & { affectedNodeIds?: string[] }>;
  refreshProjectCommunities(args: {
    projectId: string;
    userId: string;
    runId: string | null;
    context: CommunitySummaryContext;
    /** The run's organization: the project's `kg_search` community rows are replaced under it once the swap commits. */
    orgId?: string | null;
  }): Promise<CommunityRefreshResult>;
  /**
   * Reconciles the project's `kg_search` rows for these nodes (the `affectedNodeIds` of document writes): surviving
   * nodes are upserted, deleted ones removed. Optional: a store without a keyword index has nothing to reconcile.
   * Best effort: a failure is logged, never thrown.
   */
  syncKgSearchNodes?(scope: { orgId: string | null; projectId: string }, nodeIds: readonly string[]): Promise<void>;
  /**
   * `syncKgSearchNodes` for the nodes these documents support. A retried run skips documents already extracted, whose
   * nodes an interrupted earlier attempt may have written to Postgres without reaching the keyword index.
   */
  syncKgSearchDocuments?(scope: { orgId: string | null; projectId: string }, documentIds: readonly string[]): Promise<void>;
  /** Documents already extracted with this config; a re-run (e.g. retrying failed Documents) skips them. */
  documentsWithGraph(projectId: string, configHash: string, documentIds: readonly string[]): Promise<Set<string>>;
  /** The project's own definition, used as scope when no domain is set; read only within the run's organization. */
  projectGraphScope(scope: { orgId: string | null; projectId: string }): Promise<string>;
}

/** The project knowledge graph in Postgres (kg_* tables, graph/graph-store.ts and graph/communities.ts). */
export class PostgresKnowledgeGraph implements KnowledgeGraphStore {
  private readonly kgSearch: KgSearchIndex | null;

  /**
   * `kgSearch` is the project's keyword index of graph entities and communities: the LanceDB `kg_search` table by
   * default (under the deployment's LanceDB root), another index when given, none with `null`.
   */
  constructor(private readonly sql: Sql<Record<string, unknown>>, options: { kgSearch?: KgSearchIndex | null } = {}) {
    this.kgSearch = options.kgSearch === undefined ? lanceKgSearchIndex(sql) : options.kgSearch;
  }

  /** Read graph evidence from current document rows, never reused artifact identities. */
  async loadDocumentGraphChunks(projectId: string, documentId: string): Promise<GraphChunk[]> {
    const rows = await this.sql<{ id: string; text: string; page_number: number | null }[]>`
      select c.id, c.text, c.page_number
      from document_chunks c join documents d on d.id = c.document_id
      where c.document_id = ${documentId} and d.project_id = ${projectId}
      order by c.chunk_index
    `;
    return rows.map((row) => ({ id: row.id, text: row.text, pageNumber: row.page_number }));
  }

  async replaceDocumentGraph(input: ReplaceDocumentGraphInput): Promise<ReplaceDocumentGraphResult> {
    return await replaceDocumentGraph(this.sql, input);
  }

  async syncKgSearchNodes(scope: { orgId: string | null; projectId: string }, nodeIds: readonly string[]): Promise<void> {
    if (!this.kgSearch || nodeIds.length === 0) return;
    // No organization, no tenant boundary to write inside: nothing is indexed (and nothing is guessed).
    if (!scope.orgId) return;
    const { orgId, projectId } = { orgId: scope.orgId, projectId: scope.projectId };
    const index = this.kgSearch;
    await kgSearchBestEffort("node sync", { projectId }, () => index.syncNodes({ orgId, projectId }, nodeIds));
  }

  /**
   * Re-syncs the nodes the given documents support. Documents are read in pages (bounded `any()` lists and memory,
   * one sync per page) and a node shared by several pages is synced once.
   */
  async syncKgSearchDocuments(scope: { orgId: string | null; projectId: string }, documentIds: readonly string[]): Promise<void> {
    if (!this.kgSearch || !scope.orgId || documentIds.length === 0) return;
    const unique = [...new Set(documentIds)];
    const synced = new Set<string>();
    for (let index = 0; index < unique.length; index += KG_SEARCH_DOCUMENT_BATCH) {
      const ids = this.sql.array(unique.slice(index, index + KG_SEARCH_DOCUMENT_BATCH));
      const rows = await this.sql<{ node_id: string }[]>`
        select ce.node_id from chunk_entities ce
        join document_chunks c on c.id = ce.chunk_id
        where c.document_id = any(${ids}) and ce.project_id = ${scope.projectId}
        union
        select e.source_node_id from kg_edge_evidence ev join kg_edges e on e.id = ev.edge_id
        where ev.document_id = any(${ids}) and ev.project_id = ${scope.projectId}
        union
        select e.target_node_id from kg_edge_evidence ev join kg_edges e on e.id = ev.edge_id
        where ev.document_id = any(${ids}) and ev.project_id = ${scope.projectId}
      `;
      const fresh = rows.map((row) => row.node_id).filter((id) => !synced.has(id));
      for (const id of fresh) synced.add(id);
      await this.syncKgSearchNodes(scope, fresh);
    }
  }

  /** Documents whose graph was already extracted with this config (a re-run skips them). */
  async documentsWithGraph(projectId: string, configHash: string, documentIds: readonly string[]): Promise<Set<string>> {
    if (documentIds.length === 0) return new Set();
    const rows = await this.sql<{ document_id: string }[]>`
      select document_id from kg_document_state
      where project_id = ${projectId} and config_hash = ${configHash}
        and document_id = any(${this.sql.array([...documentIds])})
    `;
    return new Set(rows.map((row) => row.document_id));
  }

  async refreshProjectCommunities(args: {
    projectId: string;
    userId: string;
    runId: string | null;
    context: CommunitySummaryContext;
    orgId?: string | null;
  }): Promise<CommunityRefreshResult> {
    const { orgId, ...rest } = args;
    return await refreshProjectCommunities({
      sql: this.sql,
      ...rest,
      ...(this.kgSearch && orgId ? { kgSearch: { orgId, index: this.kgSearch } } : {}),
    });
  }

  async projectGraphScope(scope: { orgId: string | null; projectId: string }): Promise<string> {
    const [project] = await this.sql<{ name: string; template_key: string | null }[]>`
      select name, template_key from projects where id = ${scope.projectId} and org_id = ${scope.orgId}
    `;
    if (!project) return "Project";
    return graphFallbackScope({
      name: project.name,
      templateDescription: projectTemplates.find((template) => template.key === project.template_key)?.description,
    });
  }
}
