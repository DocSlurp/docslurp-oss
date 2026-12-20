import { SPEED_BOOST_UNAVAILABLE_MESSAGE } from "./project-chat-models.js";
import { z } from "zod";
import { PUBLIC_ERROR_MESSAGES } from "./public-errors.js";
import { PARSE_SOURCE_RESCAN_MESSAGE } from "./parse-source-decision.js";
import { SUMMARY_TREE_REQUIRES_VECTORS_MESSAGE, SUMMARY_TREE_SUMMARIZE_LOCKED_MESSAGE, SUMMARY_TREE_UNPRICED_MESSAGE } from "./summary-tree.js";
import { RESERVED_ORGANIZATION_SLUG, RESERVED_ORGANIZATION_SLUG_MESSAGE } from "./organization-slug.js";

/**
 * The one refusal for work that needs edit access to the project: reprocessing, re-indexing, full index, figure resume,
 * settings and their estimates, run control beyond a creator's own upload, corrections, deletes and tag changes, and the
 * chat proposal Apply routes. HTTP 403 with this code and message, for a caller who can see the project or document but
 * may not change it (org owners and admins, the project's owner, and its admins and editors may). Clients show "ask a
 * project editor", never a retry.
 */
export const EDITOR_REQUIRED_CODE = "editor_required" as const;
export const EDITOR_REQUIRED_MESSAGE = "This needs edit access to the project. Ask a project editor or an organization admin.";

/**
 * The native API error envelope: `{ error: { code, message, details?, requestId } }`.
 * `code` is a closed, machine-readable vocabulary; clients branch on it, never
 * on `message`. It is the only error shape of the native JSON API. Protocol
 * surfaces (OpenAI-compatible chat, OAuth, MCP JSON-RPC, search compat adapters
 * and the Stripe webhook) keep the shapes their clients already speak.
 */
export const API_ERROR_CODES = [
  "invalid_request",
  "REAUTH_REQUIRED",
  "credit_request_rejected",
  "credit_reconciliation_required",
  "idempotency_conflict",
  "unauthorized",
  "forbidden",
  "editor_required",
  "web_scope_required",
  "mfa_required",
  "not_found",
  "project_not_found",
  "project_forbidden",
  "project_ambiguous",
  "project_scope_forbidden",
  "no_stages_to_run",
  "source_not_reusable",
  "missing_stage_artifacts",
  "organization_not_found",
  "organization_forbidden",
  "organization_conflict",
  "slug_locked_by_sso",
  "user_already_in_org",
  "personal_organization",
  "membership_exists",
  "membership_forbidden",
  "membership_not_found",
  "last_owner",
  "ownership_transfer_required",
  "user_not_found",
  "conflict",
  "index_rebuild_required",
  "settings_stale",
  "project_settings_unreadable",
  "policy_publication_unavailable",
  "pii_action_unavailable",
  "policy_override_weaker",
  "policy_full_reprocess_required",
  "project_policy_unreadable",
  "settings_idempotency_conflict",
  "settings_reprocess_consent_required",
  "reindex_required",
  "estimate_stale",
  "privacy_mode_violation",
  "uploads_in_progress",
  "payload_too_large",
  "rate_limited",
  "spend_limit_exceeded",
  "search_limit_exceeded",
  "daily_page_limit",
  "ip_temporarily_blocked",
  "session_required",
  "unsupported_type",
  "remote_format_disabled",
  "idempotency_in_flight",
  "invalid_idempotency_key",
  "idempotency_key_reused",
  "upload_session_closed",
  "upload_session_busy",
  "upload_object_missing",
  "upload_parts_incomplete",
  "file_too_large",
  "unreadable_source",
  "empty_file",
  "unverified_size",
  "intake_reconciliation_required",
  "quarantine_rescan_required",
  "upload_storage_unavailable",
  "payment_required",
  "credit_exhausted",
  "project_budget_paused",
  "org_budget_paused",
  "minimum_credit_required",
  "plan_not_entitled",
  "chat_disabled",
  "chat_session_forbidden",
  "client_key_projects_required",
  "client_key_origin_not_allowed",
  "api_key_ip_not_allowed",
  "model_not_allowed",
  "speed_boost_unavailable",
  "chart_export_tier_unavailable",
  "chart_export_models_forbidden",
  "quality_unavailable",
  "visuals_unavailable",
  "quality_smart_forbidden",
  "extraction_config_conflict",
  "summary_tree_unavailable",
  "summary_tree_requires_vectors",
  "summary_tree_summarize_locked",
  "summary_tree_unpriced",
  "summary_tree_backfill_cap_too_high",
  "chat_deadline_exceeded",
  "chat_tool_failed",
  "chat_capacity_unavailable",
  "invalid_search_scope",
  "web_disabled",
  "url_blocked",
  "privacy_mode_blocked",
  "extract_not_found",
  "extract_expired",
  "retention_exceeds_cap",
  "download_not_ready",
  "download_failed",
  "unavailable",
  "internal",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && (API_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * Optional structured context. The boundary only forwards validation `issues`
 * (field paths), limit metadata (`retryAfterSeconds`, `category`, `policy`,
 * `spendKind`, ...), `links` and a failed chat turn's `usage`.
 */
export type ApiErrorDetails = Record<string, unknown>;

export type ApiErrorBody = { error: { code: ApiErrorCode; message: string; details?: ApiErrorDetails } };
export type ApiErrorEnvelope = { error: { code: ApiErrorCode; message: string; details?: ApiErrorDetails; requestId: string } };

/** Builds the body a route returns; the HTTP error boundary stamps `requestId`. */
export function apiError(code: ApiErrorCode, message: string, details?: ApiErrorDetails): ApiErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

export const apiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.enum(API_ERROR_CODES),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    requestId: z.string(),
  }),
});

