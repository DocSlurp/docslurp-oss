import type { Sql } from "postgres";

import { reconcileProjectKgSearch } from "./lancedb-kg-search.js";

/**
 * Backfill and repair of the per-project `kg_search` tables (lancedb-kg-search.ts): for every project that has a
 * knowledge graph in Postgres, rewrites every node and community row from Postgres, removes rows whose entity is
 * gone and ensures the full-text index. Run it for every graph project after the rollout, before any reader relies on
 * the table, and again for a project whose best-effort sync logged a failure. Safe to rerun; read-only on Postgres
 * apart from the tables' maintenance bookkeeping. One project's failure is reported and the rest continue.
 */
export type KgSearchBackfillResult = {
  orgId: string;
  projectId: string;
  nodesUpserted: number;
  nodesDeleted: number;
  communitiesUpserted: number;
  communitiesDeleted: number;
  error?: string;
};

export type KgSearchBackfillScope = { projectId: string } | { orgId: string } | { all: true };

export async function backfillKgSearch(args: {
  sql: Sql<Record<string, unknown>>;
  scope: KgSearchBackfillScope;
  root?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<KgSearchBackfillResult[]> {
  const { sql, scope } = args;
  const log = args.log ?? ((line: string) => console.log(line));
  const projectFilter = "projectId" in scope
    ? sql`p.id = ${scope.projectId}`
    : "orgId" in scope ? sql`p.org_id = ${scope.orgId}` : sql`true`;
  const projects = await sql<{ id: string; org_id: string }[]>`
    select p.id, p.org_id from projects p
    where ${projectFilter}
      and (exists (select 1 from kg_nodes n where n.project_id = p.id)
        or exists (select 1 from kg_communities c where c.project_id = p.id))
    order by p.org_id, p.id
  `;
  const results: KgSearchBackfillResult[] = [];
  for (const project of projects) {
    args.signal?.throwIfAborted();
    const base = { orgId: project.org_id, projectId: project.id, nodesUpserted: 0, nodesDeleted: 0, communitiesUpserted: 0, communitiesDeleted: 0 };
    if (args.dryRun) {
      log(`[kg-search-backfill] would reconcile org=${project.org_id} project=${project.id}`);
      results.push(base);
      continue;
    }
    try {
      const reconciled = await reconcileProjectKgSearch({ sql, orgId: project.org_id, projectId: project.id, root: args.root, signal: args.signal });
      const result = {
        ...base,
        nodesUpserted: reconciled.nodes.upserted,
        nodesDeleted: reconciled.nodes.deleted,
        communitiesUpserted: reconciled.communities.upserted,
        communitiesDeleted: reconciled.communities.deleted,
      };
      log(`[kg-search-backfill] org=${project.org_id} project=${project.id} nodes=${result.nodesUpserted} nodes_removed=${result.nodesDeleted}`
        + ` communities=${result.communitiesUpserted} communities_removed=${result.communitiesDeleted}`);
      results.push(result);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      const message = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
      log(`[kg-search-backfill] FAILED org=${project.org_id} project=${project.id}: ${message}`);
      results.push({ ...base, error: message });
    }
  }
  return results;
}
