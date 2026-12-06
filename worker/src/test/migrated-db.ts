import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

import { testMigrationPath } from "./migration-path.js";

const MIGRATION_NAME = /^(?:\d{4}|2\d{7}T\d{4})_[a-z0-9][a-z0-9_]*$/;

/**
 * The migration tags (file names without .sql) in the order they apply: plain name order, the numbered files before
 * the UTC-timestamp ones. server/db/migration-runner.mjs is the production runner and owns the naming rules; this
 * helper only reads the same directory the same way.
 */
export function readMigrationTags(): string[] {
  return readdirSync(testMigrationPath(), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name.slice(0, -".sql".length))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Tags whose names the production runner would refuse to list. */
export function migrationNameProblems(tags: string[]): string[] {
  return tags.filter((tag) => !MIGRATION_NAME.test(tag)).map((tag) => `${tag}: expected NNNN_name (frozen) or YYYYMMDDTHHMM_name`);
}

/** A tag, or its name without the number or timestamp prefix. */
function findTag(tags: string[], name: string): number {
  return tags.findIndex((tag) => tag === name || tag.replace(/^\d+(?:T\d+)?_/, "") === name);
}

/**
 * One transaction per migration, as production applies them
 * (server/db/migration-runner.mjs): a lock a migration takes is released when
 * that migration commits, and a SET LOCAL or an ON COMMIT DROP temp table ends
 * with it.
 */
export async function applyMigration(db: PGlite, tag: string): Promise<void> {
  const sql = readFileSync(testMigrationPath(`${tag}.sql`), "utf8");
  await db.transaction(async (tx) => {
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.exec(statement);
    }
  });
}

const LEDGER = `create schema if not exists docslurp_migrations;
  create table if not exists docslurp_migrations.applied (filename text primary key, sha256 text not null,
    applied_at timestamptz not null default now(), source text not null default 'runner')`;

/** Record tags in the runner's ledger (same shape as migration-runner.mjs), so code that reads it sees a real database. */
async function recordApplied(db: PGlite, tags: string[]): Promise<void> {
  await db.exec(LEDGER);
  for (const tag of tags) {
    await db.query("insert into docslurp_migrations.applied (filename, sha256, source) values ($1, '', 'test') on conflict do nothing", [`${tag}.sql`]);
  }
}

/** Apply `tags` to a fresh in-memory database and record them in the ledger. */
async function migrateFromZero(tags: string[]): Promise<PGlite> {
  const db = new PGlite({ extensions: { pgcrypto } });
  for (const tag of tags) await applyMigration(db, tag);
  await recordApplied(db, tags);
  return db;
}

/**
 * An in-memory Postgres (PGlite) built exactly as every real database is: by
 * applying server/db/migrations in name order and recording each file in
 * docslurp_migrations.applied. server/db/migrations is the only schema source;
 * there is no committed snapshot to drift from it.
 *
 * Without `stopBefore`, the database loads from a data-dir dump of that same
 * build (see `migratedSnapshot`): the first caller in a test run applies every
 * migration and dumps the result, keyed by the sha256 of every migration file and
 * of this harness, and later callers load the dump (well under a second, against
 * seconds to migrate). The dump lives outside Git and is rebuilt whenever a
 * migration changes, so it cannot drift either.
 * DOCSLURP_TEST_PGLITE_SNAPSHOT=off migrates from zero every time.
 *
 * `stopBefore` (a migration tag or its unprefixed name, e.g.
 * "usage_event_tenant_columns") stops before that migration, so a test can
 * seed rows in the older shape and apply the rest with
 * `applyRemainingMigrations` to check a backfill. It always migrates from zero.
 */
export async function createMigratedDatabase(options: { stopBefore?: string } = {}): Promise<PGlite> {
  const tags = readMigrationTags();
  const problems = migrationNameProblems(tags);
  if (problems.length > 0) throw new Error(`server/db/migrations has invalid file names:\n${problems.join("\n")}`);
  if (options.stopBefore === undefined && snapshotsEnabled()) {
    const snapshot = await migratedSnapshot(tags);
    if (snapshot) {
      const db = new PGlite({ extensions: { pgcrypto }, loadDataDir: snapshot.blob });
      try {
        await db.waitReady;
        return db;
      } catch (error) {
        // A dump that does not load (truncated by a full disk, say) is dropped, so the next run rebuilds it.
        console.warn(`[migrated-db] migrated snapshot ${snapshot.file} did not load; migrating from zero: ${String(error)}`);
        await db.close().catch(() => {});
        rmQuiet(snapshot.file);
        snapshotMemo = undefined;
      }
    }
    return migrateFromZero(tags);
  }
  const stop = options.stopBefore ? findTag(tags, options.stopBefore) : tags.length;
  if (stop < 0) throw new Error(`Unknown migration ${options.stopBefore}`);
  return migrateFromZero(tags.slice(0, stop));
}
/** Apply the migrations from `from` (a tag or its unprefixed name) onwards. */
export async function applyRemainingMigrations(db: PGlite, from: string): Promise<void> {
  const tags = readMigrationTags();
  const start = findTag(tags, from);
  if (start < 0) throw new Error(`Unknown migration ${from}`);
  for (const tag of tags.slice(start)) await applyMigration(db, tag);
  await recordApplied(db, tags.slice(start));
}

// ---------------------------------------------------------------------------------------------------------------------
// Migrated data-dir snapshot

