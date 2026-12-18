import { piiPolicySchema } from "./pii.js";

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
const STRICTEST_PII_RANK = Math.max(...Object.values(PII_ACTION_RANK));
const STRICTEST_PRIVACY_RANK = Math.max(...Object.values(PRIVACY_RANK));

type LooseRecord = Record<string, unknown>;
const record = (value: unknown): LooseRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as LooseRecord) : undefined;
const present = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * Rank of a stored value. A missing (or JSON null) value is the schema default. Anything else that is not a known
 * string (another spelling, a case variant, a number, an action this build does not know) is the weakest when a run
 * asks for it and the strictest when a project requires it, so it never admits a run the known values would refuse.
 */
function rankOf<K extends string>(ranks: Record<K, number>, value: unknown, fallback: K, role: "candidate" | "required", strictest: number): number {
  const key = present(value) ? value : fallback;
  if (typeof key === "string" && Object.hasOwn(ranks, key)) return ranks[key as K];
  return role === "candidate" ? -1 : strictest;
}

/**
 * A detector or allowlist array. A missing list is the default; anything but an array of strings (JSON null, a scalar,
 * an array holding a non-string) is unreadable and matches nothing, as in SQL.
 */
function patternList(value: unknown, fallback: readonly string[]): readonly string[] | undefined {
  if (value === undefined) return fallback;
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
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
 * schema defaults, and malformed shapes fail closed the same way in both.
 */
export function pipelinePolicyCovers(candidate: unknown, required: unknown): boolean {
  const run = record(candidate) ?? {};
  const project = record(required) ?? {};
  if (rankOf(PRIVACY_RANK, run.privacyMode, "standard", "candidate", STRICTEST_PRIVACY_RANK)
    < rankOf(PRIVACY_RANK, project.privacyMode, "standard", "required", STRICTEST_PRIVACY_RANK)) return false;
  const requiredPii = record(project.piiPolicy) ?? {};
  if (!requiredEnabled(requiredPii.enabled)) return true;
  const runPii = record(run.piiPolicy) ?? {};
  if (runPii.enabled !== true) return false;
  if (rankOf(PII_ACTION_RANK, runPii.action, "flag_for_review", "candidate", STRICTEST_PII_RANK)
    < rankOf(PII_ACTION_RANK, requiredPii.action, "flag_for_review", "required", STRICTEST_PII_RANK)) return false;
  const runPatterns = patternList(runPii.patterns, DEFAULT_PII_POLICY_PATTERNS);
  const requiredPatterns = patternList(requiredPii.patterns, DEFAULT_PII_POLICY_PATTERNS);
  if (!runPatterns || !requiredPatterns || !requiredPatterns.every((pattern) => runPatterns.includes(pattern))) return false;
  const runAllowlist = patternList(runPii.allowlistPatterns, []);
  const requiredAllowlist = patternList(requiredPii.allowlistPatterns, []);
  return Boolean(runAllowlist && requiredAllowlist && runAllowlist.every((pattern) => requiredAllowlist.includes(pattern)));
}

const strongest = <K extends string>(ranks: Record<K, number>, current: K, required: unknown, fallback: K, strictest: K): K => {
  const key = present(required) ? required : fallback;
  const wanted = typeof key === "string" && Object.hasOwn(ranks, key) ? (key as K) : strictest;
  return ranks[wanted] > ranks[current] ? wanted : current;
};

type PolicyFields = {
  privacyMode: PrivacyMode;
  piiPolicy: { enabled: boolean; action: PiiAction; patterns: readonly string[]; allowlistPatterns: readonly string[] };
};

/**
 * A replayed run snapshot (reprocess, bulk reprocess, retry, materialize) raised to the project's privacy and PII
 * policy as it is now: never weaker than the project, never weaker than the snapshot. The privacy mode and action take
 * the stricter of the two (an unreadable project value reads as the strictest), detectors are the union, the allowlist
 * the intersection. A snapshot that already covers the project is returned as is. Explicit request overrides are
 * refused instead (`pipelinePolicyCovers`); a replay carries nothing the caller could change.
 */
export function raisePipelinePolicy<T extends PolicyFields>(snapshot: T, required: unknown): T {
  if (pipelinePolicyCovers(snapshot, required)) return snapshot;
  const project = record(required) ?? {};
  const requiredPii = record(project.piiPolicy) ?? {};
  const privacyMode = strongest(PRIVACY_RANK, snapshot.privacyMode, project.privacyMode, "standard", "strict-privacy");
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
      action: strongest(PII_ACTION_RANK, own.action, requiredPii.action, "flag_for_review", "block_document"),
      patterns: [...new Set([...own.patterns, ...requiredPatterns])],
      allowlistPatterns: own.allowlistPatterns.filter((pattern) => requiredAllowlist.includes(pattern)),
    },
  } as T;
}
