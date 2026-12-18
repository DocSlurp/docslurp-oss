/**
 * Backfill or repair the per-project knowledge-graph search tables (`kg_search`) from Postgres. See
 * src/stages/kg-search-backfill.ts.
 *
 *   DATABASE_URL=… LANCEDB_URI=… node worker/dist/stages/kg-search-backfill-cli.js \
 *     (--project <id> | --org <id> | --all) [--dry-run]
 *
 * (compiled into the worker image; from a checkout, `pnpm --filter @docslurp/worker exec tsx
 * scripts/kg-search-backfill.ts …` runs the same code). Safe to rerun. Exits 1 when any project failed.
 */
import postgres from "postgres";

import { backfillKgSearch, type KgSearchBackfillScope } from "./kg-search-backfill.js";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const projectId = arg("project");
const orgId = arg("org");
const all = process.argv.includes("--all");
if ([projectId, orgId, all || undefined].filter(Boolean).length !== 1) throw new Error("pass exactly one of --project <id>, --org <id> or --all");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const scope: KgSearchBackfillScope = projectId ? { projectId } : orgId ? { orgId } : { all: true };
const sql = postgres(process.env.DATABASE_URL, { max: 2, prepare: false, onnotice: () => {} });
let results: Awaited<ReturnType<typeof backfillKgSearch>> = [];
try {
  results = await backfillKgSearch({ sql, scope, dryRun: process.argv.includes("--dry-run") });
} finally {
  await sql.end({ timeout: 5 });
}
const failed = results.filter((result) => result.error);
console.log(`[kg-search-backfill] done projects=${results.length}`
  + ` nodes=${results.reduce((sum, result) => sum + result.nodesUpserted, 0)}`
  + ` communities=${results.reduce((sum, result) => sum + result.communitiesUpserted, 0)} failed=${failed.length}`);
if (failed.length > 0) process.exitCode = 1;
