import type { PGlite } from "@electric-sql/pglite";
import { PII_ACTION_RANK, PRIVACY_RANK, pipelinePolicyCovers } from "@docslurp/shared";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createMigratedDatabase } from "../test/migrated-db.js";

// The run admission trigger's docslurp_pipeline_policy_covers and the shared pipelinePolicyCovers must agree, so the
// API's early refusal and the database fence never drift (block_document once ranked like flag_for_review in SQL).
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

  const disagreements: unknown[] = [];
  for (const [candidate, project] of cases) {
    const fromSql = await sqlCovers(candidate, project);
    if (fromSql !== pipelinePolicyCovers(candidate, project)) disagreements.push({ candidate, project, sql: fromSql });
  }
  expect(disagreements).toEqual([]);
}, 60_000);
