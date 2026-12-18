import type { PGlite } from "@electric-sql/pglite";
import { DEFAULT_PII_POLICY_PATTERNS, PII_ACTION_RANK, PRIVACY_RANK, piiPolicySchema, pipelinePolicyCovers, projectPolicyReadable, raisePipelinePolicy } from "@docslurp/shared";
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
  ]) {
    for (const piiPolicy of [snapshot, { ...snapshot, enabled: false }]) {
      const raised = raisePipelinePolicy({ privacyMode: "standard" as const, piiPolicy }, project);
      expect(await sqlCovers(raised, project)).toBe(true);
    }
  }
});

it("fails closed on an unknown or malformed project policy", async () => {
  const strictest = { privacyMode: "strict-privacy", ...pii("block_document") };
  for (const required of [pii("quarantine"), { privacyMode: "airgapped" }, "garbage", [], { piiPolicy: "corrupted" }, { piiPolicy: [true] }]) {
    expect(await sqlCovers(strictest, required)).toBe(false);
    expect(pipelinePolicyCovers(strictest, required)).toBe(false);
  }
});

it("a detector this build does not know: the fence may admit it, this build reads the policy as unreadable", async () => {
  // A newer build added the detector. SQL compares names as strings; this build can't scan for it, so it never runs
  // (or drops) it: the API answers project_policy_unreadable and a worker retries the run for a newer build.
  const project = { piiPolicy: { enabled: true, action: "block_document", patterns: ["email", "mvidia-badge-id"] } };
  const covering = { piiPolicy: { enabled: true, action: "block_document", patterns: ["email", "mvidia-badge-id"] } };
  expect(await sqlCovers(covering, project)).toBe(true);
  expect(projectPolicyReadable(project)).toBe(false);
  expect(projectPolicyReadable(covering)).toBe(false);
  expect(await sqlCovers({ piiPolicy: { enabled: true, action: "block_document", patterns: ["email"] } }, project)).toBe(false);
});

it("the fence also checks a pipeline rewrite and a move back into queued or processing", async () => {
  await db.exec(`
    INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ('fence-u', 'U', 'fence@example.com', true, now(), now());
    INSERT INTO organizations (id, name, slug, created_by_user_id) VALUES ('fence-o', 'O', 'fence-o', 'fence-u');
    INSERT INTO projects (id, org_id, user_id, name, pipeline) VALUES ('fence-p', 'fence-o', 'fence-u', 'P', '{}');
    INSERT INTO project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, monthly_reservation_cents)
      VALUES ('fence-r', 'fence-o', 'fence-u', 'fence-p', 'upload', 'failed', 'embed', '{"piiPolicy":{"enabled":true,"action":"flag_for_review"}}', 1);
    SELECT set_config('docslurp.pii_policy_edit', 'fence-p', false);
    UPDATE projects SET pipeline = '{"piiPolicy":{"enabled":true,"action":"block_document"}}' WHERE id = 'fence-p';
  `);
  const refused = /Run policy no longer satisfies the project policy/;
  await expect(db.query(`UPDATE project_runs SET status = 'queued' WHERE id = 'fence-r'`)).rejects.toThrow(refused);
  await expect(db.query(`UPDATE project_runs SET status = 'processing' WHERE id = 'fence-r'`)).rejects.toThrow(refused);
  await expect(db.query(`UPDATE project_runs SET pipeline = '{"piiPolicy":{"enabled":false}}' WHERE id = 'fence-r'`)).rejects.toThrow(refused);
  // Other updates of a retained run are not fenced: it can still finish, fail or be cancelled.
  await db.query(`UPDATE project_runs SET status = 'completed', stage = 'index' WHERE id = 'fence-r'`);
  // A covering pipeline may be written and the run requeued.
  await db.query(`UPDATE project_runs SET pipeline = '{"piiPolicy":{"enabled":true,"action":"block_document"}}', status = 'queued' WHERE id = 'fence-r'`);
});

it("the fence checks a run becoming runnable by its control state, and a move to another project", async () => {
  await db.exec(`
    INSERT INTO projects (id, org_id, user_id, name, pipeline) VALUES ('fence-open', 'fence-o', 'fence-u', 'Open', '{}');
    INSERT INTO project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, control_state, pause_reason, monthly_reservation_cents)
      VALUES ('fence-paused', 'fence-o', 'fence-u', 'fence-open', 'upload', 'processing', 'embed', '{"piiPolicy":{"enabled":true,"action":"flag_for_review"}}', 'paused', 'credit_exhausted', 1),
             ('fence-moved', 'fence-o', 'fence-u', 'fence-open', 'upload', 'failed', 'embed', '{"piiPolicy":{"enabled":false}}', null, null, 1);
  `);
  const refused = /Run policy no longer satisfies the project policy/;
  // Moving a weak run onto a strict project is refused, whatever its status.
  await expect(db.query(`UPDATE project_runs SET project_id = 'fence-p' WHERE id = 'fence-moved'`)).rejects.toThrow(refused);
  // A spend-paused or operator-paused run in a project tightened since: clearing the hold is refused (spend resume, resume).
  await expect(db.query(`UPDATE project_runs SET project_id = 'fence-p' WHERE id = 'fence-paused'`)).rejects.toThrow(refused);
  await db.exec(`SELECT set_config('docslurp.pii_policy_edit', 'fence-open', false); UPDATE projects SET pipeline = '{"piiPolicy":{"enabled":true,"action":"block_document"}}' WHERE id = 'fence-open'`);
  await expect(db.query(`UPDATE project_runs SET control_state = null, pause_reason = null WHERE id = 'fence-paused'`)).rejects.toThrow(refused);
  await expect(db.query(`UPDATE project_runs SET control_state = null, status = 'processing' WHERE id = 'fence-paused'`)).rejects.toThrow(refused);
  await db.exec(`UPDATE project_runs SET control_state = 'pause_requested' WHERE id = 'fence-paused'`);
  await expect(db.query(`UPDATE project_runs SET control_state = null WHERE id = 'fence-paused'`)).rejects.toThrow(refused);
  // Progress flushes (status rewritten to itself), cancel and terminal moves are not fenced.
  await db.exec(`UPDATE project_runs SET status = 'processing', stats = '{"done":1}' WHERE id = 'fence-paused'`);
  await db.exec(`UPDATE project_runs SET control_state = 'cancel_requested' WHERE id = 'fence-paused'`);
  await db.exec(`UPDATE project_runs SET status = 'failed', control_state = 'cancelled' WHERE id = 'fence-paused'`);
});
