/**
 * Worker fleet target for fly-autoscaler (docs/scaling-1000-workers.md).
 *
 *   target = ceil( min( Σ_org min(demand_org, slots_org), GLOBAL_SLOT_CAP ) / SLOTS_PER_MACHINE × headroom )
 *
 * demand_org is the org's runnable work in slots: per active run, the largest
 * of its pending page tasks (capped at the run's fan-out), its pending
 * document shards (one slot each) and 1 for the document-stage activity. slots_org is the plan ceiling
 * (`organizations.worker_slots`), which the worker enforces at claim time —
 * so machines are never started for work the semaphore would refuse.
 */

export interface OrgSlotDemand {
  orgKey: string;
  demand: number;
  /** Subset of demand already routed to a dedicated queue at admission. */
  loadtestDemand?: number;
  slots: number;
}

export interface WorkerScalerConfig {
  slotsPerMachine: number;
  /** 0 = no fleet-wide cap. */
  globalSlotCap: number;
  headroom: number;
  maxMachines: number;
  /** Orgs whose work runs on a separate (load-test) fleet; excluded here. */
  excludedOrgKeys: ReadonlySet<string>;
  /**
   * DOCSLURP_WORKER_SCALE_DOWN_HOLD_SECONDS (default 0 = off): a stateful publisher (the worker
   * leader) reports the largest target of this trailing window, so a fleet started for a burst
   * stays up through short gaps instead of stopping and cold-starting again.
   */
  scaleDownHoldMs?: number;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseOrgList(value: string | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean));
}

/**
 * `fallbackSlotsPerMachine` is used when neither DOCSLURP_WORKER_SLOTS_PER_MACHINE nor
 * WORKER_ACTIVITY_CONCURRENCY is set. A worker passes its resolved activity concurrency (which defaults
 * from the host's CPUs), so the scaler plans with the slots the machine really runs.
 */
export function resolveWorkerScalerConfig(
  env: NodeJS.ProcessEnv = process.env,
  fallbackSlotsPerMachine = 1,
): WorkerScalerConfig {
  const globalCap = Number.parseInt(env.WORKER_GLOBAL_SLOT_CAP ?? "", 10);
  return {
    slotsPerMachine: Math.max(1, Math.floor(positiveNumber(env.DOCSLURP_WORKER_SLOTS_PER_MACHINE ?? env.WORKER_ACTIVITY_CONCURRENCY, fallbackSlotsPerMachine))),
    globalSlotCap: Number.isFinite(globalCap) && globalCap > 0 ? globalCap : 0,
    headroom: Math.max(1, positiveNumber(env.DOCSLURP_WORKER_SCALE_HEADROOM, 1)),
    maxMachines: Math.max(1, Math.floor(positiveNumber(env.DOCSLURP_WORKER_MAX_AUTOSCALE_MACHINES, 12))),
    excludedOrgKeys: parseOrgList(env.TEMPORAL_LOADTEST_ORG_IDS),
    scaleDownHoldMs: scaleDownHoldMs(env),
  };
}

/** DOCSLURP_WORKER_SCALE_DOWN_HOLD_SECONDS in ms: 0 (off) unless a positive number, at most one hour. */
export function scaleDownHoldMs(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env.DOCSLURP_WORKER_SCALE_DOWN_HOLD_SECONDS);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(Math.min(seconds, 3_600) * 1_000) : 0;
}

/**
 * Trailing-window maximum of the published machine target. Scale-up passes through at once;
 * scale-down waits until the higher targets age out of the window. Stateful: one per publisher.
 */
export class TargetHold {
  private samples: Array<{ at: number; target: number }> = [];

  constructor(private readonly holdMs: number) {}

  apply(target: number, now: number): number {
    if (this.holdMs <= 0) return target;
    this.samples = this.samples.filter((sample) => now - sample.at < this.holdMs && sample.target > target);
    this.samples.push({ at: now, target });
    return Math.max(...this.samples.map((sample) => sample.target));
  }
}

/** Σ_org min(demand, slots) over orgs not served by another fleet. */
export function slotDemand(orgs: readonly OrgSlotDemand[], excluded: ReadonlySet<string> = new Set()): number {
  let total = 0;
  for (const org of orgs) {
    if (excluded.has(org.orgKey)) continue;
    const demand = Math.max(0, (Number(org.demand) || 0) - (org.loadtestDemand ?? 0));
    const slots = Math.max(1, Number(org.slots) || 1);
    total += Math.min(demand, slots);
  }
  return total;
}

