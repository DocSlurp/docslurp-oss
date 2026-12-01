import type { Sql } from "postgres";
import { withBackgroundSpan } from "@docslurp/shared/observability";

import {
  WORKER_CAPABILITY_PROTOCOL,
  type WorkerAdvertisedConfig,
  type WorkerCapability,
} from "@docslurp/shared";

/**
 * Worker side of the capability handshake (migration 0055,
 * packages/shared/src/worker-capabilities.ts). Each worker process upserts
 * its row before it polls Temporal and then on a heartbeat, so the app only
 * enables a gated feature once every live poller advertises it.
 *
 * Never throws: a database without migration 0055 (schema older than the
 * code) or a failing heartbeat only means this worker is not counted as
 * supporting anything, which keeps the app on the old behaviour.
 */

type Client = Sql<Record<string, unknown>>;

export interface WorkerCapabilityProbes {
  /** A sandboxed PDF batch provider is registered in this worker (the first pass can run here). */
  firstPassBatch?: () => boolean;
  /** Credit leases are on in this worker and their schema (0052 + 0053) exists. */
  creditLeasesActive: () => Promise<boolean>;
  /** documents.lexical_searchable_at exists (0051). */
  lexicalColumnPresent: () => Promise<boolean>;
  /** The page read charge settlement trigger exists (0185): this worker may write OCR page class charges. */
  ocrPageClassSettlement?: () => Promise<boolean>;
  /** The per-document Fast backstop exists (20261126T0327): this worker may pin runs to per-document Fast charges. */
  fastPerDocumentSchema?: () => Promise<boolean>;
  /** The PII findings table exists (20261126T0225): this worker can run `block_document` and page withholding. */
  piiFindingsTable?: () => Promise<boolean>;
  /** documents.scan_verdict exists (20261130T2350): this worker can record and gate concurrent quarantine verdicts. */
  scanVerdictColumn?: () => Promise<boolean>;
  /** This worker's workflow host runs concurrent quarantine (registerQuarantineConcurrentWorkflow). */
  quarantineConcurrentWorkflow?: () => boolean;
}

let quarantineConcurrentWorkflow = false;

/**
 * Called by a workflow host whose pipeline workflow implements PipelineWorkflowInput.quarantineConcurrent
 * (temporal/quarantine-concurrent.ts). Core's stages support it either way; the workflow lives with the host, so the
 * capability is advertised only once the host says its workflow starts, awaits and releases the scan.
 */
export function registerQuarantineConcurrentWorkflow(): void {
  quarantineConcurrentWorkflow = true;
}

export function quarantineConcurrentWorkflowRegistered(): boolean {
  return quarantineConcurrentWorkflow;
}

/** Capabilities this build supports, given runtime config and schema. */
export async function resolveWorkerCapabilities(probes: WorkerCapabilityProbes): Promise<WorkerCapability[]> {
  const capabilities: WorkerCapability[] = [
    // Code-level: this build's workflow and store support both.
    "workflow.index-before-enrich",
    "workflow.group-adjacent-stages",
    "workflow.page-range-shards",
    "workflow.quarantine-shards",
    "workflow.quarantine-document-threshold",
    // This build resolves DOCSLURP_PROFILE and enforces every DOCSLURP_DISABLE token at execution (release R0).
    "extraction.config-v1",
    // Quarantine and format-detect measure every text document (in the parser VM under the VM-only floor, where startup
    // refuses an image without inspection-text-pages), so intake need not decode text on the API host (app issue 599).
    "inspection.text-pages",
  ];
  const [leases, lexical, ocrSettlement, fastPerDocument, piiFindings, scanVerdict] = await Promise.all([
    probes.creditLeasesActive().catch(() => false),
    probes.lexicalColumnPresent().catch(() => false),
    probes.ocrPageClassSettlement?.().catch(() => false) ?? Promise.resolve(false),
    probes.fastPerDocumentSchema?.().catch(() => false) ?? Promise.resolve(false),
    probes.piiFindingsTable?.().catch(() => false) ?? Promise.resolve(false),
    probes.scanVerdictColumn?.().catch(() => false) ?? Promise.resolve(false),
  ]);
  if (scanVerdict && probes.quarantineConcurrentWorkflow?.()) capabilities.push("workflow.quarantine-concurrent");
  // Handles block_document and fails closed on unknown PII actions; advertised only once its findings table exists, so
  // the migration lands before an API offers the action (deploy order: migration, workers, API and UI).
  if (piiFindings) capabilities.push("pii.block-document");
  // Bills OCR route reads in the OCR page class and settles Fast with page rules 2 (pipeline/ocr-page-class.ts).
  if (ocrSettlement) capabilities.push("billing.ocr-page-class");
  // Charges Fast per document when a document completes (db/page-base-fee.ts); needs the schema that refuses an older worker's
  // run-wide charge on such a run.
  if (ocrSettlement && fastPerDocument) capabilities.push("billing.fast-per-document");
  if (leases) capabilities.push("billing.credit-leases");
  if (lexical) capabilities.push("search.early-lexical");
  // Only a worker whose PDF provider converts batches can run a first pass: without it the fleet never records one.
  if (probes.firstPassBatch?.()) capabilities.push("workflow.first-pass");
  return capabilities.sort();
}

