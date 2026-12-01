import { BILLABLE_UNIT_METRICS, PAGE_READ_METRICS, isUnitChargeEvent } from "@docslurp/shared";
import { recordPipelineTelemetry } from "@docslurp/shared/observability";
import type { Sql } from "postgres";

import type { UsageEvent } from "../models.js";

type Client = Sql<Record<string, unknown>>;
type Charge = {
  id: string;
  metric: string;
  unit: string;
  run_id: string | null;
  document_id: string | null;
  node_id: string | null;
  group_attempt: number | null;
  attempt: number | null;
};

type Attempt = { id: string; comparison: Charge | undefined };
type Scope = { orgId: string | null; projectId: string | null };

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function position(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function chargeComparison(id: string, event: UsageEvent, runId: string | null): Charge | undefined {
  if (!id.startsWith("worker-usage:") || !isUnitChargeEvent(event) || event.metadata?.billable === false
    || PAGE_READ_METRICS.some((metric) => metric === event.metric)) return undefined;

  const metadata = event.metadata;
  const summary = event.metric === BILLABLE_UNIT_METRICS.summaryTree;
  return {
    id,
    metric: event.metric,
    unit: event.unit,
    run_id: runId ?? text(metadata?.runId),
    document_id: text(metadata?.documentId),
    // Backfill uses the node hash, which can be reused at a different position.
    node_id: summary && runId !== null ? text(metadata?.nodeId) : null,
    group_attempt: summary ? position(metadata?.groupAttempt) : null,
    attempt: summary ? position(metadata?.attempt) : null,
  };
}

export function skippedCharges(batch: readonly Attempt[], inserted: readonly { id: string }[]): Charge[] {
  if (inserted.length === batch.length || !batch.some(({ comparison }) => comparison)) return [];
  const insertedIds = new Set(inserted.map(({ id }) => id));
  // If a batch repeats an ID, only its first occurrence could have inserted it.
  return batch.flatMap(({ id, comparison }) => !insertedIds.delete(id) && comparison ? [comparison] : []);
}

/**
 * Run on the pool after settlement commits. At READ COMMITTED an insert can
 * lose to a row outside its statement snapshot, so the comparison needs a
 * separate statement. Older receipts may lack individual metadata fields.
 */
export async function observeDuplicateBilling(client: Client, scope: Scope, skipped: Charge[]): Promise<void> {
  if (!scope.orgId || skipped.length === 0) return;
  try {
    const [result] = await client<{ count: number }[]>`
      select count(*)::int as count
      from jsonb_to_recordset(${client.json(skipped)}::jsonb) as candidate(
        id text, metric text, unit text, run_id text, document_id text, node_id text, group_attempt bigint, attempt bigint
      )
      join usage_events winner on winner.id = candidate.id and winner.org_id = ${scope.orgId}
      where winner.metric <> all(${client.array([...PAGE_READ_METRICS])}::text[])
        and (
          winner.project_id is distinct from ${scope.projectId}::text
          or winner.metric <> candidate.metric
          or winner.unit <> candidate.unit
          or coalesce(winner.run_id, case when jsonb_typeof(winner.metadata -> 'runId') = 'string'
            then nullif(winner.metadata ->> 'runId', '') end) <> candidate.run_id
          or coalesce(winner.document_id, case when jsonb_typeof(winner.metadata -> 'documentId') = 'string'
            then nullif(winner.metadata ->> 'documentId', '') end) <> candidate.document_id
          or (winner.metadata -> 'nodeId' <> to_jsonb(candidate.node_id)
            and jsonb_typeof(winner.metadata -> 'nodeId') = 'string' and winner.metadata ->> 'nodeId' <> '')
          or (winner.metadata -> 'groupAttempt' <> to_jsonb(candidate.group_attempt)
            and jsonb_typeof(winner.metadata -> 'groupAttempt') = 'number')
          or (winner.metadata -> 'attempt' <> to_jsonb(candidate.attempt)
            and jsonb_typeof(winner.metadata -> 'attempt') = 'number')
        )
    `;
    if (result && result.count > 0) {
      recordPipelineTelemetry("rollout.stop.events", result.count, { reason: "duplicate_billing" });
    }
  } catch {
    // Best effort after commit. Database errors can contain receipt data.
  }
}
