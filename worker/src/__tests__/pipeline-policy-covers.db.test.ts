import type { PGlite } from "@electric-sql/pglite";
import { DEFAULT_PII_POLICY_PATTERNS, PII_ACTION_RANK, PRIVACY_RANK, piiPolicySchema, pipelinePolicyCovers, raisePipelinePolicy } from "@docslurp/shared";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createMigratedDatabase } from "../test/migrated-db.js";

// The run admission trigger's docslurp_pipeline_policy_covers and the shared pipelinePolicyCovers must agree on every
// case below (each action and privacy-mode pair, list edge cases and malformed shapes), so the API's early refusal and
// the database fence do not drift (block_document once ranked like flag_for_review in SQL).
let db: PGlite;
beforeAll(async () => { db = await createMigratedDatabase(); }, 120_000);
afterAll(async () => { await db?.close(); });

async function sqlCovers(candidate: unknown, required: unknown): Promise<boolean | null> {
  const { rows } = await db.query<{ covers: boolean | null }>(
    "select docslurp_pipeline_policy_covers($1::jsonb, $2::jsonb) as covers",
    [JSON.stringify(candidate), JSON.stringify(required)],
  );
  return rows[0]!.covers;
}

const actions = [...Object.keys(PII_ACTION_RANK), "BLOCK_DOCUMENT", "quarantine", undefined];
const privacyModes = [...Object.keys(PRIVACY_RANK), "Strict-Privacy", undefined];
const pii = (action: string | undefined, enabled = true) => ({ piiPolicy: action === undefined ? { enabled } : { enabled, action } });

it("block_document refuses weaker run actions and admits block_document", async () => {
  const required = pii("block_document");
  for (const action of ["flag_for_review", "redact_artifacts", "block_indexing"]) expect(await sqlCovers(pii(action), required)).toBe(false);
  expect(await sqlCovers(pii("block_document"), required)).toBe(true);
  expect(await sqlCovers(pii("block_document", false), required)).toBe(false);
  // The ranks below block_document are unchanged.
  expect(await sqlCovers(pii("flag_for_review"), pii("block_indexing"))).toBe(false);
  expect(await sqlCovers(pii("redact_artifacts"), pii("block_indexing"))).toBe(false);
  expect(await sqlCovers(pii("block_indexing"), pii("redact_artifacts"))).toBe(true);
  expect(await sqlCovers(pii("flag_for_review"), pii("redact_artifacts"))).toBe(false);
  expect(await sqlCovers(pii("flag_for_review"), pii("flag_for_review"))).toBe(true);
});

