import { expect, it } from "vitest";
import { applyRemainingMigrations, createMigratedDatabase } from "../test/migrated-db.js";

it("keeps legacy organization references and unrelated updates intact", async () => {
  const migration = "reserve_organization_id_slugs";
  const db = await createMigratedDatabase({ stopBefore: migration });
  try {
    const legacySlug = "1312a152-4C48-477B-BA02-69EF6F8F640D";
    await db.exec(`
      INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ('owner', 'Owner', 'owner@example.com', true, now(), now());
      INSERT INTO organizations (id, name, slug, created_by_user_id)
      VALUES ('legacy', 'Legacy', '${legacySlug}', 'owner');
    `);
    await applyRemainingMigrations(db, migration);
    await db.exec("UPDATE organizations SET name = 'Renamed' WHERE id = 'legacy'");
    expect((await db.query("SELECT name, slug FROM organizations WHERE id = 'legacy'")).rows)
      .toEqual([{ name: "Renamed", slug: legacySlug }]);
  } finally {
    await db.close();
  }
}, 30_000);
