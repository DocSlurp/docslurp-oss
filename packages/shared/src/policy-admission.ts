import { piiPatternTypeSchema, piiPolicySchema } from "./pii.js";

/**
 * Strictness of each PII action, weakest first. The single ranking for every policy comparison: config-change impact,
 * the run admission check, and the database function `docslurp_pipeline_policy_covers` (migration
 * `20261218T0202_pipeline_policy_pii_rank.sql`), which a test compares against this table for every pair.
 */
export const PII_ACTION_RANK = { flag_for_review: 1, redact_artifacts: 2, block_indexing: 3, block_document: 4 } as const;

/** Strictness of each privacy mode, weakest first. */
export const PRIVACY_RANK = { standard: 0, "local-only": 1, "strict-privacy": 2 } as const;

type PiiAction = keyof typeof PII_ACTION_RANK;
type PrivacyMode = keyof typeof PRIVACY_RANK;

/** The detectors a policy without a `patterns` list scans (the schema default; the SQL function holds the same list). */
export const DEFAULT_PII_POLICY_PATTERNS: readonly string[] = piiPolicySchema.parse({}).patterns;
/**
 * An unreadable project action or privacy mode (a value this build does not know, perhaps a stricter one a newer build
 * wrote) ranks above every known value, so nothing is admitted against it (fail closed).
 */
const UNKNOWN_REQUIRED_PII_RANK = Math.max(...Object.values(PII_ACTION_RANK)) + 1;
const UNKNOWN_REQUIRED_PRIVACY_RANK = Math.max(...Object.values(PRIVACY_RANK)) + 1;

type LooseRecord = Record<string, unknown>;
const record = (value: unknown): LooseRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as LooseRecord) : undefined;
const present = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * Rank of a stored value. A missing (or JSON null) value is the schema default. Anything else that is not a known
 * string (another spelling, a case variant, a number, an action this build does not know) is the weakest when a run
 * asks for it, and `unknownRequired` (above every known value) when a project requires it.
 */
function rankOf<K extends string>(ranks: Record<K, number>, value: unknown, fallback: K, role: "candidate" | "required", unknownRequired: number): number {
  const key = present(value) ? value : fallback;
  if (typeof key === "string" && Object.hasOwn(ranks, key)) return ranks[key as K];
  return role === "candidate" ? -1 : unknownRequired;
}

/** Present (not undefined or null) but not a JSON object: an unreadable policy that admits nothing. */
const unreadableObject = (value: unknown): boolean => present(value) && !record(value);

/**
 * A detector or allowlist array. A missing list is the default; anything but an array of strings (JSON null, a scalar,
 * an array holding a non-string) is unreadable and matches nothing, as in SQL.
 */
