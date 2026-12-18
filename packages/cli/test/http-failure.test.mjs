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
