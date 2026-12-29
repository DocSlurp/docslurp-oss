import { testMigrationPath } from "../test/migration-path.js";
import postgres from "postgres";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMigratedPostgres } from "../test/migrated-postgres.js";
import { computeJobAdmission } from "../db/compute-job-store.js";
import { createExtractorPluginHost, setExtractorComputeJobAdmission } from "../extractors/plugins.js";

type ReconcileRoleGrants = (client: unknown, options: { roles?: Record<string, string>; log: () => void }) => Promise<unknown>;
async function loadReconcileRoleGrants(): Promise<ReconcileRoleGrants> {
  const rolesModule = pathToFileURL(path.resolve(import.meta.dirname, "../../../server/db/roles.mjs")).href;
  return ((await import(/* @vite-ignore */ rolesModule)) as { reconcileRoleGrants: ReconcileRoleGrants }).reconcileRoleGrants;
}

let sql: ReturnType<typeof postgres>, stop: () => Promise<void>;
beforeAll(async () => {
  const db = await startMigratedPostgres();
  stop = db.stop;
  sql = postgres(db.url, { max: 1, prepare: false, onnotice: () => {} });
  await sql.unsafe("create role docslurp_app nologin; create role docslurp_worker nologin; create role custom_app nologin");
  await sql.unsafe("grant select,insert,update,delete on compute_job_fleets,compute_job_tickets to custom_app");
  // Re-applying the migration once roles exist closes inherited grants before any reconciliation.
  await sql.unsafe(await readFile(testMigrationPath("0186_compute_job_admission.sql"), "utf8"));
  await sql.unsafe(await readFile(testMigrationPath("20261221T1440_page_weighted_job_admission.sql"), "utf8"));
  await sql.unsafe(await readFile(testMigrationPath("20261229T0218_elastic_job_admission.sql"), "utf8"));
  const [upgrade] = await sql`select has_table_privilege('custom_app','compute_job_fleets','UPDATE') as cap_write,
    has_table_privilege('custom_app','compute_job_tickets','SELECT') as ticket_read`;
  expect(upgrade).toEqual({ cap_write: false, ticket_read: false });
  const client = { query: async (statement: string, params: unknown[] = []) => ({ rows: await sql.unsafe(statement, params as postgres.ParameterOrJSON<never>[]) }) };
  await (await loadReconcileRoleGrants())(client, { log: () => {} });
}, 120_000);
afterAll(async () => { await sql?.end(); await stop?.(); });

const org = (name: string) => createHash("sha256").update(`test-org:${name}`).digest("hex");
async function fleet(maxJobs: number, perOrg: number, enabled = true) {
  const id = `test-jobs:${randomUUID()}`;
  await sql`insert into compute_job_fleets(id,max_jobs,max_jobs_per_org,enabled) values(${id},${maxJobs},${perOrg},${enabled})`;
  return id;
}
async function asRole<T>(role: string, work: () => Promise<T>) {
  await sql.unsafe(`set role ${role}`);
  try { return await work(); } finally { await sql.unsafe("reset role"); }
}
/**
 * One simulated worker: its own admission object. PGlite serves one connection, so these share it; true parallel
 * connections are exercised by compute-job-admission.pg.test.ts against real PostgreSQL.
 */
const worker = () => computeJobAdmission(sql);
async function enqueue(f: string, orgName: string, pages = 1, w = worker()) {
  const ticketId = randomUUID();
  expect(await w.register({ fleetId: f, ticketId, orgKey: org(orgName), pages }, "waiting", 60)).toBe(true);
  return ticketId;
}

