import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Store } from "../db/store.js";
import { recordMaterializedPageFee } from "../db/page-base-fee.js";
import { debitRunUsageCredits, persistRunUsageEvents } from "../db/usage-event-store.js";
import { recordVisionRead, VisionRunGuard, type VisionAttemptPurpose, type VisionGuardConfig } from "../lib/vision-attempt-guard.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import type { VisionPageTask } from "../temporal/shared.js";
import { createMigratedDatabase, applyRemainingMigrations } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/** The Postgres vision attempt ledger (migration 0105) behind the vision guard. */
let db: PGlite;
let server: PGLiteSocketServer;
let store: Store;

const config: VisionGuardConfig = {
  pageAttempts: 2, regionAttempts: 4, breakerMinFailures: 1_000, breakerFailureRate: 1, orgLimitCents: 10, throttleAllowance: 5, routeOverrunLimit: 3, routeWeightCorrectionMax: 4,
};

async function insertRuns(rows: Array<[runId: string, orgId: string | null, projectId: string]>): Promise<void> {
  // Null-org rows are historical fixtures seeded before monthly admission existed.
  for (const [id, org, ws] of rows.filter(([, org]) => org === null)) {
    const existing = await db.query("select id from project_runs where id=$1 and org_id is null and project_id=$2", [id, ws]);
    expect(existing.rows).toHaveLength(1);
  }
  const values = rows.filter(([, org]) => org !== null).map(([id, org, ws]) =>
    `(100, '${id}', ${org ? `'${org}'` : "null"}, 'u1', '${ws}', 'upload', 'processing', 'vision-extract', '{}', '{}')`);
  if (values.length) await db.exec(`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts) values ${values.join(", ")};`);
}

const count = async (query: string) => Number((await db.query<{ n: number }>(query)).rows[0]?.n ?? 0);
const orgCount = (org: string) => count(`select count(*)::int as n from vision_org_attempts where org_id = '${org}'`);
const orgCents = (org: string) => count(`select coalesce(sum(weight_cents), 0)::float8 as n from vision_org_attempts where org_id = '${org}'`);

/** `orgId` is what the caller believes; the backend scopes by the run row. */
const guardOf = (runId: string, orgId: string | null = null, overrides: Partial<VisionGuardConfig> = {}) =>
  new VisionRunGuard({ id: runId, orgId }, { ...config, ...overrides }, store.visionAttempts);

/** One call sending `requests` requests (failed or not), optionally charging its page, then settling. */
async function call(guard: VisionRunGuard, pageNumber: number, requests: number,
  outcome: { failed?: boolean; charged?: boolean } = {}, purpose: VisionAttemptPurpose = "page") {
  const gate = guard.call({ documentId: "d1", pageNumber, purpose });
  try {
    for (let n = 0; n < requests; n += 1) {
      await gate.admit({ weightCents: 1 });
      if (outcome.failed) gate.failed();
    }
    if (outcome.charged) gate.charged();
  } finally {
    await gate.finish();
  }
}

beforeAll(async () => {
  db = await createMigratedDatabase({ stopBefore: "monthly_admission_receipts" });
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@x');
    insert into organizations(id, name, slug, created_by_user_id)
      values ('o1', 'One', 'one', 'u1'), ('o2', 'Two', 'two', 'u1'), ('o3', 'Three', 'three', 'u1'), ('o4', 'Four', 'four', 'u1'), ('o-budget', 'Budget', 'budget', 'u1');
    insert into projects(id, org_id, user_id, name)
      values ('w1', 'o1', 'u1', 'W'), ('w2', 'o2', 'u1', 'W2'), ('w3', 'o3', 'u1', 'W3'), ('w4', 'o4', 'u1', 'W4'), ('w-budget', 'o-budget', 'u1', 'WB'), ('w-none', null, 'u1', 'Orphan');
  `);
  await db.exec(`
    insert into organizations(id,name,slug,created_by_user_id) values ('o9','Nine','nine','u1'),('o11','Eleven','eleven','u1');
    insert into projects(id,org_id,user_id,name) values ('w9','o9','u1','W9'),('w11','o11','u1','W11');
    insert into project_runs(id,org_id,user_id,project_id,kind,status,stage,pipeline) values
      ('null-org',null,'u1','w4','upload','processing','vision-extract','{}'),
      ('no-org-at-all',null,'u1','w-none','upload','processing','vision-extract','{}'),
      ('null-org-billed',null,'u1','w9','upload','processing','vision-extract','{}'),
      ('null-org-fee',null,'u1','w11','upload','processing','materialize','{}');
  `);
  await applyRemainingMigrations(db, "monthly_admission_receipts");
  const served = await serveOnRandomPort(db);
  server = served.server;
  const url = `postgres://postgres@127.0.0.1:${served.port}/postgres`;
  store = new Store(url, 60_000, { poolMax: 1, workerSlots: { ttlMs: 60_000, globalCap: 0, defaultOrgSlots: 2 } });
}, 120_000);

