import { formatLogError } from "@docslurp/shared/error-details";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { recordPipelineTelemetry } from "@docslurp/shared/observability";
import type { ModalClientParams } from "modal";

import { currentPerfContext, pushPerfMetric } from "../../../lib/perf-context.js";
import { redisTcpSender, rewriteDockerRedisHostname, upstashSender, type SendCommand } from "../../../lib/shared-redis.js";
import { SandboxConfigError, SandboxInfrastructureError, SandboxRunError } from "../../types.js";

const FLEET_LIMIT = 225; // Reserve 25 slots for other callers on a 250-slot workspace.
const QUEUE_LIMIT = 250;
const MAX_WAIT_MS = 45_000;
const CREATE_SEND_WINDOW_MS = 30_000;
// Modal 0.11.1's legacy scheduler waits up to 21 minutes. After sending a request that
// may have created a VM, allow 25 minutes for scheduling, then its full VM lifetime.
const SCHEDULING_BACKSTOP_MS = 25 * 60_000;
const LIFETIME_MARGIN_MS = 60_000;

type VmKind = "document" | "document-batch" | "reader" | "parser" | "probe" | "scanner-build" | "scanner-restore";
type AdmissionOutcome = "queue-full" | "queue-timeout" | "store-unavailable" | "provider-capacity";

export class ModalAdmissionError extends SandboxInfrastructureError {
  constructor(readonly outcome: AdmissionOutcome, options?: { cause?: unknown }) {
    super(`modal sandbox admission: ${outcome}`, undefined, options);
  }
}

function recordWait(kind: VmKind, outcome: "admitted" | "cancelled" | AdmissionOutcome, waitMs: number, used: number, queued: number): void {
  recordPipelineTelemetry("modal.admission", 1, { kind, outcome });
  recordPipelineTelemetry("modal.admission.wait", waitMs / 1000, { kind, outcome }, "duration");
  pushPerfMetric({ metric: "modal-admission-wait", value: waitMs, unit: "ms", tags: [kind, outcome], metadata: { used, queued } });
  if (outcome !== "admitted" || waitMs >= 100) {
    console.log(`[parser-sandbox] provider=modal status=workspace-admission kind=${kind} outcome=${outcome} wait_ms=${waitMs} used=${used} queued=${queued}`);
  }
}

/** Modal's definitive refusal to allocate a new sandbox in a full workspace. */
export function isWorkspaceQuotaRejection(error: unknown): boolean {
  return error instanceof Error && /\bConcurrent sandbox limit \(\d+\) exceeded for the workspace\b/i.test(error.message);
}

export function modalCreateFailure(kind: VmKind, error: unknown): unknown {
  // The JS SDK uses ResourceExhaustedError for a scheduling timeout. The direct
  // control-plane rejection can instead be gRPC RESOURCE_EXHAUSTED (8).
  if (error instanceof Error && (error.name === "ResourceExhaustedError" ||
    ("code" in error && (error.code === 8 || error.code === "RESOURCE_EXHAUSTED")) ||
    isWorkspaceQuotaRejection(error))) {
    recordPipelineTelemetry("modal.admission", 1, { kind, outcome: "provider-capacity" });
    pushPerfMetric({ metric: "modal-provider-capacity", value: 1, unit: "count", tags: [kind] });
    console.warn(`[parser-sandbox] provider=modal status=workspace-admission kind=${kind} outcome=provider-capacity`);
    return new ModalAdmissionError("provider-capacity", { cause: error });
  }
  return error;
}

// Both sorted sets use Redis time. Queue scores encode arrival in milliseconds;
// leases encode the last time at which their Modal VM could still be alive.
const QUEUE_SCRIPT = `
local leases, queue = KEYS[1], KEYS[2]
local action, id = ARGV[1], ARGV[2]
if action == 'remove' then
  redis.call('ZREM', queue, id)
  return redis.call('ZREM', leases, id)
end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + tonumber(clock[2]) / 1000
if action == 'started' then
  local expiry = now + tonumber(ARGV[3])
  return redis.call('ZADD', leases, 'XX', 'LT', expiry, id)
end
local leaseMs, cap, queueCap, queueMs = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
redis.call('ZREMRANGEBYSCORE', leases, '-inf', now)
redis.call('ZREMRANGEBYSCORE', queue, '-inf', now - queueMs)
local used, queued = redis.call('ZCARD', leases), redis.call('ZCARD', queue)
if redis.call('ZSCORE', leases, id) then return {1, used, queued} end
local rank = redis.call('ZRANK', queue, id)
if used < cap and ((rank and rank < cap - used) or (not rank and queued < cap - used)) then
  redis.call('ZADD', leases, now + leaseMs, id)
  local removed = redis.call('ZREM', queue, id)
  return {1, used + 1, queued - removed}
end
if rank then return {0, used, queued} end
if queued >= queueCap then return {-1, used, queued} end
-- A bounded handicap lets interactive jobs pass recent background arrivals.
redis.call('ZADD', queue, now + tonumber(ARGV[7]), id)
redis.call('PEXPIRE', queue, queueMs)
return {0, used, queued + 1}
`;
const QUEUE_SHA = createHash("sha1").update(QUEUE_SCRIPT).digest("hex");

