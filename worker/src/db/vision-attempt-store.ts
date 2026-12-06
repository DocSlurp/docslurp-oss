import { randomUUID } from "node:crypto";

import type { Sql, TransactionSql } from "postgres";

import { tableEscalationSends } from "../lib/table-escalation.js";
import { readEncodingFactsRouting } from "../routing/flags.js";

import {
  decideVisionAdmission,
  BREAKER_EXCLUDED_PURPOSES,
  sharedPagePurposes,
  VISION_ORG_WINDOW_HOURS,
  type VisionAdmitRequest,
  type VisionAttemptBackend,
  type VisionBackendAdmission,
  routeWeightCorrection,
  type VisionOverrunRequest,
  type VisionOverrunResult,
  type VisionReleaseRequest,
  type VisionSettleRequest,
} from "../lib/vision-attempt-guard.js";

type Client = Sql<Record<string, unknown>>;
type Tx = TransactionSql<Record<string, unknown>>;

/** Org rows are dropped once they are outside the 24 h window (plus an hour of slack). */
const ORG_ROW_RETENTION_HOURS = VISION_ORG_WINDOW_HOURS + 1;

/**
 * Postgres vision attempt ledger (migration 0105) behind `VisionRunGuard`. Admission takes the run's
 * advisory lock, then the org's, in that order, so every worker of a run and every run of an org read
 * the counts and add their request one at a time. Settlement only marks rows settled or failed; a
 * charged request's row is removed by the checkpoint that persists its Rich charge
 * (usage-event-store.ts), and a request handed back before acceptance is removed by `release`.
 */
/** The database's vision ledger does not match the code (missing or stale migration 0105): never retried. */
export class VisionLedgerSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VisionLedgerSchemaError";
  }
}

/**
 * Startup schema check with retries: a schema mismatch (`VisionLedgerSchemaError`) is returned as fatal at once;
 * any other failure (the database not reachable yet, a dropped connection) is retried with backoff, and the last
 * one is thrown as it is, so the worker's classifier treats it as a retryable startup failure.
 */
export async function assertVisionLedgerSchemaWithRetry(
  check: () => Promise<void>,
  options: { attempts?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void } = {},
): Promise<void> {
  const attempts = options.attempts ?? 6;
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await check();
      return;
    } catch (error) {
      if (error instanceof VisionLedgerSchemaError || attempt >= attempts) throw error;
      const delayMs = Math.min(30_000, baseDelayMs * 2 ** (attempt - 1));
      (options.log ?? console.warn)(
        `[vision-guard] ledger schema check failed (attempt ${attempt}/${attempts}), retrying in ${delayMs} ms: ${error instanceof Error ? error.message : String(error)}`,
      );
      await sleep(delayMs);
    }
  }
}

export class PostgresVisionAttemptBackend implements VisionAttemptBackend {
  constructor(private readonly sql: Client) {}

