import { applySpeedBoostUnitCharge } from "@docslurp/shared";
import { withModelProvenance } from "@docslurp/shared";
import { recordUsageCostTelemetry } from "@docslurp/shared/observability";

import type { JSONValue, PendingQuery, Sql } from "postgres";

import type { UsageEvent } from "../models.js";
import { billableCents, receiptId } from "../pipeline/usage-ledger.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { chargeComparison, observeDuplicateBilling, skippedCharges } from "./duplicate-billing-observation.js";
import { compareKeys } from "./lock-order.js";

type AfterCommit = { client: Sql<Record<string, unknown>>; callbacks: Array<() => Promise<void>> };

function queueDuplicateBilling(
  afterCommit: AfterCommit | undefined,
  scope: { orgId: string | null; projectId: string | null },
  skipped: ReturnType<typeof skippedCharges>,
): void {
  if (afterCommit && scope.orgId && skipped.length > 0) {
    afterCommit.callbacks.push(() => observeDuplicateBilling(afterCommit.client, scope, skipped));
  }
}

/** Minimal immutable run snapshot needed to scope and price persisted events. */
export type RunUsageState = {
  run: Pick<WorkflowState["run"], "id" | "userId" | "orgId" | "projectId" | "stats">;
  usageLedger: Pick<WorkflowState["usageLedger"], "speedBoost">;
};

function toJson(sql: Sql<Record<string, unknown>>, value: unknown) {
  return sql.json(JSON.parse(JSON.stringify(value ?? {})) as JSONValue);
}

const BULK_WRITE_BATCH_SIZE = 1000;

function batchedRows<T>(rows: T[], batchSize = BULK_WRITE_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < rows.length; index += batchSize) {
    batches.push(rows.slice(index, index + batchSize));
  }
  return batches;
}

/**
 * Metadata as persisted: an event that is not a price-card unit charge keeps
 * its cost as `providerCostCents` (our cost, for internal reports) and is
 * marked `billable: false`, because it is written at 0 credits.
 */