interface AdmissionLimits {
  limit: number;
  queueLimit: number;
  maxWaitMs: number;
  schedulingBackstopMs: number;
  lifetimeMarginMs: number;
}

const LIMITS: AdmissionLimits = {
  limit: FLEET_LIMIT,
  queueLimit: QUEUE_LIMIT,
  maxWaitMs: MAX_WAIT_MS,
  schedulingBackstopMs: SCHEDULING_BACKSTOP_MS,
  lifetimeMarginMs: LIFETIME_MARGIN_MS,
};

export interface ModalWorkspaceLease {
  /** Keep the long scheduling backstop until the VM executes its first command. */
  started(): Promise<void>;
  /** Call only when no VM was requested or Modal has confirmed that it stopped. */
  release(): Promise<void>;
  /** Constrain actual SDK create/restore sends, including SDK retries after the caller timed out. */
  runCreate<T>(create: () => Promise<T>): Promise<T>;
  /** An explicit denial is safe to release only if no SDK attempt could have created a VM. */
  mayReleaseRejectedCreate(error: unknown): boolean;
  /** True from the first possible send until an explicit refusal. */
  possiblyCreated(): boolean;
}

interface CreateDispatch {
  deadline: number;
  possiblyCreated: boolean;
  quotaRefused: boolean;
  signal?: AbortSignal;
}

const createDispatch = new AsyncLocalStorage<CreateDispatch>();

export const workspaceCreateMiddleware: NonNullable<ModalClientParams["grpcMiddleware"]>[number] = async function* (call, options) {
  if (!/\/(?:SandboxCreate|SandboxRestore)(?:V2)?$/.test(call.method.path)) {
    return yield* call.next(call.request, options);
  }
  const dispatch = createDispatch.getStore();
  const remaining = Math.floor((dispatch?.deadline ?? 0) - performance.now());
  if (!dispatch || remaining <= 0 || dispatch.signal?.aborted) throw new Error("modal sandbox create dispatch deadline elapsed");
  const deadline = AbortSignal.timeout(remaining);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const previousAttemptUncertain = dispatch.possiblyCreated;
  dispatch.quotaRefused = false;
  dispatch.possiblyCreated = true;
  try {
    // Modal 0.11.1 installs its retry loop inside custom middleware. A
    // transport loss followed by a quota denial must never look definitive.
    const once = { ...options, signal, retries: 0 };
    return yield* call.next(call.request, once);
  } catch (error) {
    dispatch.quotaRefused = isWorkspaceQuotaRejection(error);
    // gRPC ALREADY_EXISTS also proves that this named create did not win.
    if (dispatch.quotaRefused || (error instanceof Error && "code" in error && error.code === 6)) {
      dispatch.possiblyCreated = previousAttemptUncertain;
    }
    throw error;
  }
};

export class ModalWorkspaceAdmission {
  private readonly keys: string[];
  private readonly limits: AdmissionLimits;
  private readonly shutdown = new AbortController();

  constructor(readonly scope: string, private readonly send: SendCommand, limits?: Partial<AdmissionLimits>, private readonly backgroundOrgs: ReadonlySet<string> = new Set()) {
    const prefix = `docslurp:modal-workspace:{${scope}}`;
    this.keys = [`${prefix}:leases`, `${prefix}:queue`];
    this.limits = { ...LIMITS, ...limits };
  }

  stop(): void {
    this.shutdown.abort(new SandboxInfrastructureError("modal workspace admission is shutting down", undefined, { sessionLevel: true }));
  }

