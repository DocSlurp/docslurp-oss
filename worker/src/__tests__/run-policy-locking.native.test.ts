import { randomUUID } from "node:crypto";

import postgres from "postgres";
import { expect, it } from "vitest";


const url = process.env.DATABASE_URL ?? "";
const enabled = process.env.NATIVE_PG_TESTS === "1" && url !== "";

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
  let release = () => {};
  let holder: Promise<unknown> = Promise.resolve();
  try {
    const ids = await seed(pg);
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    holder = pg.begin(async (tx) => {
      await tx`select 1 from projects where id = ${ids.project} for share`;
      locked();
      await held;
    });
    await lockTaken;
    // The insert's own lock_timeout is the assertion: blocked behind the share lock, it fails with 55P03 in 2 s. No
    // wall-clock bound, which a loaded database can exceed without any lock wait.
    await pg.begin(async (tx) => {
      await tx`set local lock_timeout = '2s'`;
      await tx`insert into project_runs (id, org_id, project_id, user_id, kind, status, stage, pipeline, monthly_reservation_cents)
        values (${`${ids.run}-2`}, ${ids.org}, ${ids.project}, ${ids.user}, 'upload', 'queued', 'queued', '{}', 1)`;
    });
  } finally {
    release();
    await holder.catch(() => undefined);
    await pg.end();
  }
}, 30_000);
