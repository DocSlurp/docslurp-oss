import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { createMigratedDatabase } from "../../test/migrated-db.js";
import { serveOnRandomPort } from "../../test/migrated-postgres.js";
import { PostgresPageReaderOrgBudget } from "../page-reader-budget.js";

let db: Awaited<ReturnType<typeof createMigratedDatabase>>;
let server: Awaited<ReturnType<typeof serveOnRandomPort>>["server"];
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createMigratedDatabase();
  const served = await serveOnRandomPort(db);
  server = served.server;
  sql = postgres(`postgres://postgres@127.0.0.1:${served.port}/postgres`, { max: 1, prepare: false });
}, 120_000);
afterAll(async () => { await sql?.end(); await server?.stop(); await db?.close(); });
beforeEach(async () => { await sql`delete from ocr_page_reader_org_spend`; });

it("admits within the org's daily cap and refuses the job that would pass it", async () => {
  const budget = new PostgresPageReaderOrgBudget(sql);
  const first = await budget.admit({ orgId: "org-a", reserveCents: 40, capCents: 100 });
  const second = await budget.admit({ orgId: "org-a", reserveCents: 40, capCents: 100 });
  expect(first.admitted && second.admitted).toBe(true);
  expect(await budget.admit({ orgId: "org-a", reserveCents: 40, capCents: 100 })).toEqual({ admitted: false, committedCents: 80 });
  // Another organization is untouched.
  expect((await budget.admit({ orgId: "org-b", reserveCents: 40, capCents: 100 })).admitted).toBe(true);
  // Settling replaces a reservation with the recorded cost, freeing the difference.
  if (first.admitted) await budget.settle(first.ticket, 5);
  expect((await budget.admit({ orgId: "org-a", reserveCents: 40, capCents: 100 })).admitted).toBe(true);
});

// PGlite serves one session at a time, so this checks the counting under interleaved callers; cross-worker exclusion is the
// organization's advisory transaction lock (the same pattern as the vision ledger).
it("concurrent admissions never pass the cap together", async () => {
  const budget = new PostgresPageReaderOrgBudget(sql);
  const results = await Promise.all(Array.from({ length: 10 }, () => budget.admit({ orgId: "org-race", reserveCents: 30, capCents: 100 })));
  expect(results.filter((result) => result.admitted)).toHaveLength(3);
});

it("keeps an unsettled reservation for the day and ignores earlier days", async () => {
  const budget = new PostgresPageReaderOrgBudget(sql);
  await sql`insert into ocr_page_reader_org_spend (id, org_id, day, reserved_cents, cost_cents, settled)
    values ('yesterday', 'org-a', (now() at time zone 'utc')::date - 1, 0, 90, true)`;
  expect((await budget.admit({ orgId: "org-a", reserveCents: 90, capCents: 100 })).admitted).toBe(true); // a crashed job's ticket
  expect((await budget.admit({ orgId: "org-a", reserveCents: 20, capCents: 100 })).admitted).toBe(false);
  // A cap of 0 sends nothing.
  expect((await budget.admit({ orgId: "org-z", reserveCents: 0, capCents: 0 })).admitted).toBe(false);
});

it("releases only the organization's own unsettled, cost-free ticket", async () => {
  const budget = new PostgresPageReaderOrgBudget(sql);
  const mine = await budget.admit({ orgId: "org-a", reserveCents: 40, capCents: 100 });
  const theirs = await budget.admit({ orgId: "org-b", reserveCents: 40, capCents: 100 });
  const settled = await budget.admit({ orgId: "org-a", reserveCents: 30, capCents: 100 });
  if (!mine.admitted || !theirs.admitted || !settled.admitted) throw new Error("not admitted");
  // Another organization's ticket, an unknown ticket and an empty scope are refused.
  expect(await budget.releaseUnused(theirs.ticket, "org-a")).toBe(false);
  expect(await budget.releaseUnused("no-such-ticket", "org-a")).toBe(false);
  expect(await budget.releaseUnused(mine.ticket, "")).toBe(false);
  expect(await budget.committedCents("org-b")).toBe(40);
  // A ticket already settled (another job's outcome) keeps its cost.
  await budget.settle(settled.ticket, 12);
  expect(await budget.releaseUnused(settled.ticket, "org-a")).toBe(false);
  expect(await budget.committedCents("org-a")).toBe(52);
  expect(await budget.recordedCents("org-a")).toBe(12);
  // The organization's own open ticket goes back to 0, once.
  expect(await budget.releaseUnused(mine.ticket, "org-a")).toBe(true);
  expect(await budget.releaseUnused(mine.ticket, "org-a")).toBe(false);
  expect(await budget.committedCents("org-a")).toBe(12);
});

it("settles an unused warm-up at its reported cost, capped at the reservation, only for the organization's own open ticket", async () => {
  const budget = new PostgresPageReaderOrgBudget(sql);
  const mine = await budget.admit({ orgId: "org-a", reserveCents: 45, capCents: 100 });
  const capped = await budget.admit({ orgId: "org-a", reserveCents: 45, capCents: 100 });
  const theirs = await budget.admit({ orgId: "org-b", reserveCents: 45, capCents: 100 });
  if (!mine.admitted || !capped.admitted || !theirs.admitted) throw new Error("not admitted");
  // Negative: another organization's scope never settles (or touches) a ticket.
  expect(await budget.settleUnused(theirs.ticket, "org-a", 0)).toBe(false);
  expect(await budget.settleUnused(mine.ticket, "org-b", 0)).toBe(false);
  expect(await budget.settleUnused(mine.ticket, "", 0)).toBe(false);
  expect(await budget.settleUnused("no-such-ticket", "org-a", 0)).toBe(false);
  expect(await budget.committedCents("org-b")).toBe(45);
  expect(await budget.committedCents("org-a")).toBe(90);
  // The organization's own open ticket settles at the VM time, once; never above the reservation.
  expect(await budget.settleUnused(mine.ticket, "org-a", 3.5)).toBe(true);
  expect(await budget.settleUnused(mine.ticket, "org-a", 0)).toBe(false);
  expect(await budget.settleUnused(capped.ticket, "org-a", 500)).toBe(true);
  expect(await budget.committedCents("org-a")).toBe(48.5);
  expect(await budget.committedCents("org-b")).toBe(45);
});
