#!/usr/bin/env node
// Builds document_chunks_run_doc_page_idx concurrently on live databases before migration
// 20261230T0848_document_chunks_run_doc_page_idx.sql runs (preventing ShareLock stalls on document_chunks):
//
//   node server/db/run-brief-chunk-index.mjs [--status] [--dry-run]
import { createRequire } from "node:module";
import { buildSettings, directDatabaseUrl } from "./folded-search-index.mjs";

export const INDEX_NAME = "document_chunks_run_doc_page_idx";
const BUILD_LOCK_KEY = 7_142_771_003; // distinct from migrate.mjs and folded-search-index.mjs

export async function briefChunkIndexState(client) {
  const { rows } = await client.query(
    `select i.indisvalid and i.indisready as valid,
       pg_get_indexdef(i.indexrelid) as def,
       pg_relation_size(i.indexrelid) as bytes
     from pg_index i
     join pg_class t on t.oid = i.indrelid
     join pg_namespace n on n.oid = t.relnamespace
     where i.indexrelid = to_regclass($1)
       and n.nspname = 'public'
       and t.relname = 'document_chunks'`,
    [`public.${INDEX_NAME}`],
  );
  if (rows.length === 0) return { state: "missing", bytes: 0, def: null };
  const valid = rows[0].valid === true && /\(run_id,\s*document_id,\s*page_number\)/i.test(rows[0].def ?? "");
  return { state: valid ? "valid" : "invalid", bytes: Number(rows[0].bytes), def: rows[0].def };
}

export async function ensureBriefChunkIndex(
  client,
  { settings = buildSettings(), log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dryRun = false } = {},
) {
  const { rows: [tbl] } = await client.query("select to_regclass('public.document_chunks') is not null as present");
  if (!tbl?.present) throw new Error("public.document_chunks does not exist");
  const { rows: [{ locked }] } = await client.query("select pg_try_advisory_lock($1) as locked", [BUILD_LOCK_KEY]);
  if (!locked) {
    log(`[brief-chunk-index] another build holds the lock; nothing to do`);
    return { action: "busy" };
  }
  try {
    for (let attempt = 1; ; attempt += 1) {
      const before = await briefChunkIndexState(client);
      if (before.state === "valid") {
        log(`[brief-chunk-index] ${INDEX_NAME} is valid (${before.bytes} bytes); nothing to do`);
        return { action: "present", bytes: before.bytes };
      }
      if (dryRun) {
        log(`[brief-chunk-index] dry run: ${INDEX_NAME} is ${before.state}`);
        return { action: "dry-run", state: before.state };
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
        if (before.state === "invalid") {
          log(`[brief-chunk-index] dropping invalid ${INDEX_NAME}`);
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
        return { action: "built", bytes: after.bytes, ms: Date.now() - started };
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
      return;
    }
    await ensureBriefChunkIndex(client, { dryRun: process.argv.includes("--dry-run") });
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