/** Reviewed copy per code. The boundary sends this instead of route-authored text. */
export const API_ERROR_PUBLIC_MESSAGES: Record<ApiErrorCode, string> = {
  invalid_request: PUBLIC_ERROR_MESSAGES.invalid,
  REAUTH_REQUIRED: "Verify your identity to continue this sensitive account action.",
  credit_request_rejected: "Credit request rejected before issuance. Correct the recipient or request and try again.",
  credit_reconciliation_required: "Credit outcome requires operator reconciliation. Preserve this request ID; do not create a replacement.",
  idempotency_conflict: "This credit request ID belongs to different parameters or an administrator. Reconcile the original request.",
  unauthorized: PUBLIC_ERROR_MESSAGES.unauthorized,
  forbidden: PUBLIC_ERROR_MESSAGES.forbidden,
  editor_required: EDITOR_REQUIRED_MESSAGE,
  not_found: PUBLIC_ERROR_MESSAGES.missing,
  project_not_found: PUBLIC_ERROR_MESSAGES.projectMissing,
  project_forbidden: PUBLIC_ERROR_MESSAGES.forbidden,
  project_ambiguous: "More than one of your organizations has a project with this name. Pass orgId, or the project ID, to choose one.",
  project_scope_forbidden: "This API key is limited to specific projects, so it can't create a new one. Name a project the key can use.",
  no_stages_to_run: "None of the requested stages runs in this pipeline. Choose stages the project has turned on.",
  source_not_reusable: "This run's earlier output can't be reused for a partial reprocess. Reprocess every stage instead.",
  missing_stage_artifacts: "This run is missing the earlier stage output needed to reprocess from there. Reprocess from an earlier stage or upload again.",
  organization_not_found: PUBLIC_ERROR_MESSAGES.organizationMissing,
  organization_forbidden: PUBLIC_ERROR_MESSAGES.forbidden,
  web_scope_required: PUBLIC_ERROR_MESSAGES.forbidden,
  mfa_required: "Your organization requires two-factor authentication. Set up an authenticator app or a passkey in Settings, Security.",
  organization_conflict: PUBLIC_ERROR_MESSAGES.conflict,
  slug_locked_by_sso: "Remove the organization’s SSO configuration before changing its slug.",
  user_already_in_org: "You already belong to an organization. Leave it before joining or creating another one.",
  personal_organization: PUBLIC_ERROR_MESSAGES.personalOrganization,
  membership_exists: PUBLIC_ERROR_MESSAGES.conflict,
  membership_forbidden: PUBLIC_ERROR_MESSAGES.forbidden,
  membership_not_found: PUBLIC_ERROR_MESSAGES.missing,
  last_owner: PUBLIC_ERROR_MESSAGES.lastOwner,
  ownership_transfer_required: PUBLIC_ERROR_MESSAGES.ownershipTransfer,
  user_not_found: PUBLIC_ERROR_MESSAGES.missing,
  conflict: PUBLIC_ERROR_MESSAGES.conflict,
  index_rebuild_required: "Vector retrieval requires rebuilding legacy indexes whose normalization is unknown. Open project settings to estimate an authorized rebuild.",
  policy_publication_unavailable: "Tightening privacy or PII policy over existing documents requires artifact fencing that this publication surface does not yet support. No settings or jobs were saved.",
  policy_override_weaker: "This request's privacy or PII settings are less strict than the project's. Leave them out to use the project's settings, or send settings at least as strict. No job was started.",
  policy_full_reprocess_required: "This run was processed under a less strict privacy or PII policy than the project's now. Reprocess its documents in full to apply the project's policy. No job was started.",
  project_policy_unreadable: "This project's privacy or PII settings include values this version of DocSlurp can't read, usually because a newer version saved them. They were left unchanged and no job was started. Try again in a few minutes; if this keeps happening, contact support.",
  pii_action_unavailable: "Blocking whole documents is not available right now: it turns on once every worker supports it. Choose another PII action, or try again shortly. No settings or jobs were saved.",
  settings_stale: "Project or search settings changed. Reload settings before saving.",
  project_settings_unreadable: "This project's settings were saved by a newer version and cannot be changed here. Try again shortly.",
  settings_idempotency_conflict: "This settings request ID was already used with different parameters. Reuse the original request, or start a new intentional publication.",
  settings_reprocess_consent_required: "This change queues existing-document work. Estimate it and explicitly confirm reprocessing before saving.",
  reindex_required: "This change alters how the project's search index is built, and the project already has indexed documents. Nothing was saved. Apply it with the reindex command (POST /v1/projects/{projectId}/reindex) or resend it with apply: \"reindex\" to re-index the existing documents.",
  uploads_in_progress: "Uploads are still processing in this project. Wait for them to finish, then apply this change (it re-indexes them with the rest).",
  privacy_mode_violation: "This project's privacy mode doesn't allow that setting. A restricted privacy mode needs local models (a local embedding profile).",
  estimate_stale: "The re-index work or its price changed since the estimate. Nothing was saved. Estimate again (POST /v1/projects/{projectId}/reindex/estimate or /estimate) and retry with the new signature.",
  payload_too_large: PUBLIC_ERROR_MESSAGES.tooLarge,
  rate_limited: PUBLIC_ERROR_MESSAGES.rateLimit,
  spend_limit_exceeded: PUBLIC_ERROR_MESSAGES.spendLimit,
  search_limit_exceeded: PUBLIC_ERROR_MESSAGES.searchLimit,
  daily_page_limit: PUBLIC_ERROR_MESSAGES.dailyPageLimit,
  ip_temporarily_blocked: PUBLIC_ERROR_MESSAGES.ipBlocked,
  session_required: PUBLIC_ERROR_MESSAGES.sessionRequired,
  unsupported_type: PUBLIC_ERROR_MESSAGES.unsupportedType,
  remote_format_disabled: "This remote file requires complex-format parsing, which is disabled on this deployment. Upload the file directly, or ask an administrator to enable complex remote formats.",
  idempotency_in_flight: "A request with this Idempotency-Key is still being processed. Retry shortly with the same key.",
  invalid_idempotency_key: "The Idempotency-Key header must be 1-255 printable ASCII characters without spaces.",
  idempotency_key_reused: "This Idempotency-Key was already used for a different request or credential. Use a new key for a different request.",
  upload_session_closed: "The upload session for this Idempotency-Key can no longer take files (failed or aborted). Create a new session with a new Idempotency-Key.",
  upload_session_busy: "Uploads are busy. Retry the same request shortly.",
  upload_object_missing: "No stored object was found for this file. Upload its bytes to the file's upload target, then complete it again.",
  upload_parts_incomplete: "This file's uploaded parts are missing or have the wrong size. Upload the missing parts, then complete it again.",
  file_too_large: PUBLIC_ERROR_MESSAGES.tooLarge,
  unreadable_source: PUBLIC_ERROR_MESSAGES.unreadableSource,
  empty_file: "This file is empty (no content, or only a byte-order mark), so there is nothing to ingest. Upload a file with content.",
  unverified_size: "This file's stored size could not be verified, so it was not ingested. Upload it again.",
  intake_reconciliation_required: "An earlier request with this Idempotency-Key started a website crawl but did not finish, and whether it created a run is unknown. Check the project's recent runs before retrying; to ingest again, send a new Idempotency-Key.",
  quarantine_rescan_required: PARSE_SOURCE_RESCAN_MESSAGE,
  upload_storage_unavailable: "Upload storage is temporarily unavailable. Retry the same request shortly.",
  payment_required: PUBLIC_ERROR_MESSAGES.creditExhausted,
  credit_exhausted: PUBLIC_ERROR_MESSAGES.creditExhausted,
  project_budget_paused: PUBLIC_ERROR_MESSAGES.budgetPaused,
  org_budget_paused: PUBLIC_ERROR_MESSAGES.budgetPaused,
  minimum_credit_required: PUBLIC_ERROR_MESSAGES.creditExhausted,
  plan_not_entitled: PUBLIC_ERROR_MESSAGES.planRequired,
  chat_disabled: PUBLIC_ERROR_MESSAGES.chatDisabled,
  chat_session_forbidden: "This conversation can't be continued with this request. Send the sessionToken returned with the previous answer, or start a new conversation.",
  client_key_projects_required: "This browser API key isn't limited to specific projects. Edit the key and choose the projects it may use (projectIds), then try again.",
  api_key_ip_not_allowed: "This API key can't be used from this IP address. Add the address or its range to the key's IP allowlist, or call from an allowed server.",
  client_key_origin_not_allowed: "This browser API key isn't allowed on this website. Add the site to the key's allowed websites (for example docs.example.com, or *.example.com for its subdomains), or call DocSlurp from your server with a server key.",
  model_not_allowed: PUBLIC_ERROR_MESSAGES.modelNotAllowed,
  speed_boost_unavailable: SPEED_BOOST_UNAVAILABLE_MESSAGE,
  chart_export_tier_unavailable: "That chart export tier isn’t available on this deployment. Leave the tier unset to use the deployment’s default, or turn chart export off.",
  chart_export_models_forbidden: "This project’s chart export tier is set below reading charts with AI. Ask a project editor to change it, or use an API key with the pipeline:billed-features scope.",
  quality_unavailable: "That quality isn’t available for this project on this deployment (its privacy mode, vision profile or a deployment switch rules it out). Choose ocr or native, or leave quality unset.",
  visuals_unavailable: "That visuals setting isn’t available for this project on this deployment (its privacy mode or a deployment switch rules it out). Choose a lower rung, or leave visuals unset for the default.",
  quality_smart_forbidden: "This project’s extraction option is set below vision. Ask a project editor to change it, or use an API key with the pipeline:billed-features scope.",
  extraction_config_conflict: "The request sets visuals and a deprecated chart or figures field to different values. Send visuals only.",
  summary_tree_unavailable: "The summary tree isn’t available on this deployment.",
  summary_tree_requires_vectors: SUMMARY_TREE_REQUIRES_VECTORS_MESSAGE,
  summary_tree_summarize_locked: SUMMARY_TREE_SUMMARIZE_LOCKED_MESSAGE,
  summary_tree_unpriced: SUMMARY_TREE_UNPRICED_MESSAGE,
  summary_tree_backfill_cap_too_high: "That cost cap is above this deployment’s limit for one summary tree backfill. Start with a lower cap; another job continues where this one stops.",
  chat_deadline_exceeded: PUBLIC_ERROR_MESSAGES.chatDeadline,
  chat_tool_failed: PUBLIC_ERROR_MESSAGES.chatToolFailed,
  chat_capacity_unavailable: PUBLIC_ERROR_MESSAGES.chatCapacityUnavailable,
  invalid_search_scope: PUBLIC_ERROR_MESSAGES.searchScope,
  web_disabled: "Web tools are turned off for this server or project.",
  url_blocked: "This URL can't be fetched. Use a public HTTP or HTTPS address.",
  privacy_mode_blocked: "This project's privacy mode doesn't allow web tools.",
  extract_not_found: "Extract not found.",
  extract_expired: "This extract has expired and its files and outputs were deleted. Run the extract again to get new results.",
  retention_exceeds_cap: "retentionDays is longer than this deployment keeps extracts. Ask for fewer days; details.maxRetentionDays is the limit.",
  download_not_ready: "This extract's download isn't ready yet. Try again once the extract completes.",
  download_failed: "This extract's download couldn't be built. Contact support if this keeps happening.",
  unavailable: PUBLIC_ERROR_MESSAGES.unavailable,
  internal: PUBLIC_ERROR_MESSAGES.unexpected,
};