afterAll(async () => {
  await store?.close();
  await server?.stop();
  await db?.close();
});

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("PostgresVisionAttemptBackend", () => {
  it("stops many small runs of one org at the org's uncharged count and leaves another org alone", async () => {
    const runs = Array.from({ length: 6 }, (_, index) => `small-${index}`);
    await insertRuns([...runs.map((id): [string, string, string] => [id, "o1", "w1"]), ["other-org", "o2", "w2"]]);
    const stops: string[] = [];
    for (const runId of runs) {
      // Each run: two rejected pages of two requests, under its page bound and breaker.
      const guard = guardOf(runId);
      try {
        for (let page = 1; page <= 2; page += 1) await call(guard, page, 2, { failed: true });
      } catch (error) {
        stops.push(`${runId}:${(error as { stop: { reason: string } }).stop.reason}`);
      }
    }
    // Ten uncharged requests: the third run is refused on its third request, and every later run too.
    expect(stops).toEqual(["small-2:org-attempt-limit", "small-3:org-attempt-limit", "small-4:org-attempt-limit", "small-5:org-attempt-limit"]);
    expect(await orgCount("o1")).toBe(10);
    // The caller's org never moves the scope: claiming o1 for o2's run counts against o2.
    await call(guardOf("other-org", "o1"), 1, 2, { failed: true });
    expect(await orgCount("o2")).toBe(2);
    expect(await orgCount("o1")).toBe(10);
  }, 60_000);

  // Classification caps encoding-only reads per routing decision; this is
  // the durable bound. A retried activity whose routing ran again on valid facts that nominate other pages reads no more.
  it("encoding-read: the per-document page cap holds across a retry whose re-routed facts nominate a different page set", async () => {
    await insertRuns([["run-encoding-budget", "o-budget", "w-budget"]]);
    const cap = 3;
    const admit = async (guard: VisionRunGuard, pageNumber: number, purpose: VisionAttemptPurpose = "encoding-read") => {
      const gate = guard.call({ documentId: "math-doc", pageNumber, purpose, ...(purpose === "encoding-read" ? { documentPageLimit: cap } : {}) });
      try { await gate.admit({ weightCents: 0.001 }); return true; } catch { return false; } finally { await gate.finish(); }
    };
    // First routing decision: pages 1-3 (the cap) are encoding reads.
    const first = guardOf("run-encoding-budget", null, { orgLimitCents: 1_000 });
    expect(await Promise.all([1, 2, 3].map((page) => admit(first, page)))).toEqual([true, true, true]);
    // The retry routes again and nominates pages 4-6 instead: a fresh guard reads the durable rows and refuses every one.
    const retry = guardOf("run-encoding-budget", null, { orgLimitCents: 1_000 });
    const second = [];
    for (const page of [4, 5, 6]) second.push(await admit(retry, page));
    expect(second).toEqual([false, false, false]);
    expect(await count("select count(*)::int as n from vision_run_attempts where run_id = 'run-encoding-budget' and purpose = 'encoding-read' and attempts > 0")).toBe(cap);
    // An already-read page keeps its own page bound; the other purposes have their own budgets.
    expect(await admit(retry, 1)).toBe(true);
    expect(await admit(retry, 7, "page")).toBe(true);
    const leak = retry.call({ documentId: "math-doc", pageNumber: 8, purpose: "table-rescue", documentPageLimit: cap });
    await expect(leak.admit({ weightCents: 0.001 })).resolves.toBeUndefined();
    await leak.finish();
  });

  it("whole-page reads share one per-page ceiling across page, table-rescue and encoding-read; regions keep their bound", async () => {
    await insertRuns([["run-shared-ceiling", "o-budget", "w-budget"]]);
    const admit = async (guard: VisionRunGuard, pageNumber: number, purpose: VisionAttemptPurpose, extra: { scope?: "region"; documentPageLimit?: number } = {}) => {
      const gate = guard.call({ documentId: "ceiling-doc", pageNumber, purpose, ...extra });
      try { await gate.admit({ weightCents: 0.001 }); return null; } catch (error) { return (error as { stop?: { reason: string } }).stop?.reason ?? "error"; } finally { await gate.finish(); }
    };
    const first = guardOf("run-shared-ceiling", null, { orgLimitCents: 1_000 });
    expect(await admit(first, 1, "page")).toBeNull();
    // A resumed task with an older payload reads the page as `page`; the plan's purpose then finds one request left, not two.
    const resumed = guardOf("run-shared-ceiling", null, { orgLimitCents: 1_000 });
    expect(await admit(resumed, 1, "encoding-read", { documentPageLimit: 3 })).toBeNull();
    expect(await admit(resumed, 1, "encoding-read", { documentPageLimit: 3 })).toBe("page-attempt-limit");
    expect(await admit(resumed, 1, "table-rescue", { documentPageLimit: 3 })).toBe("page-attempt-limit");
    expect(await admit(resumed, 1, "page")).toBe("page-attempt-limit");
    // Region requests of a budgeted page take the region bound (4 here) and its distinct-page budget.
    for (let n = 0; n < 4; n += 1) expect(await admit(resumed, 2, "encoding-read", { scope: "region", documentPageLimit: 2 })).toBeNull();
    expect(await admit(resumed, 2, "encoding-read", { scope: "region", documentPageLimit: 2 })).toBe("page-attempt-limit");
    // The same durable counter limits a later whole-page fallback on the budgeted page.
    expect(await admit(resumed, 2, "encoding-read", { documentPageLimit: 2 })).toBe("page-attempt-limit");
    expect(await admit(resumed, 3, "encoding-read", { scope: "region", documentPageLimit: 2 })).toBe("document-page-limit");
  });

  it("holds a per-document page budget across guards (an activity retry or a worker restart) and per document", async () => {
    await insertRuns([["run-doc-budget", "o-budget", "w-budget"]]);
    const admitOne = async (guard: VisionRunGuard, documentId: string, pageNumber: number) => {
      const gate = guard.call({ documentId, pageNumber, purpose: "ocr", documentPageLimit: 2 });
      try { await gate.admit({ weightCents: 0.001 }); } finally { await gate.finish(); }
    };
    const first = guardOf("run-doc-budget", null, { orgLimitCents: 1_000 });
    await admitOne(first, "doc-a", 1);
    await admitOne(first, "doc-a", 2);
    // A new guard (retried activity, restarted worker) reads the same durable rows.
    const retry = guardOf("run-doc-budget", null, { orgLimitCents: 1_000 });
    await expect(admitOne(retry, "doc-a", 3)).rejects.toMatchObject({ stop: { reason: "document-page-limit", sticky: false } });
    // A page already read keeps its own page bound; another document has its own budget.
    await admitOne(retry, "doc-a", 1);
    await admitOne(retry, "doc-b", 1);
  });

  it("deleting the run or its project mid-call does not reset the org's count", async () => {
    await db.exec(`insert into projects(id, org_id, user_id, name) values ('w3-doomed', 'o3', 'u1', 'Doomed');`);
    await insertRuns([["doomed-run", "o3", "w3"], ["doomed-ws-run", "o3", "w3-doomed"]]);
    // A call admits a request, then the run is deleted while the request is in flight.
    const runGate = guardOf("doomed-run").call({ documentId: "d1", pageNumber: 1, purpose: "page" });
    await runGate.admit({ weightCents: 1 });
    await db.exec(`delete from project_runs where id = 'doomed-run';`);
    await runGate.finish();
    // Same through project deletion (which cascades its runs).
    const wsGate = guardOf("doomed-ws-run").call({ documentId: "d1", pageNumber: 1, purpose: "page" });
    await wsGate.admit({ weightCents: 1 });
    await wsGate.admit({ weightCents: 1 });
    await db.exec(`delete from projects where id = 'w3-doomed';`);
    await wsGate.finish();
    expect(await count(`select count(*)::int as n from vision_run_attempts where run_id in ('doomed-run', 'doomed-ws-run')`)).toBe(0);
    expect(await orgCount("o3")).toBe(3);
    expect(await count(`select count(*)::int as n from vision_org_attempts where org_id = 'o3' and settled`)).toBe(3);
    // A deleted run admits nothing more.
    await expect(call(guardOf("doomed-run", "o3"), 2, 1)).rejects.toMatchObject({ stop: { reason: "unscoped-run", sticky: true } });
    // A new run of the org starts from the org's count, not zero.
    await insertRuns([["after-delete", "o3", "w3"]]);
    await expect(call(guardOf("after-delete", null, { orgLimitCents: 3 }), 1, 1)).rejects.toMatchObject({ stop: { reason: "org-attempt-limit", orgCents: 3 } });
  }, 60_000);

  it("scopes a run without an org to its project's org, and refuses one with neither", async () => {
    await insertRuns([["null-org", null, "w4"], ["no-org-at-all", null, "w-none"]]);
    await call(guardOf("null-org"), 1, 1, { failed: true });
    expect(await orgCount("o4")).toBe(1);
    await expect(call(guardOf("no-org-at-all", "o4"), 1, 1)).rejects.toMatchObject({ stop: { reason: "unscoped-run", sticky: true } });
    expect(await orgCount("o4")).toBe(1);
  }, 60_000);

  it("in-flight requests never make a refusal sticky; finished uncharged ones do", async () => {
    await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o5', 'Five', 'five', 'u1');
      insert into projects(id, org_id, user_id, name) values ('w5', 'o5', 'u1', 'W5');`);
    await insertRuns([["inflight", "o5", "w5"]]);
    const guard = guardOf("inflight", null, { orgLimitCents: 2 });
    const first = guard.call({ documentId: "d1", pageNumber: 1, purpose: "page" });
    const second = guard.call({ documentId: "d1", pageNumber: 2, purpose: "page" });
    await first.admit({ weightCents: 1 });
    await second.admit({ weightCents: 1 });
    await expect(call(guard, 3, 1)).rejects.toMatchObject({ stop: { reason: "org-attempt-limit", sticky: false, orgSettledCents: 0 } });
    expect(guard.stop).toBeNull();
    // A request the provider throttled before accepting it is handed back: room again.
    expect(await first.unbilled("throttle")).toBe(true);
    await call(guard, 3, 1);
    await second.finish();
    await first.finish();
    await expect(call(guard, 4, 1)).rejects.toMatchObject({ stop: { reason: "org-attempt-limit", sticky: true } });
    expect(guard.stop?.reason).toBe("org-attempt-limit");
  }, 60_000);

  it("weighs each request by its route's worst case: mixed models in one org share one cents bound", async () => {
    await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o7', 'Seven', 'seven', 'u1');
      insert into projects(id, org_id, user_id, name) values ('w7a', 'o7', 'u1', 'Cheap'), ('w7b', 'o7', 'u1', 'Pricey');`);
    await insertRuns([["cheap-run", "o7", "w7a"], ["pricey-run", "o7", "w7b"]]);
    const limit = { orgLimitCents: 10 };
    // The cheap project sends 1.5-cent requests, the pricey one 3.5-cent requests, on separate pages.
    const send = async (runId: string, page: number, weightCents: number) => {
      const gate = guardOf(runId, null, limit).call({ documentId: "d1", pageNumber: page, purpose: "page" });
      try {
        await gate.admit({ weightCents });
        gate.failed();
      } finally {
        await gate.finish();
      }
    };
    await send("cheap-run", 1, 1.5);
    await send("pricey-run", 1, 3.5);
    await send("cheap-run", 2, 1.5);
    await send("pricey-run", 2, 3.5);
    expect(await orgCents("o7")).toBe(10);
    // Full by weight (10 of 10), though only four requests were sent.
    await expect(send("cheap-run", 3, 1.5)).rejects.toMatchObject({ stop: { reason: "org-attempt-limit", orgCents: 10, requestCents: 1.5 } });
    expect(await orgCount("o7")).toBe(4);
  }, 60_000);

  it("tops up the ticket's org by a billed overrun and refuses the route for that org only; other orgs pay the correction", async () => {
    await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o12', 'Twelve', 'twelve', 'u1'), ('o13', 'Thirteen', 'thirteen', 'u1');
      insert into projects(id, org_id, user_id, name) values ('w12', 'o12', 'u1', 'W12'), ('w13', 'o13', 'u1', 'W13');`);
    await insertRuns([["overrun-run", "o12", "w12"], ["other-org-run", "o13", "w13"]]);
    const route = { provider: "openrouter", model: "acme/overrun-vl" };
    const limits = { orgLimitCents: 100, routeOverrunLimit: 2 };
    const overrun = async (runId: string, claimedOrg: string | null, page: number) => {
      const gate = guardOf(runId, claimedOrg, limits).call({ documentId: "d1", pageNumber: page, purpose: "page" });
      try {
        await gate.admit({ weightCents: 1, route });
        await gate.overrun({ route, billedCents: 3.5, boundCents: 1 });
      } finally {
        await gate.finish();
      }
    };
    // The caller claims o13; the run row (and so the ticket) says o12: the top-up lands on o12, settled, beside the
    // request itself.
    await overrun("overrun-run", "o13", 1);
    expect(await orgCents("o12")).toBe(3.5);
    expect(await orgCents("o13")).toBe(0);
    expect(await count(`select count(*)::int as n from vision_org_attempts where org_id = 'o12' and settled`)).toBe(2);
    expect(await count(`select count(*)::int as n from vision_route_overruns where model = 'acme/overrun-vl' and org_id = 'o12'`)).toBe(1);
    // A second overrun of o12 reaches the limit. It was admitted at the route's correction (3.5x), so billing 3.5
    // tops up nothing more.
    await overrun("overrun-run", null, 2);
    expect(await orgCents("o12")).toBe(3.5 + 3.5);
    const refused = guardOf("overrun-run", null, limits).call({ documentId: "d1", pageNumber: 9, purpose: "page" });
    await expect(refused.admit({ weightCents: 1, route })).rejects.toMatchObject({ stop: { reason: "route-overrun", sticky: false, routeOverruns: 2 } });
    await refused.admit({ weightCents: 1, route: { provider: "openrouter", model: "acme/other-vl" } });
    await refused.finish();
    // o13 never overran: the route stays open for it, weighed at the route's highest billed/bound ratio.
    const other = guardOf("other-org-run", null, limits).call({ documentId: "d1", pageNumber: 1, purpose: "page" });
    await other.admit({ weightCents: 1, route });
    await other.finish();
    expect(await orgCents("o13")).toBe(3.5);
    expect(await count(`select count(*)::int as n from vision_route_overruns where org_id = 'o13'`)).toBe(0);
  }, 60_000);

  it("reconciles an overrun against its durable ticket after the run is deleted, once per ticket", async () => {
    await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o14', 'Fourteen', 'fourteen', 'u1');
      insert into projects(id, org_id, user_id, name) values ('w14', 'o14', 'u1', 'W14');`);
    await insertRuns([["doomed-overrun", "o14", "w14"]]);
    const route = { provider: "openrouter", model: "acme/deleted-vl" };
    const guard = guardOf("doomed-overrun", null, { orgLimitCents: 1_000 });
    const gate = guard.call({ documentId: "d1", pageNumber: 1, purpose: "page" });
    await gate.admit({ weightCents: 1, route });
    const [ticket] = (await db.query<{ id: string }>(`select id from vision_admission_tickets where org_id = 'o14'`)).rows;
    // The run (and its project) are deleted while the request is in flight; the 100-cent response lands afterwards.
    await db.exec(`delete from project_runs where id = 'doomed-overrun'; delete from projects where id = 'w14';`);
    await gate.overrun({ route, billedCents: 100, boundCents: 1 });
    await gate.finish();
    // Admitted at 1 and billed 100: the org counts all of it (before this fix the run lookup found no org: 99 lost).
    expect(await orgCents("o14")).toBe(100);
    expect(await count(`select count(*)::int as n from vision_route_overruns where org_id = 'o14' and ticket_id = '${ticket!.id}'`)).toBe(1);
    // The same ticket again (a retried write whose first commit was not acknowledged): nothing changes.
    await expect(store.visionAttempts.recordOverrun({ runId: "doomed-overrun", ticketId: ticket!.id, route, billedCents: 100, boundCents: 1 }))
      .resolves.toMatchObject({ recorded: false, orgId: "o14", toppedUpCents: 0 });
    expect(await orgCents("o14")).toBe(100);
    expect(await count(`select count(*)::int as n from vision_route_overruns where org_id = 'o14'`)).toBe(1);
    // An unknown ticket is an error (the guard keeps it pending and fails closed), never a guess at the org.
    await expect(store.visionAttempts.recordOverrun({ runId: "doomed-overrun", ticketId: "no-such-ticket", route, billedCents: 5, boundCents: 1 }))
      .rejects.toThrow(/ticket no-such-ticket not found/);
  }, 60_000);

  it("un-counts only the first charge of a page per run; regions, critique and second reads stay uncharged", async () => {
    await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o6', 'Six', 'six', 'u1');
      insert into projects(id, org_id, user_id, name) values ('w6', 'o6', 'u1', 'W6');`);
    await insertRuns([["charges", "o6", "w6"]]);
    await insertDocument("charges-doc", "o6", "w6", "charges");
    const first = await stateOf("charges");
    await readPage(first, "charges-doc", 1);
    await store.updateProgress(first);
    expect(await orgCount("o6")).toBe(0);
    // Another activity of the run reads the same page again: its charge is already persisted.
    const second = await stateOf("charges");
    await readPage(second, "charges-doc", 1, "region");
    await store.updateProgress(second);
    expect(await orgCount("o6")).toBe(1);
    // Critique charges nothing.
    await call(guardOf("charges"), 1, 1, {}, "critique");
    expect(await orgCount("o6")).toBe(2);
    expect(await count(`select count(*)::int as n from usage_events where id = 'rich:charges:charges-doc:1'`)).toBe(1);
    // Page bounds are per page and purpose, in the shared ledger across guards of the run.
    await call(guardOf("charges"), 1, 1, { failed: true });
    await call(guardOf("charges"), 1, 1, { failed: true });
    await expect(call(guardOf("charges"), 1, 1)).rejects.toMatchObject({ stop: { reason: "page-attempt-limit", sticky: false, pageAttempts: 2 } });
    expect(await count(`select failures::int as n from vision_run_attempts where run_id = 'charges' and document_id = 'd1' and page_number = 1 and purpose = 'page'`)).toBe(2);
  }, 60_000);

  describe("a charged read leaves the org count only with its persisted charge", () => {
    beforeAll(async () => {
      await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o8', 'Eight', 'eight', 'u1');
        insert into projects(id, org_id, user_id, name) values ('w8', 'o8', 'u1', 'W8'), ('w8-doomed', 'o8', 'u1', 'Doomed');`);
    });

    it("stays counted after settlement and leaves in the checkpoint that inserts the Rich charge", async () => {
      await insertRuns([["h1-ok", "o8", "w8"]]);
      await insertDocument("h1-ok-doc", "o8", "w8", "h1-ok");
      const before = await orgCount("o8");
      const state = await stateOf("h1-ok");
      await readPage(state, "h1-ok-doc", 1);
      // Settled, charge buffered, not yet persisted: still counted, and in flight (never sticky).
      expect(await orgCount("o8")).toBe(before + 1);
      expect(await count(`select count(*)::int as n from vision_org_attempts where org_id = 'o8' and settled`)).toBe(0);
      await store.updateProgress(state);
      expect(await orgCount("o8")).toBe(before);
      expect(await count(`select count(*)::int as n from usage_events where id = 'rich:h1-ok:h1-ok-doc:1'`)).toBe(1);
    }, 60_000);

    it("cancel, project deletion or a crash between the read and its checkpoint leave the org count unchanged", async () => {
      await insertRuns([["h1-cancel", "o8", "w8"], ["h1-deleted", "o8", "w8-doomed"], ["h1-crash", "o8", "w8"]]);
      await insertDocument("h1-cancel-doc", "o8", "w8", "h1-cancel");
      await insertDocument("h1-deleted-doc", "o8", "w8-doomed", "h1-deleted");
      await insertDocument("h1-crash-doc", "o8", "w8", "h1-crash");
      const before = await orgCount("o8");
      const cancelled = await stateOf("h1-cancel");
      const deleted = await stateOf("h1-deleted");
      const crashed = await stateOf("h1-crash");
      await readPage(cancelled, "h1-cancel-doc", 1);
      await readPage(deleted, "h1-deleted-doc", 1);
      await readPage(crashed, "h1-crash-doc", 1);
      // Cancel: the activity stops and its state is dropped without a checkpoint.
      await db.exec(`update project_runs set status = 'cancelled' where id = 'h1-cancel';`);
      // Project deletion cascades the run; its checkpoint then cannot persist the charge.
      await db.exec(`delete from projects where id = 'w8-doomed';`);
      await expect(store.updateProgress(deleted)).rejects.toThrow();
      // Crash: the worker dies with the charge only in memory (no checkpoint at all).
      expect(await orgCount("o8")).toBe(before + 3);
      expect(await count(`select count(*)::int as n from usage_events where id like 'rich:h1-%'`)).toBe(1);
    }, 60_000);

    it("a page task that lost its lease persists no charge and keeps its request counted", async () => {
      await insertRuns([["h1-lease", "o8", "w8"]]);
      await insertDocument("h1-lease-doc", "o8", "w8", "h1-lease");
      const task = { runId: "h1-lease", documentId: "h1-lease-doc", pageNumber: 1, pageCount: 1, vision: {} } as unknown as VisionPageTask;
      await store.pageTasks.enqueue([task]);
      const lease = await store.pageTasks.claim(task, "worker-a");
      expect(typeof lease).toBe("string");
      const before = await orgCount("o8");
      const state = await stateOf("h1-lease");
      await readPage(state, "h1-lease-doc", 1);
      // Another worker took the task over.
      await db.exec(`update page_work_tasks set lease_id = 'other-lease' where run_id = 'h1-lease';`);
      await expect(store.pageTasks.finish(task, lease as string, state, { ok: true })).rejects.toThrow(/lease lost/);
      expect(await orgCount("o8")).toBe(before + 1);
      expect(await count(`select count(*)::int as n from usage_events where id = 'rich:h1-lease:h1-lease-doc:1'`)).toBe(0);
    }, 60_000);

    it("a page already charged through another path removes no extra request", async () => {
      await insertRuns([["h1-dup", "o8", "w8"]]);
      await insertDocument("h1-dup-doc", "o8", "w8", "h1-dup");
      // The page's charge was persisted first by a path with no guard request (page-image embedding).
      const other = await stateOf("h1-dup");
      other.usageLedger.chargeRichPage({ documentId: "h1-dup-doc", pageNumber: 1, readBy: "page-image-embedding" });
      await store.updateProgress(other);
      const before = await orgCount("o8");
      // Then a vision read of the same page in a later activity, checkpointed through the page-task path.
      const state = await stateOf("h1-dup");
      await readPage(state, "h1-dup-doc", 1);
      const sql = (store as unknown as { sql: import("postgres").Sql<Record<string, unknown>> }).sql;
      await sql.begin(async (tx) => {
        await persistRunUsageEvents({ client: tx as unknown as import("postgres").Sql<Record<string, unknown>>, state, usageEvents: state.usageLedger.checkpoint().events });
      });
      expect(await orgCount("o8")).toBe(before + 1);
      expect(await count(`select count(*)::int as n from usage_events where id = 'rich:h1-dup:h1-dup-doc:1'`)).toBe(1);
    }, 60_000);

    it("a run without an org bills, attributes and releases under its project's org", async () => {
      await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o9', 'Nine', 'nine', 'u1') on conflict do nothing;
        insert into projects(id, org_id, user_id, name) values ('w9', 'o9', 'u1', 'W9') on conflict do nothing;`);
      await insertRuns([["null-org-billed", null, "w9"]]);
      await insertDocument("null-org-doc", "o9", "w9", "null-org-billed");
      const state = await stateOf("null-org-billed");
      expect(state.run.orgId).toBe("o9");
      await readPage(state, "null-org-doc", 1);
      expect(await orgCount("o9")).toBe(1);
      await store.updateProgress(state);
      expect(await orgCount("o9")).toBe(0);
      const [charge] = (await db.query<{ org_id: string; cost_cents: string }>(
        `select org_id, cost_cents::text from usage_events where id = 'rich:null-org-billed:null-org-doc:1'`)).rows;
      expect(charge?.org_id).toBe("o9");
      expect(Number(charge?.cost_cents)).toBeGreaterThan(0);
      expect(await count(`select count(*)::int as n from credit_debits_pending where org_id = 'o9' and run_id = 'null-org-billed'`)).toBe(1);
    }, 60_000);

    describe("a failing credit debit rolls back the charge and the ticket release together", () => {
      beforeAll(async () => {
        await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o10', 'Ten', 'ten', 'u1');
          insert into projects(id, org_id, user_id, name) values ('w10', 'o10', 'u1', 'W10');
          create function test_fail_o10_debit() returns trigger language plpgsql as $$
          begin
            if new.org_id = 'o10' then raise exception 'injected debit failure'; end if;
            return new;
          end $$;
          create trigger test_fail_o10_debit before insert on credit_debits_pending
            for each row execute function test_fail_o10_debit();`);
      });

      afterAll(async () => {
        await db.exec(`drop trigger test_fail_o10_debit on credit_debits_pending; drop function test_fail_o10_debit();`);
      });

      it("in the run checkpoint", async () => {
        await insertRuns([["debit-fail", "o10", "w10"]]);
        await insertDocument("debit-fail-doc", "o10", "w10", "debit-fail");
        const state = await stateOf("debit-fail");
        await readPage(state, "debit-fail-doc", 1);
        expect(await orgCount("o10")).toBe(1);
        await expect(store.updateProgress(state)).rejects.toThrow(/injected debit failure/);
        // Neither the charge nor the release survived: the request is still counted for the org.
        expect(await count(`select count(*)::int as n from usage_events where id = 'rich:debit-fail:debit-fail-doc:1'`)).toBe(0);
        expect(await orgCount("o10")).toBe(1);
      }, 60_000);

      it("in the page-task path (persistRunUsageEvents then debitRunUsageCredits)", async () => {
        await insertRuns([["debit-fail-task", "o10", "w10"]]);
        await insertDocument("debit-fail-task-doc", "o10", "w10", "debit-fail-task");
        const before = await orgCount("o10");
        const state = await stateOf("debit-fail-task");
        await readPage(state, "debit-fail-task-doc", 1);
        const sql = (store as unknown as { sql: import("postgres").Sql<Record<string, unknown>> }).sql;
        await expect(sql.begin(async (tx) => {
          const client = tx as unknown as import("postgres").Sql<Record<string, unknown>>;
          const cost = await persistRunUsageEvents({ client, state, usageEvents: state.usageLedger.checkpoint().events });
          // The release happened inside the transaction before the debit fails.
          expect(Number((await client`select count(*)::int as n from vision_org_attempts where org_id = 'o10'`)[0]!.n)).toBe(before);
          await debitRunUsageCredits({ client, state, costCents: cost });
        })).rejects.toThrow(/injected debit failure/);
        expect(await count(`select count(*)::int as n from usage_events where id = 'rich:debit-fail-task:debit-fail-task-doc:1'`)).toBe(0);
        expect(await orgCount("o10")).toBe(before + 1);
      }, 60_000);
    });

    it("bills a null-org run's materialized pages under its project's org", async () => {
      await db.exec(`insert into organizations(id, name, slug, created_by_user_id) values ('o11', 'Eleven', 'eleven', 'u1') on conflict do nothing;
        insert into projects(id, org_id, user_id, name) values ('w11', 'o11', 'u1', 'W11') on conflict do nothing;`);
      await insertRuns([["null-org-fee", null, "w11"]]);
      await insertDocument("null-org-fee-doc", "o11", "w11", "null-org-fee");
      const sql = (store as unknown as { sql: import("postgres").Sql<Record<string, unknown>> }).sql;
      expect(await recordMaterializedPageFee(sql, "null-org-fee", "null-org-fee-doc", [1, 2])).toBeGreaterThan(0);
      expect(await count(`select count(*)::int as n from usage_events where run_id = 'null-org-fee' and org_id = 'o11'`)).toBe(2);
      expect(await count(`select count(*)::int as n from credit_debits_pending where org_id = 'o11' and run_id = 'null-org-fee'`)).toBe(1);
    }, 60_000);
  });
});