export function calculateWorkerTargetMachines(
  input: { orgs: readonly OrgSlotDemand[]; workerActive: number },
  config: WorkerScalerConfig,
): number {
  const demand = slotDemand(input.orgs, config.excludedOrgKeys);
  if (demand <= 0) {
    // Keep one machine while a live lease exists so a run's tail is not cut.
    return input.workerActive > 0 ? 1 : 0;
  }
  const capped = config.globalSlotCap > 0 ? Math.min(demand, config.globalSlotCap) : demand;
  const machines = Math.ceil((capped / config.slotsPerMachine) * config.headroom - 1e-9);
  return Math.min(config.maxMachines, Math.max(1, machines));
}

/** Target for a dedicated fleet serving only `orgKeys` (the load-test pool). */
export function calculatePoolTargetMachines(
  orgs: readonly OrgSlotDemand[],
  orgKeys: ReadonlySet<string>,
  config: Pick<WorkerScalerConfig, "slotsPerMachine" | "headroom"> & { maxMachines: number },
): number {
  // A local org rule and a persisted route can describe the same work.
  const demand = slotDemand(orgs.map(({ orgKey, slots, demand, loadtestDemand }) => ({
    orgKey, slots, demand: orgKeys.has(orgKey) ? demand : loadtestDemand ?? 0,
  })));
  if (demand <= 0) return 0;
  return Math.min(config.maxMachines, Math.max(1, Math.ceil((demand / config.slotsPerMachine) * config.headroom - 1e-9)));
}

/** Parses the scaler query's JSON aggregate defensively (driver may return text). */
export function parseOrgDemand(value: unknown): OrgSlotDemand[] {
  const rows = typeof value === "string" ? safeJson(value) : value;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const record = row as Record<string, unknown>;
    const orgKey = typeof record.org_key === "string" ? record.org_key : typeof record.orgKey === "string" ? record.orgKey : null;
    if (!orgKey) return [];
    const demand = Number(record.demand ?? 0) || 0;
    const dedicated = Number(record.loadtest_demand ?? record.loadtestDemand);
    const loadtestDemand = Number.isSafeInteger(dedicated) && dedicated > 0 && dedicated <= demand ? dedicated : 0;
    return [{ orgKey, demand, slots: Number(record.slots ?? 1) || 1, ...(loadtestDemand ? { loadtestDemand } : {}) }];
  });
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// ── Demand query and Prometheus lines (app /fly-scaler-metrics and the worker leader) ──

/** A postgres.js-compatible tagged template (app `sql`, worker `store.sql`). */
export type ScalerSql = (strings: TemplateStringsArray, ...values: any[]) => PromiseLike<readonly unknown[]>;

export interface WorkerScalerQueryParams {
  /** WORKER_PAGE_CONCURRENCY, clamped to 1..128. */
  pageFanout: number;
  /** WORKER_DEFAULT_ORG_SLOTS for orgs without a plan row. */
  defaultOrgSlots: number;
  /** DOCSLURP_LOADTEST_MAX_MACHINES. */
  loadtestMaxMachines: number;
  /**
   * DOCSLURP_SCALER_STALE_LEASE_GRACE_SECONDS (default 900). A processing run's
   * lease is renewed only while one of its activities runs, so it lapses while
   * the next activity waits in the task queue for a slot or a retry. Such a run
   * still needs a worker; dropping it from demand at lease expiry scaled the
   * fleet to zero under it. It stops counting this long after its lease lapses.
   */
  staleLeaseGraceSeconds?: number;
}

export function resolveWorkerScalerQueryParams(env: NodeJS.ProcessEnv = process.env): WorkerScalerQueryParams {
  return {
    pageFanout: Math.max(1, Math.min(128, Number.parseInt(env.WORKER_PAGE_CONCURRENCY ?? "1", 10) || 1)),
    defaultOrgSlots: Math.max(1, Number.parseInt(env.WORKER_DEFAULT_ORG_SLOTS ?? "50", 10) || 50),
    loadtestMaxMachines: Math.max(1, Number.parseInt(env.DOCSLURP_LOADTEST_MAX_MACHINES ?? "125", 10) || 125),
    staleLeaseGraceSeconds: Math.max(0, Number.parseInt(env.DOCSLURP_SCALER_STALE_LEASE_GRACE_SECONDS ?? "900", 10) || 0),
  };
}

export interface WorkerScalerSnapshot {
  queue_depth: number;
  queued_documents: number;
  queued_pages: number;
  pending_page_tasks?: number;
  processing_runs: number;
  processing_documents: number;
  processing_pages: number;
  stale_leases: number;
  worker_active: number;
  /** Live leases that can still need a default-queue worker. */
  default_worker_active?: number;
  oldest_queued_run_age_seconds: number | null;
  oldest_queued_run_created_at_seconds: number | null;
  /** [{ org_key, slots, demand }]: see calculateWorkerTargetMachines. */
  org_demand?: unknown;
}