/** Whether pii_page_findings exists; cached once present, re-checked every 5 minutes while missing. */
export function piiFindingsTableProbe(sql: Client): () => Promise<boolean> {
  let state: { present: boolean; checkedAt: number } | null = null;
  return async () => {
    const now = Date.now();
    if (state && (state.present || now - state.checkedAt < 5 * 60_000)) return state.present;
    const [row] = await sql<{ present: boolean }[]>`select to_regclass('public.pii_page_findings') is not null as present`;
    state = { present: row?.present === true, checkedAt: now };
    return state.present;
  };
}

/** Whether documents.scan_verdict exists; cached once present, re-checked every 5 minutes while missing. */
export function scanVerdictColumnProbe(sql: Client): () => Promise<boolean> {
  let state: { present: boolean; checkedAt: number } | null = null;
  return async () => {
    const now = Date.now();
    if (state && (state.present || now - state.checkedAt < 5 * 60_000)) return state.present;
    const [row] = await sql<{ present: boolean }[]>`
      select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'scan_verdict') as present`;
    state = { present: row?.present === true, checkedAt: now };
    return state.present;
  };
}

/** Cached once present; re-checked every 5 minutes while missing. */
export function lexicalColumnProbe(sql: Client): () => Promise<boolean> {
  let state: { present: boolean; checkedAt: number } | null = null;
  return async () => {
    const now = Date.now();
    if (state && (state.present || now - state.checkedAt < 5 * 60_000)) return state.present;
    const [row] = await sql<{ present: boolean }[]>`
      select exists (
        select 1 from information_schema.columns
        where table_schema = current_schema() and table_name = 'documents' and column_name = 'lexical_searchable_at'
      ) as present
    `;
    state = { present: row?.present === true, checkedAt: now };
    return state.present;
  };
}

/** Cached once present; re-checked every 5 minutes while missing: the settlement trigger of migration 0185. */
export function ocrPageClassSettlementProbe(sql: Client): () => Promise<boolean> {
  let state: { present: boolean; checkedAt: number } | null = null;
  return async () => {
    const now = Date.now();
    if (state && (state.present || now - state.checkedAt < 5 * 60_000)) return state.present;
    const [row] = await sql<{ present: boolean }[]>`
      select exists (select 1 from pg_trigger where tgname = 'usage_events_settle_page_read_charge' and not tgisinternal) as present
    `;
    state = { present: row?.present === true, checkedAt: now };
    return state.present;
  };
}

/**
 * Cached once present; re-checked every 5 minutes while missing: the per-document Fast backstop of migration
 * 20261126T0327 (the settlement trigger's function names `perDocument`).
 */