  async acquire(kind: VmKind, lifetimeMs: number, signal?: AbortSignal): Promise<ModalWorkspaceLease> {
    const org = currentPerfContext()?.orgId;
    const handicap = org && this.backgroundOrgs.has(org) ? 5000 : 0;
    const id = randomUUID();
    const started = performance.now();
    const { limit, queueLimit, maxWaitMs, schedulingBackstopMs, lifetimeMarginMs } = this.limits;
    const deadline = AbortSignal.timeout(maxWaitMs);
    const stop = AbortSignal.any(signal ? [signal, this.shutdown.signal, deadline] : [this.shutdown.signal, deadline]);
    const ttl = lifetimeMs + CREATE_SEND_WINDOW_MS + schedulingBackstopMs + lifetimeMarginMs;
    let queued = 0;
    let used = 0;
    let polls = 0;
    try {
      for (;;) {
        stop.throwIfAborted();
        const requested = performance.now();
        if (requested - started >= maxWaitMs) throw new ModalAdmissionError("queue-timeout");
        const result = await this.evaluate("claim", id, [ttl, limit, queueLimit, maxWaitMs, handicap], stop);
        stop.throwIfAborted();
        if (performance.now() - started >= maxWaitMs) throw new ModalAdmissionError("queue-timeout");
        if (!Array.isArray(result) || result.length !== 3 || ![-1, 0, 1].includes(Number(result[0]))) {
          throw new ModalAdmissionError("store-unavailable");
        }
        const [status, inUse, inQueue] = result.map(Number);
        used = inUse!;
        queued = inQueue!;
        if (status === 1) {
          recordWait(kind, "admitted", Math.round(performance.now() - started), used, queued);
          pushPerfMetric({ metric: "modal-workspace-used", value: used, unit: "count", tags: [kind, handicap ? "background" : "normal"], metadata: { queued, limit } });
          const dispatch = { deadline: requested + CREATE_SEND_WINDOW_MS, possiblyCreated: false, quotaRefused: false, signal };
          return {
            started: () => this.update("started", id, lifetimeMs + lifetimeMarginMs),
            release: () => {
              dispatch.deadline = 0;
              return this.update("remove", id);
            },
            possiblyCreated: () => dispatch.possiblyCreated,
            runCreate: (create) => createDispatch.run(dispatch, async () => {
              for (let attempt = 0; ; attempt++) {
                try {
                  return await create();
                } catch (error) {
                  // Only replay a refused allocation. An earlier ambiguous RPC
                  // anywhere in this SDK call permanently disqualifies it.
                  const delay = (250 + Math.random() * 250) * 2 ** attempt;
                  if (attempt >= 3 || !dispatch.quotaRefused || dispatch.possiblyCreated || !isWorkspaceQuotaRejection(error) ||
                      performance.now() + delay >= dispatch.deadline) throw error;
                  recordPipelineTelemetry("modal.admission", 1, { kind, outcome: "quota-retry" });
                  await sleep(delay, undefined, { signal }).catch(() => { throw error; });
                  if (signal?.aborted || this.shutdown.signal.aborted || performance.now() >= dispatch.deadline) throw error;
                }
              }
            }),
            mayReleaseRejectedCreate: (error) => !dispatch.possiblyCreated && (isWorkspaceQuotaRejection(error) || (error instanceof Error && error.name === "AlreadyExistsError")),
          };
        }
        if (status === -1) throw new ModalAdmissionError("queue-full");
        const interval = Math.min(2_000, 350 * 2 ** Math.min(3, polls++));
        const delay = interval / 2 + Math.random() * interval / 2;
        await sleep(Math.min(delay, Math.max(0, maxWaitMs - (performance.now() - started))), undefined, { signal: stop });
      }
    } catch (error) {
      // A lost Redis response can hide a grant. This caller never receives it and
      // never creates a VM, so deleting either the waiter or the grant is safe.
      void this.update("remove", id);
      let failure: SandboxRunError;
      if (stop.aborted && stop.reason === deadline.reason) failure = new ModalAdmissionError("queue-timeout");
      else if (stop.aborted) failure = stop.reason instanceof SandboxRunError ? stop.reason : new SandboxRunError("modal sandbox command aborted");
      else failure = error instanceof ModalAdmissionError ? error : new ModalAdmissionError("store-unavailable");
      recordWait(kind, failure instanceof ModalAdmissionError ? failure.outcome : "cancelled", Math.round(performance.now() - started), used, queued);
      throw failure;
    }
  }