  /**
   * Startup check (temporal/worker.ts): throws unless the database has the current migration 0105.
   * 0105 was replaced in place before reaching main, so a database that applied the earlier version
   * records it as applied but lacks `vision_org_attempts.weight_cents` and still has
   * `vision_run_charged_pages`; migrating cannot fix that, and the guard would misbehave on it.
   */
  async assertSchema(options: { encodingRouting?: boolean; tableEscalation?: boolean } = {
    encodingRouting: readEncodingFactsRouting(), tableEscalation: tableEscalationSends(),
  }): Promise<void> {
    // Encoding routing admits reads under purpose `encoding-read` (migration 20261119T1648), and table escalation under
    // `table-escalation` (20261206T0010): without the widened CHECK every such read would fail at insert time, after the
    // page was routed. Refuse to start instead.
    if (options.encodingRouting || options.tableEscalation) {
      // Read every CHECK on the ledger rather than one by name, so a migration may replace the purpose CHECK under a
      // new or the same name without the running release depending on it.
      const [check] = await this.sql<{ def: string | null }[]>`
        select string_agg(pg_get_constraintdef(oid), ' ') as def from pg_constraint where contype = 'c' and conrelid = to_regclass('vision_run_attempts')`;
      if (options.encodingRouting && !check?.def?.includes("'encoding-read'")) {
        throw new VisionLedgerSchemaError(
          "vision attempt ledger does not accept purpose encoding-read (migration 20261119T1648_vision_attempts_encoding_read_purpose not applied) " +
            "while DOCSLURP_ENCODING_FACTS_ROUTING is on; run pnpm db:migrate or turn encoding routing off");
      }
      if (options.tableEscalation && !check?.def?.includes("'table-escalation'")) {
        throw new VisionLedgerSchemaError(
          "vision attempt ledger does not accept purpose table-escalation (migration 20261206T0010_vision_attempts_table_escalation_purpose not applied) " +
            "while DOCSLURP_TABLE_ESCALATION is on or ruled; run pnpm db:migrate or set DOCSLURP_TABLE_ESCALATION=shadow or off");
      }
    }
    const [row] = await this.sql<{ org_table: boolean; weight: boolean; stale: boolean; overruns: boolean; tickets: boolean }[]>`
      select
        to_regclass('vision_org_attempts') is not null as org_table,
        to_regclass('vision_admission_tickets') is not null as tickets,
        exists (
          select 1 from information_schema.columns
          where table_schema = current_schema() and table_name = 'vision_route_overruns' and column_name = 'ticket_id'
        ) as overruns,
        exists (
          select 1 from information_schema.columns
          where table_schema = current_schema() and table_name = 'vision_org_attempts' and column_name = 'weight_cents'
        ) as weight,
        to_regclass('vision_run_charged_pages') is not null as stale`;
    if (!row?.org_table) {
      throw new VisionLedgerSchemaError("vision attempt ledger missing (migration 0105_vision_attempt_ledger not applied); run pnpm db:migrate");
    }
    if (!row.weight || row.stale || !row.overruns || !row.tickets) {
      throw new VisionLedgerSchemaError(
        "vision attempt ledger is from an earlier draft of migration 0105 " +
          `(${[!row.weight ? "vision_org_attempts.weight_cents missing" : null, !row.overruns ? "vision_route_overruns (keyed by ticket_id) missing" : null, !row.tickets ? "vision_admission_tickets missing" : null, row.stale ? "stale vision_run_charged_pages present" : null].filter(Boolean).join(", ")}); ` +
          "database reset required: 0105 was replaced in place and cannot be upgraded by pnpm db:migrate",
      );
    }
  }

