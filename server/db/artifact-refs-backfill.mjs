#!/usr/bin/env node
// Online maintenance for the file proxy's owner lookup (migrations 20261217T2100-2106). Run it as the owner role (the
// role that owns the tables and runs migrations), never as docslurp_app or docslurp_worker: it refuses otherwise. It
// connects to MIGRATION_DATABASE_URL when set, else DATABASE_URL.
//
//   node server/db/artifact-refs-backfill.mjs --indexes [--dry-run]   # before the migration, on a large database
//   node server/db/artifact-refs-backfill.mjs [--dry-run]             # after the migration: record older runs' refs
//   node server/db/artifact-refs-backfill.mjs --status
//
// --indexes builds the three indexes the migrations create on existing tables (documents_source_key_idx,
// documents_withheld_artifact_uris_idx, project_runs_storage_prefix_idx) with CREATE INDEX CONCURRENTLY, the same way
// folded-search-index.mjs builds its index: a session advisory lock (a second build exits), a bounded probe lock
// (lock_timeout) before each attempt, then an unbounded concurrent build that never blocks reads or writes, and an
// INVALID index (an interrupted build) dropped and rebuilt. The migrations then find each index and do nothing
// (CREATE INDEX IF NOT EXISTS); the pre-deploy check (predeploy-check.mjs) blocks a deploy on a large table whose
// index is missing or invalid.
//
// The default (backfill) records document_artifact_refs for runs created before the migration
// (project_runs.artifact_refs_backfilled_at is null), one run at a time, in short transactions of at most
// ARTIFACT_REFS_BATCH (default 2000) slots or stage outputs each: each batch takes FOR SHARE on its run row only for
// its own few milliseconds (a checkpoint of that run waits for at most one batch), inserts with ON CONFLICT DO NOTHING
// (rows the write path already recorded stay as they are), and keeps to the document's organization and project (a
// document with no organization gets none, as on the write path). A run is marked once both its slots and its stage
// outputs are done; the file proxy reads references only once none is left (and DOCSLURP_FILE_PROXY_ARTIFACT_REFS is
// on). Resumable: an interrupted run is redone from its first batch (the inserts are idempotent). A lock
// timeout or deadlock retries the batch.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildSettings, directDatabaseUrl } from "./folded-search-index.mjs";

const LOCK_KEY = 7_142_771_017; // distinct from the migrator's and the folded index's keys

/** The indexes built here, exactly as the migrations define them (the migrations then find them present). */
export const FILE_PROXY_INDEXES = [
  { name: "documents_source_key_idx", table: "documents", definition: "on public.documents (source_key)" },
  {
    name: "documents_withheld_artifact_uris_idx",
    table: "documents",
    definition: "on public.documents using gin ((metadata -> 'pii' -> 'withheldArtifactUris')) where jsonb_typeof(metadata -> 'pii' -> 'withheldArtifactUris') = 'array'",
  },
  { name: "project_runs_storage_prefix_idx", table: "project_runs", definition: "on public.project_runs (storage_prefix) where storage_prefix is not null" },
];

/** Pure: backfill batch settings, from env. */
export function backfillSettings(env = process.env) {
  const int = (value, fallback) => (Number.isFinite(Number.parseInt(value ?? "", 10)) ? Number.parseInt(value, 10) : fallback);
  return {
    batch: Math.min(5_000, Math.max(100, int(env.ARTIFACT_REFS_BATCH, 2_000))),
    pauseMs: Math.max(0, int(env.ARTIFACT_REFS_PAUSE_MS, 20)),
    lockTimeoutMs: int(env.ARTIFACT_REFS_LOCK_TIMEOUT_MS, 2_000),
    attempts: Math.max(1, int(env.ARTIFACT_REFS_ATTEMPTS, 6)),
    analyzeEvery: Math.max(10_000, int(env.ARTIFACT_REFS_ANALYZE_EVERY, 500_000)),
  };
}

/** Each index's state: "missing", "valid" or "invalid", with its size. */
export async function fileProxyIndexStates(client) {
  const { rows } = await client.query(
    `select want.name, i.indexrelid is not null as present, coalesce(i.indisvalid and i.indisready, false) as valid,
       coalesce(pg_relation_size(i.indexrelid), 0) as bytes
     from unnest($1::text[]) as want(name) left join pg_index i on i.indexrelid = to_regclass('public.' || want.name)`,
    [FILE_PROXY_INDEXES.map((index) => index.name)],
  );
  return Object.fromEntries(rows.map((row) => [row.name, { state: !row.present ? "missing" : row.valid ? "valid" : "invalid", bytes: Number(row.bytes) }]));
}

