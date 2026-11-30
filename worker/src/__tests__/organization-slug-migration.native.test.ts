import { readFileSync } from "node:fs";
import postgres from "postgres";
import { expect, it } from "vitest";
import { readMigrationTags } from "../test/migrated-db.js";
import { testMigrationPath } from "../test/migration-path.js";

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";
if (process.env.CI && process.env.NATIVE_PG_TESTS === "1" && !enabled) throw new Error("NATIVE_PG_TESTS=1 needs DATABASE_URL");

it.runIf(enabled)("installs the organization slug check without rewriting rows on PostgreSQL", async () => {
  const tag = readMigrationTags().find(tag => tag.endsWith("_reserve_organization_id_slugs"))!;
  const migration = readFileSync(testMigrationPath(`${tag}.sql`), "utf8");
  const sql = postgres(url);
  try {
    await sql.begin(async tx => {
      await tx`CREATE TEMP TABLE organizations (id text PRIMARY KEY, slug text) ON COMMIT DROP`;
      await tx`INSERT INTO organizations VALUES ('legacy', '1312a152-4C48-477B-BA02-69EF6F8F640D'), ('ordinary', 'team-01')`;
      const references = await tx`SELECT id, slug FROM organizations ORDER BY id`;
      await tx.unsafe(migration);
      expect(await tx`SELECT id, slug FROM organizations ORDER BY id`).toEqual(references);
      expect(await tx`
        SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'organizations'::regclass AND conname = 'organizations_slug_not_id_check'
      `).toEqual([{ convalidated: false }]);
      await expect(tx.savepoint(async s => {
        await s`UPDATE organizations SET slug = '00000000-0000-0000-0000-000000000000' WHERE id = 'ordinary'`;
      })).rejects.toMatchObject({ code: "23514", constraint_name: "organizations_slug_not_id_check" });
      await tx`UPDATE organizations SET slug = 'legacy-team' WHERE id = 'legacy'`;
    });
  } finally {
    await sql.end();
  }
}, 30_000);
