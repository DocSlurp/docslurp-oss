import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chargeComparison, observeDuplicateBilling } from "../db/duplicate-billing-observation.js";
import { BILLABLE_UNIT_METRICS, unitChargeMetadata } from "@docslurp/shared";
import { recordPipelineTelemetry } from "@docslurp/shared/observability";

import { persistRunUsageEvents, persistScopedUsageEvents, runUsageEventStatements } from "../db/usage-event-store.js";
import type { RunUsageState } from "../db/usage-event-store.js";
import { workerUsageId } from "../lib/usage-id.js";
import type { UsageEvent } from "../models.js";
import { applyRemainingMigrations, createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * usage_events tenant columns (migration 0042): writers stamp org, project
 * and API key at write time, and the migration backfills older rows with the
 * previous read-time rule, so spend survives run and project deletion.
 */
vi.mock("@docslurp/shared/observability", { spy: true });

const TENANT_MIGRATION = "usage_event_tenant_columns";

async function seedTenants(db: PGlite, legacy = false) {
  const seed = `
    insert into "user" (id, name, email) values ('u1', 'U', 'u1@example.com');
    insert into organizations (id, name, slug, created_by_user_id) values
      ('org-1', 'One', 'one', 'u1'), ('org-2', 'Two', 'two', 'u1');
    insert into projects (id, org_id, user_id, name) values
      ('ws-a', 'org-1', 'u1', 'A'), ('ws-b', 'org-1', 'u1', 'B'), ('ws-c', 'org-2', 'u1', 'C');
    insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, stats) values
      ('run-a', 'org-1', 'u1', 'ws-a', 'bulk-upload', 'processing', 'embed', '{}', '{"apiKeyId":"key-run"}');
    insert into search_sessions (id, user_id, query, metadata) values
      ('sess-b', 'u1', 'q', to_jsonb('{"projectId":"ws-b"}'::text));
  `;
  const currentSeed = seed.replace("insert into project_runs (id,", "insert into project_runs (monthly_reservation_cents, id,")
    .replace("('run-a',", "(100, 'run-a',");
  await db.exec(legacy ? seed.replaceAll("projects", "workspaces").replaceAll("project_", "workspace_").replaceAll("projectId", "workspaceId") : currentSeed);
}

type Columns = { id: string; org_id: string | null; project_id: string | null; api_key_id: string | null };

async function columns(db: PGlite): Promise<Record<string, Omit<Columns, "id">>> {
  const { rows } = await db.query<Columns>(
    "select id, org_id, project_id, api_key_id from usage_events order by id",
  );
  return Object.fromEntries(rows.map(({ id, ...rest }) => [id, rest]));
}

// A PGlite socket server owns the database while a client is connected.
async function sqlColumns(sql: postgres.Sql<Record<string, unknown>>): Promise<Record<string, Omit<Columns, "id">>> {
  const rows = await sql<Columns[]>`select id, org_id, project_id, api_key_id from usage_events order by id`;
  return Object.fromEntries(rows.map(({ id, ...rest }) => [id, rest]));
}

describe("usage_events tenant column backfill", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await createMigratedDatabase({ stopBefore: TENANT_MIGRATION });
    await seedTenants(db, true);
    // Rows in the pre-0042 shape: scope only in run_id and metadata.
    await db.exec(`
      insert into usage_events (id, user_id, run_id, provider, model, metric, amount, unit, cost_cents, metadata) values
        ('ingest', 'u1', 'run-a', 'openrouter', 'm', 'llm', 1, 'token', 10, '{}'),
        ('search-ws', 'u1', null, 'openrouter', 'm', 'llm', 1, 'token', 4, '{"workspaceId":"ws-a","apiKeyId":"key-req"}'),
        ('search-session', 'u1', null, 'openrouter', 'm', 'llm', 1, 'token', 2, '{"sessionId":"sess-b"}'),
        ('aggregate', 'u1', null, 'openrouter', 'm', 'llm', 1, 'token', 6, '{"workspaceIds":["ws-c","ws-a"]}'),
        ('org-only', 'u1', null, 'openrouter', 'm', 'llm', 1, 'token', 1, '{"orgId":"org-2"}');
    `);
    await applyRemainingMigrations(db, TENANT_MIGRATION);
  }, 120_000);

  afterAll(async () => {
    await db?.close();
  });

  it("stamps each legacy row with the scope the old read-time rule gave it", async () => {
    expect(await columns(db)).toEqual({
      aggregate: { org_id: "org-2", project_id: null, api_key_id: null },
      ingest: { org_id: "org-1", project_id: "ws-a", api_key_id: "key-run" },
      "org-only": { org_id: "org-2", project_id: null, api_key_id: null },
      "search-session": { org_id: "org-1", project_id: "ws-b", api_key_id: null },
      "search-ws": { org_id: "org-1", project_id: "ws-a", api_key_id: "key-req" },
    });
    const { rows } = await db.query<{ run_id: string }>(
      "select metadata ->> 'runId' as run_id from usage_events where id = 'ingest'",
    );
    expect(rows[0]?.run_id).toBe("run-a");
  });

  it("keeps the stamp after the run and project are deleted", async () => {
    await db.exec("delete from projects where id = 'ws-a'");
    const after = await columns(db);
    expect(after.ingest).toEqual({ org_id: "org-1", project_id: "ws-a", api_key_id: "key-run" });
    const { rows } = await db.query<{ run_id: string | null }>("select run_id from usage_events where id = 'ingest'");
    expect(rows[0]?.run_id).toBeNull();
  });
});