async function insertDocument(id: string, orgId: string, projectId: string, runId: string): Promise<void> {
  await db.exec(`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
    values ('${id}', '${orgId}', 'u1', '${projectId}', '${runId}', '${id}.pdf', 'application/pdf', 'raw/${id}', 'processing', 2);`);
}

/** An activity's state for `runId`, loaded through the store with the shared ledger. */
async function stateOf(runId: string): Promise<WorkflowState> {
  const state = WorkflowState.create(await store.loadRun(runId), []);
  state.visionAttempts = store.visionAttempts;
  return state;
}

/** One successful vision read of a page, recorded in `state`'s usage ledger, then settled. */
async function readPage(state: WorkflowState, documentId: string, pageNumber: number, purpose: VisionAttemptPurpose = "page") {
  const guard = new VisionRunGuard({ id: state.run.id, orgId: state.run.orgId ?? null }, config, store.visionAttempts);
  const gate = guard.call({ documentId, pageNumber, purpose });
  try {
    await gate.admit({ weightCents: 1 });
    recordVisionRead(state.usageLedger, gate, { documentId, pageNumber }, {
      provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017", metric: "page-analysis", amount: 1, unit: "page",
      costCents: 0.1, inputTokens: 1_000, outputTokens: 200, metadata: { documentId, pageNumber },
    });
  } finally {
    await gate.finish();
  }
}

