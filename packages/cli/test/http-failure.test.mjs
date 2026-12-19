import assert from "node:assert/strict";
import { test } from "node:test";
import { safeHttpFailure } from "../dist/http-failure.js";

test("policy refusals keep their code (also in --json output) and reviewed copy", () => {
  for (const code of ["policy_override_weaker", "policy_full_reprocess_required", "pii_action_unavailable", "project_policy_unreadable"]) {
    const failure = safeHttpFailure(409, { error: { code, message: "secret internals" } });
    assert.equal(failure.code, code);
    assert.doesNotMatch(failure.message, /secret|Check your request/);
  }
});

test("a 503 pii_action_unavailable says the check failed, not that the action is unavailable", () => {
  for (const [status, details] of [[503, { policy: "check_unavailable" }], [503, undefined], [409, { policy: "check_unavailable" }]]) {
    const failure = safeHttpFailure(status, { error: { code: "pii_action_unavailable", message: "secret internals", ...(details ? { details } : {}) } });
    assert.equal(failure.code, "pii_action_unavailable");
    assert.match(failure.message, /could not be checked/);
    assert.doesNotMatch(failure.message, /Choose another PII action|secret/);
  }
  assert.match(safeHttpFailure(409, { error: { code: "pii_action_unavailable" } }).message, /Choose another PII action/);
});

test("a mode switch refused while workers update, while that can't be checked, or over unreusable results keeps its reviewed copy", () => {
  for (const [status, code, category, pattern] of [[409, "conflict", "full_rerun_workers_updating", /every worker has updated/], [503, "unavailable", "full_rerun_check_unavailable", /could not be checked/], [409, "conflict", "backfill_not_possible", /can no longer be reused/]]) {
    const failure = safeHttpFailure(status, { error: { code, message: "secret internals", details: { category, retryAfterSeconds: 5 } } });
    assert.match(failure.message, pattern);
    assert.doesNotMatch(failure.message, /secret|Check your request|privacy|PII/);
    assert.equal(failure.retryAfterSeconds, 5);
  }
  assert.doesNotMatch(safeHttpFailure(400, { error: { code: "invalid_request", details: { category: "backfill_not_possible" } } }).message, /can no longer be reused/);
});
