import { piiPolicySchema } from "./pii.js";

/**
 * Strictness of each PII action, weakest first. The single ranking for every policy comparison: config-change impact,
 * the run admission check, and the database function `docslurp_pipeline_policy_covers` (migration
 * `20261218T0202_pipeline_policy_pii_rank.sql`), which a test compares against this table for every pair.
 */
export const PII_ACTION_RANK = { flag_for_review: 1, redact_artifacts: 2, block_indexing: 3, block_document: 4 } as const;

/** Strictness of each privacy mode, weakest first. */
export const PRIVACY_RANK = { standard: 0, "local-only": 1, "strict-privacy": 2 } as const;

const DEFAULT_PII_PATTERNS: readonly string[] = piiPolicySchema.parse({}).patterns;
const STRICTEST_PII_RANK = Math.max(...Object.values(PII_ACTION_RANK));
const STRICTEST_PRIVACY_RANK = Math.max(...Object.values(PRIVACY_RANK));

type LooseRecord = Record<string, unknown>;
const record = (value: unknown): LooseRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as LooseRecord) : undefined;
const present = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * Rank of a stored value. A missing value is the schema default. An unknown value (another spelling, a case variant,
 * an action this build does not know) is the weakest when a run asks for it and the strictest when a project requires
 * it, so it never admits a run the known values would refuse.
 */
function rankOf<K extends string>(ranks: Record<K, number>, value: unknown, fallback: K, role: "candidate" | "required", strictest: number): number {
  const key = present(value) ? value : fallback;
  if (typeof key === "string" && Object.hasOwn(ranks, key)) return ranks[key as K];
  return role === "candidate" ? -1 : strictest;
}

/** A missing list is the schema default; anything but an array (JSON null included) matches nothing, as in SQL. */
function patternList(value: unknown, fallback: readonly string[]): readonly unknown[] | undefined {
  if (value === undefined) return fallback;
  return Array.isArray(value) ? value : undefined;
}

/**
 * Whether a run's pipeline (`candidate`) is at least as strict as the project's privacy and PII policy (`required`):
 * the privacy mode ranks at least as high; and when the project's PII policy is on, the run's is on, its action ranks
 * at least as high, it scans every pattern the project scans, and it allows no value the project does not.
 *
 * Mirrors `docslurp_pipeline_policy_covers`, which the `project_runs` admission trigger enforces, so run creation can
 * refuse a weaker override with a clear error before the database does. Reads raw stored JSON: missing fields take the
 * schema defaults.
 */
export function pipelinePolicyCovers(candidate: unknown, required: unknown): boolean {
  const run = record(candidate) ?? {};
  const project = record(required) ?? {};
  if (rankOf(PRIVACY_RANK, run.privacyMode, "standard", "candidate", STRICTEST_PRIVACY_RANK)
    < rankOf(PRIVACY_RANK, project.privacyMode, "standard", "required", STRICTEST_PRIVACY_RANK)) return false;
  const requiredPii = record(project.piiPolicy) ?? {};
  // A project policy that is not plainly off is treated as on.
  if (!present(requiredPii.enabled) || requiredPii.enabled === false) return true;
  const runPii = record(run.piiPolicy) ?? {};
  if (runPii.enabled !== true) return false;
  if (rankOf(PII_ACTION_RANK, runPii.action, "flag_for_review", "candidate", STRICTEST_PII_RANK)
    < rankOf(PII_ACTION_RANK, requiredPii.action, "flag_for_review", "required", STRICTEST_PII_RANK)) return false;
  const runPatterns = patternList(runPii.patterns, DEFAULT_PII_PATTERNS);
  const requiredPatterns = patternList(requiredPii.patterns, DEFAULT_PII_PATTERNS);
  if (!runPatterns || !requiredPatterns || !requiredPatterns.every((pattern) => runPatterns.includes(pattern))) return false;
  const runAllowlist = patternList(runPii.allowlistPatterns, []);
  const requiredAllowlist = patternList(requiredPii.allowlistPatterns, []);
  return Boolean(runAllowlist && requiredAllowlist && runAllowlist.every((pattern) => requiredAllowlist.includes(pattern)));
}