describe("startup schema check", () => {
  it("passes on the current 0105 and refuses an earlier draft loudly, asking for a reset", async () => {
    await expect(store.visionAttempts.assertSchema()).resolves.toBeUndefined();
    await db.exec(`alter table vision_org_attempts rename column weight_cents to weight_cents_old;`);
    try {
      await expect(store.visionAttempts.assertSchema()).rejects.toThrow(/weight_cents missing.*database reset required/);
    } finally {
      await db.exec(`alter table vision_org_attempts rename column weight_cents_old to weight_cents;`);
    }
    await db.exec(`create table vision_run_charged_pages (run_id text);`);
    try {
      await expect(store.visionAttempts.assertSchema()).rejects.toThrow(/stale vision_run_charged_pages present.*database reset required/);
    } finally {
      await db.exec(`drop table vision_run_charged_pages;`);
    }
    await db.exec(`alter table vision_route_overruns rename to vision_route_overruns_old;`);
    try {
      await expect(store.visionAttempts.assertSchema()).rejects.toThrow(/vision_route_overruns \(keyed by ticket_id\) missing.*database reset required/);
    } finally {
      await db.exec(`alter table vision_route_overruns_old rename to vision_route_overruns;`);
    }
    await db.exec(`alter table vision_admission_tickets rename to vision_admission_tickets_old;`);
    try {
      await expect(store.visionAttempts.assertSchema()).rejects.toThrow(/vision_admission_tickets missing.*database reset required/);
    } finally {
      await db.exec(`alter table vision_admission_tickets_old rename to vision_admission_tickets;`);
    }
    await expect(store.visionAttempts.assertSchema()).resolves.toBeUndefined();
  }, 60_000);

  it("with encoding routing on, refuses a ledger whose purpose check predates encoding-read (migration 20261119T1648)", async () => {
    await expect(store.visionAttempts.assertSchema({ encodingRouting: true })).resolves.toBeUndefined();
    const [row] = (await db.query<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'vision_run_attempts_purpose_check'`)).rows;
    expect(row?.def).toContain("'encoding-read'::text");
    await db.exec(`alter table vision_run_attempts drop constraint vision_run_attempts_purpose_check;
      alter table vision_run_attempts add constraint vision_run_attempts_purpose_check check (purpose in ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue')) not valid;`);
    try {
      await expect(store.visionAttempts.assertSchema({ encodingRouting: true })).rejects.toThrow(/encoding-read.*20261119T1648.*DOCSLURP_ENCODING_FACTS_ROUTING/);
      // Encoding routing off: no encoding-read request is ever made, so the older check is enough.
      await expect(store.visionAttempts.assertSchema({ encodingRouting: false })).resolves.toBeUndefined();
    } finally {
      await db.exec(`alter table vision_run_attempts drop constraint vision_run_attempts_purpose_check;
        alter table vision_run_attempts add constraint vision_run_attempts_purpose_check check (purpose in ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue', 'encoding-read', 'table-escalation')) not valid;`);
    }
    // The widened check refuses an unknown purpose as before.
    await expect(db.query(`insert into vision_run_attempts (run_id, document_id, page_number, purpose, attempts) values ('x', 'y', 1, 'escalate', 1)`)).rejects.toThrow(/purpose_check/);
  }, 60_000);

  it("with table escalation on, refuses a ledger whose purpose check predates table-escalation (migration 20261206T0010)", async () => {
    await expect(store.visionAttempts.assertSchema({ tableEscalation: true })).resolves.toBeUndefined();
    await db.exec(`alter table vision_run_attempts drop constraint vision_run_attempts_purpose_check;
      alter table vision_run_attempts add constraint vision_run_attempts_purpose_check check (purpose in ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue', 'encoding-read')) not valid;`);
    try {
      await expect(store.visionAttempts.assertSchema({ tableEscalation: true })).rejects.toThrow(/table-escalation.*20261206T0010.*DOCSLURP_TABLE_ESCALATION/);
      // Off or shadow: no table-escalation request is ever made, so the older check is enough.
      await expect(store.visionAttempts.assertSchema({ tableEscalation: false })).resolves.toBeUndefined();
      // Any CHECK on the table that admits it satisfies the guard, whatever the constraint is called.
      await db.exec(`alter table vision_run_attempts drop constraint vision_run_attempts_purpose_check;
        alter table vision_run_attempts add constraint vision_run_attempts_purpose_v2_check check (purpose in ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue', 'encoding-read', 'table-escalation')) not valid;`);
      await expect(store.visionAttempts.assertSchema({ tableEscalation: true })).resolves.toBeUndefined();
    } finally {
      await db.exec(`alter table vision_run_attempts drop constraint if exists vision_run_attempts_purpose_v2_check;
        alter table vision_run_attempts drop constraint if exists vision_run_attempts_purpose_check;
        alter table vision_run_attempts add constraint vision_run_attempts_purpose_check check (purpose in ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue', 'encoding-read', 'table-escalation')) not valid;`);
    }
    // The purpose check accepts it (only the unknown run's foreign key refuses this row).
    await expect(db.query(`insert into vision_run_attempts (run_id, document_id, page_number, purpose, attempts) values ('x', 'y', 1, 'table-escalation', 1)`)).rejects.toThrow(/run_id_fkey/);
  }, 60_000);
});

it("refuses new unscoped active work after migration", async () => {
  await expect(db.exec(`insert into project_runs(id,org_id,user_id,project_id,kind,status,stage,pipeline,monthly_reservation_cents)
    values('new-unscoped',null,'u1','w4','upload','processing','vision-extract','{}',100)`)).rejects.toThrow(/billing scope mismatch/);
});