export function apiErrorCodeForStatus(status: number): ApiErrorCode {
  if (status === 400) return "invalid_request";
  if (status === 401) return "unauthorized";
  if (status === 402) return "payment_required";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 415) return "unsupported_type";
  if (status === 413) return "payload_too_large";
  if (status === 429) return "rate_limited";
  if (status === 503) return "unavailable";
  if (status >= 400 && status < 500) return "invalid_request";
  return "internal";
}

const SAFE_DETAIL_NUMBERS = ["retryAfterSeconds", "limit", "windowSeconds", "limitCents", "spentCents", "maxBytes", "availableCredits", "heldCredits", "chatReserveCredits", "maxRetentionDays", "requiredCredits"] as const;
const SAFE_DETAIL_LABELS = ["category", "policy", "spendKind", "action", "mode"] as const;

/**
 * Where a caller can lift a limit (`details.links` on 402 and 429 responses):
 * the billing page, its credit top-up section, its auto top-up section (only
 * while auto top-up is off), the API key's own limits and the docs for the
 * limit. There is no plan to upgrade: limits rise once an org buys credits. Hosted deployments only; self-hosted
 * servers have no billing and send none.
 */
export const API_ERROR_LINK_KEYS = ["billing", "buyCredits", "autoTopUp", "apiKeys", "docs"] as const;
export type ApiErrorLinkName = (typeof API_ERROR_LINK_KEYS)[number];
export type ApiErrorLinks = Partial<Record<ApiErrorLinkName, string>>;

