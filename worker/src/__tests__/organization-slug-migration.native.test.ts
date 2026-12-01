import { readFileSync } from "node:fs";
import postgres from "postgres";
import { expect, it } from "vitest";
import { readMigrationTags } from "../test/migrated-db.js";
import { testMigrationPath } from "../test/migration-path.js";

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";
if (process.env.CI && process.env.NATIVE_PG_TESTS === "1" && !enabled) throw new Error("NATIVE_PG_TESTS=1 needs DATABASE_URL");

it.runIf(enabled).each([false, true])("runs the organization slug migration on PostgreSQL (legacy slug present: %s)", async hasLegacySlug => {
  const tag = readMigrationTags().find(tag => tag.endsWith("_reserve_organization_id_slugs"))!;
  const migration = readFileSync(testMigrationPath(`${tag}.sql`), "utf8");
  const sql = postgres(url);
  try {
    await sql.begin(async tx => {
      await tx`CREATE TEMP TABLE organizations (id text PRIMARY KEY, slug text, deleted_at timestamptz, name text) ON COMMIT DROP`;
      await tx`INSERT INTO organizations (id, slug) VALUES ('ordinary', 'team-01')`;
      if (hasLegacySlug) {
        await tx`INSERT INTO organizations (id, slug, deleted_at) VALUES ('legacy', '1312a152-4C48-477B-BA02-69EF6F8F640D', now())`;
      }
      const references = await tx`SELECT id, slug FROM organizations ORDER BY id`;
      await tx.unsafe(migration);
      await tx.unsafe(migration);
      expect(await tx`SELECT id, slug FROM organizations ORDER BY id`).toEqual(references);
      expect(await tx`
        SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'organizations'::regclass AND conname = 'organizations_slug_not_id_check'
      `).toEqual(hasLegacySlug ? [] : [{ convalidated: true }]);

      if (hasLegacySlug) {
        const [updated] = await tx`UPDATE organizations SET name = 'renamed' WHERE id = 'legacy' RETURNING name`;
        expect(updated).toEqual({ name: "renamed" });
      } else {
        await expect(tx.savepoint(async s => {
          await s`UPDATE organizations SET slug = '00000000-0000-0000-0000-000000000000' WHERE id = 'ordinary'`;
        })).rejects.toMatchObject({ code: "23514", constraint_name: "organizations_slug_not_id_check" });
      }
    });
  } finally {
    await sql.end();
  }
}, 30_000);
