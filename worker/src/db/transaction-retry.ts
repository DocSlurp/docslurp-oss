import { formatLogError } from "@docslurp/shared/error-details";
/**
 * Retry a whole transaction (or single autocommit statement) when Postgres
 * aborts it as a deadlock victim (40P01) or a serialization failure (40001).
 *
 * Postgres rolls the victim back completely, so re-running the same closure is
 * safe as long as the closure only writes through its transaction and resets
 * any outer variables it assigns at the top of each attempt. Checkpoint writes
 * qualify: usage events keep their stable ids (`on conflict (id) do nothing`),
 * and the in-memory batch is only committed after the transaction succeeds.
 *
 * This is defence in depth. The lock order (run row first, in FOR NO KEY
 * UPDATE mode, which never conflicts with the FOR KEY SHARE locks foreign-key
 * checks on child rows take) is what keeps checkpoints from deadlocking; see
 * spend-check.ts and checkpoint-lock-order.test.ts.
 */
const RETRYABLE_CODES = new Set(["40P01", "40001"]);

export function isRetryableTransactionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && RETRYABLE_CODES.has(code);
}

export interface TransactionRetryOptions {
  /** Total attempts including the first (default 4). */
  attempts?: number;
  /** Base backoff; each retry waits base * 2^n plus up to the same in jitter (default 20 ms). */
  baseDelayMs?: number;
  /** Opt an idempotent caller into retrying additional transient errors. */
  retryIf?: (error: unknown) => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (message: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// SQL detail can contain arbitrary literals and comments. Emit only known schema
// tokens, even when text inside a literal looks like a write or a trigger.
const LOCK_TARGETS = new Set([
  "project_runs", "projects", "documents", "document_run_stage_states", "project_run_stage_states",
  "page_stage_states", "document_pages", "document_chunks", "document_summaries", "project_run_events",
  "usage_events", "performance_log", "vector_indexes", "project_corpus_stats", "page_work_tasks",
  "embedding_reuse_refs", "api_keys", "extracts", "upload_lock_leases", "organizations",
]);
const LOCK_FUNCTIONS = new Set(["apply_project_corpus_stats", "apply_project_run_stats"]);
const MAX_FINGERPRINT_CHARS = 400;
// A write's target table, or a row-lock clause. `do update set` (an upsert's conflict arm) names no table.
const WRITE_TARGET = /\bfor\s+(?:no\s+key\s+)?(?:update|share)\b|\b(insert\s+into|update|delete\s+from)\s+(?:only\s+)?(?!set\b)("?[a-z_][a-z0-9_$.]*"?)/gi;

/**
 * What a deadlock or serialization victim says about the conflict, with no data in it: the lock kinds each process waited
 * for, the tables (and `for update` clauses) its statement names, and the PL/pgSQL functions (trigger bodies) it was inside.
 * Postgres puts these in the error's `detail` and `where`; both can carry statement text, so only these fields are kept, and
 * never a literal. Empty for an error without them. Enough to tell a lock-order inversion between two statements from a
 * trigger's deferred write, which the code and the retry label alone cannot.
 */
export function lockConflictFingerprint(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const { detail, where, table_name: table } = error as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof detail === "string") {
    const waits = [...detail.matchAll(/^Process \d+ waits for (ShareLock|ExclusiveLock|RowShareLock|RowExclusiveLock|AccessShareLock|AccessExclusiveLock) on (transaction|tuple|relation|object)\b/gm)]
      .map((m) => `${m[1]}/${m[2]}`);
    if (waits.length > 0) parts.push(`waits=${waits.join(",")}`);
    // "Process 12: <statement>" blocks (the statement may span lines), unlike "Process 12 waits for ...".
    const statements = detail.split(/^Process \d+: /m).slice(1).map((statement) => {
      const targets = [...statement.matchAll(WRITE_TARGET)].map((m) => {
        if (!m[2]) return "row-lock";
        const target = m[2].replaceAll('"', "").replace(/^public\./, "").toLowerCase();
        return LOCK_TARGETS.has(target) ? `${m[1]!.toLowerCase().split(/\s+/)[0]} ${target}` : "other";
      });
      return targets.length > 0 ? [...new Set(targets)].join("+") : "other";
    });
    if (statements.length > 0) parts.push(`statements=${statements.join(" | ")}`);
  }
  if (typeof where === "string") {
    const functions = [...new Set([...where.matchAll(/PL\/pgSQL function ([a-z_][a-z0-9_$.]*)/gi)].map((m) => m[1]!.replace(/^public\./, "")).filter(name => LOCK_FUNCTIONS.has(name)))];
    if (functions.length > 0) parts.push(`functions=${functions.join(",")}`);
  }
  if (typeof table === "string" && LOCK_TARGETS.has(table)) parts.push(`table=${table}`);
  if (typeof where === "string") {
    const relation = /in relation "([a-z_]+)"/.exec(where)?.[1];
    if (relation && relation !== table && LOCK_TARGETS.has(relation)) parts.push(`relation=${relation}`);
  }
  return parts.join(" ").slice(0, MAX_FINGERPRINT_CHARS);
}

export async function retryTransaction<T>(
  label: string,
  run: (attempt: number) => Promise<T>,
  options: TransactionRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 4));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 20);
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const log = options.log ?? ((message: string) => console.warn(message));
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const conflict = isRetryableTransactionError(error) ? lockConflictFingerprint(error) : "";
      const suffix = conflict ? ` ${conflict}` : "";
      if (attempt >= attempts && isRetryableTransactionError(error)) {
        // Out of attempts: the victim reaches the caller as a failure, and a retried-then-succeeded conflict looks the same
        // as this one in the log without a line of its own.
        log(`[db-retry] ${label} attempt=${attempt}/${attempts} code=${code} exhausted${suffix} error=${formatLogError(error)}`);
      }
      if (attempt >= attempts || (!isRetryableTransactionError(error) && !options.retryIf?.(error))) throw error;
      const backoff = baseDelayMs * 2 ** (attempt - 1);
      const delay = Math.round(backoff + random() * backoff);
      log(
        `[db-retry] ${label} attempt=${attempt}/${attempts} code=${code} ` +
          `retryInMs=${delay}${suffix} error=${formatLogError(error)}`,
      );
      await sleep(delay);
    }
  }
}