export function fastPerDocumentSchemaProbe(sql: Client): () => Promise<boolean> {
  let state: { present: boolean; checkedAt: number } | null = null;
  return async () => {
    const now = Date.now();
    if (state && (state.present || now - state.checkedAt < 5 * 60_000)) return state.present;
    const [row] = await sql<{ present: boolean }[]>`
      select exists (select 1 from pg_proc where proname = 'settle_page_read_charge' and prosrc like '%perDocument%') as present
    `;
    state = { present: row?.present === true, checkedAt: now };
    return state.present;
  };
}

export interface WorkerCapabilityRegistryOptions {
  sql: Client;
  instanceId: string;
  identity: string;
  taskQueue: string;
  buildId: string | null;
  capabilities: () => Promise<WorkerCapability[]>;
  /** What this worker advertises about its configuration (`worker_capabilities.config`, migration 0182). */
  config?: () => WorkerAdvertisedConfig | null;
  intervalMs?: number;
  log?: (line: string) => void;
}

function isUndefinedTable(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "42P01";
}

function isUndefinedColumn(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "42703";
}

/** Host key: the Fly machine id, else hostname plus pid (several local workers per host). */
export function workerInstanceId(env: NodeJS.ProcessEnv, hostname: string, pid: number): string {
  const explicit = env.WORKER_INSTANCE_ID?.trim();
  if (explicit) return explicit.slice(0, 200);
  // One row per process: a restarted process on the same machine gets a new row, so the
  // old process's row survives (marked stopped) and the app can tell its lingering Temporal
  // poller apart from an unregistered older build.
  const machine = env.FLY_MACHINE_ID?.trim();
  return (machine ? `fly-${machine}-${pid}` : `${hostname}-${pid}`).slice(0, 200);
}

export class WorkerCapabilityRegistry {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastAdvertised: string | null = null;
  private missingTableLogged = false;
  /** Migration 0182 (`config`) is missing: heartbeat without it, re-checked with the schema cache. */
  private configColumnMissingAt: number | null = null;
  private readonly log: (line: string) => void;
  readonly intervalMs: number;

  constructor(private readonly options: WorkerCapabilityRegistryOptions) {
    this.log = options.log ?? ((line) => console.log(line));
    this.intervalMs = Math.max(5_000, options.intervalMs ?? 20_000);
  }

  private schemaCache: { when: number | null; at: number } | null = null;

  /** When the newest migration was applied (epoch ms, from the runner's ledger), re-read every 5 minutes. */
  private async schemaAppliedWhen(): Promise<number | null> {
    const now = Date.now();
    if (this.schemaCache && now - this.schemaCache.at < 5 * 60_000) return this.schemaCache.when;
    const rows = await this.options.sql<{ latest: string | number | null }[]>`
      select (extract(epoch from max(applied_at)) * 1000)::bigint as latest from docslurp_migrations.applied
    `.catch(() => null);
    const latest = rows?.[0]?.latest;
    const when = latest === null || latest === undefined ? null : Number(latest);
    this.schemaCache = { when, at: now };
    return when;
  }