  async admit(request: VisionAdmitRequest): Promise<VisionBackendAdmission> {
    const { runId, target, config, weightCents } = request;
    return await this.sql.begin(async (tx) => {
      await lock(tx, `vision-run:${runId}`);
      // The run row decides the org (falling back to its project's): a caller's org never widens or moves the scope.
      const [run] = await tx<{ org_id: string | null }[]>`
        select coalesce(r.org_id, w.org_id) as org_id
        from project_runs r left join projects w on w.id = r.project_id
        where r.id = ${runId}`;
      const orgId = run?.org_id ?? null;
      if (orgId) await lock(tx, `vision-org:${orgId}`);
      // The page's bound is shared across read purposes, while the document cap counts the target's own purpose.
      const [page] = await tx<{ attempts: number; own_attempts: number }[]>`
        select coalesce(sum(attempts), 0)::int as attempts,
          coalesce(sum(attempts) filter (where purpose = ${target.purpose}), 0)::int as own_attempts
        from vision_run_attempts
        where run_id = ${runId} and document_id = ${target.documentId} and page_number = ${target.pageNumber}
          and purpose = any(${[...sharedPagePurposes(target)]})`;
      // The per-document page budget (OCR escalation): other pages of this document admitted for the purpose.
      const [documentPages] = target.documentPageLimit === undefined ? [] : await tx<{ pages: number }[]>`
        select count(*)::int as pages from vision_run_attempts
        where run_id = ${runId} and document_id = ${target.documentId} and purpose = ${target.purpose}
          and page_number <> ${target.pageNumber} and attempts > 0`;
      // The per-document attempt budget (OCR escalation): every request of this document for the purpose, retries included.
      const [documentAttempts] = target.documentAttemptLimit === undefined ? [] : await tx<{ attempts: number }[]>`
        select coalesce(sum(attempts), 0)::int as attempts from vision_run_attempts
        where run_id = ${runId} and document_id = ${target.documentId} and purpose = ${target.purpose}`;
      const [totals] = await tx<{ attempts: number; failures: number }[]>`
        select coalesce(sum(attempts), 0)::int as attempts, coalesce(sum(failures), 0)::int as failures
        from vision_run_attempts where run_id = ${runId} and purpose <> all(${[...BREAKER_EXCLUDED_PURPOSES]})`;
      let org = { cents: 0, settled: 0 };
      if (orgId) {
        await tx`delete from vision_org_attempts
          where org_id = ${orgId} and created_at < now() - make_interval(hours => ${ORG_ROW_RETENTION_HOURS})`;
        const [counts] = await tx<{ cents: number; settled: number }[]>`
          select coalesce(sum(weight_cents), 0)::float8 as cents,
            coalesce(sum(weight_cents) filter (where settled), 0)::float8 as settled
          from vision_org_attempts
          where org_id = ${orgId} and created_at > now() - make_interval(hours => ${VISION_ORG_WINDOW_HOURS})`;
        org = { cents: Number(counts?.cents ?? 0), settled: Number(counts?.settled ?? 0) };
      }
      let routeOverruns = 0;
      let routeCorrection = 1;
      if (request.route) {
        // This org's overruns refuse the route for this org; every org's overruns only raise the route's weight.
        const [overruns] = await tx<{ count: number; max_ratio: number | null }[]>`
          select count(*) filter (where org_id = ${orgId})::int as count,
            max(billed_cents / bound_cents)::float8 as max_ratio
          from vision_route_overruns
          where provider = ${request.route.provider} and model = ${request.route.model}
            and created_at > now() - make_interval(hours => ${VISION_ORG_WINDOW_HOURS})`;
        routeOverruns = orgId ? overruns?.count ?? 0 : 0;
        routeCorrection = routeWeightCorrection(overruns?.max_ratio, config);
      }
      const admittedCents = weightCents * routeCorrection;
      const stop = decideVisionAdmission({
        scoped: orgId !== null,
        pageAttempts: page?.attempts ?? 0,
        ownPageAttempts: page?.own_attempts ?? 0,
        runAttempts: totals?.attempts ?? 0,
        runFailures: totals?.failures ?? 0,
        orgCents: org.cents,
        orgSettledCents: org.settled,
        routeOverruns,
        routeCorrection,
        documentPages: documentPages?.pages ?? 0,
        documentAttempts: documentAttempts?.attempts ?? 0,
      }, target, config, admittedCents);
      if (stop) return { admitted: false as const, stop };
      const ticketId = randomUUID();
      await tx`insert into vision_org_attempts (id, org_id, weight_cents) values (${ticketId}, ${orgId}, ${admittedCents})`;
      // The durable owner of the request: an overrun is reconciled against it even after the run is deleted.
      await tx`delete from vision_admission_tickets where created_at < now() - make_interval(hours => ${ORG_ROW_RETENTION_HOURS})`;
      await tx`
        insert into vision_admission_tickets (id, org_id, provider, model, weight_cents, bound_cents)
        values (${ticketId}, ${orgId}, ${request.route?.provider ?? null}, ${request.route?.model ?? null}, ${admittedCents}, ${weightCents})`;
      await tx`
        insert into vision_run_attempts (run_id, document_id, page_number, purpose, attempts)
        values (${runId}, ${target.documentId}, ${target.pageNumber}, ${target.purpose}, 1)
        on conflict (run_id, document_id, page_number, purpose)
        do update set attempts = vision_run_attempts.attempts + 1`;
      return { admitted: true as const, ticketId, weightCents: admittedCents, routeCorrection };
    });
  }

