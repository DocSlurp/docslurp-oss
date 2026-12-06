import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createMigratedDatabase,
  ensureMigratedSnapshot,
  migratedSnapshotDir,
  migratedSnapshotFile,
  migratedSnapshotKey,
  readMigrations,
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

async function appliedCount(db: PGlite): Promise<number> {
  const { rows } = await db.query<{ n: number }>("select count(*)::int as n from docslurp_migrations.applied");
  return rows[0]!.n;
}

async function dumpOf(db: PGlite): Promise<Uint8Array> {
  try {
    // A PGlite that has not finished starting never settles dumpDataDir.
    await db.waitReady;
    return new Uint8Array(await (await db.dumpDataDir("none")).arrayBuffer());
  } finally {
    await db.close();
  }
}

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (dump: Uint8Array | undefined) => (dump ? Buffer.from(dump).toString("utf8") : undefined);

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "docslurp-pglite-snapshot-test-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("migrated PGlite snapshot", () => {
  it("keeps the cache under the OS temp directory, outside the repository", () => {
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", "");
    expect(migratedSnapshotDir().startsWith(tmpdir())).toBe(true);
  });

  it("keys the snapshot by every migration file's bytes", () => {
    const migrations = readMigrations();
    const key = migratedSnapshotKey(migrations);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(migratedSnapshotKey(migrations)).toBe(key);
    // Dropping the last migration (as a new one appearing would) changes the key.
    expect(migratedSnapshotKey(migrations.slice(0, -1))).not.toBe(key);
    // So does editing one: the bytes hashed are the bytes applied.
    const edited = migrations.map((migration, index) => (index === 0 ? { ...migration, bytes: Buffer.concat([migration.bytes, Buffer.from("\n")]) } : migration));
    expect(migratedSnapshotKey(edited)).not.toBe(key);
  });

  it("loads the same schema and ledger as migrating from zero", async () => {
    const cacheDir = mkdtempSync(join(root, "real-"));
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", cacheDir);
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "off");
    const fromZero = await createMigratedDatabase();
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "on");
    expect(readdirSync(cacheDir)).toEqual([]);
    const fromSnapshot = await createMigratedDatabase();
    try {
      expect(readdirSync(cacheDir).map((name) => join(cacheDir, name))).toEqual([migratedSnapshotFile(cacheDir, migratedSnapshotKey()!)]);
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
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", mkdtempSync(join(root, "stop-")));
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "on");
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
});

/**
 * The fallback paths run against a three-file migrations directory, so each rebuild takes milliseconds. Snapshots are
 * enabled explicitly: CI or a developer shell may have turned them off.
 */