/** Server-authored absolute http(s) URLs only; anything else is dropped. */
export function publicApiErrorLinks(value: unknown): ApiErrorLinks | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const links: ApiErrorLinks = {};
  for (const key of API_ERROR_LINK_KEYS) {
    const url = source[key];
    if (typeof url !== "string" || url.length > 300 || !/^https?:\/\/[^\s"'<>\\]+$/.test(url)) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") links[key] = url;
    } catch { /* not a URL */ }
  }
  return Object.keys(links).length ? links : undefined;
}

/**
 * Public copy for `code`, plus where to go next when the details carry links:
 * a rate limit points at the docs (every account shares one table), credit
 * errors at buying credits and auto top-up, budget errors at billing, API key limits at the key settings. Without links (self-hosted, or
 * no billing) it is the reviewed copy alone.
 */
/** Reviewed 415 copy for a request body of the wrong media type, keyed by the `details.policy` the server sets. */
const REQUEST_BODY_MEDIA_TYPE_COPY = {
  "request_body:json": "Send the request body as application/json.",
  "request_body:multipart": "Send the request body as multipart/form-data.",
  "request_body:form": "Send the request body as application/x-www-form-urlencoded.",
} as const;

/** The most documents one bulk document request (`POST /v1/documents/bulk`) may name. */
export const BULK_DOCUMENTS_MAX = 500;

