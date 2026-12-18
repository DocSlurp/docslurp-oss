import type { PGlite } from "@electric-sql/pglite";
import { isProjectPolicyEditRefusal } from "@docslurp/shared";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { createMigratedDatabase } from "../test/migrated-db.js";

/**
 * Migration 0206: a project's stored privacy mode and PII policy change only in a transaction that set
 * docslurp.pii_policy_edit to that project's id (the explicit settings edit). Every other write keeps both keys, and one
 * that would change them is refused, never narrowing a policy it cannot read (a newer build's detector or action).
 */
let db: PGlite;
const newer = { quality: "auto", privacyMode: "strict-privacy", piiPolicy: { enabled: true, action: "shred_on_sight", patterns: ["ssn", "mvidia-badge-id"], allowlistPatterns: [] } };

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@x');
    insert into organizations(id, name, slug, created_by_user_id) values ('o1', 'MVIDIA', 'mvidia', 'u1');
    insert into projects(id, org_id, user_id, name, pipeline) values ('p1', 'o1', 'u1', 'Export controls', '{}'), ('p2', 'o1', 'u1', 'Jacket orders', '{}'),
      ('p3', 'o1', 'u1', 'Shipping manifests', '[]');
  `);
}, 120_000);
afterAll(async () => { await db?.close(); });

beforeEach(async () => {
  await db.exec(`begin; select set_config('docslurp.pii_policy_edit', 'p1', true);
    update projects set pipeline = '${JSON.stringify(newer)}'::jsonb, name = 'Export controls' where id = 'p1'; commit;`);
});

const stored = async () => (await db.query<{ pipeline: Record<string, unknown> }>(`select pipeline from projects where id = 'p1'`)).rows[0]!.pipeline;
const refusal = async (statement: string) => db.exec(statement).then(() => null, (error: unknown) => error);

it("writes that leave both keys alone pass with no setting (an older build's rename, model override or indexing mode)", async () => {
  await db.exec(`update projects set name = 'Export controls v2' where id = 'p1'`);
  await db.exec(`update projects set pipeline = jsonb_set(pipeline, '{indexingMode}', '"visual"') where id = 'p1'`);
  await db.exec(`update projects set pipeline = pipeline || '{"quality":"balanced"}'::jsonb where id = 'p1'`);
  expect(await stored()).toMatchObject({ indexingMode: "visual", quality: "balanced", piiPolicy: newer.piiPolicy, privacyMode: "strict-privacy" });
});

it("a write that narrows the PII policy or changes the privacy mode outside a policy edit is refused, nothing written", async () => {
  for (const statement of [
    `update projects set pipeline = jsonb_set(pipeline, '{piiPolicy,patterns}', '["ssn"]') where id = 'p1'`,
    `update projects set pipeline = jsonb_set(pipeline, '{piiPolicy,action}', '"block_indexing"') where id = 'p1'`,
    `update projects set pipeline = pipeline - 'piiPolicy' where id = 'p1'`,
    `update projects set pipeline = jsonb_set(pipeline, '{privacyMode}', '"standard"') where id = 'p1'`,
    `update projects set pipeline = '{}' where id = 'p1'`,
  ]) {
    const error = await refusal(statement);
    expect(error).toMatchObject({ code: "23514" });
    expect(isProjectPolicyEditRefusal(error)).toBe(true);
  }
  expect(await stored()).toEqual(newer);
});

it("the policy edit's setting covers only its own project and its own transaction", async () => {
  // Another project's id does not authorise this one.
  expect(isProjectPolicyEditRefusal(await refusal(`begin; select set_config('docslurp.pii_policy_edit', 'p2', true);
    update projects set pipeline = '{}' where id = 'p1'; commit;`))).toBe(true);
  await db.exec("rollback").catch(() => undefined);
  // Its own id does, inside the transaction that set it.
  await db.exec(`begin; select set_config('docslurp.pii_policy_edit', 'p1', true);
    update projects set pipeline = jsonb_set(pipeline, '{piiPolicy,action}', '"block_document"') where id = 'p1'; commit;`);
  expect((await stored()).piiPolicy).toMatchObject({ action: "block_document" });
  // Transaction-local: the next transaction has no setting.
  expect(isProjectPolicyEditRefusal(await refusal(`update projects set pipeline = '{}' where id = 'p1'`))).toBe(true);
});

it("a pipeline that is not an object is a policy of its own: replacing it, or turning an object into one, is a policy edit", async () => {
  for (const [from, to] of [["[]", "{}"], ["null", "{}"], ['"corrupt"', "{}"], ["123", "{}"], ["{}", "[]"], ["{}", "null"]]) {
    await db.exec(`begin; select set_config('docslurp.pii_policy_edit', 'p3', true); update projects set pipeline = '${from}'::jsonb where id = 'p3'; commit;`);
    expect(isProjectPolicyEditRefusal(await refusal(`update projects set pipeline = '${to}'::jsonb where id = 'p3'`)), `${from} -> ${to}`).toBe(true);
    // The explicit settings edit replaces it (the strictest settings take its place).
    await db.exec(`begin; select set_config('docslurp.pii_policy_edit', 'p3', true); update projects set pipeline = '${to}'::jsonb where id = 'p3'; commit;`);
  }
  // Rewriting a non-object pipeline with itself is no change.
  await db.exec(`begin; select set_config('docslurp.pii_policy_edit', 'p3', true); update projects set pipeline = '[]'::jsonb where id = 'p3'; commit;`);
  await db.exec(`update projects set pipeline = '[]'::jsonb where id = 'p3'`);
});

it("the setting names the row's existing id: a write that also changes the id is refused", async () => {
  expect(isProjectPolicyEditRefusal(await refusal(`begin; select set_config('docslurp.pii_policy_edit', 'p-new', true);
    update projects set id = 'p-new', pipeline = '{}' where id = 'p1'; commit;`))).toBe(true);
  await db.exec("rollback").catch(() => undefined);
  expect(isProjectPolicyEditRefusal(await refusal(`begin; select set_config('docslurp.pii_policy_edit', 'p1', true);
    update projects set id = 'p-new', pipeline = '{}' where id = 'p1'; commit;`))).toBe(true);
  await db.exec("rollback").catch(() => undefined);
  expect(await stored()).toEqual(newer);
});

it("an empty or disarmed setting never matches, even a project whose id is empty", async () => {
  await db.exec(`insert into projects(id, org_id, user_id, name, pipeline) values ('', 'o1', 'u1', 'Blank', '{}') on conflict (id) do nothing`);
  // Unset, and set to '' (what an API's policy edit leaves behind once it disarms the setting).
  expect(isProjectPolicyEditRefusal(await refusal(`update projects set pipeline = '{"privacyMode":"standard"}' where id = ''`))).toBe(true);
  expect(isProjectPolicyEditRefusal(await refusal(`begin; select set_config('docslurp.pii_policy_edit', '', true);
    update projects set pipeline = '{"privacyMode":"standard"}' where id = ''; commit;`))).toBe(true);
  await db.exec("rollback").catch(() => undefined);
  expect((await db.query<{ pipeline: unknown }>(`select pipeline from projects where id = ''`)).rows[0]!.pipeline).toEqual({});
});