describe("migrated PGlite snapshot fallbacks", () => {
  let cacheDir: string;
  const tags = ["0001_widgets", "0002_widget_color", "20260101T0000_gadgets"];

  let migrationsDir: string;

  beforeAll(() => {
    migrationsDir = mkdtempSync(join(root, "migrations-"));
    writeFileSync(join(migrationsDir, `${tags[0]}.sql`), "create table widgets (id int primary key);");
    writeFileSync(join(migrationsDir, `${tags[1]}.sql`), "alter table widgets add column color text;\n--> statement-breakpoint\ninsert into widgets values (1, 'red');");
    writeFileSync(join(migrationsDir, `${tags[2]}.sql`), "create table gadgets (id int primary key);");
  });

  /** A fresh cache directory for the small migrations, with snapshots on; returns the snapshot file. */
  function useCache(name: string): string {
    cacheDir = mkdtempSync(join(root, `${name}-`));
    vi.stubEnv("DOCSLURP_TEST_MIGRATIONS_DIR", migrationsDir);
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", cacheDir);
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "on");
    return migratedSnapshotFile(cacheDir, migratedSnapshotKey()!);
  }

  async function expectFullyMigrated(db: PGlite): Promise<void> {
    try {
      expect(await appliedCount(db)).toBe(tags.length);
      expect((await db.query("select id, color from widgets")).rows).toEqual([{ id: 1, color: "red" }]);
      expect((await db.query("select to_regclass('public.gadgets')::text as t")).rows).toEqual([{ t: "gadgets" }]);
    } finally {
      await db.close();
    }
  }

  it("builds, then loads, a snapshot of the small migrations", async () => {
    const file = useCache("small");
    await expectFullyMigrated(await createMigratedDatabase());
    expect(existsSync(file)).toBe(true);
    await expectFullyMigrated(await createMigratedDatabase());
  }, 60_000);

  it("rebuilds a snapshot file that is not a snapshot", async () => {
    const file = useCache("garbage");
    writeFileSync(file, "not a data directory");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expectFullyMigrated(await createMigratedDatabase());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("failed its checksum"));
    expect(readFileSync(file).subarray(0, 27).toString()).toBe("docslurp-migrated-pglite-v2");
  }, 60_000);

  it("rebuilds a snapshot whose dump bytes do not match its checksum", async () => {
    const file = useCache("bitflip");
    await (await createMigratedDatabase()).close();
    const stored = readFileSync(file);
    stored[stored.length - 1] = stored[stored.length - 1]! ^ 0xff;
    writeFileSync(file, stored);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The module memo already holds the good dump for this directory, so read the file through ensureMigratedSnapshot.
    const build = vi.fn(async () => bytes("rebuilt"));
    const result = await ensureMigratedSnapshot(cacheDir, migratedSnapshotKey()!, build);
    expect(build).toHaveBeenCalledTimes(1);
    expect(text(result?.dump)).toBe("rebuilt");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("failed its checksum"));
  }, 60_000);

  it("rejects a snapshot written for another key", async () => {
    useCache("otherkey");
    await ensureMigratedSnapshot(cacheDir, "a".repeat(64), async () => bytes("for key a"));
    writeFileSync(migratedSnapshotFile(cacheDir, "b".repeat(64)), readFileSync(migratedSnapshotFile(cacheDir, "a".repeat(64))));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ensureMigratedSnapshot(cacheDir, "b".repeat(64), async () => bytes("for key b"));
    expect(text(result?.dump)).toBe("for key b");
  });

  it.each([
    ["an unmigrated database", async () => new PGlite()],
    ["a partly migrated database", async () => createMigratedDatabase({ stopBefore: "gadgets" })],
  ])("drops a checksummed snapshot of %s and migrates from zero", async (_name, wrongDatabase) => {
    const file = useCache("wrong");
    // A well-formed snapshot under the right key, holding the wrong database.
    const wrong = await dumpOf(await wrongDatabase());
    expect(readMigrationTags()).toEqual(tags);
    await ensureMigratedSnapshot(cacheDir, migratedSnapshotKey()!, async () => wrong);
    expect(existsSync(file)).toBe(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expectFullyMigrated(await createMigratedDatabase());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("is not the migrated database"));
    expect(existsSync(file)).toBe(false);
    // The next caller rebuilds a good one.
    await expectFullyMigrated(await createMigratedDatabase());
    expect(existsSync(file)).toBe(true);
  }, 60_000);

  it("migrates from zero when the cache directory cannot be used", async () => {
    useCache("unusable");
    const notADirectory = join(cacheDir, "file");
    writeFileSync(notADirectory, "");
    vi.stubEnv("DOCSLURP_TEST_PGLITE_CACHE_DIR", join(notADirectory, "cache"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expectFullyMigrated(await createMigratedDatabase());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("snapshot cache mkdir failed"));
  }, 60_000);

  it("fails the test when a migration fails, snapshot or not", async () => {
    useCache("broken");
    const broken = mkdtempSync(join(root, "broken-migrations-"));
    writeFileSync(join(broken, "0001_broken.sql"), "insert into no_such_table values (1);");
    vi.stubEnv("DOCSLURP_TEST_MIGRATIONS_DIR", broken);
    await expect(createMigratedDatabase()).rejects.toThrow(/no_such_table/);
    vi.stubEnv("DOCSLURP_TEST_PGLITE_SNAPSHOT", "off");
    await expect(createMigratedDatabase()).rejects.toThrow(/no_such_table/);
    expect(readdirSync(cacheDir)).toEqual([]);
  }, 60_000);
});

