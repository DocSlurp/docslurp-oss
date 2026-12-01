import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { expect, it } from "vitest";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

it("enforces release ownership, preserves history, and reconciles grants for a late-provisioned deploy role", async () => {
  const db = new PGlite();
  const { server, port } = await serveOnRandomPort(db);
  const sql = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, { max: 1, prepare: false, onnotice: () => {} });
  const migration = await readFile(new URL("../../../server/db/migrations/20261201T0220_release_ledger.sql", import.meta.url), "utf8");
  const rolesUrl = new URL("../../../server/db/roles.mjs", import.meta.url).href;
  const { reconcileRoleGrants } = await import(/* @vite-ignore */ rolesUrl);
  const client = { query: async (statement: string, params: postgres.ParameterOrJSON<never>[] = []) => ({ rows: await sql.unsafe(statement, params) }) };
  try {
    await sql.unsafe(migration);
    await sql.unsafe("create role docslurp_release_deploy nologin; create role docslurp_app nologin; create role docslurp_worker nologin; create role unprivileged nologin");
    for (const role of ["docslurp_app", "docslurp_worker", "unprivileged"]) {
      await sql.unsafe(`set role ${role}`);
      await expect(sql`select holder from docslurp_deploy.release_lock`).rejects.toThrow(/permission denied/);
      await sql.unsafe("reset role");
    }
    // Real migration sessions can retain a temp namespace after ON COMMIT DROP.
    await sql.unsafe("create temporary table migration_scratch (id integer)");
    await sql.unsafe("grant create on schema docslurp_deploy to docslurp_release_deploy; grant update (holder) on docslurp_deploy.release_lock to docslurp_release_deploy; grant select (owner_proof) on docslurp_deploy.release_ledger to docslurp_release_deploy; grant usage on schema docslurp_deploy to docslurp_app; grant select on docslurp_deploy.release_ledger to docslurp_app");
    await reconcileRoleGrants(client, { log: () => {} });
    const [drift] = await sql`select has_schema_privilege('docslurp_app', 'docslurp_deploy', 'USAGE') as app_access,
      has_schema_privilege('docslurp_release_deploy', 'docslurp_deploy', 'CREATE') as deploy_create`;
    expect(drift).toEqual({ app_access: false, deploy_create: false });
    await sql.unsafe("grant docslurp_app to docslurp_release_deploy");
    await expect(reconcileRoleGrants(client, { log: () => {} })).rejects.toThrow(/elevated privileges/);
    await sql.unsafe("revoke docslurp_app from docslurp_release_deploy");
    await sql.unsafe("grant docslurp_release_deploy to docslurp_worker");
    await expect(reconcileRoleGrants(client, { log: () => {} })).rejects.toThrow(/elevated privileges/);
    await sql.unsafe("revoke docslurp_release_deploy from docslurp_worker");
    await sql.unsafe("create table public.private_rows (id integer); grant select on public.private_rows to docslurp_release_deploy");
    await expect(reconcileRoleGrants(client, { log: () => {} })).rejects.toThrow(/elevated privileges/);
    await sql.unsafe("revoke select on public.private_rows from docslurp_release_deploy");
    await sql.unsafe("alter table public.private_rows owner to docslurp_release_deploy");
    await expect(reconcileRoleGrants(client, { log: () => {} })).rejects.toThrow(/elevated privileges/);
    await sql.unsafe("alter table public.private_rows owner to postgres");
    await sql.unsafe(migration);
    await reconcileRoleGrants(client, { log: () => {} });

    const proof = "a".repeat(64);
    const anotherProof = "b".repeat(64);
    const claim = async (holder: string, secret = proof) => (await sql`
      select docslurp_deploy.acquire_release(${holder}, ${secret}, 'local', ${"c".repeat(40)}, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb) as ok
    `)[0]?.ok;
    const finish = async (holder: string, secret: string, result = "success") => (await sql`
      select docslurp_deploy.finish_release(${holder}, ${secret}, ${result}) as ok
    `)[0]?.ok;
    const clear = async (holder: string) => (await sql`
      select docslurp_deploy.clear_stale_release(${holder}, 'operator', 'runner stopped') as ok
    `)[0]?.ok;

    await sql.unsafe("set role docslurp_release_deploy");
    expect(await claim("first-release")).toBe(true);
    expect(await claim("first-release")).toBe(true);
    expect(await claim("next-release")).toBe(false);
    expect(await finish("first-release", anotherProof)).toBe(false);
    expect(await clear("first-release")).toBe(false);
    await expect(sql`select owner_proof from docslurp_deploy.release_ledger`).rejects.toThrow(/permission denied/);
    await expect(sql`update docslurp_deploy.release_lock set holder = null`).rejects.toThrow(/permission denied/);
    await expect(sql`update docslurp_deploy.release_ledger set outcome = 'success'`).rejects.toThrow(/permission denied/);
    await expect(sql`truncate docslurp_deploy.release_ledger`).rejects.toThrow(/permission denied/);
    await sql.unsafe("reset role");
    await sql`update docslurp_deploy.release_ledger set lease_until = now() - interval '1 day' where holder = 'first-release'`;
    await sql.unsafe("set role docslurp_release_deploy");
    expect(await claim("next-release")).toBe(false);
    expect(await clear("not-the-holder")).toBe(false);
    expect(await clear("first-release")).toBe(true);
    expect(await claim("next-release")).toBe(true);
    expect(await finish("next-release", proof)).toBe(true);
    expect(await finish("next-release", proof)).toBe(true);
    expect(await finish("next-release", proof, "failure")).toBe(false);
    expect(await claim("first-release")).toBe(false);
    expect(await sql`select holder, outcome, cleared_by from docslurp_deploy.release_ledger order by holder`).toEqual([
      { holder: "first-release", outcome: "cleared", cleared_by: "operator" },
      { holder: "next-release", outcome: "success", cleared_by: null },
    ]);
  } finally {
    await sql.end();
    await server.stop();
    await db.close();
  }
}, 30_000);