  private async evaluate(action: string, id: string, args: number[], signal?: AbortSignal): Promise<unknown> {
    const tail = [String(this.keys.length), ...this.keys, action, id, ...args.map(String)];
    try {
      return await this.send(["EVALSHA", QUEUE_SHA, ...tail], signal);
    } catch (error) {
      if (!(error instanceof Error && error.message.includes("NOSCRIPT"))) throw error;
      return await this.send(["EVAL", QUEUE_SCRIPT, ...tail], signal);
    }
  }

  private async update(action: "remove" | "started", id: string, ...args: number[]): Promise<void> {
    try {
      await this.evaluate(action, id, args);
    } catch (caughtError) {
      // Keep the lease's existing bound on an outage. No local capacity fallback.
      console.warn(`[parser-sandbox] provider=modal status=workspace-admission outcome=store-unavailable operation=${action}`, formatLogError(caughtError));
    }
  }
}

export function createWorkspaceAdmissionReader(): (env: NodeJS.ProcessEnv) => ModalWorkspaceAdmission | undefined {
  let last: { settings: string; admission: ModalWorkspaceAdmission } | undefined;
  return (env) => {
    const configured = workspaceAdmissionSettings(env);
    if (!configured) return undefined;
    const background = env.DOCSLURP_MODAL_BACKGROUND_ORGS?.split(",").map(id => id.trim()).filter(Boolean);
    const settings = JSON.stringify([configured, background]);
    if (last?.settings !== settings) {
      const { scope, restUrl, restToken, tcpUrl } = configured;
      const send = restUrl && restToken
        ? upstashSender(restUrl, restToken)
        : redisTcpSender(rewriteDockerRedisHostname(tcpUrl!), true);
      last = { settings, admission: new ModalWorkspaceAdmission(scope, send, undefined, new Set(background)) };
    }
    return last.admission;
  };
}

function workspaceAdmissionSettings(env: NodeJS.ProcessEnv) {
  const setting = env.DOCSLURP_MODAL_WORKSPACE_ADMISSION?.trim().toLowerCase();
  if (!setting || setting === "off") return undefined;
  if (setting !== "on") throw new SandboxConfigError("DOCSLURP_MODAL_WORKSPACE_ADMISSION must be on or off");
  const scope = env.DOCSLURP_MODAL_WORKSPACE_ADMISSION_SCOPE?.trim() || "default";
  if (!/^[a-z0-9_-]{1,64}$/.test(scope)) throw new SandboxConfigError("invalid DOCSLURP_MODAL_WORKSPACE_ADMISSION_SCOPE");
  const restUrl = (env.API_RATE_LIMIT_REDIS_REST_URL || env.UPSTASH_REDIS_REST_URL)?.trim();
  const restToken = (env.API_RATE_LIMIT_REDIS_REST_TOKEN || env.UPSTASH_REDIS_REST_TOKEN)?.trim();
  if (restUrl && restToken) return { scope, restUrl, restToken };
  const tcpUrl = (env.API_RATE_LIMIT_REDIS_URL || env.REDIS_URL)?.trim();
  if (tcpUrl) return { scope, tcpUrl };
  throw new SandboxConfigError("Modal workspace admission needs shared Redis (API_RATE_LIMIT_REDIS_URL or REST URL and token)");
}

const pluginAdmission = createWorkspaceAdmissionReader();

/** Use the host's dispatch context and Redis scope across plugin bundles. */
export function modalWorkspace(): {
  grpcMiddleware: NonNullable<ModalClientParams["grpcMiddleware"]>;
  capacityError(): ModalAdmissionError;
  acquire(kind: "document" | "document-batch" | "reader", lifetimeMs: number, signal?: AbortSignal): Promise<ModalWorkspaceLease>;
} | undefined {
  const admission = pluginAdmission(process.env);
  if (!admission) return undefined;
  return {
    grpcMiddleware: [workspaceCreateMiddleware],
    capacityError: () => new ModalAdmissionError("provider-capacity"),
    acquire(kind: "document" | "document-batch" | "reader", lifetimeMs: number, signal?: AbortSignal) {
      if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > 86_400_000) {
        throw new SandboxConfigError("Invalid Modal plugin sandbox lifetime");
      }
      return admission.acquire(kind, Math.ceil(lifetimeMs), signal);
    },
  };
}