async function withLock(client, log, run) {
  const { rows: [{ locked }] } = await client.query("select pg_try_advisory_lock($1) as locked", [LOCK_KEY]);
  if (!locked) {
    log("[artifact-refs] another run holds the lock; nothing to do");
    return { action: "busy" };
  }
  try {
    return await run();
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  }
}

const retryable = (error) => error?.code === "55P03" || error?.code === "40P01";

/**
 * Refuses to run as anything but the owner of the tables it builds indexes on or analyzes (the migration role):
 * docslurp_app or docslurp_worker would fail half-way or skip work. Production: an owner URL in MIGRATION_DATABASE_URL.
 */
export async function assertTableOwner(client, tables) {
  const { rows } = await client.query(
    `select t.name, c.oid is not null as present, coalesce(pg_has_role(current_user, c.relowner, 'USAGE'), false) as owner, current_user as role
     from unnest($1::text[]) as t(name) left join pg_class c on c.oid = to_regclass('public.' || t.name)`,
    [tables],
  );
  const notOwned = rows.filter((row) => row.present && !row.owner).map((row) => row.name);
  if (notOwned.length > 0) {
    throw new Error(`role ${rows[0].role} does not own ${notOwned.join(", ")}: run as the migration (owner) role, never as docslurp_app or docslurp_worker`);
  }
}

export async function ensureFileProxyIndexes(client, { settings = buildSettings(), log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dryRun = false } = {}) {
  await assertTableOwner(client, [...new Set(FILE_PROXY_INDEXES.map((index) => index.table))]);
  return withLock(client, log, async () => {
    const results = {};
    for (const { name, table, definition } of FILE_PROXY_INDEXES) {
      for (let attempt = 1; ; attempt += 1) {
        const before = (await fileProxyIndexStates(client))[name];
        if (before.state === "valid") {
          results[name] = { action: "present", bytes: before.bytes };
          break;
        }
        if (dryRun) {
          log(`[artifact-refs] dry run: ${name} is ${before.state}; would ${before.state === "invalid" ? "drop and " : ""}build it`);
          results[name] = { action: "dry-run", state: before.state };
          break;
        }
        try {
          await client.query("begin");
          try {
            await client.query(`set local lock_timeout = '${settings.lockTimeoutMs}ms'`);
            await client.query(`lock table public.${table} in share update exclusive mode`);
            await client.query("commit");
          } catch (error) {
            await client.query("rollback").catch(() => {});
            throw error;
          }
          await client.query("set lock_timeout = 0");
          await client.query("set statement_timeout = 0");
          await client.query("select set_config('maintenance_work_mem', $1, false)", [settings.maintenanceWorkMem]);
          if (before.state === "invalid") await client.query(`drop index concurrently if exists public.${name}`);
          const started = Date.now();
          log(`[artifact-refs] building ${name} concurrently (attempt ${attempt}/${settings.attempts})`);
          await client.query(`create index concurrently if not exists ${name} ${definition}`);
          const after = (await fileProxyIndexStates(client))[name];
          if (after.state !== "valid") throw new Error(`${name} is ${after.state} after the build`);
          log(`[artifact-refs] built ${name}: ${after.bytes} bytes in ${Date.now() - started}ms`);
          results[name] = { action: "built", bytes: after.bytes, ms: Date.now() - started };
          break;
        } catch (error) {
          log(`[artifact-refs] ${name} attempt ${attempt} failed: ${error?.message ?? error}`);
          if (!retryable(error) || attempt >= settings.attempts) throw error;
          await sleep(settings.retryDelayMs);
        }
      }
    }
    return { action: "done", indexes: results };
  });
}