export function publicApiErrorMessage(code: ApiErrorCode, details?: ApiErrorDetails): string {
  const base = API_ERROR_PUBLIC_MESSAGES[code];
  // A request body of a media type the endpoint does not read (details.policy names the one it does).
  if (code === "unsupported_type" && typeof details?.policy === "string" && details.policy in REQUEST_BODY_MEDIA_TYPE_COPY) {
    return REQUEST_BODY_MEDIA_TYPE_COPY[details.policy as keyof typeof REQUEST_BODY_MEDIA_TYPE_COPY];
  }
  // A caller canonical ID in a namespace the server reserves.
  // A bulk document request over the per-request limit (BULK_DOCUMENTS_MAX).
  if (code === "invalid_request" && details?.policy === "bulk_documents_limit") {
    return `A bulk document request can name at most ${BULK_DOCUMENTS_MAX} documents. Split larger batches into requests of ${BULK_DOCUMENTS_MAX} or fewer.`;
  }
  // A bulk delete that stopped part-way: details.deletedDocumentIds were deleted, details.remainingDocumentIds were not.
  if (details?.policy === "bulk_delete_partial") {
    return "Some of the documents were deleted before the request stopped; details lists which were deleted and which remain. Retry with the remaining documents.";
  }
  if (code === "invalid_request" && details?.policy === "canonical_id_reserved") {
    return "canonicalId values that start with docslurp:, that look like url: followed by a 64-character hex hash, or that are the version key of an earlier URL import in this project, are reserved for DocSlurp. Choose another canonicalId, or omit it.";
  }
  // A bulk upload body that did not arrive in time (slow links included): point at the direct-upload path.
  if (code === "invalid_request" && details?.directUpload) {
    return "The upload did not arrive in time. Upload large files, or files over slow connections, with a direct upload session (POST /v1/uploads/direct/sessions); the SDK and CLI do this automatically.";
  }
  // The fleet check behind pii_action_unavailable could not be answered (503, retryable), not a refusal.
  if (code === "pii_action_unavailable" && details?.policy === "check_unavailable") {
    return "Whether blocking whole documents is available could not be checked right now. Try again shortly. No settings or jobs were saved.";
  }
  // A deferred-indexing change whose documents need a full re-run (earlier results can't be reused), refused while the
  // worker fleet cannot run it as a new version (409), or while that can't be checked (503, retryable).
  if (details?.category === "full_rerun_workers_updating") {
    return "Some documents need a full re-run, which can start once every worker has updated. Try again in a few minutes. Nothing was changed.";
  }
  if (details?.category === "full_rerun_check_unavailable") {
    return "Whether the full re-run these documents need can start could not be checked right now. Try again shortly. Nothing was changed.";
  }
  // A deferred-indexing change whose earlier results can no longer be reused (retention removed them, for example).
  if (code === "conflict" && details?.category === "backfill_not_possible") {
    return "Earlier results for some documents can no longer be reused, so this change can't start for them. Index those documents in full instead. Nothing was changed.";
  }
  if (code === "project_not_found" && typeof details?.projectSlug === "string") {
    return `No project matching "${details.projectSlug}" was found. Pass a project ID, slug or name from this organization, or omit project to use the default project.`;
  }
  if (code === "reindex_required") {
    const reindex = publicReindexRequiredDetails(details?.reindex);
    if (!reindex) return base;
    const work = reindex.documents > 0 ? ` It re-indexes ${reindex.documents} document${reindex.documents === 1 ? "" : "s"} (${reindex.pages} page${reindex.pages === 1 ? "" : "s"})${reindex.credits ? `, about ${formatCreditRange(reindex.credits)} credits` : ""}.` : "";
    return `Locked index settings changed: ${reindex.lockedSettings.join(", ")}. ${base}${work}`;
  }
  const links = publicApiErrorLinks(details?.links);
  if (!links) return base;
  switch (code) {
    // Every account shares one rate-limit table, so the message never suggests buying credits to raise it.
    case "rate_limited":
      return links.docs ? `${base} Rate limits: ${links.docs}` : base;
    case "ip_temporarily_blocked":
      return links.docs ? `${base} Rate limits: ${links.docs}` : base;
    case "spend_limit_exceeded":
    case "search_limit_exceeded":
    case "daily_page_limit":
      return links.apiKeys ? `${base} Change the key's limits at ${links.apiKeys}.` : base;
    case "credit_exhausted":
    case "minimum_credit_required":
    case "payment_required":
      if (!links.buyCredits && !links.billing) return base;
      return `Your organization is out of credits. Buy credits at ${links.buyCredits ?? links.billing}`
        + (links.autoTopUp ? `, or turn on auto top-up at ${links.autoTopUp}.` : ".");
    case "project_budget_paused":
    case "org_budget_paused":
      return links.billing ? `${base} Review spend and budgets at ${links.billing}.` : base;
    default:
      return base;
  }
}

