import { formatLogError } from "@docslurp/shared/error-details";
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

/** A migration file read once: the same bytes key the snapshot and run against the database. */
export type MigrationFile = { tag: string; bytes: Buffer };

/** Read each migration in `tags` once, in order. */
export function readMigrations(tags: string[] = readMigrationTags()): MigrationFile[] {
  return tags.map((tag) => ({ tag, bytes: readFileSync(testMigrationPath(`${tag}.sql`)) }));
}

/**
 * One transaction per migration, as production applies them
 * (server/db/migration-runner.mjs): a lock a migration takes is released when
 * that migration commits, and a SET LOCAL or an ON COMMIT DROP temp table ends
 * with it.
 */
async function applyMigrationSql(db: PGlite, sql: string): Promise<void> {
  await db.transaction(async (tx) => {
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.exec(statement);
    }
  });
}

/** Apply one migration file by tag (see `applyMigrationSql`). */
export async function applyMigration(db: PGlite, tag: string): Promise<void> {
  await applyMigrationSql(db, readFileSync(testMigrationPath(`${tag}.sql`), "utf8"));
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

/** Apply `migrations` to a fresh in-memory database and record them in the ledger. */
async function migrateFromZero(migrations: MigrationFile[]): Promise<PGlite> {
  const db = new PGlite({ extensions: { pgcrypto } });
  for (const migration of migrations) await applyMigrationSql(db, migration.bytes.toString("utf8"));
  await recordApplied(db, migrations.map((migration) => migration.tag));
  return db;
}

/**
 * An in-memory Postgres (PGlite) built exactly as every real database is: by
 * applying server/db/migrations in name order and recording each file in
 * docslurp_migrations.applied. server/db/migrations is the only schema source;
 * there is no committed snapshot to drift from it.
 *
 * Without `stopBefore`, the database loads from a data-dir dump of that same
 * build (see `ensureMigratedSnapshot`): the first caller in a test run applies
 * every migration and dumps the result, keyed by the sha256 of every migration
 * file, of this harness and of the PGlite version, and later callers load the
 * dump (well under a second, against seconds to migrate). The dump lives
 * outside Git and is rebuilt whenever a migration changes, so it cannot drift
 * either. The cache only ever saves time: a cache that cannot be read or
 * written, a dump that fails its checksum or does not hold every expected
 * migration, or a build lock held too long all fall back to migrating from zero
 * with a warning. Errors from the migrations themselves still fail the test.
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
  const migrations = readMigrations(tags);
  if (options.stopBefore === undefined) {
    if (snapshotsEnabled()) {
      const db = await loadMigratedSnapshot(migrations);
      if (db) return db;
    }
    return migrateFromZero(migrations);
  }
  const stop = findTag(tags, options.stopBefore);
  if (stop < 0) throw new Error(`Unknown migration ${options.stopBefore}`);
  return migrateFromZero(migrations.slice(0, stop));
}

/** Apply the migrations from `from` (a tag or its unprefixed name) onwards. */
export async function applyRemainingMigrations(db: PGlite, from: string): Promise<void> {
  const tags = readMigrationTags();
  const start = findTag(tags, from);
  if (start < 0) throw new Error(`Unknown migration ${from}`);
  const remaining = readMigrations(tags.slice(start));
  for (const migration of remaining) await applyMigrationSql(db, migration.bytes.toString("utf8"));
  await recordApplied(db, remaining.map((migration) => migration.tag));
}

// ---------------------------------------------------------------------------------------------------------------------
// Migrated data-dir snapshot

const SNAPSHOT_FORMAT = "docslurp-migrated-pglite-v2";
const SNAPSHOT_PREFIX = "migrated-pglite-";
const SNAPSHOT_SUFFIX = ".snapshot";
/** How long a caller waits for another process's build before migrating from zero itself: inside vitest hook budgets. */
const LOCK_WAIT_MS = 60_000;
/** A build lock older than this is abandoned: it is ignored (never taken over) and the caller migrates from zero. */
const ABANDONED_LOCK_MS = 15 * 60_000;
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

/** The snapshot file for `key` in `dir`. */
export function migratedSnapshotFile(dir: string, key: string): string {
  return join(dir, `${SNAPSHOT_PREFIX}${key}${SNAPSHOT_SUFFIX}`);
}

function warn(message: string): void {
  console.warn(`[migrated-db] ${message}`);
}

/** The installed PGlite version, or undefined when it cannot be found (the snapshot cache is then bypassed). */
function pgliteVersion(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    let dir = dirname(require.resolve("@electric-sql/pglite"));
    for (let depth = 0; depth < 5; depth++, dir = dirname(dir)) {
      const manifest = join(dir, "package.json");
      if (!existsSync(manifest)) continue;
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
      if (parsed.name === "@electric-sql/pglite") return parsed.version || undefined;
    }
  } catch {
    // Unknown version: no key.
  }
  return undefined;
}