/** Runs still to backfill and the refs recorded so far. */
export async function backfillStatus(client) {
  const { rows: [row] } = await client.query(
    `select (select count(*) from project_runs where artifact_refs_backfilled_at is null)::bigint as pending_runs,
       (select c.reltuples::bigint from pg_class c where c.oid = 'public.document_artifact_refs'::regclass) as refs_estimate,
       pg_total_relation_size('public.document_artifact_refs') as refs_bytes`,
  );
  return { pendingRuns: Number(row.pending_runs), refsEstimate: Number(row.refs_estimate), refsBytes: Number(row.refs_bytes) };
}

// One batch of a run's slots, by key after `after`; returns the last key read (null at the end) and rows inserted.
const SLOT_BATCH = `
  with run as materialized (
    select r.id, r.org_id, r.project_id, case when jsonb_typeof(r.artifacts) = 'object' then r.artifacts else '{}'::jsonb end as artifacts
    from project_runs r where r.id = $1 for share
  ),
  page as materialized (
    select artifact.key, artifact.value from run cross join lateral jsonb_each_text(run.artifacts) as artifact(key, value)
    where artifact.key > $2 order by artifact.key limit $3
  ),
  inserted as (
    insert into document_artifact_refs (document_id, slot, uri, run_id)
    select d.id, page.key, page.value, run.id
    from page cross join run
    join documents d on d.id = split_part(page.key, ':', 1) and d.org_id = run.org_id and d.project_id = run.project_id
    where strpos(page.key, ':') > 1 and left(page.value, 5) = 's3://'
    on conflict do nothing
    returning 1
  )
  select (select max(key) from page) as last, (select count(*) from page)::int as read, (select count(*) from inserted)::int as inserted`;

// One batch of a run's stage outputs, by (document, stage) after the cursor.
const STAGE_BATCH = `
  with run as materialized (select r.id, r.org_id, r.project_id from project_runs r where r.id = $1 for share),
  page as materialized (
    select s.document_id, s.stage_name, s.artifact_uri from document_run_stage_states s
    where s.run_id = $1 and (s.document_id, s.stage_name) > ($2, $3)
    order by s.document_id, s.stage_name limit $4
    -- Held to commit, as the run row is: a stage rewriting or deleting its output waits, and its trigger then marks the
    -- reference this batch recorded inactive (otherwise the batch could record a URI the stage just replaced, for good).
    for share of s
  ),
  inserted as (
    insert into document_artifact_refs (document_id, slot, uri, run_id)
    select d.id, 'stage:' || page.stage_name, page.artifact_uri, run.id
    from page cross join run
    join documents d on d.id = page.document_id and d.org_id = run.org_id and d.project_id = run.project_id
    where page.artifact_uri is not null and left(page.artifact_uri, 5) = 's3://'
    on conflict do nothing
    returning 1
  )
  select (select document_id from page order by document_id desc, stage_name desc limit 1) as last_document,
    (select stage_name from page order by document_id desc, stage_name desc limit 1) as last_stage,
    (select count(*) from page)::int as read, (select count(*) from inserted)::int as inserted`;

// One batch of a run's documents (by id after the cursor) whose own pii-detect completed on it (the document's current
// run, in the run's organization and project): their epoch, where none is set. The run row first, as every writer.
const EPOCH_BATCH = `
  with run as materialized (select r.id, r.org_id, r.project_id from project_runs r where r.id = $1 for share),
  page as materialized (
    select d.id from documents d cross join run
    where d.run_id = run.id and d.org_id = run.org_id and d.project_id = run.project_id and d.id > $2
    order by d.id limit $3
  ),
  updated as (
    update documents d set pii_epoch = coalesce(s.attempt_token, '')
    from page, document_run_stage_states s
    where d.id = page.id and d.run_id = $1 and s.run_id = $1 and s.document_id = d.id and s.stage_name = 'pii-detect'
      and s.status = 'completed' and d.pii_epoch is null
    returning 1
  )
  select (select max(id) from page) as last, (select count(*) from page)::int as read, (select count(*) from updated)::int as updated`;

async function inBatch(client, settings, sleep, text, params) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client.query("begin");
      await client.query(`set local lock_timeout = '${settings.lockTimeoutMs}ms'`);
      await client.query("set local statement_timeout = '60s'");
      const { rows: [row] } = await client.query(text, params);
      await client.query("commit");
      return row;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      if (!retryable(error) || attempt >= settings.attempts) throw error;
      await sleep(settings.pauseMs * attempt + 100);
    }
  }
}

