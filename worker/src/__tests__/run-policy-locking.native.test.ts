import { randomUUID } from "node:crypto";

import postgres from "postgres";
import { expect, it } from "vitest";

import { assertRunPolicyCoversProject, lockRunProjectKeyShare } from "../db/run-policy.js";

const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function seed(pg: postgres.Sql) {
  const prefix = randomUUID();
  const ids = { user: `${prefix}-u`, org: `${prefix}-o`, project: `${prefix}-p`, run: `${prefix}-r` };
  await pg`insert into "user" (id, name, email) values (${ids.user}, 'User', ${`${ids.user}@example.com`})`;
  await pg`insert into organizations (id, name, slug, created_by_user_id) values (${ids.org}, 'Org', ${ids.org}, ${ids.user})`;
  await pg`insert into projects (id, org_id, user_id, name) values (${ids.project}, ${ids.org}, ${ids.user}, 'Project')`;
  await pg`insert into project_runs (id, org_id, project_id, user_id, kind, status, stage, pipeline, monthly_reservation_cents)
    values (${ids.run}, ${ids.org}, ${ids.project}, ${ids.user}, 'reprocess', 'processing', 'quarantine', '{}', 1)`;
  return ids;
}

it.skipIf(!enabled)("a project share lock (policy check) no longer blocks run inserts in that project", async () => {
  const pg = postgres(url, { max: 3, onnotice: () => {} });
  try {
    const ids = await seed(pg);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = pg.begin(async (tx) => {
      await tx`select 1 from projects where id = ${ids.project} for share`;
      locked();
      await held;
    });
    await lockTaken;
    const started = Date.now();
    await pg.begin(async (tx) => {
      await tx`set local lock_timeout = '2s'`;
      await tx`insert into project_runs (id, org_id, project_id, user_id, kind, status, stage, pipeline, monthly_reservation_cents)
        values (${`${ids.run}-2`}, ${ids.org}, ${ids.project}, ${ids.user}, 'upload', 'queued', 'queued', '{}', 1)`;
    });
    expect(Date.now() - started).toBeLessThan(500);
    release();
    await holder;
  } finally {
    await pg.end();
  }
}, 30_000);

it.skipIf(!enabled)("seeding's lock order (project before run, short final share lock) never deadlocks with a project deletion", async () => {
  const pg = postgres(url, { max: 3, onnotice: () => {} });
  try {
    const ids = await seed(pg);
    let deletion: Promise<unknown> | undefined;
    const seeding = pg.begin(async (tx) => {
      await lockRunProjectKeyShare(tx as never, ids.run);
      await tx`select id from project_runs where id = ${ids.run} for update`;
      await assertRunPolicyCoversProject(tx as never, ids.run);
      // A project deletion arrives while the copies run: it waits on the project, never holding a run row.
      deletion = pg.begin(async (other) => {
        await other`set local lock_timeout = '10s'`;
        await other`delete from projects where id = ${ids.project}`;
      }).then(() => "deleted", (error: { code?: string }) => error.code);
      await sleep(300);
      await assertRunPolicyCoversProject(tx as never, ids.run, true);
      return "seeded";
    }).catch((error: { code?: string }) => error.code);
    const outcomes = [await seeding, await deletion];
    expect(outcomes).not.toContain("40P01");
    expect(outcomes[1]).toBe("deleted");
    // Seeding either committed first, or its final check gave way (lock timeout: a retryable rollback).
    expect(["seeded", "55P03"]).toContain(outcomes[0]);
  } finally {
    await pg.end();
  }
}, 30_000);
