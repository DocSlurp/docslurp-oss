import { describe, expect, it } from "vitest";

import { applyRemainingMigrations, createMigratedDatabase } from "../test/migrated-db.js";

describe("durable starter credit claims", () => {
  it("backfills earlier claims and remembers them after the user and personal org are deleted", async () => {
    const db = await createMigratedDatabase({ stopBefore: "starter_credit_email_claim" });
    try {
      await db.exec(`
        insert into "user" (id, name, email) values ('old', 'Old', ' Starter@Examples.test ');
        insert into organizations (id, name, is_personal, personal_owner_user_id, created_by_user_id)
          values ('old-org', 'Old', true, 'old', 'old');
      `);
      await applyRemainingMigrations(db, "starter_credit_email_claim");
      await db.exec(`
        delete from organizations where id = 'old-org';
        delete from "user" where id = 'old';
        insert into "user" (id, name, email) values ('new', 'New', 'starter@examples.test');
        insert into organizations (id, name, is_personal, personal_owner_user_id, created_by_user_id)
          values ('new-org', 'New', true, 'new', 'new');
      `);
      expect((await db.query(`
        select credit_balance_cents::int as credits,
          (select count(*)::int from starter_credit_email_claims) as claims
        from organizations where id = 'new-org'
      `)).rows).toEqual([{ credits: 0, claims: 1 }]);
    } finally {
      await db.close();
    }
  }, 120_000);
});