export async function backfillArtifactRefs(client, { settings = backfillSettings(), log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dryRun = false, maxRuns = Infinity } = {}) {
  const { rows: [present] } = await client.query(
    `select to_regclass('public.document_artifact_refs') is not null as refs,
       exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'project_runs'
         and column_name = 'artifact_refs_backfilled_at') as marker`,
  );
  if (!present.refs || !present.marker) throw new Error("document_artifact_refs or project_runs.artifact_refs_backfilled_at is missing: apply the migrations first (pnpm db:migrate)");
  if (dryRun) {
    const status = await backfillStatus(client);
    log(`[artifact-refs] dry run: ${status.pendingRuns} runs to backfill`);
    return { action: "dry-run", ...status };
  }
  await assertTableOwner(client, ["document_artifact_refs", "project_runs"]);
  return withLock(client, log, async () => {
    const started = Date.now();
    let runs = 0;
    let inserted = 0;
    let sinceAnalyze = 0;
    let cursor = "";
    while (runs < maxRuns) {
      const { rows: page } = await client.query(
        "select id from project_runs where artifact_refs_backfilled_at is null and id > $1 order by id limit 100", [cursor]);
      if (page.length === 0) break;
      for (const { id } of page) {
        if (runs >= maxRuns) break;
        cursor = id;
        let after = "";
        for (;;) {
          const row = await inBatch(client, settings, sleep, SLOT_BATCH, [id, after, settings.batch]);
          inserted += row.inserted;
          sinceAnalyze += row.inserted;
          if (row.read < settings.batch || row.last === null) break;
          after = row.last;
          if (settings.pauseMs) await sleep(settings.pauseMs);
        }
        let stageCursor = ["", ""];
        for (;;) {
          const row = await inBatch(client, settings, sleep, STAGE_BATCH, [id, ...stageCursor, settings.batch]);
          inserted += row.inserted;
          sinceAnalyze += row.inserted;
          if (row.read < settings.batch || row.last_document === null) break;
          stageCursor = [row.last_document, row.last_stage];
          if (settings.pauseMs) await sleep(settings.pauseMs);
        }
        // The PII epoch of each document whose own scan completed on this run (its current run) under an earlier release:
        // the file proxy reads it once the run is deleted (documents.pii_epoch; later scans set it as they complete).
        let epochAfter = "";
        for (;;) {
          const row = await inBatch(client, settings, sleep, EPOCH_BATCH, [id, epochAfter, settings.batch]);
          if (row.read < settings.batch || row.last === null) break;
          epochAfter = row.last;
          if (settings.pauseMs) await sleep(settings.pauseMs);
        }
        await inBatch(client, settings, sleep,
          "update project_runs set artifact_refs_backfilled_at = now() where id = $1 and artifact_refs_backfilled_at is null returning id", [id]);
        runs += 1;
        // Fresh statistics while the table grows from empty: the planner's choices for the delete trigger and the file
        // proxy depend on them.
        if (sinceAnalyze >= settings.analyzeEvery) {
          await client.query("analyze public.document_artifact_refs");
          sinceAnalyze = 0;
        }
        if (runs % 500 === 0) log(`[artifact-refs] ${runs} runs, ${inserted} refs, ${Math.round((Date.now() - started) / 1000)}s`);
      }
    }
    if (sinceAnalyze > 0) await client.query("analyze public.document_artifact_refs");
    log(`[artifact-refs] backfilled ${runs} runs: ${inserted} refs in ${Date.now() - started}ms`);
    return { action: "backfilled", runs, inserted, ms: Date.now() - started };
  });
}

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("MIGRATION_DATABASE_URL (the owner role) or DATABASE_URL is required");
  const require = createRequire(import.meta.url);
  const { Client } = require("pg");
  const client = new Client({ connectionString: directDatabaseUrl(url) });
  await client.connect();
  try {
    const dryRun = process.argv.includes("--dry-run");
    if (process.argv.includes("--status")) {
      console.log(JSON.stringify({ indexes: await fileProxyIndexStates(client), ...(await backfillStatus(client).catch(() => ({}))) }, null, 2));
      return;
    }
    if (process.argv.includes("--indexes")) await ensureFileProxyIndexes(client, { dryRun });
    else await backfillArtifactRefs(client, { dryRun });
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[artifact-refs] failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
