import { randomUUID } from "node:crypto";

import { BILLABLE_UNIT_METRICS, unitChargeMetadata } from "@docslurp/shared";
import { recordPipelineTelemetry } from "@docslurp/shared/observability";
import postgres from "postgres";
import { expect, it, vi } from "vitest";

import { persistScopedUsageEvents } from "../db/usage-event-store.js";
import { workerUsageId } from "../lib/usage-id.js";
import type { UsageEvent } from "../models.js";

vi.mock("@docslurp/shared/observability", { spy: true });

const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!url)("compares a backfill charge that lost to a concurrent commit", async () => {
  const key = randomUUID();
  const appName = `duplicate-billing-${key}`;
  const sql = postgres(url!, { max: 3, connection: { application_name: appName } });
  const scope = { orgId: key, projectId: null };
  const userId = key;
  const charge: UsageEvent = {
    id: workerUsageId(key, "run", "doc", "hash", 1, 1),
    provider: "docslurp", model: "price-card", metric: BILLABLE_UNIT_METRICS.summaryTree,
    amount: 1, unit: "call", costCents: 2,
    metadata: unitChargeMetadata({ runId: "run", documentId: "doc", nodeId: "node", summaryTreeJobId: "job-a", summaryTreeNodeIdentity: workerUsageId("node-hash-a"), groupAttempt: 1, attempt: 1 }),
  };
  async function insert(event: UsageEvent, hold?: () => Promise<void>) {
    const callbacks: Array<() => Promise<void>> = [];
    const cost = await sql.begin(async (tx) => {
      const cost = await persistScopedUsageEvents({
        client: tx as unknown as typeof sql, userId, scope, usageEvents: [event],
        afterCommit: { client: sql, callbacks },
      });
      await hold?.();
      return cost;
    });
    for (const callback of callbacks) await callback();
    return cost;
  }

  try {
    await sql`insert into "user" (id, name, email) values (${userId}, 'User', ${`${userId}@example.com`})`;
    await sql`insert into organizations (id, name, slug, created_by_user_id) values (${key}, 'Org', ${`org-${key}`}, ${userId})`;
    let inserted!: () => void;
    const locked = new Promise<void>((resolve) => { inserted = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const winner = insert(charge, async () => { inserted(); await released; });
    let loser: Promise<number> | undefined;
    try {
      await Promise.race([locked, winner.then(() => { throw new Error("Expected an open winner transaction"); })]);
      loser = insert({ ...charge, metadata: { ...charge.metadata, attempt: 2 } });
      await expect.poll(async () => {
        const [row] = await sql`
          select exists (
            select 1 from pg_stat_activity where application_name = ${appName}
              and wait_event_type = 'Lock' and query like '%insert into usage_events%'
          ) as waiting
        `;
        return row?.waiting;
      }).toBe(true);
      expect(recordPipelineTelemetry).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.allSettled(loser ? [winner, loser] : [winner]);
    }
    expect(await winner).toBe(2);
    expect(await loser).toBe(0);
    expect(recordPipelineTelemetry).toHaveBeenCalledExactlyOnceWith("rollout.stop.events", 1, { reason: "duplicate_billing" });

    // A content-identical node moved within the document can still reuse the backfill receipt.
    expect(await insert({ ...charge, costCents: 9, metadata: { ...charge.metadata, nodeId: "moved" } })).toBe(0);
    expect(recordPipelineTelemetry).toHaveBeenCalledTimes(1);
    expect(await insert({ ...charge, metadata: { ...charge.metadata, summaryTreeJobId: "job-b" } })).toBe(0);
    expect(recordPipelineTelemetry).toHaveBeenLastCalledWith("rollout.stop.events", 1, { reason: "duplicate_billing" });
    expect(recordPipelineTelemetry).toHaveBeenCalledTimes(2);
    expect(await insert({ ...charge, metadata: { ...charge.metadata, summaryTreeNodeIdentity: workerUsageId("node-hash-b") } })).toBe(0);
    expect(recordPipelineTelemetry).toHaveBeenLastCalledWith("rollout.stop.events", 1, { reason: "duplicate_billing" });
    expect(recordPipelineTelemetry).toHaveBeenCalledTimes(3);
    expect(await sql`select count(*)::int as receipts from usage_events where org_id = ${key}`).toEqual([{ receipts: 1 }]);
    const debits = await sql`select credits from credit_debits_pending where org_id = ${key}`;
    expect(debits.map(({ credits }) => Number(credits))).toEqual([2]);
  } finally {
    try {
      await sql`delete from usage_events where org_id = ${key}`;
      await sql`delete from organizations where id = ${key}`;
      await sql`delete from "user" where id = ${userId}`;
    } finally {
      await sql.end();
    }
  }
}, 15_000);