describe("fleet-wide fair job admission", () => {
  it("signals approaching grants only within the same live elastic queue and organization", async () => {
    const f = await fleet(36, 4), gate = worker();
    const tickets: string[] = [];
    for (let i = 0; i < 40; i++) tickets.push(await enqueue(f, "a"));
    const hint = (index: number, name = "a") => gate.queueHint!(f, tickets[index], org(name));
    expect(await hint(16)).toBe("deep");
    await sql`update compute_job_fleets set borrow_step_seconds=1 where id=${f}`;
    expect(await hint(0)).toBe("front");
    expect(await hint(16)).toBe("approaching");
    expect(await hint(16, "b")).toBe("deep");
    expect(await hint(34)).toBe("following");
    expect(await hint(39)).toBe("deep");
    await gate.release(f, tickets[16]);
    expect(await hint(16)).toBe("deep");
  });

  it("keeps elastic page reservations within budget and drains for a large fair winner", async () => {
    const f = await fleet(20, 2);
    await sql`update compute_job_fleets set max_pages=20, max_pages_per_org=4, borrow_step_seconds=60 where id=${f}`;
    const a = await enqueue(f, "a", 10);
    const tooBig = await enqueue(f, "b", 21);
    const b = await enqueue(f, "b", 9);

    await sql`update compute_job_tickets set queued_at=queued_at-interval '1 second' where id=${a}`;
    expect(await worker().admit(f, a, 60)).toBe("waiting");
    const small = await enqueue(f, "a");
    await sql`update compute_job_tickets set queued_at=queued_at-interval '5 minutes' where fleet_id=${f}`;
    await asRole("docslurp_worker", async () => {
      expect(await worker().admit(f, a, 60)).toBe("admitted");
      expect(await worker().admit(f, tooBig, 60)).toBe("unavailable");
      expect(await worker().admit(f, b, 60)).toBe("waiting");
      expect(await worker().admit(f, small, 60)).toBe("waiting");
      await worker().release(f, a);
      expect(await worker().admit(f, b, 60)).toBe("admitted");
      await expect(sql`update compute_job_fleets set borrow_step_seconds=1 where id=${f}`).rejects.toThrow();
    });
  });

  it("never admits past the fleet or organization cap, and a burst cannot starve another organization", async () => {
    const f = await fleet(4, 3);
    const a = [] as string[];
    for (let i = 0; i < 8; i++) a.push(await enqueue(f, "a"));
    const b = await enqueue(f, "b");
    const states = [] as string[];
    for (const id of [...a, b]) states.push(await worker().admit(f, id, 60));
    // Org A's burst arrived first, yet holds only its cap (3); org B's single job takes the fourth slot.
    expect(states.filter((s) => s === "admitted")).toHaveLength(4);
    expect(states.at(-1)).toBe("admitted");
    expect(states.slice(0, 3)).toEqual(["admitted", "admitted", "admitted"]);
    const demand = await worker().demand(f, org("b"));
    expect(demand).toMatchObject({ maxJobs: 4, maxJobsPerOrg: 3, org: { admitted: { jobs: 1, pages: 1 }, waiting: { jobs: 0 } },
      fleet: { admitted: { jobs: 4 }, waiting: { jobs: 5 } } });
  });

  it("gives a freed slot to the organization holding the fewest, not to the oldest waiter (cap exhaustion)", async () => {
    const f = await fleet(2, 2);
    const a1 = await enqueue(f, "a"), a2 = await enqueue(f, "a"), a3 = await enqueue(f, "a");
    expect(await worker().admit(f, a1, 60)).toBe("admitted");
    expect(await worker().admit(f, a2, 60)).toBe("admitted");
    expect(await worker().admit(f, a3, 60)).toBe("waiting");
    const b1 = await enqueue(f, "b");
    expect(await worker().admit(f, b1, 60)).toBe("waiting");
    await worker().release(f, a1);
    // A's older waiter loses to B, which holds nothing.
    expect(await worker().admit(f, a3, 60)).toBe("waiting");
    expect(await worker().admit(f, b1, 60)).toBe("admitted");
  });

  it("page limits hold a batch of pages however they are split into jobs, and pages decide whose turn it is", async () => {
    const f = await fleet(100, 100);
    await sql`update compute_job_fleets set max_pages=12, max_pages_per_org=8 where id=${f}`;
    const admit = async (ids: string[]) => { const states = [] as string[]; for (const id of ids) states.push(await worker().admit(f, id, 60)); return states; };
    const singles = [] as string[];
    for (let i = 0; i < 10; i++) singles.push(await enqueue(f, "a"));
    // Ten one-page jobs of one organization: eight pages, not all ten.
    expect((await admit(singles)).filter((state) => state === "admitted")).toHaveLength(8);
    // Another organization's large job is not locked out by its size; it passes the fleet limit, and then nothing starts.
    const large = await enqueue(f, "b", 40), late = await enqueue(f, "c");
    expect(await admit([large, late])).toEqual(["admitted", "waiting"]);
    await worker().release(f, large);
    // C holds no pages: it goes before A's older waiters, which are at A's limit anyway.
    expect(await admit([singles[8]!, late])).toEqual(["waiting", "admitted"]);
    // Freed pages go to A again, one page for one page.
    await worker().release(f, singles[0]!);
    expect(await admit([singles[8]!, singles[9]!])).toEqual(["admitted", "waiting"]);
  });

  it("page limits rank organizations by pages, while the job limits still apply", async () => {
    const f = await fleet(3, 3);
    await sql`update compute_job_fleets set max_pages=1000, max_pages_per_org=1000 where id=${f}`;
    const big = await enqueue(f, "a", 50), s1 = await enqueue(f, "b"), s2 = await enqueue(f, "b");
    for (const id of [big, s1]) expect(await worker().admit(f, id, 60)).toBe("admitted");
    // One slot left. A (50 pages in one job) queued first; B (one page in one job) holds fewer pages and wins it.
    const a2 = await enqueue(f, "a");
    expect(await worker().admit(f, s2, 60)).toBe("admitted");
    expect(await worker().admit(f, a2, 60)).toBe("waiting");
  });

  it("refuses an organization page limit above the fleet's", async () => {
    const f = await fleet(100, 100);
    await expect(sql`update compute_job_fleets set max_pages=20, max_pages_per_org=21 where id=${f}`).rejects.toThrow(/org_pages_within_fleet/);
    await sql`update compute_job_fleets set max_pages=20, max_pages_per_org=20 where id=${f}`;
    await sql`update compute_job_fleets set max_pages=null where id=${f}`;
  });

  it("leaves room for other organizations after one overshoots its page limit", async () => {
    const f = await fleet(50, 50);
    await sql`update compute_job_fleets set max_pages=20, max_pages_per_org=5 where id=${f}`;
    // One page short of its limit, A may pass it by one job; then only others are admitted.
    const states = [] as string[];
    for (const pages of [4, 10, 1]) states.push(await worker().admit(f, await enqueue(f, "a", pages), 60));
    expect(states).toEqual(["admitted", "admitted", "waiting"]);
    expect(await worker().admit(f, await enqueue(f, "b", 5), 60)).toBe("admitted");
  });

  it("without page limits a fleet counts jobs only", async () => {
    const f = await fleet(2, 1);
    expect((await sql`select max_pages, max_pages_per_org from compute_job_fleets where id=${f}`)[0]).toEqual({ max_pages: null, max_pages_per_org: null });
    const a1 = await enqueue(f, "a", 5000), a2 = await enqueue(f, "a"), b1 = await enqueue(f, "b", 5000);
    expect(await worker().admit(f, a1, 60)).toBe("admitted");
    expect(await worker().admit(f, a2, 60)).toBe("waiting");
    expect(await worker().admit(f, b1, 60)).toBe("admitted");
  });

  it("two organizations racing across simulated workers stay within both caps", async () => {
    const f = await fleet(6, 4);
    const w1 = worker(), w2 = worker();
    const tickets = await Promise.all([
      ...Array.from({ length: 12 }, () => enqueue(f, "a", 2, w1)),
      ...Array.from({ length: 4 }, () => enqueue(f, "b", 1, w2)),
    ]);
    // Every worker polls every ticket it owns, interleaved, twice (later polls see slots admitted by other workers).
    for (let round = 0; round < 2; round++) await Promise.all(tickets.map((id, i) => (i < 12 ? w1 : w2).admit(f, id, 60)));
    const rows = await sql<{ org_key: string; n: number }[]>`select org_key, count(*)::int as n from compute_job_tickets
      where fleet_id=${f} and state='admitted' group by org_key`;
    const held = Object.fromEntries(rows.map((r) => [r.org_key, r.n]));
    expect((held[org("a")] ?? 0) + (held[org("b")] ?? 0)).toBe(6);
    expect(held[org("a")]).toBeLessThanOrEqual(4);
    // B's four arrive after A's twelve and still get at least the slots A cannot hold.
    expect(held[org("b")]).toBeGreaterThanOrEqual(2);
  });

  it("reclaims a dead worker's slot when its lease lapses (worker restart)", async () => {
    const f = await fleet(1, 1);
    const dead = await enqueue(f, "a");
    expect(await worker().admit(f, dead, 60)).toBe("admitted");
    const waiting = await enqueue(f, "b", 1, worker());
    expect(await worker().admit(f, waiting, 60)).toBe("waiting");
    // The worker holding `dead` crashed and stopped renewing: its lease runs out.
    await sql`update compute_job_tickets set expires_at = clock_timestamp() - interval '1 second' where id=${dead}`;
    expect(await worker().admit(f, waiting, 60)).toBe("admitted");
    // The restarted worker cannot keep using the slot it lost.
    expect(await worker().renew(f, dead, 60)).toBe(false);
    expect(await worker().admit(f, dead, 60)).toBe("unknown");
  });

  it("routing tickets count as demand but never hold a slot until they join the queue", async () => {
    const f = await fleet(1, 1);
    const id = randomUUID();
    expect(await worker().register({ fleetId: f, ticketId: id, orgKey: org("a"), pages: 7 }, "routing", 30)).toBe(true);
    expect((await worker().demand(f, org("a")))?.org.routing).toEqual({ jobs: 1, pages: 7 });
    const queued = await enqueue(f, "b");
    expect(await worker().admit(f, queued, 60)).toBe("admitted");
    expect(await worker().admit(f, id, 60)).toBe("waiting");
  });

  it("fails closed on a missing or disabled fleet and refuses a reused ticket id", async () => {
    const off = await fleet(4, 2, false);
    const id = randomUUID();
    expect(await worker().register({ fleetId: off, ticketId: id, orgKey: org("a"), pages: 1 }, "waiting", 60)).toBe(false);
    expect(await worker().admit(off, id, 60)).toBe("unavailable");
    expect(await worker().demand(off, org("a"))).toBeNull();
    expect(await worker().demand("test-jobs:missing", org("a"))).toBeNull();
    const f = await fleet(2, 1);
    const reused = await enqueue(f, "a");
    await expect(worker().register({ fleetId: f, ticketId: reused, orgKey: org("b"), pages: 1 }, "waiting", 60)).rejects.toThrow(/cannot be reused/);
    await expect(worker().register({ fleetId: f, ticketId: randomUUID(), orgKey: "org-id-not-hash", pages: 1 }, "waiting", 60)).rejects.toThrow(/organization key/);
    await expect(worker().register({ fleetId: f, ticketId: randomUUID(), orgKey: org("a"), pages: 0 }, "waiting", 60)).rejects.toThrow(/pages/);
  });

  it("runs as the worker role; the API role reaches neither the tickets nor the admission function", async () => {
    const f = await fleet(2, 1);
    await asRole("docslurp_worker", async () => {
      const id = await enqueue(f, "a");
      expect(await worker().admit(f, id, 60)).toBe("admitted");
      await expect(sql`update compute_job_fleets set max_jobs=100 where id=${f}`).rejects.toThrow();
    });
    await asRole("docslurp_app", async () => {
      await expect(sql`select * from compute_job_tickets`).rejects.toThrow();
      await expect(sql`select public.compute_job_admit(${f}, ${randomUUID()}::uuid, 60)`).rejects.toThrow();
    });
  });

  it("binds the host seam, and an unbound worker refuses", async () => {
    const host = createExtractorPluginHost();
    setExtractorComputeJobAdmission(undefined);
    await expect(host.computeJobAdmission.demand("x", org("a"))).rejects.toThrow(/not bound/);
    setExtractorComputeJobAdmission(computeJobAdmission(sql));
    const f = await fleet(1, 1);
    expect(await host.computeJobAdmission.demand(f, org("a"))).toMatchObject({ maxJobs: 1 });
    setExtractorComputeJobAdmission(undefined);
  });
});

it("reports promotion proximity only for a live ticket of the given fleet and organization", async () => {
  const f = await fleet(2, 1), a = computeJobAdmission(sql);
  const ids = Array.from({ length: 16 }, () => randomUUID());
  for (const ticketId of ids) {
    await a.register({ fleetId: f, ticketId, orgKey: org("a"), pages: 1 }, "waiting", 60);
  }
  const last = ids.at(-1)!;
  expect(await a.nearFront!(f, last, org("a"))).toBe(false);
  for (const ticket of ids.slice(0, -1)) await a.release(f, ticket);
  expect(await a.nearFront!(f, last, org("a"))).toBe(true);
  expect(await a.nearFront!(f, last, org("b"))).toBe(false);
  expect(await a.nearFront!("other", last, org("a"))).toBe(false);
  expect(await a.admit(f, last, 60)).toBe("admitted");
  expect(await a.nearFront!(f, last, org("a"))).toBe(true);
  await a.release(f, last);
  expect(await a.nearFront!(f, last, org("a"))).toBe(false);
});