it("agrees with the shared ranks for every pair of actions and privacy modes", async () => {
  const cases: Array<[unknown, unknown]> = [];
  for (const run of actions) for (const project of actions) {
    cases.push([pii(run), pii(project)], [pii(run, false), pii(project)], [pii(run), pii(project, false)]);
  }
  for (const run of privacyModes) for (const project of privacyModes) {
    cases.push([{ privacyMode: run }, { privacyMode: project }]);
  }
  const patterns = { patterns: ["ssn"], allowlistPatterns: ["ok"] };
  const required = { piiPolicy: { enabled: true, action: "redact_artifacts", ...patterns } };
  for (const piiPolicy of [
    { enabled: true, action: "redact_artifacts" },
    { enabled: true, action: "redact_artifacts", patterns: [] },
    { enabled: true, action: "redact_artifacts", patterns: ["ssn", "credit-card"], allowlistPatterns: [] },
    { enabled: true, action: "redact_artifacts", patterns: ["ssn"], allowlistPatterns: ["ok", "wider"] },
    { enabled: true, action: "redact_artifacts", patterns: ["ssn"], allowlistPatterns: null },
    { enabled: true, action: "redact_artifacts", patterns: null },
  ]) cases.push([{ piiPolicy }, required], [required, { piiPolicy }]);
  cases.push([{}, {}], [{}, pii("flag_for_review")], [{ piiPolicy: { enabled: true } }, pii(undefined)]);
  // Malformed shapes: wrong JSON types for every field, on either side.
  const odd: unknown[] = [null, "true", "false", 1, 0, [], {}, "maybe"];
  for (const value of odd) {
    cases.push(
      [{ piiPolicy: { enabled: value, action: "block_document" } }, pii("flag_for_review")],
      [pii("block_document"), { piiPolicy: { enabled: value, action: "block_document" } }],
      [{ piiPolicy: { enabled: true, action: value } }, pii("flag_for_review")],
      [pii("block_document"), { piiPolicy: { enabled: true, action: value } }],
      [{ ...pii("block_document"), privacyMode: value }, pii("flag_for_review")],
      [pii("block_document"), { ...pii("flag_for_review"), privacyMode: value }],
      [{ piiPolicy: { enabled: true, patterns: value } }, pii(undefined)],
      [pii(undefined), { piiPolicy: { enabled: true, patterns: value } }],
      [{ piiPolicy: { enabled: true, allowlistPatterns: value } }, pii(undefined)],
      [pii(undefined), { piiPolicy: { enabled: true, allowlistPatterns: value } }],
      [{ piiPolicy: value }, pii("flag_for_review")],
      [pii("flag_for_review"), { piiPolicy: value }],
      [value, pii("flag_for_review")],
      [pii("flag_for_review"), value],
    );
  }
  for (const list of [["ssn", 1], ["ssn", { a: 1 }], ["ssn", ["ssn"]], ["ssn", null]]) {
    cases.push([{ piiPolicy: { enabled: true, patterns: list } }, { piiPolicy: { enabled: true, patterns: list } }]);
    cases.push([{ piiPolicy: { enabled: true, allowlistPatterns: list } }, { piiPolicy: { enabled: true, allowlistPatterns: list } }]);
  }

  const disagreements: unknown[] = [];
  for (const [candidate, project] of cases) {
    const fromSql = await sqlCovers(candidate, project);
    if (fromSql !== pipelinePolicyCovers(candidate, project)) disagreements.push({ candidate, project, sql: fromSql });
  }
  expect(disagreements).toEqual([]);
}, 60_000);

it("holds the schema's default detector list: an explicit default list and a missing list cover each other", async () => {
  const defaults = piiPolicySchema.parse({}).patterns;
  expect([...DEFAULT_PII_POLICY_PATTERNS]).toEqual(defaults);
  expect(await sqlCovers({ piiPolicy: { enabled: true, patterns: defaults } }, pii(undefined))).toBe(true);
  expect(await sqlCovers(pii(undefined), { piiPolicy: { enabled: true, patterns: defaults } })).toBe(true);
  for (const omitted of defaults) {
    expect(await sqlCovers({ piiPolicy: { enabled: true, patterns: defaults.filter((pattern) => pattern !== omitted) } }, pii(undefined))).toBe(false);
  }
});

it("a raised replay snapshot is admitted by the database fence", async () => {
  const snapshot = piiPolicySchema.parse({ enabled: true, action: "flag_for_review", patterns: ["ssn"], allowlistPatterns: ["a", "b"] });
  for (const project of [
    { privacyMode: "local-only", piiPolicy: { enabled: true, action: "block_document", patterns: ["ssn", "credit-card"], allowlistPatterns: ["a"] } },
    { piiPolicy: { enabled: true, action: "block_indexing" } },
    { privacyMode: "strict-privacy" },
    { piiPolicy: { enabled: true, action: "quarantine" } },
  ]) {
    for (const piiPolicy of [snapshot, { ...snapshot, enabled: false }]) {
      const raised = raisePipelinePolicy({ privacyMode: "standard" as const, piiPolicy }, project);
      expect(await sqlCovers(raised, project)).toBe(true);
    }
  }
});