/** Reviewed validation metadata only. Never forward input, enum values or custom schema names. */
export function publicValidationIssue(value: unknown): Record<string, unknown> {
  const issue = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const safe: Record<string, unknown> = {
    path: Array.isArray(issue.path) ? issue.path.filter(part => typeof part === "string" || typeof part === "number").join(".") : typeof issue.path === "string" ? issue.path : "",
    message: PUBLIC_ERROR_MESSAGES.invalid,
    code: "invalid_value",
  };
  const types = ["string", "number", "boolean", "array", "object", "date", "bigint", "null"];
  const params = issue.params && typeof issue.params === "object" ? issue.params as Record<string, unknown> : {};
  if (safe.path === "slug" && (issue.code === RESERVED_ORGANIZATION_SLUG
    || (issue.code === "custom" && params.reason === RESERVED_ORGANIZATION_SLUG))) {
    safe.code = RESERVED_ORGANIZATION_SLUG;
    safe.message = RESERVED_ORGANIZATION_SLUG_MESSAGE;
  } else if (issue.code === "invalid_type" && typeof issue.expected === "string" && types.includes(issue.expected)) {
    safe.code = "invalid_type";
    safe.expected = issue.expected;
  } else if (issue.code === "too_small" || issue.code === "too_big") {
    const key = issue.code === "too_small" ? "minimum" : "maximum";
    if (typeof issue[key] === "number" && Number.isFinite(issue[key])) {
      safe.code = issue.code;
      safe[key] = issue[key];
      if (typeof issue.inclusive === "boolean") safe.inclusive = issue.inclusive;
      if (typeof issue.origin === "string" && types.includes(issue.origin)) safe.origin = issue.origin;
    }
  } else if (issue.code === "invalid_format" && ["email", "url", "uuid", "datetime", "date", "time", "duration", "ipv4", "ipv6"].includes(String(issue.format))) {
    safe.code = "invalid_format";
    safe.format = issue.format;
  }
  return safe;
}

