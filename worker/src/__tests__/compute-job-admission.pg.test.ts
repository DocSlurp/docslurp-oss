import { testMigrationPath } from "../test/migration-path.js";
/** Real PostgreSQL concurrency gate for fair job admission. Use an explicitly supplied disposable local database. */
import postgres from "postgres";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeJobAdmission } from "../db/compute-job-store.js";

const url = process.env.TEST_DATABASE_URL;
let workers: ReturnType<typeof postgres>[] = [];
beforeAll(async () => {
  if (!url) return;
  // Eight simulated workers, each with its own connections.
  workers = Array.from({ length: 8 }, () => postgres(url, { max: 4, prepare: false, onnotice: () => {} }));
  const [{ exists }] = await workers[0]`select to_regclass('public.compute_fleets') is not null as exists`;
  if (!exists) await workers[0].unsafe(await readFile(testMigrationPath("0181_compute_fleet_admission.sql"), "utf8"));
  await workers[0].unsafe(await readFile(testMigrationPath("0186_compute_job_admission.sql"), "utf8"));
  await workers[0].unsafe(await readFile(testMigrationPath("20261221T1440_page_weighted_job_admission.sql"), "utf8"));
  await workers[0].unsafe(await readFile(testMigrationPath("20261229T0218_elastic_job_admission.sql"), "utf8"));
});
afterAll(async () => { await Promise.all(workers.map((sql) => sql.end())); });
const org = (name: string) => createHash("sha256").update(`pg-org:${name}`).digest("hex");

