import { expect, it } from "vitest";
import { applyMigration, applyRemainingMigrations, createMigratedDatabase, readMigrationTags } from "../test/migrated-db.js";

it("preserves old organization slugs and checks new writes", async () => {
  const migration = "reserve_organization_id_slugs";
  const db = await createMigratedDatabase({ stopBefore: migration });
  try {
    await db.exec(`
      INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ('owner', 'Owner', 'owner@example.com', true, now(), now());
      INSERT INTO organizations (id, name, slug, created_by_user_id) VALUES
        ('legacy', 'Legacy', '1312a152-4C48-477B-BA02-69EF6F8F640D', 'owner'),
        ('ordinary', 'Ordinary', 'team-01', 'owner'),
        ('legacy-reference', 'Legacy reference', 'legacy', 'owner');
    `);
    const slugs = () => db.query("SELECT id, slug FROM organizations ORDER BY id").then(result => result.rows);
    const expected = await slugs();
    await applyRemainingMigrations(db, migration);
    expect(await slugs()).toEqual(expected);

    const tag = readMigrationTags().find(tag => tag.endsWith(`_${migration}`))!;
    await applyMigration(db, tag);
    expect(await slugs()).toEqual(expected);
    expect((await db.query(`
      SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'organizations'::regclass AND conname = 'organizations_slug_not_id_check'
    `)).rows).toEqual([{ convalidated: false }]);

    await expect(db.exec(`
      INSERT INTO organizations (id, name, slug, created_by_user_id)
      VALUES ('new-org', 'New', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'owner')
    `)).rejects.toMatchObject({ code: "23514", constraint: "organizations_slug_not_id_check" });
    await expect(db.exec(`
      UPDATE organizations SET slug = '00000000-0000-0000-0000-000000000000' WHERE id = 'ordinary'
    `)).rejects.toMatchObject({ code: "23514", constraint: "organizations_slug_not_id_check" });
    await db.exec("UPDATE organizations SET slug = 'legacy-team' WHERE id = 'legacy'");
  } finally {
    await db.close();
  }
}, 30_000);