  async release(request: VisionReleaseRequest): Promise<void> {
    const { runId, target } = request;
    await this.sql.begin(async (tx) => {
      // Only a request still counted gives its page admission back (a second release is a no-op).
      const gone = await tx`delete from vision_org_attempts where id = ${request.ticketId} returning 1`;
      if (gone.length === 0) return;
      await tx`
        update vision_run_attempts set attempts = greatest(attempts - 1, 0)
        where run_id = ${runId} and document_id = ${target.documentId} and page_number = ${target.pageNumber}
          and purpose = ${target.purpose}`;
    });
  }

  async settle(request: VisionSettleRequest): Promise<void> {
    const { runId, target } = request;
    await this.sql.begin(async (tx) => {
      if (request.failed.length > 0) {
        await tx`
          update vision_run_attempts set failures = failures + ${request.failed.length}
          where run_id = ${runId} and document_id = ${target.documentId} and page_number = ${target.pageNumber}
            and purpose = ${target.purpose}`;
      }
      // The charged request stays in flight (never sticky) until its charge's checkpoint removes it.
      const uncharged = request.tickets.filter((ticket) => ticket !== request.charged);
      if (uncharged.length > 0) await tx`update vision_org_attempts set settled = true where id = any(${tx.array(uncharged)}::text[])`;
    });
  }

  async recordOverrun(request: VisionOverrunRequest): Promise<VisionOverrunResult> {
    const { ticketId, route, billedCents } = request;
    return await this.sql.begin(async (tx) => {
      // The ticket, not the run row, owns the overrun: it names the org the request was admitted under and survives
      // the run's and the project's deletion.
      const [ticket] = await tx<{ org_id: string; weight_cents: number; bound_cents: number }[]>`
        select org_id, weight_cents::float8 as weight_cents, bound_cents::float8 as bound_cents
        from vision_admission_tickets where id = ${ticketId}`;
      if (!ticket) throw new Error(`vision admission ticket ${ticketId} not found`);
      const orgId = ticket.org_id;
      await lock(tx, `vision-org:${orgId}`);
      const ratio = billedCents / Number(ticket.bound_cents);
      const [previous] = await tx<{ max_ratio: number | null }[]>`
        select max(billed_cents / bound_cents)::float8 as max_ratio from vision_route_overruns
        where provider = ${route.provider} and model = ${route.model}
          and created_at > now() - make_interval(hours => ${VISION_ORG_WINDOW_HOURS})`;
      const previousMaxRatio = Math.max(1, Number(previous?.max_ratio ?? 1));
      await tx`delete from vision_route_overruns where created_at < now() - make_interval(hours => ${ORG_ROW_RETENTION_HOURS})`;
      // Keyed by ticket: a retried write (its first commit unacknowledged) inserts nothing and tops up nothing.
      const inserted = await tx`
        insert into vision_route_overruns (ticket_id, provider, model, org_id, run_id, billed_cents, bound_cents)
        values (${ticketId}, ${route.provider}, ${route.model}, ${orgId}, ${request.runId}, ${billedCents}, ${ticket.bound_cents})
        on conflict (ticket_id) do nothing
        returning 1`;
      if (inserted.length === 0) return { recorded: false, orgId, toppedUpCents: 0, ratio, previousMaxRatio };
      // Settled and under its own id: no Rich charge checkpoint removes it, so the org bound holds on billed cost.
      // Rounded up to the column's 4 decimals: never less than the overrun, never a zero row.
      const extra = Math.ceil((billedCents - Number(ticket.weight_cents)) * 1e4) / 1e4;
      if (extra > 0) {
        await tx`
          insert into vision_org_attempts (id, org_id, weight_cents, settled)
          values (${`overrun:${ticketId}`}, ${orgId}, ${extra}, true)
          on conflict (id) do nothing`;
      }
      return { recorded: true, orgId, toppedUpCents: Math.max(0, extra), ratio, previousMaxRatio };
    });
  }
}

async function lock(tx: Tx, key: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
