import assert from "node:assert/strict";
import { test } from "node:test";
import { createDocSlurpClient, DocSlurpApiError, EDITOR_REQUIRED_MESSAGE } from "../dist/index.js";
const json = (body, status, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("a 60 second server wait exceeding the deadline returns timing without retrying", async () => {
  let calls = 0;
  const client = createDocSlurpClient({ apiUrl: "https://example.test", timeoutMs: 10000, fetch: async () => {
    calls++;
    return json({ error: { code: "rate_limited", message: "secret", requestId: "req-1" } }, 429, { "retry-after": "60" });
  } });
  await assert.rejects(client.getRun("run"), error => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.equal(error.retryAfterSeconds, 60);
    assert.equal(error.requestId, "req-1");
    assert.equal(error.code, "rate_limited");
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  assert.equal(calls, 1);
});

test("known refusal codes supply reviewed copy while raw diagnostics remain available", () => {
  const body = { error: { code: "credit_exhausted", message: "secret provider text", requestId: "req-2", details: { secret: "private", retryAfterSeconds: 30 } } };
  const error = new DocSlurpApiError("fallback", 402, body);
  assert.match(error.message, /credits/);
  assert.doesNotMatch(error.message, /secret|temporarily/);
  assert.equal(error.body, body);
  assert.deepEqual(error.details, { retryAfterSeconds: 30 });
  assert.equal(new DocSlurpApiError("fallback", 403, { error: { code: "mfa_required" } }).message.includes("authenticator"), true);
  const unknown = new DocSlurpApiError("fallback", 503, { error: { code: "secret", message: "secret", requestId: "secret\nline" } });
  assert.doesNotMatch(unknown.message, /secret/);
  assert.equal(unknown.requestId, undefined);
});

test("a server wait that fits the deadline is never shortened to five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  const client = createDocSlurpClient({ apiUrl: "https://example.test", timeoutMs: 120000, fetch: async () => {
    calls++;
    return calls === 1 ? json({}, 429, { "retry-after": "60" }) : json({ run: { id: "run" } }, 200);
  } });
  const pending = client.getRun("run");
  // Drain async fetch/body cancellation before moving the mock clock.
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  t.mock.timers.tick(55000);
  assert.equal((await pending).id, "run");
  assert.equal(calls, 2);
});

test("HTTP-date Retry-After remains actionable when its wait exceeds the deadline", async () => {
  let calls = 0;
  const client = createDocSlurpClient({ apiUrl: "https://example.test", timeoutMs: 10000, fetch: async () => {
    calls++;
    return json({}, 429, { "retry-after": new Date(Date.now() + 60000).toUTCString() });
  } });
  await assert.rejects(client.getRun("run"), error => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.ok(error.retryAfterSeconds > 58 && error.retryAfterSeconds <= 60);
    return true;
  });
  assert.equal(calls, 1);
});

test("nonretryable AI refusals still expose the wait without replaying the call", async () => {
  let calls = 0;
  const client = createDocSlurpClient({ apiUrl: "https://example.test", fetch: async () => {
    calls++;
    return json({ error: { code: "rate_limited" } }, 429, { "retry-after": "60" });
  } });
  await assert.rejects(client.chat({ message: "question" }), error => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.equal(error.retryAfterSeconds, 60);
    return true;
  });
  assert.equal(calls, 1);
});

test("editor_required keeps its code and the reviewed message, and is not retried", async () => {
  let calls = 0;
  const client = createDocSlurpClient({ apiUrl: "https://example.test", fetch: async () => {
    calls++;
    return json({ error: { code: "editor_required", message: "raw server text", requestId: "req-ed" } }, 403);
  } });
  await assert.rejects(client.getRun("run"), error => {
    assert.ok(error instanceof DocSlurpApiError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "editor_required");
    assert.equal(error.message, EDITOR_REQUIRED_MESSAGE);
    assert.equal(EDITOR_REQUIRED_MESSAGE, "This needs edit access to the project. Ask a project editor or an organization admin.");
    assert.equal(error.requestId, "req-ed");
    return true;
  });
  assert.equal(calls, 1);
});

test("policy refusals keep their code and reviewed copy, never the server's text", () => {
  for (const [code, status, pattern] of [["policy_override_weaker", 409, /less strict than the project's/], ["policy_full_reprocess_required", 409, /Reprocess its documents in full/], ["pii_action_unavailable", 409, /Blocking whole documents/], ["project_policy_unreadable", 409, /can.t read\. They were left unchanged/]]) {
    const error = new DocSlurpApiError("fallback", status, { error: { code, message: "secret internals" } });
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret/);
  }
});

test("a 503 pii_action_unavailable says the check failed, not that the action is unavailable", () => {
  for (const [status, details] of [[503, { policy: "check_unavailable" }], [503, undefined], [409, { policy: "check_unavailable" }]]) {
    const error = new DocSlurpApiError("fallback", status, { error: { code: "pii_action_unavailable", message: "secret internals", ...(details ? { details } : {}) } });
    assert.equal(error.code, "pii_action_unavailable");
    assert.match(error.message, /could not be checked/);
    assert.doesNotMatch(error.message, /Choose another PII action|secret/);
  }
  const unavailable = new DocSlurpApiError("fallback", 409, { error: { code: "pii_action_unavailable" } });
  assert.match(unavailable.message, /Choose another PII action/);
});

test("a mode switch refused while workers update, while that can't be checked, or over unreusable results keeps its reviewed copy", () => {
  for (const [status, code, category, pattern] of [[409, "conflict", "full_rerun_workers_updating", /every worker has updated/], [503, "unavailable", "full_rerun_check_unavailable", /could not be checked/], [409, "conflict", "backfill_not_possible", /can no longer be reused/]]) {
    const error = new DocSlurpApiError("fallback", status, { error: { code, message: "secret internals", details: { category } } });
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret|Check your request|privacy|PII/);
  }
  // A category arriving with another code is not trusted.
  assert.doesNotMatch(new DocSlurpApiError("fallback", 400, { error: { code: "invalid_request", details: { category: "backfill_not_possible" } } }).message, /can no longer be reused/);
});
