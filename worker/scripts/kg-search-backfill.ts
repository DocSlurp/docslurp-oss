/**
 * Knowledge-graph search backfill from a checkout; see src/stages/kg-search-backfill-cli.ts.
 * In the worker image run `node worker/dist/stages/kg-search-backfill-cli.js` instead.
 *
 *   DATABASE_URL=… LANCEDB_URI=… pnpm --filter @docslurp/worker exec tsx scripts/kg-search-backfill.ts \
 *     (--project <id> | --org <id> | --all) [--dry-run]
 */
import "../src/stages/kg-search-backfill-cli.js";