/**
 * The only details that cross the boundary: validation field paths (issue text
 * may echo input), server-authored limit metadata, upgrade/billing `links` and
 * a failed chat turn's usage. Anything else is dropped.
 */
export function publicApiErrorDetails(details: unknown): ApiErrorDetails | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const source = details as Record<string, unknown>;
  const safe: ApiErrorDetails = {};
  if (Array.isArray(source.issues)) {
    safe.issues = source.issues.map(publicValidationIssue);
  }
  for (const key of SAFE_DETAIL_NUMBERS) {
    if (typeof source[key] === "number" && Number.isFinite(source[key])) safe[key] = source[key];
  }
  for (const key of SAFE_DETAIL_LABELS) {
    if (typeof source[key] === "string" && /^[\w:.-]{1,80}$/.test(source[key])) safe[key] = source[key];
  }
  // The slug a `project` value was looked up by (lowercase letters, digits and hyphens only).
  if (typeof source.projectSlug === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.projectSlug) && source.projectSlug.length <= 63) {
    safe.projectSlug = source.projectSlug;
  }
  const links = publicApiErrorLinks(source.links);
  if (links) safe.links = links;
  const reindex = publicReindexRequiredDetails(source.reindex);
  if (reindex) safe.reindex = reindex;
  const usage = publicChatTurnUsage(source.usage);
  if (usage) safe.usage = usage;
  const direct = source.directUpload;
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    const { createSession, maxFileBytes } = direct as Record<string, unknown>;
    if (typeof createSession === "string" && /^\/[\w/{}.-]{1,120}$/.test(createSession) && typeof maxFileBytes === "number" && Number.isFinite(maxFileBytes)) {
      safe.directUpload = { createSession, maxFileBytes };
    }
  }
  return Object.keys(safe).length ? safe : undefined;
}

/** Lockable settings (`REINDEX_SETTINGS` in config-change.ts; repeated here so this module stays leaf-level). */
const LOCKED_INDEX_SETTINGS: ReadonlySet<string> = new Set(["embedding", "chunkOverlap", "contextualChunkPreambles", "chunkPreamble", "vectorBackends", "embed", "indexVectors"]);