describe.skipIf(!url)("real PostgreSQL fair job admission", () => {
  it("renews queued and granted tickets while a different connection holds the allocator lock", async () => {
    const db = workers[0], f = `elastic:${randomUUID()}`, gate = computeJobAdmission(workers[1]);
    await db`insert into compute_job_fleets(id,max_jobs,max_jobs_per_org,enabled,borrow_step_seconds)
      values(${f},4,1,true,60)`;
    const held = randomUUID(), waiting = randomUUID();
    for (const ticketId of [held, waiting]) {
      await gate.register({ fleetId: f, ticketId, orgKey: org("a"), pages: 1 }, "waiting", 60);
      expect(await gate.admit(f, ticketId, 60)).toBe(ticketId === held ? "admitted" : "waiting");
    }
    await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('compute-job-fleet:' || ${f}::text, 0))`;
      await workers[1].begin(async (client) => {
        await client`set local lock_timeout='500ms'`;
        for (const id of [held, waiting]) {
          const [row] = await client`select compute_job_admit(${f},${id},10) as state`;
          expect(row.state).toBe(id === held ? "admitted" : "waiting");
        }
      });
      const [leases] = await tx`select count(*)::int n from compute_job_tickets where fleet_id=${f}
        and expires_at between clock_timestamp()+interval '5 seconds' and clock_timestamp()+interval '11 seconds'`;
      expect(leases.n).toBe(2);
    });
  });

  it("ramps a single backlog, keeps headroom under contention and hands returned slots to a newcomer", async () => {
    const db = workers[0], f = `elastic:${randomUUID()}`;
    await db`insert into compute_job_fleets(id,max_jobs,max_jobs_per_org,enabled,max_pages,max_pages_per_org,borrow_step_seconds)
      values(${f},96,12,true,96,12,60)`;
    const tickets = Array.from({ length: 120 }, () => randomUUID());
    await Promise.all(tickets.map((ticketId, i) => computeJobAdmission(workers[i % 8]).register(
      { fleetId: f, ticketId, orgKey: org("a"), pages: 1 }, "waiting", 60)));
    const gate = computeJobAdmission(db);
    const count = async () => (await gate.demand(f, org("a")))!.org.admitted.jobs;
    await gate.admit(f, tickets[0], 60);
    expect(await count()).toBe(12);
    await db`update compute_job_tickets set queued_at=queued_at-interval '61 seconds' where fleet_id=${f}`;
    await gate.admit(f, tickets[0], 60);
    expect(await count()).toBe(24);
    await db`update compute_job_tickets set queued_at=queued_at-interval '10 minutes' where fleet_id=${f}`;
    await Promise.all(tickets.map((id, i) => computeJobAdmission(workers[i % 8]).admit(f, id, 60)));
    const peak = await count();
    expect(peak / 96).toBeGreaterThanOrEqual(0.90);
    expect(peak / 96).toBeLessThanOrEqual(0.95);
    const b = randomUUID();
    await gate.register({ fleetId: f, ticketId: b, orgKey: org("b"), pages: 1 }, "waiting", 60);
    expect(await gate.admit(f, b, 60)).toBe("waiting");
    const [held] = await db`select id from compute_job_tickets where fleet_id=${f} and state='admitted' limit 1`;
    await gate.release(f, held.id);
    expect(await gate.admit(f, b, 60)).toBe("admitted");
    expect(await count()).toBe(peak - 1);
    await db`update compute_job_fleets set borrow_step_seconds=null where id=${f}`;
    await gate.release(f, b);
    await gate.admit(f, tickets.find(id => id !== held.id)!, 60);
    expect(await count()).toBe(peak - 1);
  });

  it("admits exactly the fleet cap, at most the organization cap, under 96 simultaneous polls from 8 workers", async () => {
    const f = `concurrency-jobs:${randomUUID()}`;
    await workers[0]`insert into compute_job_fleets(id,max_jobs,max_jobs_per_org,enabled) values(${f},8,5,true)`;
    const tickets = Array.from({ length: 48 }, (_, i) => ({ id: randomUUID(), org: i % 6 === 0 ? "b" : "a", worker: workers[i % 8] }));
    await Promise.all(tickets.map((t) => computeJobAdmission(t.worker).register({ fleetId: f, ticketId: t.id, orgKey: org(t.org), pages: 1 }, "waiting", 60)));
    for (let round = 0; round < 2; round++) {
      await Promise.all(tickets.map((t) => computeJobAdmission(t.worker).admit(f, t.id, 60)));
    }
    const rows = await workers[0]<{ org_key: string; n: number }[]>`select org_key, count(*)::int as n from compute_job_tickets
      where fleet_id=${f} and state='admitted' group by org_key`;
    const held = Object.fromEntries(rows.map((r) => [r.org_key, r.n]));
    expect((held[org("a")] ?? 0) + (held[org("b")] ?? 0)).toBe(8);
    expect(held[org("a")]).toBeLessThanOrEqual(5);
    expect(held[org("b")]).toBeGreaterThanOrEqual(3);
  });

  it("stops at the page limits, one job past them at most, under simultaneous polls from 8 workers", async () => {
    const f = `concurrency-jobs:${randomUUID()}`;
    await workers[0]`insert into compute_job_fleets(id,max_jobs,max_jobs_per_org,enabled,max_pages,max_pages_per_org) values(${f},1000,1000,true,40,24)`;
    const tickets = Array.from({ length: 96 }, (_, i) => ({ id: randomUUID(), org: i % 4 === 0 ? "b" : "a", pages: i % 4 === 0 ? 3 : 1, worker: workers[i % 8] }));
    await Promise.all(tickets.map((t) => computeJobAdmission(t.worker).register({ fleetId: f, ticketId: t.id, orgKey: org(t.org), pages: t.pages }, "waiting", 60)));
    for (let round = 0; round < 2; round++) {
      await Promise.all(tickets.map((t) => computeJobAdmission(t.worker).admit(f, t.id, 60)));
    }
    const rows = await workers[0]<{ org_key: string; n: number }[]>`select org_key, sum(pages)::int as n from compute_job_tickets
      where fleet_id=${f} and state='admitted' group by org_key`;
    const held = Object.fromEntries(rows.map((r) => [r.org_key, r.n]));
    const a = held[org("a")] ?? 0, b = held[org("b")] ?? 0;
    expect(a + b).toBeGreaterThanOrEqual(40);
    expect(a + b).toBeLessThanOrEqual(42);
    expect(Math.abs(a - b)).toBeLessThanOrEqual(5);
  });

  it("an operator disable stops admission on the next poll, whatever a worker saw earlier", async () => {
    const f = `concurrency-jobs:${randomUUID()}`;
    await workers[0]`insert into compute_job_fleets(id,max_jobs,max_jobs_per_org,enabled) values(${f},4,4,true)`;
    const id = randomUUID();
    await computeJobAdmission(workers[1]).register({ fleetId: f, ticketId: id, orgKey: org("a"), pages: 1 }, "waiting", 60);
    await workers[0]`update compute_job_fleets set enabled=false where id=${f}`;
    expect(await computeJobAdmission(workers[1]).admit(f, id, 60)).toBe("unavailable");
  });
});