export const EMPTY_WORKER_SCALER_SNAPSHOT: WorkerScalerSnapshot = {
  queue_depth: 0,
  queued_documents: 0,
  queued_pages: 0,
  processing_runs: 0,
  processing_documents: 0,
  processing_pages: 0,
  stale_leases: 0,
  worker_active: 0,
  oldest_queued_run_age_seconds: null,
  oldest_queued_run_created_at_seconds: null,
};

/**
 * One read of queue state and per-org slot demand. Every project_runs read is
 * restricted to active runs (queued or processing), which the partial index
 * project_runs_org_active_idx (migration 0195) serves, so the poll's cost
 * follows live work, not run history.
 */
export async function queryWorkerScalerSnapshot(sql: ScalerSql, params: WorkerScalerQueryParams): Promise<WorkerScalerSnapshot> {
  const graceSeconds = Math.max(0, Math.floor(params.staleLeaseGraceSeconds ?? 900));
  const rows = await sql`
    select
      count(*) filter (
        where status = 'queued'
          and coalesce(control_state, '') not in ('paused', 'cancelled')
      )::int as queue_depth,
      coalesce(sum(total_documents) filter (
        where status = 'queued'
          and coalesce(control_state, '') not in ('paused', 'cancelled')
      ), 0)::int as queued_documents,
      coalesce(sum(pages_total) filter (
        where status = 'queued'
          and coalesce(control_state, '') not in ('paused', 'cancelled')
      ), 0)::int as queued_pages,
        (select count(*)::int from page_work_tasks p join project_runs r on r.id=p.run_id
          where p.status in ('queued','processing') and r.status='processing'
          and coalesce(r.control_state,'') not in ('paused','cancel_requested','cancelled')) as pending_page_tasks,
        (select coalesce(json_agg(d), '[]'::json) from (
          select org_key, max(slots)::int as slots,
            sum(needed)::int as demand,
            coalesce(sum(needed) filter (where dedicated), 0)::int as loadtest_demand
          from (
            select org_key, slots, dedicated,
              greatest(1, least(fanout_cap, page_demand), least(slots, shard_demand)) as needed
            from (
              select coalesce(r.org_id, 'project:' || r.project_id) as org_key,
                coalesce(o.worker_slots, ${params.defaultOrgSlots}) as slots,
                nullif(r.loadtest_task_queue, '') is not null as dedicated,
                case when r.status = 'processing' then r.shard_demand else 0 end as shard_demand,
                least(${params.pageFanout}, coalesce(o.worker_slots, ${params.defaultOrgSlots}), 128) as fanout_cap,
                -- Only persisted page work is runnable. Future vision pages must not
                -- start a fleet while this run is still in document-stage barriers.
                (select count(*) from page_work_tasks p where p.run_id = r.id and p.status in ('queued','processing')) as page_demand
              from project_runs r
              left join organizations o on o.id = r.org_id
              where r.status in ('queued', 'processing')
                and ((r.status = 'queued' and coalesce(r.control_state,'') not in ('paused','cancelled'))
                or (r.status = 'processing' and coalesce(r.control_state,'') not in ('paused','cancel_requested','cancelled')
                  and coalesce(r.lease_expires_at, now()) >= now() - (${graceSeconds} * interval '1 second')))
              union all
              select p.org_id as org_key, coalesce(o.worker_slots, ${params.defaultOrgSlots}) as slots,
                false as dedicated, 0 as shard_demand, 2 as fanout_cap, 1 as page_demand
              from document_page_renders p left join organizations o on o.id=p.org_id
              where p.expires_at > now()
            ) runs
          ) demand_rows
          group by org_key
        ) d) as org_demand,
      count(*) filter (
        where status = 'processing'
      )::int as processing_runs,
      coalesce(sum(total_documents) filter (
        where status = 'processing'
          and coalesce(control_state, '') not in ('paused', 'cancel_requested', 'cancelled')
          and coalesce(lease_expires_at, now()) >= now()
      ), 0)::int as processing_documents,
      coalesce(sum(pages_total) filter (
        where status = 'processing'
          and coalesce(control_state, '') not in ('paused', 'cancel_requested', 'cancelled')
          and coalesce(lease_expires_at, now()) >= now()
      ), 0)::int as processing_pages,
      count(*) filter (
        where status = 'processing'
          and coalesce(lease_expires_at, to_timestamp(0)) < now()
      )::int as stale_leases,
      count(*) filter (
        where status = 'processing'
          and coalesce(control_state, '') not in ('paused', 'cancel_requested', 'cancelled')
          and coalesce(lease_expires_at, now()) >= now() - (${graceSeconds} * interval '1 second')
      )::int as worker_active,
      count(*) filter (
        where status = 'processing' and nullif(loadtest_task_queue, '') is null
          and coalesce(control_state, '') not in ('paused', 'cancel_requested', 'cancelled')
          and coalesce(lease_expires_at, now()) >= now() - (${graceSeconds} * interval '1 second')
      )::int as default_worker_active,
      extract(epoch from (
        now() - min(created_at) filter (
          where status = 'queued'
            and coalesce(control_state, '') not in ('paused', 'cancelled')
        )
      )) as oldest_queued_run_age_seconds,
      extract(epoch from min(created_at) filter (
        where status = 'queued'
          and coalesce(control_state, '') not in ('paused', 'cancelled')
      )) as oldest_queued_run_created_at_seconds
    from project_runs
    where status in ('queued', 'processing')
  `;
  return (rows[0] as WorkerScalerSnapshot | undefined) ?? EMPTY_WORKER_SCALER_SNAPSHOT;
}