/**
 * The snapshot key: sha256 over every migration file (name and bytes), this harness's own source (how migrations
 * apply, the ledger, the extensions) and the PGlite version (the data-dir format). Anything that changes the migrated
 * database changes one of them. Undefined when an input cannot be read, so the caller bypasses the cache rather than
 * share a key that does not pin the database.
 */
export function migratedSnapshotKey(migrations: MigrationFile[] = readMigrations()): string | undefined {
  const version = pgliteVersion();
  if (!version) return undefined;
  let harness: Buffer;
  try {
    harness = readFileSync(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
  const hash = createHash("sha256");
  hash.update(`${SNAPSHOT_FORMAT}\0pglite ${version}\0`);
  hash.update(harness);
  for (const migration of migrations) {
    hash.update(`\0${migration.tag}.sql\0`);
    hash.update(migration.bytes);
  }
  return hash.digest("hex");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rmQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/**
 * A snapshot file is one header line, `<format> <key> <sha256 of the dump>`, then the dump. The header binds the
 * checksum to the key, and both are written in one rename, so a reader never pairs a dump with another key's checksum.
 */
function encodeSnapshot(key: string, dump: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`${SNAPSHOT_FORMAT} ${key} ${sha256(dump)}\n`), dump]);
}

/**
 * The verified dump in `file`, or undefined when there is none. A file whose header, key or checksum does not match is
 * deleted with a warning, so the caller rebuilds it. Filesystem errors other than a missing file are thrown.
 */
function readSnapshot(file: string, key: string): Uint8Array | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const newline = bytes.indexOf(0x0a);
  const header = newline > 0 && newline < 256 ? bytes.subarray(0, newline).toString("latin1").split(" ") : [];
  const dump = bytes.subarray(newline + 1);
  if (header.length !== 3 || header[0] !== SNAPSHOT_FORMAT || header[1] !== key || header[2] !== sha256(dump)) {
    warn(`snapshot ${file} failed its checksum; deleting it`);
    rmQuiet(file);
    return undefined;
  }
  // Loading marks it in use, so pruning by age spares snapshots other checkouts still load.
  const now = new Date();
  try {
    utimesSync(file, now, now);
  } catch {
    // Read-only cache directory: pruning may take it early, and the next run rebuilds it.
  }
  return dump;
}

function writeSnapshot(file: string, key: string, dump: Uint8Array): void {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, encodeSnapshot(key, dump), { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmQuiet(temporary);
  }
}

/** Delete the lock only while it still holds our token: a lock someone else wrote is never removed. */
function releaseLock(lock: string, token: string): void {
  try {
    if (readFileSync(lock, "utf8") === token) unlinkSync(lock);
  } catch {
    // Already gone.
  }
}

function pruneSnapshots(dir: string, keep: string): void {
  try {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (!name.startsWith(SNAPSHOT_PREFIX) || file === keep || file === `${keep}.lock`) continue;
      try {
        if (Date.now() - statSync(file).mtimeMs > PRUNE_AFTER_MS) unlinkSync(file);
      } catch {
        // Another run pruned it first.
      }
    }
  } catch {
    // Pruning is housekeeping; the next build tries again.
  }
}

/**
 * The verified snapshot dump for `key` in `dir`, built by `build` if it is missing. Concurrent test workers (and
 * concurrent runs sharing the directory) build it once: the first takes `<file>.lock` with an exclusive create and
 * writes a random token into it, writes the dump to a unique temporary file and renames it into place, so a reader
 * never sees a partial dump, then deletes the lock only if it still holds its token. Nobody takes a lock over.
 *
 * Returns undefined, so the caller migrates from zero, when another holder keeps the lock past `waitMs`, when the lock
 * is older than `abandonedMs` (it is left in place, with a warning), or on any cache filesystem error. Errors from
 * `build` (the migrations) are thrown. When the build succeeds but the dump cannot be written, the dump is returned
 * without a file.
 */