describe("ensureMigratedSnapshot", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(root, "lock-"));
  });

  it("builds once when many callers ask at the same time", async () => {
    let builds = 0;
    const build = async () => {
      builds++;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return bytes("dump");
    };
    const results = await Promise.all(Array.from({ length: 8 }, () => ensureMigratedSnapshot(dir, "concurrent", build, { pollMs: 10 })));
    expect(builds).toBe(1);
    expect(results.map((result) => text(result?.dump))).toEqual(Array(8).fill("dump"));
    expect(new Set(results.map((result) => result?.file)).size).toBe(1);
    // No lock or temporary file is left behind.
    expect(readdirSync(dir).filter((name) => name.includes("concurrent"))).toEqual(["migrated-pglite-concurrent.snapshot"]);
  });

  it("ignores an abandoned lock without taking it over, and migrates from zero", async () => {
    const lock = `${migratedSnapshotFile(dir, "abandoned")}.lock`;
    writeFileSync(lock, "someone else");
    const old = new Date(Date.now() - 20 * 60_000);
    utimesSync(lock, old, old);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const build = vi.fn(async () => bytes("never"));
    const started = Date.now();
    expect(await ensureMigratedSnapshot(dir, "abandoned", build)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(build).not.toHaveBeenCalled();
    expect(readFileSync(lock, "utf8")).toBe("someone else");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("abandoned"));
  });

  it("returns undefined without building when the cache directory is unusable", async () => {
    const notADirectory = join(dir, "plain-file");
    writeFileSync(notADirectory, "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const build = vi.fn(async () => bytes("never"));
    expect(await ensureMigratedSnapshot(join(notADirectory, "cache"), "unusable", build)).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
  });

  it("returns the build without caching it when the write fails", async () => {
    const vanishing = join(dir, "vanishing");
    mkdirSync(vanishing);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The directory disappears mid-build, as a concurrent cleanup would make it.
    const result = await ensureMigratedSnapshot(vanishing, "gone", async () => {
      rmSync(vanishing, { recursive: true, force: true });
      return bytes("in memory");
    });
    expect(result).toEqual({ dump: bytes("in memory") });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("write failed"));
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

describe("ensureMigratedSnapshot across processes", () => {
  let dir: string;
  let child: string;
  const harness = new URL("../test/migrated-db.ts", import.meta.url).href;

  beforeAll(() => {
    dir = mkdtempSync(join(root, "processes-"));
    child = join(dir, "child.mts");
    writeFileSync(
      child,
      `import { appendFileSync } from "node:fs";
const [harness, dir, key, holdMs, counter] = process.argv.slice(2);
const { ensureMigratedSnapshot } = await import(harness);
const result = await ensureMigratedSnapshot(dir, key, async () => {
  appendFileSync(counter, "child\\n");
  process.stdout.write("building\\n");
  await new Promise((resolve) => setTimeout(resolve, Number(holdMs)));
  return new TextEncoder().encode("child dump");
}, { pollMs: 10 });
process.stdout.write("done " + (result ? Buffer.from(result.dump).toString() : "none") + "\\n");
`,
    );
  });

  /** Run the child; `building` resolves when it holds the lock, `done` with everything it printed. */
  function runChild(key: string, holdMs: number, counter: string) {
    const proc = spawn(process.execPath, ["--import", "tsx", child, harness, dir, key, String(holdMs), counter], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let onBuilding: () => void = () => {};
    const building = new Promise<void>((resolve) => {
      onBuilding = resolve;
    });
    proc.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("building")) onBuilding();
    });
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const done = new Promise<string>((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`child exited ${code}: ${stderr}`))));
    });
    return { building, done };
  }

  it("builds once when two processes ask at the same time", async () => {
    const counter = join(dir, "both.count");
    writeFileSync(counter, "");
    const other = runChild("both", 1_000, counter);
    const mine = await ensureMigratedSnapshot(
      dir,
      "both",
      async () => {
        appendFileSync(counter, "parent\n");
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return bytes("parent dump");
      },
      { pollMs: 10 },
    );
    const childOutput = await other.done;
    const builders = readFileSync(counter, "utf8").trim().split("\n");
    expect(builders).toHaveLength(1);
    const built = builders[0] === "parent" ? "parent dump" : "child dump";
    expect(text(mine?.dump)).toBe(built);
    expect(childOutput).toContain(`done ${built}`);
    expect(existsSync(`${migratedSnapshotFile(dir, "both")}.lock`)).toBe(false);
  }, 60_000);

  it("waits a bounded time on another process's lock and never removes it", async () => {
    const counter = join(dir, "held.count");
    writeFileSync(counter, "");
    const other = runChild("held", 3_000, counter);
    await other.building;
    const lock = `${migratedSnapshotFile(dir, "held")}.lock`;
    const childToken = readFileSync(lock, "utf8");
    expect(childToken).toMatch(/^[0-9a-f-]{36}$/);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const build = vi.fn(async () => bytes("never"));
    expect(await ensureMigratedSnapshot(dir, "held", build, { pollMs: 10, waitMs: 300 })).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
    expect(readFileSync(lock, "utf8")).toBe(childToken);
    expect(await other.done).toContain("done child dump");
    // The holder released its own lock and left its snapshot for the next caller.
    expect(existsSync(lock)).toBe(false);
    expect(text((await ensureMigratedSnapshot(dir, "held", build))?.dump)).toBe("child dump");
    expect(build).not.toHaveBeenCalled();
  }, 60_000);
});
