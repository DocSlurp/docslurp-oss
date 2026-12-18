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