  /** Upsert this worker's row. Resolves false (never throws) when it could not. */
  async heartbeat(): Promise<boolean> {
    const { sql, instanceId, identity, taskQueue, buildId } = this.options;
    try {
      const capabilities = await this.options.capabilities();
      const schemaWhen = await this.schemaAppliedWhen();
      const config = this.options.config?.() ?? null;
      const configColumn = config !== null && (this.configColumnMissingAt === null || Date.now() - this.configColumnMissingAt > 5 * 60_000);
      if (configColumn) {
        try {
          await this.upsert(capabilities, schemaWhen, config);
          this.configColumnMissingAt = null;
          this.logAdvertised(capabilities, config);
          return true;
        } catch (error) {
          if (!isUndefinedColumn(error)) throw error;
          if (this.configColumnMissingAt === null) this.log("[worker-capabilities] worker_capabilities.config missing (migration 0182 not applied); advertising capabilities without the posture digest");
          this.configColumnMissingAt = Date.now();
        }
      }
      await sql`
        insert into worker_capabilities (
          instance_id, identity, task_queue, build_id, protocol, capabilities,
          schema_applied_when, started_at, last_seen_at, stopped_at
        ) values (
          ${instanceId}, ${identity}, ${taskQueue}, ${buildId}, ${WORKER_CAPABILITY_PROTOCOL},
          ${sql.array(capabilities)}::text[], ${schemaWhen}, now(), now(), null
        )
        on conflict (instance_id) do update set
          identity = excluded.identity,
          task_queue = excluded.task_queue,
          build_id = excluded.build_id,
          protocol = excluded.protocol,
          capabilities = excluded.capabilities,
          schema_applied_when = excluded.schema_applied_when,
          started_at = case
            when worker_capabilities.identity = excluded.identity then worker_capabilities.started_at
            else now()
          end,
          last_seen_at = now(),
          stopped_at = null
      `;
      this.logAdvertised(capabilities, null);
      return true;
    } catch (error) {
      if (isUndefinedTable(error)) {
        if (!this.missingTableLogged) {
          this.missingTableLogged = true;
          this.log("[worker-capabilities] worker_capabilities table missing (migration 0055 not applied); the app treats this worker as supporting no gated features");
        }
      } else {
        this.log(`[worker-capabilities] heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }
  }

  private async upsert(capabilities: WorkerCapability[], schemaWhen: number | null, config: WorkerAdvertisedConfig): Promise<void> {
    const { sql, instanceId, identity, taskQueue, buildId } = this.options;
    await sql`
      insert into worker_capabilities (
        instance_id, identity, task_queue, build_id, protocol, capabilities, config,
        schema_applied_when, started_at, last_seen_at, stopped_at
      ) values (
        ${instanceId}, ${identity}, ${taskQueue}, ${buildId}, ${WORKER_CAPABILITY_PROTOCOL},
        ${sql.array(capabilities)}::text[], ${sql.json(config as never)}, ${schemaWhen}, now(), now(), null
      )
      on conflict (instance_id) do update set
        identity = excluded.identity,
        task_queue = excluded.task_queue,
        build_id = excluded.build_id,
        protocol = excluded.protocol,
        capabilities = excluded.capabilities,
        config = excluded.config,
        schema_applied_when = excluded.schema_applied_when,
        started_at = case
          when worker_capabilities.identity = excluded.identity then worker_capabilities.started_at
          else now()
        end,
        last_seen_at = now(),
        stopped_at = null
    `;
  }

  private logAdvertised(capabilities: WorkerCapability[], config: WorkerAdvertisedConfig | null): void {
    const { instanceId, identity, taskQueue, buildId } = this.options;
    const advertised = `${buildId ?? "auto"}:${capabilities.join(",")}:${config?.postureDigest ?? ""}`;
    if (advertised === this.lastAdvertised) return;
    this.lastAdvertised = advertised;
    this.log(
      `[worker-capabilities] registered instance=${instanceId} identity=${identity} taskQueue=${taskQueue} ` +
      `buildId=${buildId ?? "auto"} protocol=${WORKER_CAPABILITY_PROTOCOL} capabilities=${capabilities.join(",") || "none"}` +
      (config ? ` extractionConfig=${config.extractionConfig ?? "none"} posture=${config.postureDigest ?? "none"}` : ""),
    );
  }

  /** Register now (bounded wait) and keep heartbeating until stop(). */
  async start(timeoutMs = 10_000): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const registered = await Promise.race([
      this.heartbeat(),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
        timeout.unref?.();
      }),
    ]).finally(() => clearTimeout(timeout));
    this.timer = setInterval(() => void withBackgroundSpan("worker.capability-heartbeat", () => this.heartbeat()), this.intervalMs);
    this.timer.unref?.();
    // Housekeeping: drop rows of hosts not seen for a week.
    void this.options.sql`delete from worker_capabilities where last_seen_at < now() - interval '7 days'`.catch(() => {});
    return registered;
  }

  /** Stop heartbeating and mark the row stopped (kept for the idle-fleet fallback). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.options.sql`
      update worker_capabilities set stopped_at = now(), last_seen_at = now()
      where instance_id = ${this.options.instanceId} and identity = ${this.options.identity}
    `.catch(() => {});
  }
}
