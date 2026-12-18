/**
 * The reviewed copy for `editor_required` (403): the same text as @docslurp/shared EDITOR_REQUIRED_MESSAGE. This package is
 * published without dependencies, so it keeps its own copy; packages/shared/src/__tests__/editor-required-copy.test.ts
 * fails if the copies drift.
 */
const EDITOR_REQUIRED_MESSAGE = "This needs edit access to the project. Ask a project editor or an organization admin.";

/** Reviewed recovery copy; response text and unknown codes never become display text. */
const RECOVERY_MESSAGES: Record<string, string> = {
  mfa_required: "Set up an authenticator app or passkey in Settings, Security, then try again.",
  unauthorized: "Please sign in again or check your API key.",
  session_required: "Please sign in again to continue.",
  credit_exhausted: "Your organization is out of credits. Add credits before trying again.",
  payment_required: "Your organization needs credits before this action can continue.",
  minimum_credit_required: "Add credits before trying this action again.",
  project_budget_paused: "This project budget is paused. Review its budget before continuing.",
  org_budget_paused: "Your organization budget is paused. Review its budget before continuing.",
  plan_not_entitled: "This feature is not available for this account. Review your account capabilities.",
  rate_limited: "Wait for the retry delay before trying again.",
  spend_limit_exceeded: "This API key has reached its spending limit. Review the key limits.",
  daily_page_limit: "This API key has reached its daily page limit. Review the key limits.",
  chat_disabled: "Chat is disabled for this project. Enable chat in project settings.",
  invalid_search_scope: "Choose a valid search scope in this project and try again.",
  project_scope_forbidden: "Choose a project this API key can access.",
  editor_required: EDITOR_REQUIRED_MESSAGE,
  model_not_allowed: "DocSlurp manages chat models: pass --tier fastest, balanced or smart.",
  chat_capacity_unavailable: "Chat is temporarily unavailable. Wait a few seconds, then try again.",
  unavailable: "The service is temporarily unavailable. Try again later.",
  // Upload codes the CLI branches on (a code missing here is dropped from CliApiError.failure).
  upload_session_busy: "Another request is finishing this upload. Wait a few seconds, then try again.",
  policy_override_weaker: "This request's privacy or PII settings are less strict than the project's. Leave them out to use the project's settings, or send settings at least as strict.",
  policy_full_reprocess_required: "This run used a less strict privacy or PII policy than the project's now. Reprocess its documents in full.",
  project_policy_unreadable: "This project's privacy or PII settings include values this version of DocSlurp can't read. They were left unchanged; try again in a few minutes, and contact support if this keeps happening.",
  pii_action_unavailable: "Blocking whole documents is not available right now. Choose another PII action, or try again shortly.",
  upload_object_missing: "No stored object was found for this file. Upload its bytes again, then complete it.",
  upload_parts_incomplete: "Some of this file's parts are missing or have the wrong size. Upload them again, then complete it.",
};

/**
 * Reviewed copy for refusals the API sends as a generic `conflict` (409) or `unavailable` (503) with a specific
 * `details.category`: the same text as @docslurp/shared publicApiErrorMessage (packages/shared/src/__tests__/
 * editor-required-copy.test.ts fails if a copy drifts). Keyed by category, then the envelope code it arrives with.
 */
const CATEGORY_MESSAGES: Record<string, { code: string; message: string }> = {
  full_rerun_workers_updating: { code: "conflict", message: "Some documents need a full re-run, which can start once every worker has updated. Try again in a few minutes. Nothing was changed." },
  full_rerun_check_unavailable: { code: "unavailable", message: "Whether the full re-run these documents need can start could not be checked right now. Try again shortly. Nothing was changed." },
  backfill_not_possible: { code: "conflict", message: "Earlier results for some documents can no longer be reused, so this change can't start for them. Index those documents in full instead. Nothing was changed." },
};

/** A 503 `pii_action_unavailable` means the check itself failed, not that the action is unavailable. */
const PII_ACTION_CHECK_UNAVAILABLE_MESSAGE = "Whether blocking whole documents is available could not be checked right now. Try again shortly. No settings or jobs were saved.";

export function safeHttpFailure(status: number, body: unknown): { code?: string; requestId?: string; message: string; retryAfterSeconds?: number } {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  const candidate = error && typeof error === "object" && !Array.isArray(error) ? error as Record<string, unknown> : {};
  const code = typeof candidate.code === "string" && Object.hasOwn(RECOVERY_MESSAGES, candidate.code) ? candidate.code : undefined;
  const requestId = typeof candidate.requestId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(candidate.requestId) ? candidate.requestId : undefined;
  const details = candidate.details && typeof candidate.details === "object" ? candidate.details as Record<string, unknown> : {};
  const retryAfterSeconds = typeof details.retryAfterSeconds === "number" && Number.isFinite(details.retryAfterSeconds) && details.retryAfterSeconds >= 0 ? details.retryAfterSeconds : undefined;
  const fallback = status === 401 ? RECOVERY_MESSAGES.unauthorized
    : status === 402 ? RECOVERY_MESSAGES.payment_required
    : status === 403 ? "You don’t have access to this action. Ask your project administrator for help."
    : status === 429 ? RECOVERY_MESSAGES.rate_limited
    : status === 404 ? "This resource is unavailable. Check its identifier and your access."
    : status === 413 ? "This file is too large. Choose a smaller file."
    : status >= 400 && status < 500 ? "Check your request and try again."
    : "The service is temporarily unavailable. Try again later.";
  const category = typeof details.category === "string" && Object.hasOwn(CATEGORY_MESSAGES, details.category) ? CATEGORY_MESSAGES[details.category]! : undefined;
  if (category && candidate.code === category.code) {
    return { ...(code ? { code } : {}), ...(requestId ? { requestId } : {}), message: category.message, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
  }
  return { ...(code ? { code } : {}), ...(requestId ? { requestId } : {}), message: code === "pii_action_unavailable" && (details.policy === "check_unavailable" || status === 503) ? PII_ACTION_CHECK_UNAVAILABLE_MESSAGE : code ? RECOVERY_MESSAGES[code]! : fallback, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
}

/** Retry-After supports delta-seconds and HTTP dates; malformed values supply no timing. */
export function retryAfterSeconds(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const number = Number(value);
  const seconds = Number.isFinite(number) ? number : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}