const SNAPSHOT_PREFIX = "migrated-pglite-";
const SNAPSHOT_SUFFIX = ".tar";
/** Another process holds the build lock for at most this long before the lock counts as abandoned. */
const STALE_LOCK_MS = 10 * 60_000;
/** Snapshots nobody has loaded for this long are deleted when a new one is built. */
const PRUNE_AFTER_MS = 24 * 60 * 60_000;

function snapshotsEnabled(): boolean {
  const value = process.env.DOCSLURP_TEST_PGLITE_SNAPSHOT?.trim().toLowerCase();
  return !(value === "off" || value === "0" || value === "false");
}

/** Under the OS temp directory (which follows TMPDIR), or DOCSLURP_TEST_PGLITE_CACHE_DIR. Never inside the repository. */
export function migratedSnapshotDir(): string {
  return process.env.DOCSLURP_TEST_PGLITE_CACHE_DIR || join(tmpdir(), "docslurp-pglite-snapshots");
}

function pgliteVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    let dir = dirname(require.resolve("@electric-sql/pglite"));
    for (let depth = 0; depth < 5; depth++, dir = dirname(dir)) {
      const manifest = join(dir, "package.json");
      if (!existsSync(manifest)) continue;
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
      if (parsed.name === "@electric-sql/pglite") return parsed.version ?? "unknown";
    }
  } catch {
    // Fall through: the harness source and the migrations still key the snapshot.
  }
  return "unknown";
}

/**
 * The snapshot key: sha256 over every migration file (name and bytes), this harness's own source (how migrations
 * apply, the ledger, the extensions) and the PGlite version (the data-dir format). Anything that changes the migrated
 * database changes one of them.
 */
export function migratedSnapshotKey(tags: string[] = readMigrationTags()): string {
  const hash = createHash("sha256");
  hash.update("docslurp-migrated-pglite-v1\0");
  hash.update(`pglite ${pgliteVersion()}\0`);
  hash.update(readFileSync(fileURLToPath(import.meta.url)));
  for (const tag of tags) {
    hash.update(`\0${tag}.sql\0`);
    hash.update(readFileSync(testMigrationPath(`${tag}.sql`)));
  }
  return hash.digest("hex");
}

function rmQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

function lockIsStale(lock: string): boolean {
  try {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age > STALE_LOCK_MS) return true;
    const pid = Number(readFileSync(lock, "utf8").trim());
    // The holder writes its pid right after creating the lock; an empty lock is a holder that has not written yet.
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    // The lock vanished between the failed create and this check: not stale, just retry.
    return false;
  }
}

function pruneSnapshots(dir: string, keep: string): void {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(SNAPSHOT_PREFIX) || join(dir, name) === keep) continue;
    const file = join(dir, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > PRUNE_AFTER_MS) unlinkSync(file);
    } catch {
      // Another run pruned it first.
    }
  }
}

/**
 * The path of the snapshot for `key` in `dir`, built by `build` if it is missing. Concurrent test workers (and
 * concurrent runs sharing the directory) build it once: the first takes `<file>.lock` with an exclusive create, writes
 * the dump to a unique temporary file and renames it into place, so a reader never sees a partial dump; the others
 * wait for the file. A lock whose holder died is taken over. Returns undefined when the wait times out, so the caller
 * migrates from zero instead of failing.
 */
export async function ensureMigratedSnapshot(
  dir: string,
  key: string,
  build: () => Promise<Uint8Array>,
  options: { waitMs?: number; pollMs?: number } = {},
): Promise<string | undefined> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${SNAPSHOT_PREFIX}${key}${SNAPSHOT_SUFFIX}`);
  const lock = `${file}.lock`;
  const deadline = Date.now() + (options.waitMs ?? 5 * 60_000);
  const pollMs = options.pollMs ?? 100;
  for (;;) {
    if (existsSync(file)) return file;
    let fd: number;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (lockIsStale(lock)) {
        rmQuiet(lock);
        continue;
      }
      if (Date.now() > deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    try {
      writeSync(fd, String(process.pid));
      // Built by another holder between the existence check and taking the lock.
      if (existsSync(file)) return file;
      const bytes = await build();
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, bytes, { mode: 0o600 });
        renameSync(temporary, file);
      } finally {
        rmQuiet(temporary);
      }
      pruneSnapshots(dir, file);
      return file;
    } finally {
      closeSync(fd);
      rmQuiet(lock);
    }
  }
}

let snapshotMemo: { key: string; snapshot: Promise<{ file: string; blob: Blob } | undefined> } | undefined;

/** The migrated snapshot for the current migrations, read once per module instance. */
async function migratedSnapshot(tags: string[]): Promise<{ file: string; blob: Blob } | undefined> {
  const key = migratedSnapshotKey(tags);
  if (snapshotMemo?.key !== key) {
    const snapshot = (async () => {
      const file = await ensureMigratedSnapshot(migratedSnapshotDir(), key, async () => {
        const db = await migrateFromZero(tags);
        try {
          const dump = await db.dumpDataDir("none");
          return new Uint8Array(await dump.arrayBuffer());
        } finally {
          await db.close();
        }
      });
      if (!file) return undefined;
      // Loading marks it in use, so pruning by age spares snapshots other checkouts still load.
      const now = new Date();
      try {
        utimesSync(file, now, now);
      } catch {
        // Read-only cache directory: pruning may take it early, and the next run rebuilds it.
      }
      return { file, blob: new Blob([readFileSync(file)]) };
    })();
    snapshotMemo = { key, snapshot };
    snapshot.catch(() => {
      if (snapshotMemo?.snapshot === snapshot) snapshotMemo = undefined;
    });
  }
  return snapshotMemo.snapshot;
}
