import { BILLABLE_UNIT_METRICS, PAGE_READ_METRICS, isUnitChargeEvent } from "@docslurp/shared";
import { emitTelemetryLog, recordPipelineTelemetry } from "@docslurp/shared/observability";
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
  summary_tree_job_id: string | null;
  group_attempt: number | null;
  attempt: number | null;
};

type Attempt = { id: string; comparison: Charge | undefined };
type Scope = { orgId: string | null; projectId: string | null };
const maxObservedReceipts = 1_000;
let observing = false;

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
    summary_tree_job_id: summary ? text(metadata?.summaryTreeJobId) : null,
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

function reportBillingObservation(reason: "duplicate_billing" | "duplicate_billing_unverified", count: number): void {
  recordPipelineTelemetry("rollout.stop.events", count, { reason });
  emitTelemetryLog({
    severityText: "warn", body: "Worker rollout stop event", eventName: "docslurp.rollout.stop",
    attributes: { "docslurp.rollout.reason": reason, "docslurp.rollout.count": count },
  });
}

/**
 * Run after settlement commits. At READ COMMITTED an insert can lose to a
 * row outside its statement snapshot. Older receipts may lack individual
 * metadata fields. Keep this best-effort read bounded to one pool slot
 * per worker process and report any discarded evidence.
 */
export async function observeDuplicateBilling(client: Client, scope: Scope, skipped: Iterable<Charge>): Promise<void> {
  if (!scope.orgId) return;
  let ownsObservationSlot = false;
  try {
    const charges: Charge[] = [];
    for (const charge of skipped) {
      if (observing || charges.length === maxObservedReceipts) {
        reportBillingObservation("duplicate_billing_unverified", 1);
        return;
      }
      charges.push(charge);
    }
    if (!charges.length) return;
    observing = true;
    ownsObservationSlot = true;
    const [result] = await client.begin("read only", async (reader) => {
      await reader`set local statement_timeout = '2s'`;
      return reader<{ count: number }[]>`
        select count(*)::int as count
        from jsonb_to_recordset(${reader.json(charges)}::jsonb) as candidate(
          id text, metric text, unit text, run_id text, document_id text, node_id text,
          summary_tree_job_id text, group_attempt bigint, attempt bigint
        )
        join usage_events winner on winner.id = candidate.id and winner.org_id = ${scope.orgId}
        where winner.metric <> all(${reader.array([...PAGE_READ_METRICS])}::text[])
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
            or (winner.metadata -> 'summaryTreeJobId' <> to_jsonb(candidate.summary_tree_job_id)
              and jsonb_typeof(winner.metadata -> 'summaryTreeJobId') = 'string' and winner.metadata ->> 'summaryTreeJobId' <> '')
            or (winner.metadata -> 'groupAttempt' <> to_jsonb(candidate.group_attempt)
              and jsonb_typeof(winner.metadata -> 'groupAttempt') = 'number')
            or (winner.metadata -> 'attempt' <> to_jsonb(candidate.attempt)
              and jsonb_typeof(winner.metadata -> 'attempt') = 'number')
          )
      `;
    });
    if (!result || !Number.isSafeInteger(result.count) || result.count < 0) {
      reportBillingObservation("duplicate_billing_unverified", 1);
    } else if (result.count > 0) {
      reportBillingObservation("duplicate_billing", result.count);
    }
  } catch {
    // Keep failed observations out of settlement and avoid logging database error bodies.
    reportBillingObservation("duplicate_billing_unverified", 1);
  } finally {
    if (ownsObservationSlot) observing = false;
  }
}