export async function ensureMigratedSnapshot(
  dir: string,
  key: string,
  build: () => Promise<Uint8Array>,
  options: { waitMs?: number; pollMs?: number; abandonedMs?: number } = {},
): Promise<{ file?: string; dump: Uint8Array } | undefined> {
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? 100;
  const abandonedMs = options.abandonedMs ?? ABANDONED_LOCK_MS;
  const file = migratedSnapshotFile(dir, key);
  const lock = `${file}.lock`;
  const unavailable = (step: string, error: unknown) => {
    warn(`snapshot cache ${step} failed in ${dir}; migrating from zero: ${String(error)}`);
    return undefined;
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return unavailable("mkdir", error);
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const dump = readSnapshot(file, key);
      if (dump) return { file, dump };
    } catch (error) {
      return unavailable("read", error);
    }
    let fd: number;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return unavailable("lock", error);
      let age: number;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch (statError) {
        // Released between the failed create and the stat: try again.
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
        return unavailable("lock stat", statError);
      }
      if (age > abandonedMs) {
        warn(`build lock ${lock} is ${Math.round(age / 60_000)} min old and counts as abandoned; migrating from zero (delete it to use the cache again)`);
        return undefined;
      }
      if (Date.now() >= deadline) {
        warn(`another process held ${lock} for over ${Math.round(waitMs / 1000)} s; migrating from zero`);
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    const token = randomUUID();
    try {
      try {
        writeSync(fd, token);
        // Built by another holder between the read and taking the lock.
        const dump = readSnapshot(file, key);
        if (dump) return { file, dump };
      } catch (error) {
        return unavailable("lock write", error);
      }
      const dump = await build();
      try {
        writeSnapshot(file, key, dump);
      } catch (error) {
        warn(`snapshot cache write failed in ${dir}; using this build without caching it: ${formatLogError(error)}`);
        return { dump };
      }
      pruneSnapshots(dir, file);
      return { file, dump };
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Closed already.
      }
      releaseLock(lock, token);
    }
  }
}

/** Verified dumps this module has loaded successfully, by cache directory and key. */
const loadedSnapshots = new Map<string, Blob>();

/** Why `db` is not the database `migrations` build, or undefined when its ledger lists exactly those files. */
async function ledgerMismatch(db: PGlite, migrations: MigrationFile[]): Promise<string | undefined> {
  const { rows } = await db.query<{ filename: string }>("select filename from docslurp_migrations.applied");
  const applied = rows.map((row) => row.filename).sort();
  const expected = migrations.map((migration) => `${migration.tag}.sql`).sort();
  if (applied.length === expected.length && applied.every((filename, index) => filename === expected[index])) return undefined;
  const missing = expected.filter((filename) => !applied.includes(filename));
  const extra = applied.filter((filename) => !expected.includes(filename));
  return `ledger has ${applied.length} of ${expected.length} migrations (missing ${missing.slice(0, 3).join(", ") || "none"}; unexpected ${extra.slice(0, 3).join(", ") || "none"})`;
}

/** A database loaded from the migrated snapshot, or undefined when the caller should migrate from zero. */
async function loadMigratedSnapshot(migrations: MigrationFile[]): Promise<PGlite | undefined> {
  const key = migratedSnapshotKey(migrations);
  if (!key) {
    warn("could not key the snapshot (PGlite version or harness source unreadable); migrating from zero");
    return undefined;
  }
  const dir = migratedSnapshotDir();
  const memoKey = `${dir}\0${key}`;
  const memo = loadedSnapshots.get(memoKey);
  if (memo) {
    const db = new PGlite({ extensions: { pgcrypto }, loadDataDir: memo });
    await db.waitReady;
    return db;
  }
  const snapshot = await ensureMigratedSnapshot(dir, key, async () => {
    const db = await migrateFromZero(migrations);
    try {
      const dump = await db.dumpDataDir("none");
      return new Uint8Array(await dump.arrayBuffer());
    } finally {
      await db.close();
    }
  });
  if (!snapshot) return undefined;
  const blob = new Blob([snapshot.dump as Uint8Array<ArrayBuffer>]);
  let db: PGlite | undefined;
  try {
    db = new PGlite({ extensions: { pgcrypto }, loadDataDir: blob });
    await db.waitReady;
    const mismatch = await ledgerMismatch(db, migrations);
    if (mismatch) throw new Error(mismatch);
  } catch (error) {
    // A dump that does not load or holds another database is dropped, so the next run rebuilds it.
    warn(`snapshot ${snapshot.file ?? "(unsaved)"} is not the migrated database; deleting it and migrating from zero: ${formatLogError(error)}`);
    await db?.close().catch(() => {});
    if (snapshot.file) rmQuiet(snapshot.file);
    return undefined;
  }
  loadedSnapshots.set(memoKey, blob);
  return db;
}