function patternList(value: unknown, fallback: readonly string[]): readonly string[] | undefined {
  if (value === undefined) return fallback;
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

/** Whether `outer` holds every item of `inner` (a Set: request lists are not bounded). */
function contains(outer: readonly string[], inner: readonly string[]): boolean {
  if (inner.length === 0) return true;
  const have = new Set(outer);
  return inner.every((item) => have.has(item));
}

/** On unless missing, JSON null or `false`: any other stored value (a string, a number) reads as on. */
const requiredEnabled = (value: unknown): boolean => present(value) && value !== false;

/**
 * Whether a run's pipeline (`candidate`) is at least as strict as the project's privacy and PII policy (`required`):
 * the privacy mode ranks at least as high; and when the project's PII policy is on, the run's is on (`true` exactly),
 * its action ranks at least as high, it scans every pattern the project scans, and it allows no value the project does
 * not.
 *
 * Mirrors `docslurp_pipeline_policy_covers`, which the `project_runs` admission trigger enforces, so run creation can
 * refuse a weaker override with a clear error before the database does. Reads raw stored JSON: missing fields take the
 * schema defaults, malformed shapes fail closed the same way in both, and a project pipeline or PII policy that is not
 * an object, or an unknown project action or privacy mode, admits nothing.
 */
export function pipelinePolicyCovers(candidate: unknown, required: unknown): boolean {
  if (unreadableObject(required) || unreadableObject(record(required)?.piiPolicy)) return false;
  const run = record(candidate) ?? {};
  const project = record(required) ?? {};
  if (rankOf(PRIVACY_RANK, run.privacyMode, "standard", "candidate", UNKNOWN_REQUIRED_PRIVACY_RANK)
    < rankOf(PRIVACY_RANK, project.privacyMode, "standard", "required", UNKNOWN_REQUIRED_PRIVACY_RANK)) return false;
  const requiredPii = record(project.piiPolicy) ?? {};
  if (!requiredEnabled(requiredPii.enabled)) return true;
  const runPii = record(run.piiPolicy) ?? {};
  if (runPii.enabled !== true) return false;
  if (rankOf(PII_ACTION_RANK, runPii.action, "flag_for_review", "candidate", UNKNOWN_REQUIRED_PII_RANK)
    < rankOf(PII_ACTION_RANK, requiredPii.action, "flag_for_review", "required", UNKNOWN_REQUIRED_PII_RANK)) return false;
  const runPatterns = patternList(runPii.patterns, DEFAULT_PII_POLICY_PATTERNS);
  const requiredPatterns = patternList(requiredPii.patterns, DEFAULT_PII_POLICY_PATTERNS);
  if (!runPatterns || !requiredPatterns || !contains(runPatterns, requiredPatterns)) return false;
  const runAllowlist = patternList(runPii.allowlistPatterns, []);
  const requiredAllowlist = patternList(requiredPii.allowlistPatterns, []);
  return Boolean(runAllowlist && requiredAllowlist && contains(requiredAllowlist, runAllowlist));
}

/** The stricter of the snapshot's value and the project's known one (an unknown project value cannot be met: kept). */
const strongest = <K extends string>(ranks: Record<K, number>, current: K, required: unknown, fallback: K): K => {
  const key = present(required) ? required : fallback;
  if (typeof key !== "string" || !Object.hasOwn(ranks, key)) return current;
  return ranks[key as K] > ranks[current] ? (key as K) : current;
};

type PolicyFields = {
  privacyMode: PrivacyMode;
  piiPolicy: { enabled: boolean; action: PiiAction; patterns: readonly string[]; allowlistPatterns: readonly string[] };
};

/**
 * A replayed run snapshot (reprocess, bulk reprocess, retry, materialize) raised to the project's privacy and PII
 * policy as it is now: never weaker than the project, never weaker than the snapshot. The privacy mode and action take
 * the stricter of the two, detectors are the union, the allowlist the intersection. A snapshot that already covers the
 * project is returned as is. An unreadable project policy cannot be met: the result still fails `pipelinePolicyCovers`
 * and the caller refuses the run. Explicit request overrides are refused, never raised; a replay carries nothing the
 * caller could change.
 */
export function raisePipelinePolicy<T extends PolicyFields>(snapshot: T, required: unknown): T {
  if (pipelinePolicyCovers(snapshot, required)) return snapshot;
  const project = record(required) ?? {};
  const requiredPii = record(project.piiPolicy) ?? {};
  const privacyMode = strongest(PRIVACY_RANK, snapshot.privacyMode, project.privacyMode, "standard");
  if (!requiredEnabled(requiredPii.enabled)) return { ...snapshot, privacyMode } as T;
  const own = snapshot.piiPolicy.enabled
    ? snapshot.piiPolicy
    : { ...snapshot.piiPolicy, action: "flag_for_review" as PiiAction, patterns: [] as readonly string[], allowlistPatterns: [] as readonly string[] };
  const requiredPatterns = patternList(requiredPii.patterns, DEFAULT_PII_POLICY_PATTERNS) ?? DEFAULT_PII_POLICY_PATTERNS;
  const requiredAllowlist = patternList(requiredPii.allowlistPatterns, []) ?? [];
  return {
    ...snapshot,
    privacyMode,
    piiPolicy: {
      ...own,
      enabled: true,
      action: strongest(PII_ACTION_RANK, own.action, requiredPii.action, "flag_for_review"),
      patterns: [...new Set([...own.patterns, ...requiredPatterns])],
      allowlistPatterns: own.allowlistPatterns.filter((pattern) => requiredAllowlist.includes(pattern)),
    },
  } as T;
}

/** The strictest policy a run can ask for: what any readable project policy is covered by. */
const STRICTEST_RUN_POLICY = {
  privacyMode: "strict-privacy",
  piiPolicy: { enabled: true, action: "block_document", patterns: [...piiPatternTypeSchema.options], allowlistPatterns: [] as string[] },
} as const;

/**
 * Whether a stored privacy and PII policy can be ranked by this build. One that even the strictest run this build can
 * produce cannot cover (an unknown privacy mode, action or detector, a non-object policy, a malformed list) admits no
 * run here: callers refuse it up front with `project_policy_unreadable` (the stored policy is left unchanged) rather than as a weaker
 * request, and a worker retries the run for a build that reads it (an older worker never runs or drops a detector it
 * does not know: that would index text nobody scanned for it).
 */
export function projectPolicyReadable(required: unknown): boolean {
  return pipelinePolicyCovers(STRICTEST_RUN_POLICY, required);
}

/**
 * The setting the explicit project settings edit sets (transaction-local) to the project id, so a database guard on the
 * stored privacy mode and PII policy can tell it from every other writer.
 */
export const PROJECT_POLICY_EDIT_SETTING = "docslurp.pii_policy_edit";

/**
 * The error the project policy keys guard raises (SQLSTATE 23514) when a write that is not the explicit settings edit
 * would change a project's stored privacy mode or PII policy: answered as `project_policy_unreadable` (409), nothing
 * written.
 */
export function isProjectPolicyEditRefusal(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === "23514" && typeof e.message === "string" && e.message.includes("privacy or PII policy changed outside a policy edit");
}

/** The error the run admission fence raises (SQLSTATE 23514) when a run's policy does not cover its project's. */
export function isRunPolicyAdmissionRefusal(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === "23514" && typeof e.message === "string" && e.message.includes("Run policy no longer satisfies the project policy");
}