function metricLine(name: string, value: number, labels?: Record<string, string>): string {
  const suffix = labels && Object.keys(labels).length > 0
    ? `{${Object.entries(labels)
        .map(([key, rawValue]) => `${key}="${rawValue.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
        .join(",")}}`
    : "";
  return `${name}${suffix} ${Number.isFinite(value) ? value : 0}`;
}

/** Queue gauges and the fleet target; fly-autoscaler reads docslurp_worker_target_machines. */
export function formatWorkerScalerMetricLines(
  queue: WorkerScalerSnapshot,
  config: WorkerScalerConfig,
  params: Pick<WorkerScalerQueryParams, "loadtestMaxMachines">,
  /** Applied to the published worker target (e.g. TargetHold); the raw target is also exported. */
  adjustTarget?: (target: number) => number,
): string[] {
  const orgs = parseOrgDemand(queue.org_demand);
  const demandTargetMachines = calculateWorkerTargetMachines({ orgs, workerActive: Number(queue.default_worker_active ?? queue.worker_active ?? 0) }, config);
  const workerTargetMachines = adjustTarget ? Math.max(demandTargetMachines, adjustTarget(demandTargetMachines)) : demandTargetMachines;
  const gauge = (name: string, help: string, value: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, metricLine(name, value)];
  return [
    ...gauge("docslurp_pending_page_tasks", "Independently queued or processing page activities.", Number(queue.pending_page_tasks ?? 0)),
    ...gauge("docslurp_queue_depth", "Current queued run count.", Number(queue.queue_depth ?? 0)),
    ...gauge("docslurp_queued_documents", "Current queued document count from API-created runs.", Number(queue.queued_documents ?? 0)),
    ...gauge("docslurp_queued_pages", "Current queued page count from API-created runs.", Number(queue.queued_pages ?? 0)),
    ...gauge("docslurp_processing_runs", "Current processing run count.", Number(queue.processing_runs ?? 0)),
    ...gauge("docslurp_stale_leases", "Current processing runs with expired leases.", Number(queue.stale_leases ?? 0)),
    ...gauge("docslurp_worker_active", "Current processing run count with a live lease.", Number(queue.worker_active ?? 0)),
    ...gauge("docslurp_worker_target_machines",
      "Fly worker Machine target: ceil(min(sum over orgs of min(demand, worker_slots), global cap) / slots per machine x headroom), zero when idle, capped by DOCSLURP_WORKER_MAX_AUTOSCALE_MACHINES.",
      workerTargetMachines),
    ...gauge("docslurp_worker_demand_target_machines",
      "Worker Machine target from current demand alone, before any scale-down hold (DOCSLURP_WORKER_SCALE_DOWN_HOLD_SECONDS).",
      demandTargetMachines),
    ...gauge("docslurp_worker_slot_demand", "Runnable work in worker slots, capped per org by plan worker_slots.", slotDemand(orgs, config.excludedOrgKeys)),
    ...gauge("docslurp_worker_demand_orgs", "Orgs with runnable work.", orgs.filter((org) => org.demand > (org.loadtestDemand ?? 0) && !config.excludedOrgKeys.has(org.orgKey)).length),
    ...gauge("docslurp_worker_slots_per_machine", "Configured activity slots per worker Machine.", config.slotsPerMachine),
    ...gauge("docslurp_worker_global_slot_cap", "Fleet-wide slot ceiling (0 = none).", config.globalSlotCap),
    ...gauge("docslurp_worker_max_autoscale_machines", "Configured maximum Fly worker Machine target.", config.maxMachines),
    ...gauge("docslurp_loadtest_worker_target_machines", "Machine target for the load-test fleet (persisted routes and configured orgs).",
      calculatePoolTargetMachines(orgs, config.excludedOrgKeys, { ...config, maxMachines: params.loadtestMaxMachines })),
    ...gauge("docslurp_oldest_queued_run_created_at_seconds", "Unix timestamp for the oldest queued run.", Number(queue.oldest_queued_run_created_at_seconds ?? 0)),
    ...gauge("docslurp_oldest_queued_run_age_seconds", "Age in seconds of the oldest queued run.", Number(queue.oldest_queued_run_age_seconds ?? 0)),
  ];
}
