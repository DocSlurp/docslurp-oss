import { expect, it } from "vitest";
import { applyRemainingMigrations, createMigratedDatabase } from "../test/migrated-db.js";

it("clears existing ID-shaped organization slugs and rejects new ones", async () => {
  const migration = "reserve_organization_id_slugs";
  const db = await createMigratedDatabase({ stopBefore: migration });
  try {
    await db.exec(`
      INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ('owner', 'Owner', 'owner@example.com', true, now(), now());
      INSERT INTO organizations (id, name, slug, created_by_user_id) VALUES
        ('legacy', 'Legacy', '1312a152-4C48-477B-BA02-69EF6F8F640D', 'owner'),
        ('ordinary', 'Ordinary', 'team-01', 'owner');
    `);
    await applyRemainingMigrations(db, migration);
    expect((await db.query("SELECT id, slug FROM organizations ORDER BY id")).rows).toEqual([
      { id: "legacy", slug: null },
      { id: "ordinary", slug: "team-01" },
    ]);
    await expect(db.exec(`
      UPDATE organizations SET slug = '00000000-0000-0000-0000-000000000000' WHERE id = 'ordinary'
    `)).rejects.toMatchObject({ code: "23514", constraint: "organizations_slug_not_id_check" });
  } finally {
    await db.close();
  }
}, 30_000);