function persistedMetadata(raw: UsageEvent): Record<string, unknown> {
  // Every persisted model call names what ran, including the writers that do not go through the pipeline ledger
  // (graph rebuild, summary-tree backfill). Idempotent for events the ledger already stamped.
  const usage = withModelProvenance(raw);
  if (billableCents(usage) > 0 || usage.metadata?.unitCharge === true) return { ...usage.metadata };
  const stored = usage.metadata?.providerCostCents;
  return {
    ...usage.metadata,
    providerCostCents: typeof stored === "number" && Number.isFinite(stored) ? stored : Math.max(0, Number(usage.costCents) || 0),
    billable: false,
  };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The scope every Usage Event of a run is stamped with at write time. */
export function runUsageScope(state: RunUsageState): {
  orgId: string | null;
  projectId: string | null;
  apiKeyId: string | null;
} {
  return {
    orgId: state.run.orgId ?? null,
    projectId: state.run.projectId ?? null,
    apiKeyId: stringOrNull(state.run.stats?.apiKeyId),
  };
}

/**
 * Events in (document, page) order, stable within a page (an OCR charge stays before the Rich charge read after it), so
 * every writer meets a run's page charges in one order. Events without a page keep their place relative to each other.
 */
function inPageOrder(usageEvents: UsageEvent[]): UsageEvent[] {
  const key = (event: UsageEvent) => {
    const documentId = event.metadata?.documentId;
    const pageNumber = event.metadata?.pageNumber;
    return { documentId: typeof documentId === "string" ? documentId : "", pageNumber: typeof pageNumber === "number" && Number.isFinite(pageNumber) ? pageNumber : 0 };
  };
  return usageEvents.map((event, index) => ({ event, index, ...key(event) }))
    .sort((a, b) => (a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : a.pageNumber - b.pageNumber || a.index - b.index))
    .map((entry) => entry.event);
}

function runUsageRows(client: Sql<Record<string, unknown>>, state: RunUsageState, usageEvents: UsageEvent[]) {
  const scope = runUsageScope(state);
  return inPageOrder(usageEvents).map((event) => {
    const usage = applySpeedBoostUnitCharge(event, state.usageLedger.speedBoost);
    const id = receiptId(usage);
    return {
      id,
      comparison: chargeComparison(id, usage, state.run.id),
      user_id: state.run.userId,
      run_id: state.run.id,
      // Tenant columns (migration 0041): spend outlives run and project deletion.
      org_id: scope.orgId,
      project_id: scope.projectId,
      api_key_id: stringOrNull(usage.metadata?.apiKeyId) ?? scope.apiKeyId,
      provider: usage.provider,
      model: usage.model,
      metric: usage.metric,
      amount: usage.amount,
      unit: usage.unit,
      // Customer credits: only price-card unit charges bill (sub-cent precision kept);
      // provider and compute cost stay in metadata for our own reports.
      cost_cents: billableCents(usage),
      input_tokens: usage.inputTokens ?? 0,
      output_tokens: usage.outputTokens ?? 0,
      // runId keeps the event classified as ingest spend after the run is deleted.
      metadata: toJson(client, { ...persistedMetadata(usage), runId: state.run.id }),
    };
  });
}

/**
 * Rich page charges in `usageEvents` that carry the vision guard request that read the page
 * (vision-attempt-guard.ts `recordVisionRead`), as parallel id and ticket arrays.
 */
function chargedVisionTickets(usageEvents: UsageEvent[]): { eventIds: string[]; tickets: string[] } {
  const eventIds: string[] = [];
  const tickets: string[] = [];
  for (const usage of usageEvents) {
    if (!usage.id || !usage.visionAttemptTicket) continue;
    eventIds.push(usage.id);
    tickets.push(usage.visionAttemptTicket);
  }
  return { eventIds, tickets };
}

/**
 * Whether an inserted page read is the page's first read and its document's completion charge already paid it (the
 * settlement trigger, migration 20261206T0200, sets `upgradeFrom` 'fast' and `paidBy` on exactly those rows; it drops a
 * `paidBy` a writer supplies). Such a read settles to 0 under flat per-option pricing but is the page's one paid read, so it
 * releases its vision request like a charged read. A second read of a page (an escalation, an Auto region read of an OCR
 * page: `upgradeFrom` 'ocr') never matches, so it stays in the org's uncharged budget.
 */
const PAID_AT_COMPLETION_SQL = (client: Sql<Record<string, unknown>>) =>
  client`(metadata ->> 'unitCharge' = 'true' and metadata ->> 'upgradeFrom' = 'fast' and metadata ->> 'paidBy' like 'fast:%'
    and metric in ('ingest-page-ocr', 'ingest-page-rich'))`;

const USAGE_EVENT_COLUMNS = [
  "id", "user_id", "run_id", "provider", "model", "metric", "amount", "unit",
  "cost_cents", "input_tokens", "output_tokens", "metadata", "org_id", "project_id", "api_key_id",
] as const;

/**
 * Insert a run's usage events (ON CONFLICT (id) DO NOTHING) and return the
 * cost of the rows actually inserted. A Rich page charge this call inserts
 * removes the vision request that read the page from the org's uncharged
 * count, in the caller's transaction; one already persisted (by an earlier
 * checkpoint or another worker) removes nothing, so its request stays counted.
 */
export async function persistRunUsageEvents(args: {
  client: Sql<Record<string, unknown>>;
  state: RunUsageState;
  usageEvents: UsageEvent[];
  /** Supply the pool and invoke collected callbacks only after a successful commit. */
  afterCommit?: AfterCommit;
}): Promise<number> {
  const { client, state, usageEvents } = args;
  if (usageEvents.length === 0) {
    return 0;
  }

  const rows = runUsageRows(client, state, usageEvents);
  const inserted: Array<{ id: string; cost_cents: number; paid_at_completion?: boolean | null }> = [];
  for (const batch of batchedRows(rows)) {
    const written = await client<{ id: string; cost_cents: number; paid_at_completion: boolean | null }[]>`
      insert into usage_events ${client(batch, ...USAGE_EVENT_COLUMNS)}
      on conflict (id) do nothing
      returning id, cost_cents, ${PAID_AT_COMPLETION_SQL(client)} as paid_at_completion
    `;
    inserted.push(...written);
    if (args.afterCommit) queueDuplicateBilling(args.afterCommit, runUsageScope(state), skippedCharges(batch, written));
  }
  const charged = chargedVisionTickets(usageEvents);
  const orgId = runUsageScope(state).orgId;
  if (charged.tickets.length > 0 && orgId) {
    // Only a charge that adds credits releases its request: under flat per-option pricing a model read of a page the run
    // already charged settles to 0 (migration 0185), so it stays an uncharged read in the org's budget. A page's first read
    // that its document's completion charge already paid (migration 20261206T0200) releases like a charged read.
    const insertedIds = new Set(inserted.filter((row) => Number(row.cost_cents ?? 0) > 0 || row.paid_at_completion === true).map((row) => row.id));
    // An OCR charge the database skipped because the run already charged the page Rich (migration 0185): the read is
    // covered by that charge, so its request is a charged one too.
    const skippedOcr = charged.eventIds.filter((id) => id.startsWith("ocr:") && !insertedIds.has(id));
    const covered = new Set(skippedOcr.length === 0 ? [] : (await client<{ id: string }[]>`
      select t.id from unnest(${client.array(skippedOcr)}::text[]) as t(id)
      where exists (select 1 from usage_events e where e.id = 'rich:' || substr(t.id, 5) and e.run_id = ${state.run.id})
    `).map((row) => row.id));
    const tickets = charged.tickets.filter((_, index) => insertedIds.has(charged.eventIds[index]!) || covered.has(charged.eventIds[index]!));
    if (tickets.length > 0) {
      await client`delete from vision_org_attempts where org_id = ${orgId} and id = any(${client.array(tickets)}::text[])`;
    }
  }

  // Non-unit events are written at cost_cents = 0, so this is exactly what
  // the usage_events trigger adds to project_runs.spent_cents (0056): the
  // run's spend delta for the cap, the credit debit and the credit lease.
  return inserted.reduce((total, row) => total + Number(row.cost_cents ?? 0), 0);
}

/**
 * persistRunUsageEvents plus debitRunUsageCredits as independent statements for
 * pipelineTransaction. Each batch is one statement: the insert, and (when the
 * run has an org) the pending debit for exactly the rows it newly inserted, so
 * a retried checkpoint debits nothing. `cost` reads the inserted cost back from
 * the statements' results.
 */
export function runUsageEventStatements(args: {
  client: Sql<Record<string, unknown>>;
  state: RunUsageState;
  usageEvents: UsageEvent[];
}): {
  statements: PendingQuery<any>[];
  cost: (results: readonly unknown[][]) => number;
  observe: (pool: Sql<Record<string, unknown>>, results: readonly unknown[][]) => Promise<void>;
} {
  const { client, state, usageEvents } = args;
  const scope = runUsageScope(state);
  const orgId = scope.orgId;
  const batches = batchedRows(runUsageRows(client, state, usageEvents));
  const statements = batches.map((batch) => {
    // Rich charges this statement inserts remove their reading request from the org's uncharged count.
    const ids = new Set(batch.map((row) => row.id));
    const charged = chargedVisionTickets(usageEvents.filter((usage) => usage.id !== undefined && ids.has(usage.id)));
    return orgId && charged.tickets.length > 0
    ? client`
      with inserted as (
        insert into usage_events ${client(batch, ...USAGE_EVENT_COLUMNS)}
        on conflict (id) do nothing
        returning id, cost_cents, ${PAID_AT_COMPLETION_SQL(client)} as paid_at_completion
      ), total as (select coalesce(sum(cost_cents), 0) as cents from inserted),
      debit as (
        select enqueue_org_credit_debit(
          ${orgId}, total.cents, ${state.run.userId}, 'usage', ${state.run.id}, ${state.run.projectId ?? null}, '{}'::jsonb
        ) from total
      ),
      released as (
        delete from vision_org_attempts a
        using unnest(${client.array(charged.eventIds)}::text[], ${client.array(charged.tickets)}::text[]) as t(event_id, ticket)
        where a.org_id = ${orgId} and a.id = t.ticket and (t.event_id in (select id from inserted where cost_cents > 0 or paid_at_completion)
          -- An OCR charge skipped because the run already charged the page Rich (migration 0185) is covered by that charge.
          or (t.event_id like 'ocr:%' and t.event_id not in (select id from inserted)
            and exists (select 1 from usage_events e where e.id = 'rich:' || substr(t.event_id, 5) and e.run_id = ${state.run.id})))
        returning a.id
      )
      select id, cost_cents, (select count(*) from debit) as debits from inserted`
    : orgId
    ? client`
      with inserted as (
        insert into usage_events ${client(batch, ...USAGE_EVENT_COLUMNS)}
        on conflict (id) do nothing
        returning id, cost_cents
      ), total as (select coalesce(sum(cost_cents), 0) as cents from inserted),
      debit as (
        select enqueue_org_credit_debit(
          ${orgId}, total.cents, ${state.run.userId}, 'usage', ${state.run.id}, ${state.run.projectId ?? null}, '{}'::jsonb
        ) from total
      )
      select id, cost_cents, (select count(*) from debit) as debits from inserted`
    : client`
      insert into usage_events ${client(batch, ...USAGE_EVENT_COLUMNS)}
      on conflict (id) do nothing
      returning id, cost_cents`;
  });
  return {
    statements,
    observe: (pool, results) => {
      function* skipped() {
        for (const [index, batch] of batches.entries()) {
          yield* skippedCharges(batch, results[index] as { id: string }[]);
        }
      }
      return observeDuplicateBilling(pool, scope, skipped());
    },
    cost: (results) => results.reduce((sum: number, rows) => sum + rows.reduce((inner: number, row) => inner + Number((row as { cost_cents?: unknown }).cost_cents ?? 0), 0), 0),
  };
}

/**
 * Persist run-less worker Usage Events (graph rebuilds) stamped with their
 * scope, and append the pending credit debit for the newly inserted billable
 * cost in the same statement batch. Returns that cost.
 */
export async function persistScopedUsageEvents(args: {
  client: Sql<Record<string, unknown>>;
  userId: string;
  scope: { orgId: string | null; projectId: string | null; apiKeyId?: string | null };
  usageEvents: UsageEvent[];
  debitMetadata?: Record<string, unknown>;
  /** Supply the pool and invoke collected callbacks only after a successful commit. */
  afterCommit?: AfterCommit;
}): Promise<number> {
  const { client, scope, usageEvents, userId } = args;
  if (usageEvents.length === 0) return 0;
  const rows = usageEvents.map((usage) => {
    const id = receiptId(usage);
    return {
      id,
      comparison: args.afterCommit && scope.orgId ? chargeComparison(id, usage, null) : undefined,
      user_id: userId,
      run_id: null,
      provider: usage.provider,
      model: usage.model,
      metric: usage.metric,
      amount: usage.amount,
      unit: usage.unit,
      cost_cents: billableCents(usage),
      input_tokens: usage.inputTokens ?? 0,
      output_tokens: usage.outputTokens ?? 0,
      metadata: toJson(client, {
        ...persistedMetadata(usage),
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.orgId ? { orgId: scope.orgId } : {}),
      }),
      org_id: scope.orgId,
      project_id: scope.projectId,
      api_key_id: stringOrNull(usage.metadata?.apiKeyId) ?? scope.apiKeyId ?? null,
    };
  });
  // Id order: two writers of the same receipts (a retried activity) lock the ids in one order. No run row serializes
  // scoped events.
  rows.sort((a, b) => compareKeys(a.id, b.id));
  let cost = 0;
  for (const batch of batchedRows(rows)) {
    const compare = batch.some((row) => row.comparison !== undefined);
    const insert = client`
      insert into usage_events ${client(batch, ...USAGE_EVENT_COLUMNS)}
      on conflict (id) do nothing
      returning cost_cents ${compare ? client`, id` : client``}
    `;
    const [total] = scope.orgId
      ? await client<{ cents: number; inserted_ids?: string[] }[]>`
        with inserted as (${insert}), total as (select coalesce(sum(cost_cents), 0) as cents from inserted),
        debit as (
          select enqueue_org_credit_debit(
            ${scope.orgId}, total.cents, ${userId}, 'usage', null, ${scope.projectId},
            ${toJson(client, args.debitMetadata ?? {})}
          ) from total where total.cents > 0
        )
        select cents, (select count(*) from debit) as debits
          ${compare ? client`, array(select id from inserted) as inserted_ids` : client``}
        from total
      `
      : await client<{ cents: number }[]>`
        with inserted as (${insert}) select coalesce(sum(cost_cents), 0) as cents from inserted
      `;
    cost += Number(total?.cents ?? 0);
    if (total && "inserted_ids" in total && total.inserted_ids) {
      queueDuplicateBilling(args.afterCommit, scope, skippedCharges(batch, total.inserted_ids.map((id) => ({ id }))));
    }
  }
  // Run-less writers bypass the run ledger's commit hook: count their provider cost here (telemetry.ts), after the
  // enclosing transaction commits when the caller supplies one. A replayed receipt (on conflict do nothing) is still
  // counted again: the counter is a trend, never accounting (docs/pipeline-metrics.md).
  if (args.afterCommit) args.afterCommit.callbacks.push(async () => recordUsageCostTelemetry(usageEvents));
  else recordUsageCostTelemetry(usageEvents);
  return cost;
}