describe("worker usage writers", () => {
  let db: PGlite;
  let server: PGLiteSocketServer;
  let sql: postgres.Sql<Record<string, unknown>>;

  beforeAll(async () => {
    db = await createMigratedDatabase();
    await seedTenants(db);
    const served = await serveOnRandomPort(db);
    server = served.server;
    const port = served.port;
    sql = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, {
      max: 1, prepare: false, onnotice: () => {},
      types: { numeric: { to: 1700, from: [1700], serialize: (value: unknown) => String(value), parse: (value: string): unknown => Number(value) } },
    }) as unknown as postgres.Sql<Record<string, unknown>>;
  }, 120_000);

  afterAll(async () => {
    await sql?.end();
    await server?.stop();
    await db?.close();
  });

  it("stamps run usage with the run's org, project and API key", async () => {
    const state: RunUsageState = {
      usageLedger: { speedBoost: false },
      run: { id: "run-a", userId: "u1", orgId: "org-1", projectId: "ws-a", stats: { apiKeyId: "key-run" } },
    };
    const cost = await persistRunUsageEvents({
      client: sql,
      state,
      usageEvents: [
        { id: "w-1", provider: "docslurp", model: "price-card", metric: "ingest-page-rich", amount: 12, unit: "page", costCents: 3, metadata: { billable: true, unitCharge: true } },
        // Provider AI cost is stamped too but bills nothing.
        { id: "w-2", provider: "openrouter", model: "m", metric: "vision", amount: 1, unit: "page", costCents: 3 },
      ],
    });
    expect(cost).toBe(3);
    expect((await sqlColumns(sql))["w-2"]).toEqual({ org_id: "org-1", project_id: "ws-a", api_key_id: "key-run" });
    expect((await sqlColumns(sql))["w-1"]).toEqual({ org_id: "org-1", project_id: "ws-a", api_key_id: "key-run" });
  });

  it("stamps run-less job usage and debits its org", async () => {
    const usage: Parameters<typeof persistScopedUsageEvents>[0] = {
      client: sql,
      userId: "u1",
      scope: { orgId: "org-2", projectId: "ws-c" },
      usageEvents: [
        { id: "g-1", provider: "docslurp", model: "price-card", metric: "ingest-page-fast", amount: 400, unit: "page", costCents: 2, metadata: { billable: true, unitCharge: true } },
        { id: "g-2", provider: "openrouter", model: "m", metric: "graph-extract", amount: 10, unit: "token", costCents: 2, inputTokens: 10 },
      ],
    };
    expect(await persistScopedUsageEvents(usage)).toBe(2);
    expect(await persistScopedUsageEvents(usage)).toBe(0);
    expect((await sqlColumns(sql))["g-1"]).toEqual({ org_id: "org-2", project_id: "ws-c", api_key_id: null });
    const rows = await sql<{ credits: string }[]>`
      select credits::text from credit_debits_pending where org_id = 'org-2'`;
    expect(rows.map((row) => Number(row.credits))).toEqual([2]);
  });

  it("observes only contradictory same-org run charges and keeps spend idempotent", async () => {
    const telemetry = vi.mocked(recordPipelineTelemetry);
    telemetry.mockClear();
    const state: RunUsageState = {
      usageLedger: { speedBoost: false },
      run: { id: "run-a", userId: "u1", orgId: "org-1", projectId: "ws-a", stats: {} },
    };
    const charge: UsageEvent = {
      id: workerUsageId("run-a", "doc", "node", 1, 1),
      provider: "docslurp", model: "price-card", metric: BILLABLE_UNIT_METRICS.summaryTree,
      amount: 1, unit: "call", costCents: 2,
      metadata: unitChargeMetadata({ documentId: "doc", nodeId: "node", groupAttempt: 1, attempt: 1 }),
    };
    async function persist(events: UsageEvent[], run = state.run) {
      const { write, rows } = await sql.begin(async (tx) => {
        const write = runUsageEventStatements({ client: tx as unknown as typeof sql, state: { ...state, run }, usageEvents: events });
        return { write, rows: await Promise.all(write.statements) };
      });
      await write.observe(sql, rows);
      return write.cost(rows);
    }

    const [before] = await sql`select spent_cents from project_runs where id = 'run-a'`;
    // The second occurrence in a single INSERT is skipped even though its ID was returned.
    const otherPosition = { ...charge, metadata: { ...charge.metadata, groupAttempt: 2 } };
    expect(await persist([charge, otherPosition])).toBe(2);
    expect(telemetry.mock.calls).toEqual([["rollout.stop.events", 1, { reason: "duplicate_billing" }]]);
    telemetry.mockClear();

    expect(await persist([{ ...charge, provider: "alternate", model: "other", inputTokens: 29, outputTokens: 8, costCents: 9 }])).toBe(0);
    expect(await persist([{ ...otherPosition, metadata: { ...otherPosition.metadata, documentId: "different" } }], {
      ...state.run, orgId: "org-2", projectId: "ws-c",
    })).toBe(0);
    expect(telemetry.mock.calls).toEqual([["rollout.stop.events", 1, { reason: "duplicate_billing_unverified" }]]);
    telemetry.mockClear();
    // Receipt metadata from before a dimension was captured cannot establish a mismatch.
    await sql`update usage_events set metadata = metadata - 'groupAttempt' where id = ${charge.id!}`;
    expect(await persist([otherPosition])).toBe(0);
    expect(telemetry).not.toHaveBeenCalled();

    expect(await persist([{ ...charge, unit: "contradictory" }, { ...charge, metadata: { ...charge.metadata, nodeId: "other" } }])).toBe(0);
    expect(telemetry.mock.calls).toEqual([["rollout.stop.events", 2, { reason: "duplicate_billing" }]]);
    telemetry.mockClear();
    const backfill = chargeComparison(charge.id!, {
      ...charge, metadata: { ...charge.metadata, runId: "run-a", summaryTreeJobId: "backfill-job" },
    }, null);
    if (!backfill) throw new Error("Expected backfill comparison");
    await observeDuplicateBilling(sql, { orgId: "org-1", projectId: "ws-a" }, [backfill]);
    expect(telemetry.mock.calls).toEqual([["rollout.stop.events", 1, { reason: "duplicate_billing" }]]);
    const [after] = await sql`select spent_cents from project_runs where id = 'run-a'`;
    expect(Number(after?.spent_cents) - Number(before?.spent_cents)).toBe(2);
    const debits = await sql`select credits from credit_debits_pending where run_id = 'run-a'`;
    expect(debits.map(({ credits }) => Number(credits))).toEqual([2]);
  });

  it("reports comparison errors and dropped comparisons without exporting receipt data", async () => {
    const telemetry = vi.mocked(recordPipelineTelemetry);
    telemetry.mockClear();
    const charge = chargeComparison(workerUsageId("run", "doc", "node", 1, 1), {
      provider: "docslurp", model: "price-card", metric: BILLABLE_UNIT_METRICS.summaryTree,
      unit: "call", amount: 1, costCents: 2,
      metadata: unitChargeMetadata({ documentId: "doc", summaryTreeJobId: "job" }),
    }, null);
    if (!charge) throw new Error("Expected a synthetic billable receipt");

    const failed = { begin: vi.fn(async () => { throw new Error("withheld database exception"); }) } as unknown as typeof sql;
    const scope = { orgId: "org-1", projectId: "ws-a" };
    await observeDuplicateBilling(failed, scope, [charge]);
    expect(failed.begin).toHaveBeenCalledTimes(1);
    await observeDuplicateBilling(failed, scope, Array.from({ length: 1_001 }, () => charge));
    expect(failed.begin).toHaveBeenCalledTimes(1);
    let resolveRead!: (rows: { count: number; matched: number }[]) => void;
    const startedRead = new Promise<{ count: number; matched: number }[]>((resolve) => { resolveRead = resolve; });
    const blocked = { begin: vi.fn(() => startedRead) } as unknown as typeof sql;
    vi.useFakeTimers();
    const active = observeDuplicateBilling(blocked, scope, [charge]);
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      await observeDuplicateBilling(blocked, scope, [charge]);
      expect(blocked.begin).toHaveBeenCalledTimes(1);
    } finally {
      resolveRead([{ count: 0, matched: 1 }]);
      await active;
      vi.useRealTimers();
    }
    expect(telemetry.mock.calls).toEqual(Array.from({ length: 4 },
      () => ["rollout.stop.events", 1, { reason: "duplicate_billing_unverified" }]));
  });

  it("leaves no usage receipts when the associated debit fails", async () => {
    await expect(persistScopedUsageEvents({
      client: sql,
      userId: "u1",
      scope: { orgId: "org-2", projectId: "ws-c" },
      // Each cost fits the ledger column, but their combined debit overflows.
      usageEvents: [1, 2].map((number) => ({
        id: `failed-scoped-${number}`, provider: "docslurp", model: "price-card", metric: "ingest-page-fast",
        amount: 1, unit: "page", costCents: 600_000_000_000, metadata: { billable: true, unitCharge: true },
      })),
    })).rejects.toThrow("numeric field overflow");
    expect(await sql`select id from usage_events where id like 'failed-scoped-%'`).toEqual([]);
  });
});
