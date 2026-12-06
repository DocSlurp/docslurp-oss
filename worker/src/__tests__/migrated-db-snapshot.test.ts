import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createMigratedDatabase,
  ensureMigratedSnapshot,
  migratedSnapshotDir,
  migratedSnapshotKey,
  readMigrationTags,
} from "../test/migrated-db.js";

/** Everything a migration can create, in a stable order, so two databases compare as text. */
async function schemaFingerprint(db: PGlite): Promise<string> {
  const queries = [
    `select table_schema, table_name, column_name, data_type, is_nullable, column_default
       from information_schema.columns where table_schema not in ('pg_catalog', 'information_schema')
       order by 1, 2, 3`,
    `select conrelid::regclass::text as rel, conname, pg_get_constraintdef(oid) as def from pg_constraint
       where connamespace not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace) order by 1, 2`,
    `select schemaname, tablename, indexname, indexdef from pg_indexes
       where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2, 3`,
    `select n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) as args, md5(p.prosrc) as src
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname not in ('pg_catalog', 'information_schema') order by 1, 2, 3`,
    `select tgrelid::regclass::text as rel, tgname, pg_get_triggerdef(oid) as def from pg_trigger
       where not tgisinternal order by 1, 2`,
    `select schemaname, tablename, policyname, qual, with_check from pg_policies order by 1, 2, 3`,
    `select schemaname, viewname, md5(definition) as def from pg_views
       where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2`,
    `select extname from pg_extension order by 1`,
    `select filename, source from docslurp_migrations.applied order by 1`,
  ];
  const parts: unknown[] = [];
  for (const query of queries) parts.push((await db.query(query)).rows);
  return JSON.stringify(parts);
}

describe("migrated PGlite snapshot", () => {
  let cacheDir: string;
  const previousCacheDir = process.env.DOCSLURP_TEST_PGLITE_CACHE_DIR;

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "docslurp-pglite-snapshot-test-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(() => {
    rmSync(cacheDir, { recursive: true, force: true });
    if (previousCacheDir === undefined) delete process.env.DOCSLURP_TEST_PGLITE_CACHE_DIR;
  });

  it("keeps the cache under the OS temp directory, outside the repository", () => {
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", "");
    expect(migratedSnapshotDir().startsWith(tmpdir())).toBe(true);
  });

  it("keys the snapshot by every migration file", () => {
    const tags = readMigrationTags();
    const key = migratedSnapshotKey(tags);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(migratedSnapshotKey(tags)).toBe(key);
    // Dropping the last migration (as a new one appearing would) changes the key.
    expect(migratedSnapshotKey(tags.slice(0, -1))).not.toBe(key);
  });

  it("loads the same schema and ledger as migrating from zero", async () => {
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", cacheDir);
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "off");
    const fromZero = await createMigratedDatabase();
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "");
    expect(readdirSync(cacheDir)).toEqual([]);
    const fromSnapshot = await createMigratedDatabase();
    try {
      expect(readdirSync(cacheDir)).toEqual([`migrated-pglite-${migratedSnapshotKey()}.tar`]);
      expect(await schemaFingerprint(fromSnapshot)).toBe(await schemaFingerprint(fromZero));
      // Each database is its own copy: a write to one is not seen by the next load.
      await fromSnapshot.exec("create table snapshot_isolation_probe (id int)");
      const again = await createMigratedDatabase();
      try {
        const { rows } = await again.query("select to_regclass('public.snapshot_isolation_probe') as probe");
        expect(rows).toEqual([{ probe: null }]);
      } finally {
        await again.close();
      }
    } finally {
      await fromSnapshot.close();
      await fromZero.close();
    }
  }, 120_000);

  it("migrates from zero when a test stops before a migration", async () => {
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", cacheDir);
    const tags = readMigrationTags();
    const last = tags[tags.length - 1]!;
    const db = await createMigratedDatabase({ stopBefore: last });
    try {
      const { rows } = await db.query<{ filename: string }>("select filename from docslurp_migrations.applied where filename = $1", [`${last}.sql`]);
      expect(rows).toEqual([]);
    } finally {
      await db.close();
    }
  }, 120_000);

  it("rebuilds a snapshot that does not load", async () => {
    const dir = mkdtempSync(join(cacheDir, "corrupt-"));
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", dir);
    const file = join(dir, `migrated-pglite-${migratedSnapshotKey()}.tar`);
    writeFileSync(file, "not a data directory");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The module memo may already hold a good snapshot from an earlier test; a fresh module reads this directory.
    vi.resetModules();
    const fresh = await import("../test/migrated-db.js");
    const db = await fresh.createMigratedDatabase();
    try {
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from docslurp_migrations.applied");
      expect(rows[0]!.n).toBe(readMigrationTags().length);
      expect(warn).toHaveBeenCalled();
      expect(existsSync(file)).toBe(false);
    } finally {
      warn.mockRestore();
      await db.close();
    }
  }, 120_000);
});

describe("ensureMigratedSnapshot", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "docslurp-pglite-lock-test-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("builds once when many workers ask at the same time", async () => {
    let builds = 0;
    const build = async () => {
      builds++;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return new TextEncoder().encode("dump");
    };
    const files = await Promise.all(Array.from({ length: 8 }, () => ensureMigratedSnapshot(dir, "concurrent", build, { pollMs: 10 })));
    expect(builds).toBe(1);
    expect(new Set(files).size).toBe(1);
    expect(readFileSync(files[0]!, "utf8")).toBe("dump");
    // No lock or temporary file is left behind.
    expect(readdirSync(dir).filter((name) => name.includes("concurrent"))).toEqual(["migrated-pglite-concurrent.tar"]);
  });

  it("takes over a lock whose holder died", async () => {
    // A pid far above pid_max on Linux and macOS: no process has it.
    writeFileSync(join(dir, "migrated-pglite-orphan.tar.lock"), "2147483646");
    const file = await ensureMigratedSnapshot(dir, "orphan", async () => new TextEncoder().encode("rebuilt"), { pollMs: 10, waitMs: 2_000 });
    expect(file && readFileSync(file, "utf8")).toBe("rebuilt");
  });

  it("gives up waiting on a live holder, so the caller migrates from zero", async () => {
    writeFileSync(join(dir, "migrated-pglite-held.tar.lock"), String(process.pid));
    const file = await ensureMigratedSnapshot(dir, "held", async () => new TextEncoder().encode("never"), { pollMs: 10, waitMs: 100 });
    expect(file).toBeUndefined();
  });

  it("leaves no lock behind when the build fails", async () => {
    await expect(
      ensureMigratedSnapshot(dir, "failing", async () => {
        throw new Error("migration failed");
      }),
    ).rejects.toThrow("migration failed");
    expect(readdirSync(dir).filter((name) => name.includes("failing"))).toEqual([]);
  });
});