/**
 * Spend a run's billable usage from the org's credit pools, asynchronously.
 *
 * The hot path only appends a pending debit (enqueue_org_credit_debit,
 * migration 0030): an insert that never locks the org's organizations row.
 * Locking that row per checkpoint stalled one org at 576 slots (12 s per
 * debit, 2026-10-09 re-run). The maintenance flusher applies each org's
 * pending debits through debit_org_credits within seconds (included before
 * prepaid, one ledger row per pool), and admission subtracts the pending sum,
 * so the API and worker still share one SQL implementation.
 *
 * Call it in the same transaction as persistRunUsageEvents, with the cost of
 * the newly inserted billable events only, so a retried checkpoint is never
 * charged twice.
 */
export async function debitRunUsageCredits(args: {
  client: Sql<Record<string, unknown>>;
  state: RunUsageState;
  costCents: number;
}): Promise<void> {
  const { client, costCents, state } = args;
  if (costCents <= 0 || !state.run.orgId) {
    return;
  }

  await client`
    select enqueue_org_credit_debit(
      ${state.run.orgId},
      ${costCents},
      ${state.run.userId},
      'usage',
      ${state.run.id},
      ${state.run.projectId ?? null},
      '{}'::jsonb
    )
  `;
}

/**
 * Apply pending credit debits (migration 0030), one org per transaction so a
 * flush never holds more than one org row lock. Orgs whose row is busy are
 * skipped until the next flush. Safe to run from several processes at once.
 */
export async function flushPendingCreditDebits(
  client: Sql<Record<string, unknown>>,
  options: { maxOrgs?: number } = {},
): Promise<{ orgs: number; debits: number; credits: number }> {
  const orgs = await client<{ org_id: string }[]>`
    select org_id from pending_debit_orgs(${options.maxOrgs ?? 500}::int)
  `;
  let debits = 0;
  let credits = 0;
  let applied = 0;
  for (const { org_id } of orgs) {
    const [row] = await client<{ debits: number; credits: string | number }[]>`
      select * from apply_pending_org_debits(${org_id}, true)
    `;
    if (Number(row?.debits ?? 0) > 0) applied += 1;
    debits += Number(row?.debits ?? 0);
    credits += Number(row?.credits ?? 0);
  }
  return { orgs: applied, debits, credits };
}
