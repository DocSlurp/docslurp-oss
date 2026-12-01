import { BILLABLE_UNIT_METRICS, PAGE_READ_METRICS, isUnitChargeEvent } from "@docslurp/shared";
import { emitTelemetryLog, recordPipelineTelemetry } from "@docslurp/shared/observability";
import type { Sql } from "postgres";

import type { UsageEvent } from "../models.js";

type Client = Sql<Record<string, unknown>>;
type Charge = {
  id: string;
  metric: string;
  unit: string;
  billing_mode: "ingest" | "backfill" | null;
  run_id: string | null;
  document_id: string | null;
  node_id: string | null;
  summary_tree_job_id: string | null;
  summary_tree_node_identity: string | null;
  group_attempt: number | null;
  attempt: number | null;
};

type Attempt = { id: string; comparison: Charge | undefined };
type Scope = { orgId: string | null; projectId: string | null };
const maxObservedReceipts = 1_000;
let observing = false;
let closing = false;
let pendingEvidence: { done: Promise<void>; reportUnavailable: () => void } | undefined;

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
    billing_mode: summary ? runId !== null ? "ingest" : text(metadata?.summaryTreeJobId) ? "backfill" : null : null,
    run_id: runId ?? text(metadata?.runId),
    document_id: text(metadata?.documentId),
    // Backfill uses the node hash, which can be reused at a different position.
    node_id: summary && runId !== null ? text(metadata?.nodeId) : null,
    summary_tree_job_id: summary ? text(metadata?.summaryTreeJobId) : null,
    summary_tree_node_identity: summary ? text(metadata?.summaryTreeNodeIdentity) : null,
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

/** Finish or flag the last comparison before the worker stops exporting telemetry. */
export async function finishDuplicateBillingObservations({ backfillPending = false, force = false } = {}): Promise<void> {
  closing = true;
  if (backfillPending) reportBillingObservation("duplicate_billing_unverified", 1);
  if (force) pendingEvidence?.reportUnavailable();
  await pendingEvidence?.done;
}

/**
 * Run after settlement commits. At READ COMMITTED an insert can lose to a
 * row outside its statement snapshot. Older receipts may lack individual
 * metadata fields. Keep this best-effort read bounded to one pool slot
 * per worker process and report any discarded evidence.
 */
export async function observeDuplicateBilling(client: Client, scope: Scope, skipped: Iterable<Charge>): Promise<void> {
  if (!scope.orgId) return;
  let timer: NodeJS.Timeout | undefined;
  let resolveEvidence: (() => void) | undefined;
  let expired = false;
  try {
    const charges: Charge[] = [];
    for (const charge of skipped) {
      if (closing || observing || charges.length === maxObservedReceipts) {
        reportBillingObservation("duplicate_billing_unverified", 1);
        return;
      }
      charges.push(charge);
    }
    if (!charges.length) return;
    observing = true;
    const reportUnavailable = () => {
      if (expired) return;
      expired = true;
      reportBillingObservation("duplicate_billing_unverified", 1);
      resolveEvidence?.();
    };
    pendingEvidence = { reportUnavailable, done: new Promise<void>(resolve => { resolveEvidence = resolve; }) };
    timer = setTimeout(reportUnavailable, 3_000).unref();
    const [result] = await client.begin("read only", async (reader) => {
      if (expired) return [];
      await reader`set local statement_timeout = '2s'`;
      if (expired) return [];
      return reader<{ count: number; matched: number }[]>`
        select count(winner.id) filter (where candidate.summary_tree_node_identity is null
            or (jsonb_typeof(winner.metadata -> 'summaryTreeNodeIdentity') = 'string'
              and winner.metadata ->> 'summaryTreeNodeIdentity' <> ''))::int as matched,
          count(*) filter (where winner.id is not null and winner.metric <> all(${reader.array([...PAGE_READ_METRICS])}::text[])
            and (
              winner.project_id is distinct from ${scope.projectId}::text
              or winner.metric <> candidate.metric
              or winner.unit <> candidate.unit
              or (candidate.billing_mode = 'backfill' and winner.run_id is not null)
              or (candidate.billing_mode = 'ingest'
                and jsonb_typeof(winner.metadata -> 'summaryTreeJobId') = 'string'
                and winner.metadata ->> 'summaryTreeJobId' <> '')
              or coalesce(winner.run_id, case when jsonb_typeof(winner.metadata -> 'runId') = 'string'
                then nullif(winner.metadata ->> 'runId', '') end) <> candidate.run_id
              or coalesce(winner.document_id, case when jsonb_typeof(winner.metadata -> 'documentId') = 'string'
                then nullif(winner.metadata ->> 'documentId', '') end) <> candidate.document_id
              or (winner.metadata -> 'nodeId' <> to_jsonb(candidate.node_id)
                and jsonb_typeof(winner.metadata -> 'nodeId') = 'string' and winner.metadata ->> 'nodeId' <> '')
              or (winner.metadata -> 'summaryTreeJobId' <> to_jsonb(candidate.summary_tree_job_id)
                and jsonb_typeof(winner.metadata -> 'summaryTreeJobId') = 'string' and winner.metadata ->> 'summaryTreeJobId' <> '')
              or (winner.metadata -> 'summaryTreeNodeIdentity' <> to_jsonb(candidate.summary_tree_node_identity)
                and jsonb_typeof(winner.metadata -> 'summaryTreeNodeIdentity') = 'string'
                and winner.metadata ->> 'summaryTreeNodeIdentity' <> '')
              or (winner.metadata -> 'groupAttempt' <> to_jsonb(candidate.group_attempt)
                and jsonb_typeof(winner.metadata -> 'groupAttempt') = 'number')
              or (winner.metadata -> 'attempt' <> to_jsonb(candidate.attempt)
                and jsonb_typeof(winner.metadata -> 'attempt') = 'number')
            ))::int as count
        from jsonb_to_recordset(${reader.json(charges)}::jsonb) as candidate(
          id text, metric text, unit text, billing_mode text, run_id text, document_id text, node_id text,
          summary_tree_job_id text, summary_tree_node_identity text, group_attempt bigint, attempt bigint
        )
        left join usage_events winner on winner.id = candidate.id and winner.org_id = ${scope.orgId}
      `;
    });
    if (expired) return;
    if (!result || result.matched !== charges.length || !Number.isSafeInteger(result.count) || result.count < 0) {
      reportBillingObservation("duplicate_billing_unverified", 1);
    }
    if (result && Number.isSafeInteger(result.count) && result.count > 0) {
      reportBillingObservation("duplicate_billing", result.count);
    }
  } catch {
    // Keep failed observations out of settlement and avoid logging database error bodies.
    if (!expired) reportBillingObservation("duplicate_billing_unverified", 1);
  } finally {
    if (timer) {
      clearTimeout(timer);
      resolveEvidence?.();
      pendingEvidence = undefined;
      observing = false;
    }
  }
}