/**
 * A `reindex_required` refusal's `details.reindex`: the locked settings the change altered, the re-index work it
 * needs (documents, pages, credit range or null when billing is off), the estimate `signature` to confirm and the
 * reindex command's path. Server-computed; dropped unless every field has the expected shape.
 */
export type ReindexRequiredDetails = {
  lockedSettings: string[];
  documents: number;
  pages: number;
  credits: { low: number; high: number } | null;
  signature: string;
  reindexUrl: string;
};

function publicReindexRequiredDetails(value: unknown): ReindexRequiredDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const settings = source.lockedSettings;
  if (!Array.isArray(settings) || settings.length === 0 || !settings.every((name) => typeof name === "string" && LOCKED_INDEX_SETTINGS.has(name))) return undefined;
  const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!count(source.documents) || !count(source.pages)) return undefined;
  const credits = source.credits as { low?: unknown; high?: unknown } | null | undefined;
  if (credits !== null && !(credits && count(credits.low) && count(credits.high))) return undefined;
  if (typeof source.signature !== "string" || !/^[a-f0-9]{64}$/.test(source.signature)) return undefined;
  if (typeof source.reindexUrl !== "string" || !/^\/v1\/projects\/[\w.-]{1,120}\/reindex$/.test(source.reindexUrl)) return undefined;
  return {
    lockedSettings: [...settings] as string[],
    documents: source.documents as number,
    pages: source.pages as number,
    credits: credits ? { low: credits.low as number, high: credits.high as number } : null,
    signature: source.signature,
    reindexUrl: source.reindexUrl,
  };
}

function formatCreditRange(credits: { low: number; high: number }): string {
  const round = (n: number) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
  const [low, high] = [round(credits.low), round(credits.high)];
  return low === high ? String(low) : `${low}-${high}`;
}

const CHAT_TURN_USAGE_NUMBERS = ["creditCents", "refundedCreditCents", "chargedCreditCents"] as const;

/**
 * A failed chat turn's usage (`details.usage`): server-computed cost and
 * credits, and whether the credits were refunded. Dropped unless every field
 * has the expected type.
 */
function publicChatTurnUsage(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const usage = value as Record<string, unknown>;
  if (typeof usage.turnId !== "string" || !/^[\w-]{1,80}$/.test(usage.turnId)) return undefined;
  if (usage.outcome !== "open" && usage.outcome !== "delivered" && usage.outcome !== "failed") return undefined;
  if (typeof usage.refunded !== "boolean") return undefined;
  const safe: Record<string, unknown> = { turnId: usage.turnId, outcome: usage.outcome, refunded: usage.refunded };
  for (const key of CHAT_TURN_USAGE_NUMBERS) {
    const number = usage[key];
    if (typeof number !== "number" || !Number.isFinite(number)) return undefined;
    safe[key] = number;
  }
  // Optional: older hosts sent the provider cost; current hosts omit it (customers never see provider cost).
  if (usage.providerCostCents !== undefined) {
    if (typeof usage.providerCostCents !== "number" || !Number.isFinite(usage.providerCostCents)) return undefined;
    safe.providerCostCents = usage.providerCostCents;
  }
  return safe;
}

/**
 * Normalizes a route-authored error body into the public envelope, or returns
 * null when the body is not one (legacy shapes, OpenAI and protocol errors).
 */
export function publicApiErrorEnvelope(original: unknown, status: number, requestId?: string): { error: ApiErrorBody["error"] & { requestId?: string } } | null {
  if (!original || typeof original !== "object") return null;
  const error = (original as { error?: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const candidate = error as Record<string, unknown>;
  // OpenAI-compatible errors carry `type`/`param`; they are never rewritten here.
  if (typeof candidate.code !== "string" || typeof candidate.message !== "string" || "type" in candidate || "param" in candidate) return null;
  const code = isApiErrorCode(candidate.code) ? candidate.code : apiErrorCodeForStatus(status);
  const details = publicApiErrorDetails(candidate.details);
  return { error: { code, message: publicApiErrorMessage(code, details), ...(details ? { details } : {}), ...(requestId ? { requestId } : {}) } };
}
