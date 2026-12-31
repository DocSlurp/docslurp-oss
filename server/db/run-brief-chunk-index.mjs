#!/usr/bin/env node
// Builds document_chunks_run_doc_page_idx concurrently on live databases before migration
// 20261230T0848_document_chunks_run_doc_page_idx.sql runs (preventing ShareLock stalls on document_chunks):
//
//   node server/db/run-brief-chunk-index.mjs [--status] [--dry-run]
import { createRequire } from "node:module";
import { buildSettings, directDatabaseUrl } from "./folded-search-index.mjs";

export const INDEX_NAME = "document_chunks_run_doc_page_idx";
const BUILD_LOCK_KEY = 7_142_771_003; // distinct from migrate.mjs and folded-search-index.mjs

/**
 * Inspects exact catalog validity for `document_chunks_run_doc_page_idx`:
 * requires table `public.document_chunks`, access method `btree`, `indisvalid AND indisready`,
 * no partial predicate (`indpred IS NULL`), no expressions (`indexprs IS NULL`), and exact
 * ordered key columns `(run_id, document_id, page_number)`.
 */
export async function briefChunkIndexState(client) {
  const { rows } = await client.query(
    `select
       i.indisvalid and i.indisready as ready,
       not i.indisunique as non_unique,
       am.amname as method,
       i.indpred is null as non_partial,
       i.indexprs is null as plain_columns,
       (
         select array_agg(a.attname::text order by ord)
         from unnest(i.indkey::int2[]) with ordinality as k(attnum, ord)
         join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
         where ord <= i.indnkeyatts
       ) as keys,
       pg_relation_size(i.indexrelid) as bytes
     from pg_index i
     join pg_class c on c.oid = i.indexrelid
     join pg_class t on t.oid = i.indrelid
     join pg_namespace n on n.oid = t.relnamespace
     join pg_am am on am.oid = c.relam
     where c.oid = to_regclass($1)
       and n.nspname = 'public'
       and t.relname = 'document_chunks'`,
    [`public.${INDEX_NAME}`],
  );
  if (rows.length === 0) return { state: "missing", bytes: 0, keys: [] };
  const row = rows[0];
  const keys = Array.isArray(row.keys) ? row.keys : [];
  const exactKeys =
    keys.length === 3 &&
    keys[0] === "run_id" &&
    keys[1] === "document_id" &&
    keys[2] === "page_number";
  const matchesDefinition =
    row.non_unique === true &&
    row.method === "btree" &&
    row.non_partial === true &&
    row.plain_columns === true &&
    exactKeys;
  // Check definition BEFORE readiness so an interrupted build of an unrelated UNIQUE/partial/wrong-key
  // index is classified as `mismatched` and never auto-dropped by repair.
  if (!matchesDefinition) {
    return { state: "mismatched", bytes: Number(row.bytes), keys };
  }
  return { state: row.ready === true ? "valid" : "invalid", bytes: Number(row.bytes), keys };
}

export async function ensureBriefChunkIndex(
  client,
  { settings = buildSettings(), log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dryRun = false } = {},
) {
  const { rows: [tbl] } = await client.query("select to_regclass('public.document_chunks') is not null as present");
  if (!tbl?.present) throw new Error("public.document_chunks does not exist");
  const { rows: [{ locked }] } = await client.query("select pg_try_advisory_lock($1) as locked", [BUILD_LOCK_KEY]);
  if (!locked) {
    const current = await briefChunkIndexState(client);
    log(`[brief-chunk-index] another build holds the lock (current state=${current.state})`);
    return { action: "busy", ready: current.state === "valid", state: current.state };
  }
  try {
    for (let attempt = 1; ; attempt += 1) {
      const before = await briefChunkIndexState(client);
      if (before.state === "valid") {
        log(`[brief-chunk-index] ${INDEX_NAME} is valid (${before.bytes} bytes); nothing to do`);
        return { action: "present", ready: true, bytes: before.bytes };
      }
      if (before.state === "mismatched") {
        throw new Error(
          `${INDEX_NAME} exists with an unexpected definition (e.g. UNIQUE, partial, or wrong keys); refusing to drop automatically — operator review required`,
        );
      }
      if (dryRun) {
        log(`[brief-chunk-index] dry run: ${INDEX_NAME} is ${before.state}`);
        return { action: "dry-run", ready: false, state: before.state };
      }
      try {
        await client.query("begin");
        try {
          await client.query(`set local lock_timeout = '${settings.lockTimeoutMs}ms'`);
          await client.query("lock table public.document_chunks in share update exclusive mode");
          await client.query("commit");
        } catch (error) {
          await client.query("rollback").catch(() => {});
          throw error;
        }
        await client.query("set lock_timeout = 0");
        await client.query("set statement_timeout = 0");
        await client.query("select set_config('maintenance_work_mem', $1, false)", [settings.maintenanceWorkMem]);
        // Re-check catalog definition and readiness AFTER waiting on the table lock so an independent
        // DDL that finished or installed a mismatched/UNIQUE index during the wait is never dropped.
        const current = await briefChunkIndexState(client);
        if (current.state === "valid") {
          log(`[brief-chunk-index] ${INDEX_NAME} became valid (${current.bytes} bytes); nothing to do`);
          return { action: "present", ready: true, bytes: current.bytes };
        }
        if (current.state === "mismatched") {
          throw new Error(
            `${INDEX_NAME} exists with an unexpected definition (e.g. UNIQUE, partial, or wrong keys); refusing to drop automatically — operator review required`,
          );
        }
        if (current.state === "invalid") {
          log(`[brief-chunk-index] dropping interrupted invalid build ${INDEX_NAME}`);
          await client.query(`drop index concurrently if exists public.${INDEX_NAME}`);
        }
        const started = Date.now();
        log(`[brief-chunk-index] building ${INDEX_NAME} concurrently (attempt ${attempt}/${settings.attempts})`);
        await client.query(
          `create index concurrently if not exists ${INDEX_NAME} on public.document_chunks (run_id, document_id, page_number)`,
        );
        const after = await briefChunkIndexState(client);
        if (after.state !== "valid") throw new Error(`${INDEX_NAME} is ${after.state} after build`);
        log(`[brief-chunk-index] built ${INDEX_NAME}: ${after.bytes} bytes in ${Date.now() - started}ms`);
        return { action: "built", ready: true, bytes: after.bytes, ms: Date.now() - started };
      } catch (error) {
        const retryable = error?.code === "55P03" || error?.code === "40P01";
        log(`[brief-chunk-index] attempt ${attempt} failed: ${error?.message ?? error}`);
        if (!retryable || attempt >= settings.attempts) throw error;
        await sleep(settings.retryDelayMs);
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock($1)", [BUILD_LOCK_KEY]).catch(() => {});
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const require = createRequire(import.meta.url);
  const { Client } = require("pg");
  const client = new Client({ connectionString: directDatabaseUrl(url) });
  await client.connect();
  try {
    if (process.argv.includes("--status")) {
      const state = await briefChunkIndexState(client);
      console.log(`[brief-chunk-index] ${INDEX_NAME}: ${state.state}${state.state === "missing" ? "" : ` (${state.bytes} bytes)`}`);
      if (state.state !== "valid") process.exitCode = 1;
      return;
    }
    const result = await ensureBriefChunkIndex(client, { dryRun: process.argv.includes("--dry-run") });
    if (result.ready !== true) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    console.error(`[brief-chunk-index] failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
