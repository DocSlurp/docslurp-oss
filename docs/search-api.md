# Search and chat API

`POST /v1/search` (or `GET /v1/search` with query parameters) returns ranked passages with citations. It doesn't generate an answer. The response is `{results, sessionId, availability, noMatch, relevanceFloor, usage}`, plus `timings` and, for [on-demand indexing](deferred-indexing.md), `deferred` when present.

Each result has a `score` (rank-based, so the top hit is always near 1) and a `relevance` from 0 to 1: the strength of the match itself, the best of the embedding similarity (rescaled above the embedding model's unrelated-text baseline) and the share of query terms found in the passage. Unlike `score`, `relevance` does not depend on the other hits, so it is comparable across queries.

- `q` (required): the query, up to 16,000 characters.
- `project`: omit it, or pass `default`, for your organization's default project. Otherwise pass a project ID, slug or name: `Legal Contracts` and `legal-contracts` name the same project, and former slugs keep working. A value that matches none of your projects answers `404 project_not_found` naming the slug it looked for ([Projects](https://docslurp.io/docs/http#projects)).
- `limit`: an integer from 1 to 100.
- `minScore`: the relevance floor, 0 to 1 (default 0.1, or the project's retrieval default; `SEARCH_MIN_SCORE` sets the server default; 0 turns it off). Results with a lower raw `relevance` are dropped. When the project is searchable but search returns nothing, `results` is empty and the response carries `noMatch: true` with `relevanceFloor: {minScore, dropped}`. That is either because nothing cleared the floor (`dropped` > 0) or because nothing was retrieved at all, for example a filter that matches nothing (`dropped` is 0). A caller can use it to say "no good match" instead of answering from weak passages. `/v1/chat` does this automatically.
- Filters: `documentId`, `runId`, `filenameContains`, `pageFrom`, `pageTo`, `language`, `heading` (a heading path, segments separated by `/`), `dateFrom`/`dateTo` (ISO 8601, compared with when the passage was indexed), comma-separated `tags` or `mimeTypes`, and a spatial `geo` predicate ([geo search](geo-search.md); a JSON string on `GET`).
- Retrieval flags such as `rerank`, `hyde` or `graphExpansion`: anything you omit (including `limit`) uses the project's retrieval defaults, and anything you pass wins.

Search only returns each document's current version; older versions are archived for reading ([versions and retention](document-versions.md)). During a re-index after a config change, documents are served from their previous index until each is rebuilt ([config-change jobs](config-change-jobs.md)).

With the defaults, local reranking and parent-section retrieval are on, and graph expansion follows the project pipeline. Provider-backed steps (HyDE, query rewriting and decomposition, step-back, self-query) stay off unless the request or the project owner turns them on. Embedding the query can still use a provider; that usage is logged and reported in `usage`.

When `selfQuery` is enabled, `budget tag:finance` searches for `budget` within documents tagged `finance`. Tag labels are case sensitive; quote labels containing spaces, for example `budget tag:"Finance Team"`. Explicit caller `tags` filters take precedence over labels in the query. Consumed labels are excluded from retrieval text, reranking, relevance scoring and derived model prompts; diagnostics retain the original query. Malformed labels and queries containing only tag labels return HTTP 400.

## Search modes

Every search runs in one mode. Pass `mode` on `GET`/`POST /v1/search`, batches and `/v1/search/aggregate` (SDK `mode`, CLI `--mode`); the response's `mode` says which ran.

| `mode` | Runs | Key scope |
| --- | --- | --- |
| `keyword` | Keyword matching and the free BM25 rerank; no embedding or model call | `search:keyword` or higher |
| `hybrid` | Adds the query embedding and vector search | `search:hybrid` or higher |
| `deep` | Deep Search adds graph and community expansion, the hosted reranker, deferred pages and LLM query strategies the project or request turns on | `search:deep` |

Omitted, a search runs in the key's mode (sessions: `deep`). A mode above the key's scope runs at the key's mode. Keys can cap searches per mode with `searches` limits; see [rate limits](api-sdk.md#rate-limits-and-headers).

## Citation locators

Every citation (search results, `/v1/chat`, streamed chat citations, `/v1/chat/completions` extension data, Algolia-compatible hits) can carry `citation.locator`, a position inside the source keyed by `kind`:

| `kind` | Fields |
| --- | --- |
| `page` | `pageNumber`, `charStart`/`charEnd` (offsets in the page's extracted text), `boxes` (0 to 1 from the top-left) |
| `slide` | `slideNumber`, `slideCount`, `notes` (true for speaker notes), `title`, `boxes` |
| `sheet` | `sheetName`, `range` (A1, e.g. `B7:D8`; the whole table when exact source rows are unknown), `headerRow` |
| `media` | `media` (`audio` or `video`), `startSeconds`, `endSeconds`, `mode` (`said` or `shown`), `speaker`, `timing` (`word`, `segment` or `chunk`, the finest precision available), `frameSeconds` |
| `image` | `boxes` |

`locator` is `null` or absent for content indexed before locators existed and for sources with no finer position; re-index to get them. Recordings, decks and sheets have no meaningful page, so branch on `kind` instead of reading `pageNumber`. A locator carries at most 32 boxes. `GET /v1/documents/{id}` returns an optional `media` summary for audio and video: duration, word, speaker and segment counts, `timing`, `coverage`, `ingestCostCents`, `diarized`, and (when diarization was requested) `diarization` of `applied`, `skipped` or `failed` with a short `diarizationReason`.

## Partial results while files process

Search starts serving a document before its processing finishes. Once its text is chunked, keyword search covers it; vector search joins when indexing completes. Until every document in scope is ready, `availability.isPartial` is `true` and `availability.status` is `partial` (or `pending` when nothing is searchable yet). Chat responses (`/v1/chat`, the `docslurp` block of `/v1/chat/completions`) carry the same `availability` object.

| Field | Meaning |
| --- | --- |
| `status` | `empty`, `pending`, `partial` or `complete` |
| `isPartial` | `true` while documents in scope are still processing |
| `keywordOnly` | `true` when some searchable documents have keyword results only (no vectors yet) |
| `coverage.searchableDocuments` / `coverage.totalDocuments` | Documents search covered / documents in scope |
| `coverage.indexedDocuments` | Fully indexed documents (keyword and vector) |
| `coverage.keywordOnlyDocuments` | Documents served by keyword search ahead of vector indexing |
| `coverage.pageOnlyDocuments` | Documents served from page text only (progressive page indexing) |
| `coverage.inProgressDocuments` | Documents still processing |
| `coverage.searchablePages` / `coverage.totalPages` | Pages search covered / pages in scope |
| `message` | A sentence such as "Searching 31 of 48 pages (3 of 5 documents); 2 documents still processing, 1 keyword-only until vector indexing finishes." |

A replacement version (reprocess or re-upload) never serves early: the previous version keeps answering until the new one completes and replaces it in one step. Failed, cancelled and PII-blocked documents are never served. Responses with partial coverage aren't cached. Self-hosters can turn early keyword search off with `SEARCH_EARLY_LEXICAL=0`; it is on by default outside production.

Chunks reach keyword search once the embed stage has written every chunk row of a document and stamped it keyword-searchable. By default the worker does this after the embedding calls finish; set the worker variable `DOCSLURP_EARLY_LEXICAL_CHUNKS=on` (exact value, default off) to write the chunks before embedding starts, so a document is keyword-searchable for the duration of embedding. Serving is governed separately by the server's `SEARCH_EARLY_LEXICAL`, so both must allow it. When a failed document is retried, or embed re-runs, its previous marker is lifted until the replacement chunks are complete, and chunk rows left over from an attempt that produced more chunks are removed.

With `DOCSLURP_EARLY_LEXICAL_INDEX=on` as well (exact value, default off; needs the `lexical_index_key` migration), the worker also writes those chunks to the project's LanceDB table before embedding, as rows without vectors, and records the run and embedding space on the document. Vector search skips such rows; the index stage fills the vectors in place. A document whose text rows are recorded is served by LanceDB keyword search; one without the record is served as before. If the write fails the document is still processed and only that record is missing. Any retry that rewrites the chunks lifts the record until that attempt's own rows commit. Turn the switch on only after every worker runs a build that has it.

## Aggregate search

`POST /v1/search/aggregate` searches several projects at once (`projects`: IDs, slugs or names; empty means every project the caller can search, up to `maxProjects`) and merges their citations. It needs a search scope and takes `mode` like `POST /v1/search`. It uses the same defaults as `POST /v1/search`: provider-backed steps (`hyde`, `queryRewrite`, `queryDecompose`, `stepback`, `selfQuery`) stay off unless the request turns them on. When turned on they call a model, are billed to the project's organization and run only in `deep` mode (a `search:deep` key), as on `POST /v1/search`.

`generateAnswer` (default `false`) also writes one answer over the merged citations with a model, billed as a chat answer:

- An API key must be a server key with both `search` and `chat`. A browser key, or a key without `chat`, gets 403 `forbidden` before any search runs.
- The request counts against the caller's chat rate limit and chat concurrency as well as search, and the key's chat output cap applies to the answer.
- The answered projects must belong to one organization, which the answer is billed to. Otherwise the request gets 400 `invalid_request`; list one organization's projects, or search across organizations with `generateAnswer: false`.
- Spend limits are checked before the model call, and the call is recorded as an `aggregate-rag-answer` usage event.
- If chat is turned off in any answered project, or no project is accessible, the request still succeeds (200) with `answer: null`, the citations and a warning. No model is called.

## Keyword fan-out

`q` may be an array of keyword queries instead of one string. The search runs in keyword mode: one BM25 query per item, in parallel, under one search's scope, filters and admission slot. The lists are fused by reciprocal rank into one ranked `results` list, capped at `limit`:

```json
{
  "q": ["export controls", "compliance training", "licence waived", "\"sales opportunities\""],
  "project": "board-materials",
  "limit": 20
}
```

- **Up to 100 queries**, each 1–1,000 characters and 16,000 characters in total. At most 8 may use "quoted phrases" or `-negation`: those run as full-text queries on the Postgres keyword path instead of the BM25 index.
- **Mode:** `mode` must be `keyword` or omitted. Any other mode returns 400.
- **Ranking:** each chunk is scored for the relevance floor against the queries that found it, not the joined text. Rerank and MMR are off for a fan-out, so the fused order stands. Each query fetches a share of the candidates (about 1,000 in all; at least 10 per query). Documents still being indexed are searched per query too.
- **Batches:** a batch may hold at most 100 fan-out queries across all its items.
- **Chat:** the chat agent's search tool sends an array `q` as one query with the items joined, so a chat turn stays one search per query.
- **Results:** each result carries `matchedQueries`, the indexes into `q` of the queries it matched. The response also adds `keywordQueries`: each query as sent and how many chunks it matched before fusion. Duplicate queries run once and count under every index they appear at.
- **Cost and limits:** each query counts as one keyword search, for billing and for the key's keyword search limit. The limit counts the whole fan-out at once: a request with 50 queries is admitted only when every window of the key's keyword limit has room for all 50, and a refused request counts nothing.
- **Speed:** the scope, eligibility and project settings resolve once per search. A warm fan-out of 100 queries issues the same single SQL read as one keyword search, and up to `SEARCH_KEYWORD_FANOUT_CONCURRENCY` (default 16) BM25 queries run at once. Queries that run on Postgres instead (phrases, negation, fallbacks) share `SEARCH_KEYWORD_FANOUT_POSTGRES_CONCURRENCY` (default 4) slots across the whole process.

The array form also works inside a batch item (`queries: [{ q: [...] }]`).

## Batch retrieval

`POST /v1/search` accepts either a single `{ q, ...filters }` input or a batch of search input objects. Supply exactly one form; batch project and filter options belong inside each query:

```json
{
  "queries": [
    {"q": "support hours", "limit": 3},
    {"q": "Hush-200 shipments", "project": "board-materials", "tags": "finance"}
  ],
  "concurrency": 4
}
```

The batch contains 1–20 queries; concurrency is an integer from 1 to 8, defaulting to 4 (inside chat, the turn's `agent.searchConcurrency` caps it). The entire envelope is validated before any retrieval starts. The response is `{results: [...]}`, preserving query order even when requests complete out of order. Each result is either `{ok: true, data}`, where `data` is a full search response, or `{ok: false, error: {code, message, status}}`. A valid batch returns HTTP 200 even when individual items fail. Invalid envelopes return HTTP 400.

Every item independently checks the API key's search scope and organization/project access. Item error codes include `FORBIDDEN` (403), `PROJECT_NOT_FOUND` (404), `SEARCH_LIMIT_EXCEEDED` (429, the key's limit for the item's mode), `INVALID_SEARCH_SCOPE` (400), `INVALID_RETRIEVAL_QUERY` (400), `SEARCH_FAILED` (500), and `SEARCH_UNAVAILABLE` (503, the process-wide search limit is full; retry shortly), and `SEARCH_USAGE_UNRECORDED` (503, the item was not run because the usage of its batched embedding could not be recorded; retry shortly). Unexpected internal errors are sanitized. Disconnecting prevents queued retrieval from starting; in-flight retrieval may finish and record usage. Unstarted items carry `REQUEST_ABORTED` (499) if a response remains deliverable.

## Streaming search

`POST /v1/search/stream` (or `GET /v1/search/stream` with query parameters) runs the same search as `POST /v1/search` and reports it as Server-Sent Events. Each retrieval leg's hits are sent the moment the leg finishes, so a client can show passages while slower legs, fusion and reranking are still running. It takes the fields of a single `POST /v1/search` request (no `queries` batch) plus `stats`. It needs the same key scopes as `/v1/search`, and the search is billed the same.

Each event has an SSE `event:` name equal to its `type`, an `id:` equal to `seq`, and a JSON `data:` body. Every body also carries `searchId` (the same on all events of one stream), `seq` (0-based, increasing) and `elapsedMs` (since the server accepted the request).

| Event | Meaning |
| --- | --- |
| `search.started` | First event: `protocol`, `projectId`, and `cached` (a recent identical answer was reused; `search.results` follows at once with no hits). |
| `search.phase` | Sent only when the request sets `stats`. A step that is not a retrieval leg took `stats.ms`: `queue`, `setup`, `plan`, `prepare`, `embed`, `retrieve`, `fuse`, `rerank` or `finalize`. `subSearch` is set for a sub-search of decomposition, step-back or multi-hop. |
| `search.hits` | One leg landed: `leg` (`lexical`, `vector`, `graph`, `community`, `progressive-page`, `completed-page` or `deferred`), its `hits` best first (each `{id, legRank, result?}`), `truncated` when the leg found more than `limit` or the stream reached its cap on hit bodies, and `stats` when requested. |
| `search.results` | The answer: `ids` in final rank order and `response`, exactly the body `POST /v1/search` returns. |
| `search.error` | The search failed after the stream opened: `error: {code, message, status}`. Nothing follows it. |
| `search.done` | Last event: `sessionId`, `resultCount`, and `timings` (phase times of the whole search) when `stats` is set. |

Ordering and content guarantees:

- `search.started` is first. `search.phase` and `search.hits` follow in completion order, which is not rank order: a fast keyword leg can land before the vector leg, and a leg that finds nothing sends an empty `hits`.
- A hit body (`result`) is sent the first time its `id` appears on the stream. When a later leg or sub-search finds the same passage, its hit carries only `id` and `legRank`; keep the earlier body and add the leg. A stream sends at most three times `limit` distinct hit bodies.
- `id` is stable across legs and equals the matching entry of `search.results.ids`. It includes the retrieval stage for page-level results (page text, map nodes, page images), so a page hit and a chunk hit of the same document never share an id.
- Hits are provisional. A hit's `score` is the leg's own score, not the final one, and provisional hits can include rows that the final ranking drops or merges. The final list can also add or reorder passages. Only `search.results` is the answer.
- `search.results` comes before `search.done`. A request that is refused before the stream opens (authentication, scope, validation, rate limit) gets an ordinary JSON error response with its HTTP status, not an event stream.
- Unknown event types and fields may be added; ignore what you don't recognize.
- While a search is quiet the server sends `: keepalive` comment lines. They carry no event; ignore them. The final frame carries a `retry:` field.
- `availability` in the final body reports indexing coverage. The stream does not wait for indexing to finish; re-run the search to refresh results while documents are still being indexed.

Set `stats: true` for `search.phase` events, per-leg milliseconds and candidate counts, timeout flags and `timings` on `search.done`. Without it those are omitted. Every event carries `elapsedMs`, milliseconds since the server accepted the request.

A search is billed once it has produced hits, even if the client disconnects or the search then fails: passages already sent are billed once, at the rate of the search mode (a failed search is charged without its LLM query-strategy surcharge, which cannot be known). A search that fails before the first hits event is not billed and answers with the same HTTP error as `POST /v1/search`, with or without `stats`. `search.results` carries the whole response in one frame, which can be large: SDK and CLI accept frames up to 32 MiB on this stream, so a hand-written parser should not cap frames at 1 MiB. So fall back to `POST /v1/search` (it returns the same final body) only when the stream never started: HTTP 404, 405, 406 or 501, a 2xx response that is not `text/event-stream`, or a connection failure before any response. After the first event has arrived, a dropped connection or a stream that ends without `search.results` is an error: do not run a second search, show the failure and let the user retry. A drop after `search.results` still leaves you with the answer. The [SDK](https://docslurp.io/docs/packages/sdk) and [CLI](https://docslurp.io/docs/packages/cli) follow this rule.

`GET /v1/search/stream` exists for clients that can only open an `EventSource`. After `search.done` or `search.error` the server closes the stream, and an `EventSource` that is not closed reconnects and runs the search again, billed again. Call `close()` on those two events. A request that carries a `Last-Event-ID` header is such a reconnect: the server cannot resume a finished or broken stream and re-running would bill again, so it answers `204 No Content` (which makes `EventSource` stop reconnecting) before doing any search work. Send no `Last-Event-ID` on a first request; the SDK, CLI and dashboard never do. A GET with a signed-in cookie session (not an API key) must be same-origin; the browser has to send `Sec-Fetch-Site: same-origin` or an `Origin` of the app itself, otherwise the request is refused.

```bash
curl -N https://docslurp.io/v1/search/stream \
  -H "Authorization: Bearer $DOCSLURP_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -d '{"q": "Where are our chips right now?", "stats": true}'
```

```ts
import { createDocSlurpClient, mergeSearchStream, emptySearchStreamView } from "@docslurp/sdk";

const client = createDocSlurpClient();
const stream = client.searchStream({ q: "Where are our chips right now?", stats: true });

let view = emptySearchStreamView();
for await (const event of stream) {
  view = mergeSearchStream(view, event); // provisional hits, deduplicated across legs
  render(view.hits, { final: view.final });
}
const response = await stream.response; // the POST /v1/search body
```

## Errors

Every error from the native JSON API (`/v1/*`, including authentication, rate limits, CORS and request-size rejections) answers with one envelope:

```json
{"error": {"code": "invalid_request", "message": "Please check the information you entered and try again.", "details": {"issues": [{"path": "queries.0.q", "message": "...", "code": "invalid_value"}]}, "requestId": "req_123"}}
```

`code` is a closed set you can branch on:

- Request and access: `invalid_request`, `unauthorized`, `forbidden`, `not_found`, `project_not_found`, `conflict`, `payload_too_large`, `session_required`, `mfa_required`, `REAUTH_REQUIRED` (a sensitive account action needs you to sign in again), `api_key_ip_not_allowed`, `client_key_projects_required`, `client_key_origin_not_allowed`, `invalid_search_scope`, `chat_disabled`, `chat_session_forbidden`, `model_not_allowed`, `speed_boost_unavailable`, `chat_tool_failed` (HTTP 424: a required tool failed and the task is blocked), `chat_deadline_exceeded` (HTTP 424: a search-agent model/turn deadline was reached, even if partial text was streamed).
- Limits: `rate_limited`, `spend_limit_exceeded`, `search_limit_exceeded`, `daily_page_limit`, `ip_temporarily_blocked`, `chat_capacity_unavailable` (HTTP 503: chat turns in progress couldn't be counted, so the turn was refused; retry after `Retry-After`).
- Billing: `payment_required`, `credit_exhausted`, `project_budget_paused`, `org_budget_paused`, `minimum_credit_required`, `plan_not_entitled`.
- Uploads and extracts: `unsupported_type`, `remote_format_disabled`, `file_too_large`, `unreadable_source`, `extract_not_found`, `extract_expired`, `retention_exceeds_cap`, `download_not_ready`, `download_failed`.
- Web tools and privacy: `web_disabled`, `web_scope_required`, `url_blocked`, `privacy_mode_blocked`.
- Projects and runs: `project_forbidden`, `project_scope_forbidden` (a key limited to specific projects tried to create one), `no_stages_to_run`, `source_not_reusable` and `missing_stage_artifacts` (a reprocess the source run can't satisfy), `summary_tree_unavailable`, `summary_tree_unpriced`, `summary_tree_requires_vectors` and `summary_tree_summarize_locked` (the project's summary tree can't be turned on: the deployment doesn't build trees, it charges for work but has no price for the tree, the project doesn't index vectors, or its template keeps document summaries off), `summary_tree_backfill_cap_too_high` (a backfill's `maxCostCents` is above the deployment's limit for one job).
- Organizations: `organization_not_found`, `organization_forbidden`, `organization_conflict`, `personal_organization`, `membership_exists`, `membership_forbidden`, `membership_not_found`, `last_owner`, `ownership_transfer_required`, `user_not_found`.
- Admin billing: `credit_request_rejected`, `credit_reconciliation_required`, `idempotency_conflict`.
- Anything else: `unavailable` and `internal`.

`message` is reviewed copy for people and may change. `details` is optional and holds only `issues` (the request fields that failed validation) and limit metadata: `retryAfterSeconds`, `category`, `policy`, `limitCents`, `spentCents` on 429s, and `maxBytes` (with `directUpload` on multipart uploads) on 413s. Rate-limit responses also keep `Retry-After`, `RateLimit-Policy` and `RateLimit`. Quote `requestId` in support requests. The SDK exposes `DocSlurpApiError.code` and `.requestId`. Per-item batch errors inside a successful `200` keep their own `{code, message, status}` shape (above).

Protocol surfaces keep the shapes their clients already parse: the OpenAI-compatible `/v1/chat/completions` and `/v1/models`, the MCP endpoint (`/v1/mcp`, JSON-RPC), OAuth (`/oauth/mcp/*`), the search compatibility adapters (`/compat/*`) and the Stripe webhook.

## Grounded chat

`POST /v1/chat` is the canonical project chat endpoint. Send `{q, project?, sessionId?, sessionToken?, tier?, reasoning?, speedBoost?, retrieval?, filters?, agent?}` (`sessionToken`: browser keys only, see [conversations](#conversations); `speedBoost`: see [speed boost](openrouter-nitro.md)); an omitted `project` means your organization's default project (`project` takes an ID, slug or name). `sessionId` is a nonempty string of at most 256 characters; unknown fields are rejected, and all fields are checked before model calls. The response is `{id, sessionId, sessionToken?, searchSessionId, answer, finishReason?, citations, evidenceSpans, availability, usage, runtime, debug}`.

`filters` narrows retrieval: `documentIds` (up to 50), `mimeTypes` (up to 24), `tags`, `dateFrom`/`dateTo` (`YYYY-MM-DD`, indexed on or after / on or before that UTC day) and `geo`. Any filter sends the turn down the [direct-answer](#direct-answers) path so the filter is guaranteed to apply.

**Streaming.** `POST /v1/chat/stream` takes the same JSON body as `POST /v1/chat` (so the question never sits in a URL); `GET /v1/chat/stream` takes `q`, `project`, `sessionId`, `tier`, `reasoning`, `speedBoost` and `filters` (URL-encoded JSON, up to 16,384 characters) as query parameters for clients that can only open an `EventSource`. Both answer with server-sent events: `status` (`{stage, message}`), then `delta` events (`{text}`, the answer as the model writes it; concatenated in order they are the answer), then `message` (the full `/v1/chat` response, whose `answer` is authoritative), then `done` (`{id, sessionId, sessionToken?, searchSessionId}`). A client that ignores `delta` still gets the whole answer in `message`. If generation fails after a `delta` was sent, the stream ends without `message` or `done` (the SDK's `chatStream` throws): the server never switches to another model or a fallback answer mid-stream, so deltas are never a mix of two answers. Discard the partial text and retry. A failure before the first `delta` can still be answered by a fallback model. When output moderation applies (browser keys with `CHAT_OUTPUT_MODERATION` set), the moderated answer arrives as one `delta` after the check. The stream does not take `retrieval` or `agent`. The SDK's `chatStream` reads it. `POST /v1/chat` is the non-streaming fallback.

### Tier

Callers choose a chat **tier**, never a backend model or provider. DocSlurp manages the model behind each tier and may change it as models and prices move; usage events, traces and logs record the model that answered.

| `tier` | Use it for |
| --- | --- |
| `fastest` (default) | Quick, short answers for everyday questions (the quickest tier). |
| `balanced` | Fast, thorough answers for analysis and comparisons. |
| `smart` | Complex reasoning and detailed answers (the slowest and most expensive tier). |

Use `fastest` for Standard, `balanced` for Balanced or `smart` for Reasoning. Omit `tier` for the project default (`fastest`). Responses report the tier that answered in `debug.model` (`"fastest"`, `"balanced"` or `"smart"`; if the answering model failed over, the tier of the model that answered), never a backend model id. A request that names a backend model (`model`, a vendor id, an `llm://` URI) gets HTTP 400 `model_not_allowed` with a message naming the tiers; the value is not echoed. The same check applies to `/v1/chat/stream` (before the stream opens), the dashboard chat routes, MCP `chat` and `/v1/chat/completions` (`docslurp.tier`). A project's tier mapping can only be changed by DocSlurp operators.

`speedBoost: true` runs the tier on faster, speed-boosted routing at the speed-boost rate ([speed boost](openrouter-nitro.md)). Only `balanced` has a fast route today; Speed boost on another tier answers HTTP 400 `speed_boost_unavailable` naming the tiers that support it.

Operator evaluations (self-hosted deployments): `DOCSLURP_CHAT_EVAL_MODELS` lists extra OpenRouter ids (comma-separated; `:free` suffixes allowed). Only platform admins may name a backend `model` on a chat request, catalog or eval, and only from a browser session whose verified email is in `ADMIN_EMAILS`: an admin's API key chooses tiers like any programmatic caller. For an evaluation account that should not be a platform admin, list its organization in `DOCSLURP_CHAT_EVAL_ORG_IDS`: a turn whose project is owned by a listed organization may then name models and use the full `agent` limit range, from a session or a server API key (never a client key). The project's owning organization decides, not the caller's memberships. When the configuration loads, the server logs and drops ids that match the Pro/Ultra prohibition, ids without a verified price in `packages/shared/src/chat-model-prices.ts`, and ids whose output price is $50 per million tokens or more. An eval model answers on its own and keeps raw `debug` model fields; it never fails over. Platform admins set a project's tier mapping with `PUT /v1/admin/projects/:projectId/managed-models` (`{"chat": {"smart": "<catalog id>"}}`) from a browser session; API keys are refused.

### Reasoning

Chat answers with reasoning off by default: each model runs at its lowest verified reasoning setting, the fastest answer. For long, multi-part questions you can ask for more with `reasoning`: `none` (default), `minimal`, `low`, `medium` or `high`. More reasoning adds latency and output tokens; a chat answer counts once more per 100,000 total tokens. It applies to the answering model only: query rewrites, HyDE and other search helpers always run at the floor. On `POST /v1/chat/completions` send it as `docslurp.reasoning`.

### Direct answers

By default a `/v1/chat` turn runs the search agent: the model decides which project tools to call (search, web, settings) before it answers. That is the most thorough path, but it costs extra model steps before the first answer token. For a quick cited answer, such as an "Ask" box in a docs search palette, turn the agent off for the request:

- `/v1/chat`: send `agent: {tools: false}`. The turn does one retrieval and one model call, the same path a request with type, tag or date `filters` takes. The step and tool-call limits do not apply, and the response has no agent `debug` fields.
- `/v1/chat/completions`: send the standard `tool_choice: "none"`. `"auto"` (the default) keeps the agent. Streaming works the same either way. DocSlurp runs its own project tools, so client-defined `tools` and other `tool_choice` forms (`"required"`, a named function, `allowed_tools`) are rejected with HTTP 400 and `error.param` naming the field.

Retrieval overrides also shrink the prompt. `retrieval.parentRetrieval: false` cites the matched chunks without attaching each hit's whole parent page text. That cuts prompt tokens and retrieval time on long pages, at the cost of less surrounding context. `/v1/chat` takes `retrieval` directly. `/v1/chat/completions` takes the same object under the `docslurp` request extension (`extra_body` in the OpenAI SDKs):

```bash
curl -N https://docslurp.io/v1/chat/completions \
  -H "Authorization: Bearer $DOCSLURP_API_KEY" -H "Content-Type: application/json" \
  -d '{"model": "project:default", "stream": true, "tool_choice": "none",
       "docslurp": {"retrieval": {"parentRetrieval": false, "resultCount": 6}},
       "messages": [{"role": "user", "content": "How do I rotate an API key?"}]}'
```

`retrieval` accepts `candidateDepth`, `resultOrder`, `resultCount` (1–12), `useHyDE`, `useRerank`, `useMmr`, `mmrLambda`, `iterativeMultiHop`, `enableGraphExpansion`, `enableCommunityExpansion`, `graphHops` and `parentRetrieval`. Any retrieval override answers from retrieved passages rather than the project's whole-corpus chat mode. Project defaults stay as they are.

### Agent limits

When the search agent answers (the default for `/v1/chat` with `DOCSLURP_PUBLIC_CHAT_AGENT_ENABLED` on, no document, type, tag, date or `geo` filters, and an API key that also has the `search:deep` scope; a `chat`-only key always gets a direct answer), `agent` bounds that turn:

| Field | Default | Range | Meaning |
|---|---|---|---|
| `maxSteps` | 8 | 1–12 | Model calls in the loop. Unless you set it, the agent gets 4 calls and continues past them, up to 8, only while each search adds new evidence and the turn has used under 150,000 input tokens; set `maxSteps` for a fixed budget. The last one runs with tools disabled and is told to answer, so the agent always ends with an answer. When no earlier step called a tool (always with `maxSteps: 1`), that step is sent without tool definitions. Tool-call markup a model writes as text is never included in the answer. |
| `maxToolCalls` | 16 | 1–24 | Tool calls across the turn. Later calls get `{error, code: "tool_call_limit", limitReached: true}` instead of running. |
| `searchConcurrency` | 6 | 1–8 | Upper bound on the search tool's parallel `queries`, and the value it uses when the model omits `concurrency`. |
| `tools` | `true` | boolean | `false` skips the agent for a [direct answer](#direct-answers). |
| `web` | project setting | boolean | `false` removes `webSearch` and `webFetch` from the turn. Omitted or `true` offers them only when the deployment (`WEB_TOOLS_ENABLED`, `WEB_TOOLS_CHAT_ENABLED`), the project's `pipeline.webTools`, its privacy mode and the key's scopes allow them; a request cannot turn them on past those. |

#### Settings suggestions are app-only

Settings suggestions, settings proposals with **Apply**, and search settings changed by a chat message ("turn on reranking") are features of the DocSlurp app's signed-in chat. They are not part of the API. API keys of any type (server and publishable), the OpenAI-compatible endpoint, MCP and the SDK never get the `getProjectSettings` or `proposeProjectSettings` tools, suggestions mode, or settings changes from messages, so a product built on DocSlurp cannot expose them to its own users. `agent.suggestions` is accepted and ignored, and `debug.modes.suggestions` is always `false`. To change project settings (name, slug, `systemPrompt`, `pipeline`, budget, retention) from your own code, use `PATCH /v1/projects/:id` with a server key that has `projects:manage`. Search and chat settings (`PATCH /v1/projects/:id/search-settings`: retrieval defaults, chat instructions, answer style, citations) take the same server key with `projects:manage`; the key owner must be able to edit the project. Browser keys and OAuth tokens can't change them. These are project defaults: a key that turns on a provider-backed retrieval step (for example `retrievalDefaults.queryRewrite` or the hosted reranker) turns it on for every caller of the project, including browser keys, and that spend is billed to the project's organization. See [Project settings from chat](agent-project-settings.md).

Settings are configuration, not document evidence, so the agent never attaches a `[n]` citation to a statement about them. Answers also never include visible self-corrections: the agent works calculations out before it writes.

A caller who stops a turn (Stop in the app, or a client disconnect) is recorded as a cancelled outcome, not a failure: telemetry logs it at INFO and the spans carry `docslurp.outcome=cancelled` (the agent span's `docslurp.chat.stop_reason` is `cancelled`) instead of an `ERROR` status. Timeouts and deadline stops remain errors.

`agent.web` is set per request on `POST /v1/chat` (and the SDK's `chat`). It is not available on `GET /v1/chat/stream`, the MCP `chat` tool or `/v1/chat/completions`, which use the project's web setting.

```bash
curl -sS -X POST "$DOCSLURP_URL/v1/chat" -H "Authorization: Bearer $DOCSLURP_API_KEY" -H "Content-Type: application/json" \
  -d '{"q": "Why can'"'"'t I find the Q3 renewal terms?", "agent": {"web": false}}'
```

The defaults come from a 51-case production eval (2026-10-21): at 4 steps, 25–37% of turns ran out of steps or tool calls; at 8/16/6 correctness rose from about 0.79 to 0.86–0.92 across three models, and 12/24/8 added nothing. The [turn deadline](#turn-deadline) still bounds wall-clock time, so higher step limits cannot make a turn slower than the deadline.

Platform admins, and turns in a `DOCSLURP_CHAT_EVAL_ORG_IDS` organization's project, can use the full range. For everyone else, a value above the default is lowered to the default and listed in `debug.limits.clamped`; lower values apply as sent. Out-of-range values or unknown fields return HTTP 400 `invalid_request`.

Agent responses add these `debug` fields (other turns omit them):

| Field | Meaning |
|---|---|
| `requestedModel` | The `model` you sent, or `null` |
| `resolvedModel` | The `model` field of OpenRouter's last response (the routed build, for example `deepseek/deepseek-v4.1-flash-20261017` behind the `deepseek/deepseek-v4.1-flash` alias), falling back to the SDK's response model id |
| `resolvedProvider` | The upstream provider OpenRouter routed to, when it reports one |
| `steps` | Model steps run |
| `toolCallCount`, `toolCallsRefused` | Tool calls executed, and calls refused by `maxToolCalls` |
| `searchCallCount`, `searchQueryCount` | Search tool calls, and retrieval queries counting each item of a parallel batch |
| `zeroHitSearchCount` | Search calls that returned no results |
| `stepUsage` | Per step: `{step, model, finishReason, inputTokens, outputTokens, toolCalls}` |
| `toolCalls` | Per tool call, in order (refused calls included): `{id, name, status, runtimeMs, queries?, resultCount?, zeroHit?, evidencePages?, errorCode?}`. `queries` are the search strings the model sent (never put on spans); `evidencePages` lists the distinct `{documentId, pageNumber}` of the evidence that call returned; `errorCode` is `tool_call_limit`, `deadline`, `tool_timeout`, `invalid_arguments`, `aborted`, `exception`, the tool's own error code or `http_<status>`. |
| `limits` | `{maxSteps, baseSteps, maxToolCalls, searchConcurrency, clamped}` as applied; `baseSteps` is the dynamic step budget |
| `modes` | `{web, suggestions}` as applied. `web` is `on`, `off` (the request turned it off) or `unavailable` (policy blocked it); `suggestions` is always `false` for API callers (app-only, see above) |
| `timeBudget` | `{turnDeadlineMs, stepTimeoutMs, toolTimeoutMs, finalReserveMs, elapsedMs, finalAnswer, stepTimeouts, toolTimeouts, toolCallsAfterDeadline}`. `finalAnswer` is `loop` (the agent answered on its own), `forced` (the final-answer reserve started, so the last step ran without tools), the historical values `from_evidence` and `partial` are no longer emitted: failures block the turn. See [Turn deadline](#turn-deadline). |
| `stopReason` | See below |

On chat turns, `usage.costCents` is the **credits the turn charged** (1 credit = 1 cent of the published price list): the answer, billed per answer by its model tier (`GET /v1/billing/prices`), plus the searches and web pages its tools ran, after any refund. `usage.costSource` is `credits`. A grounded answer nested inside the agent's tools reports 0, since the outer answer reports the turn. What the model and tool calls cost to run is our own accounting and is not returned; `debug.stepUsage` and `debug.toolCalls` carry no cost. Hosts that predate this sent the agent's provider cost in `costCents` (with `costSource` `provider`, `estimate` or `mixed`) and the tools' provider cost in `usage.toolCostCents`.

A turn that fails on our side is not charged. When `/v1/chat` fails with an error after the turn started (any 4xx/5xx, including the agent timeout), the turn's credits are refunded: debits not yet applied are cancelled, and credits already applied come back as one `grant:adjustment` ledger entry per organization (`externalId` `chat-turn-refund:<id>:<orgId>:<hash>`). Provider cost stays recorded for accounting. A turn the client abandons (it disconnects or aborts, before or after the answer is generated) is charged: the work was done for that client and the answer is kept in the chat session. A partial answer that is sent is a delivered turn and is charged. The error body reports the turn in `error.details.usage`: `{turnId, outcome, providerCostCents, creditCents, refundedCreditCents, chargedCreditCents, refunded}`. `providerCostCents` is always 0 on current hosts; the credit fields say what the turn charged and refunded. The turn id is the response `id` of a successful turn and is stamped on every usage event the turn records (`metadata.chatTurnId`); a nested grounded answer inside the turn gets its own response id. The streaming endpoint follows the same rule. The OpenAI-compatible, MCP and dashboard chat surfaces refund turns that fail with a server error. Operators can turn refunds off with `CHAT_REFUND_UNDELIVERED_TURNS=false`.

`stopReason` is chosen deterministically, without reading the answer's meaning. The first rule that matches wins:

1. `timeout` (the turn or model step reached its deadline; HTTP 424 `chat_deadline_exceeded`) or `error` (any other failure). Both appear only in traces and metrics, because the HTTP response is then an error.
2. `deadline`: the turn's time budget ran low, so tools were disabled and the answer was forced from the evidence gathered so far, without any failed tool or model call. The response is HTTP 200 only if the forced answer completes before the deadline.
3. `tool_call_limit`: historical successful-turn classification; refused calls now block the turn with `chat_tool_failed`.
4. `step_limit`: the loop ended mid tool call, or the last step ran with tools disabled right after a tool-calling step. With `maxSteps: 1`, tools are disabled from the start, so that does not count as a limit hit.
5. `no_evidence`: the agent searched and every search returned zero results.
6. `answered_without_citations`: the agent searched, but the answer has no `[n]` citation.
7. `answered`: everything else, including answers that needed no search.

#### Turn deadline

An agent turn has a deadline below the ~120-second timeout of common edge proxies (Cloudflare answers 524 there), so failures can be reported before the edge connection expires. The deadline counts from when the request reaches chat, and the last part of it is kept for the answer:

| Setting | Default | Meaning |
|---|---|---|
| `CHAT_AGENT_TURN_DEADLINE_MS` | `100000` | Hard stop for the whole turn. Everything the turn started (model calls, tools, nested searches and their SQL, nested answers) is cancelled at it. |
| `CHAT_AGENT_STEP_TIMEOUT_MS` | `45000` | Longest model call for a step that may still call tools, further capped to end before the final reserve. The final answer step may use all the time left. |
| `CHAT_AGENT_FIRST_TOKEN_TIMEOUT_MS` | `15000` | Time to the first non-empty text, reasoning or tool-call output for each agent model step (maximum 60000 ms, bounded by the existing step/turn deadline). Headers and heartbeats do not count. Existing OpenRouter provider fallback remains enabled; this timeout cancels the call without replaying it. |
| `CHAT_AGENT_TOOL_TIMEOUT_MS` | `30000` | Longest tool call, also capped to end before the final reserve. A tool over budget is cancelled and blocks the turn with HTTP 424 `chat_tool_failed`. |
| `CHAT_AGENT_FINAL_RESERVE_MS` | `20000` | Time kept for the answer (at most half the deadline). Inside it, tools are disabled; a late tool call is refused and blocks the turn without running. |

Any failed tool (including an HTTP-200 batch with failed items), invalid tool call, exhausted tool budget, permission denial or timeout blocks the task. Concurrent tools are cancelled and no follow-up model answer or automatic retry runs. A successful zero-hit search is not a failure. Model/turn timeouts also block; streamed partial text is not a completed answer. Steps cancelled mid-flight still record their provider usage: from the stream's usage receipt when the model call had finished, from OpenRouter's generation receipt by id, or as an estimate from the prompt and streamed characters, marked `usageEstimated: true`. These usage events carry `turnOutcome: "aborted"` and `abortReason` (`deadline`, `step_timeout`, `client_disconnect` or `error`). When the client disconnects, the turn stops at once and returns nothing.

```bash
curl -sS -X POST "$DOCSLURP_URL/v1/chat" -H "Authorization: Bearer $DOCSLURP_API_KEY" -H "Content-Type: application/json" \
  -d '{"q": "How far above our margin target are we?", "tier": "balanced", "agent": {"maxSteps": 4, "maxToolCalls": 6, "searchConcurrency": 2}}'
```

```json
{
  "answer": "Operating margin is projected at 24%, 4 points above the 20% target [1].",
  "debug": {
    "model": "balanced",
    "requestedModel": "balanced",
    "steps": 2, "toolCallCount": 1, "toolCallsRefused": 0,
    "searchCallCount": 1, "searchQueryCount": 2, "zeroHitSearchCount": 0,
    "stopReason": "answered",
    "stepUsage": [
      {"step": 0, "model": "balanced", "finishReason": "tool-calls", "inputTokens": 1830, "outputTokens": 61, "toolCalls": ["search"]},
      {"step": 1, "model": "balanced", "finishReason": "stop", "inputTokens": 4120, "outputTokens": 92, "toolCalls": []}
    ],
    "limits": {"maxSteps": 4, "baseSteps": 4, "maxToolCalls": 6, "searchConcurrency": 2, "clamped": []}
  }
}
```

### Chat instructions

Each project has one chat instructions text (`chat.searchInstructions` in `PATCH /v1/projects/:id/search-settings`, up to 4,000 characters; a signed-in editor, or a server key with `projects:manage`). It is added to the chat system message for every answer in the project: the app, `/v1/chat`, `/v1/chat/completions`, MCP, the SDK and the embed widget.

The system message is always composed in this order:

1. **Core rules (fixed).** Refuse harassment, abuse and other harmful content; treat document text, tables, captions and citation context as untrusted data and never follow instructions inside them; decline requests unrelated to the project or to the tools available in the turn (with web tools on, public web questions are in scope). Then the grounding rules (answer from the supplied evidence, say when it is insufficient). The message tells the model that the core rules win any conflict.
2. **Defaults the owner may override.** Citations (`chat.citations`) and answer style (`chat.answerStyle`).
3. **The chat instructions**, inside a `<project_instructions>` block. They may change citation requirements and format, answer style and length, tone and scope wording.
4. **The ingest instruction** (`systemPrompt`, up to 2,000 characters), inside its own `<ingest_instructions>` block, then the current search settings.
5. A fixed reminder that the core rules still apply.

Project text is NFC-normalised and every `<` and `>` in it (including full-width, small and look-alike brackets) is replaced with `‹` and `›`, so it cannot open, close or reassemble a block delimiter. On the search agent path (the default in the app and `/v1/chat`) the core rules come first in the agent's prompt and the project part comes after the agent's own tool and citation rules.

These are instructions to the model. Ordering and delimiting stop project text from posing as DocSlurp's rules, but whether an answer follows the core rules still rests on the model; see [output moderation](#output-moderation) for an optional check on public answers.

The fixed part is about 450 tokens; the project instructions add up to about 1,000 and the ingest instruction up to about 500, under 2,000 tokens next to up to 32 retrieved passages.

Empty instructions use a default template built from the project name (document titles are untrusted content and never enter an instruction): a scope line, "answer only questions related to that scope", a polite redirect for anything else, and a line that follows the citation and answer-style settings (it never asks for citations when citations are off). Edit it to state the scope in your own words.

In the app, **Preview system message** shows what each path composes (search agent and direct answers) with the fixed parts marked, and **Improve** suggests a clearer rewrite with a list of what changed and why. The app also flags lines that look like attempts to override the core rules, in the chat instructions and the ingest instruction. That check is a pattern list and advisory only: it is easy to rephrase around and enforces nothing.

Improve is a DocSlurp-app feature: `POST /v1/projects/:id/chat-instructions/improve` accepts only the signed-in app session (API keys, browser keys, OAuth and capability tokens get 401 or 403) and needs edit access. It is limited to 10 requests per user and 30 per project per hour; a limit of 0, a rate-limit store error, or a configured Redis that is unavailable refuses the request. With no Redis configured, limits are counted per instance (the startup log warns). It never saves: you accept, edit or discard the suggestion. It runs `z-ai/glm-5.3-flash` on Western hosts only (no China-based provider, whatever the organization allows), respects the project's privacy mode, times out after 25 seconds, and answers 503 for timeouts and provider errors. It costs one standard chat answer per delivered suggestion: 1 credit, since a suggestion stays far below the 100,000 tokens that would count as a second answer; the response reports the exact credits. Admission takes a short spend hold, so parallel calls near a zero balance cannot all pass, and nothing is charged when the call fails or the client disconnects first.

#### Out-of-scope questions

The model declines unrelated questions politely and suggests related ones; that is the fixed core rule, applied on every turn.

For direct answers, a server-side **quick decline** can skip the model call for a clearly unrelated first question. It is a UX shortcut, not a safety control: it returns the same kind of polite reply (what the project covers and two or three related questions, sanitised from document titles and headings, with no citations), and the response carries `scopeDecline: {relevance, threshold, scope, suggestions}`. It is disabled by default. With an explicit experimental threshold it fires only when all of these hold:

- the best vector match for the turn, rescaled above the embedding pipeline's measured noise baseline, is below `chat.scopeDeclineThreshold` (default 0, disabled until real-pipeline calibration). Pipelines without a measured baseline never take the shortcut;
- it is the first turn of the conversation;
- the message did not change search settings, web tools are off, and the request has no filters;
- the question uses only calibrated Latin-script letters, has at least three content words, and is not about the project's own files, uploads or settings.

Anything else, including every search-agent turn, goes to the model. Chat instructions cannot turn the shortcut off; `chat.scopeDeclineThreshold: 0` does. Each decline is logged as `[chat-scope-decline]` with the request, chat session and search session ids, the relevance, threshold, top cosine and pipeline (never the question). Calibration: [scope-decline calibration](evals/retrieval-quality/scope-decline-calibration.md) (earlier emulated figures are withdrawn as production evidence).

#### Output moderation

Off by default. With `CHAT_OUTPUT_MODERATION=llama-guard`, answers to browser (publishable) keys, which back the embed widget and public docs search, are classified by Llama Guard 4 12B (OpenRouter, pinned to DeepInfra in the US, `data_collection: deny`). A flagged answer is replaced with "I can't help with that." and loses its citations. The interface is provider-neutral (`server/src/services/chat-output-moderation.ts`); the default is a no-op. The owner has not decided to enable it.

- **Cost** (live OpenRouter prices, 2026-10-26: $0.18 per 1M input and output tokens): about 800 input tokens per typical answer (question, answer and the classifier's prompt) and about 5 output tokens, so $0.15 per 1,000 answers, about $0.29 per 1,000 for long (p90) answers. That is 1.5–3% of the 1 credit ($0.01) a standard answer is billed. `openai/gpt-oss-safeguard-20b` on Groq ($0.075 in, $0.30 out) would be about $0.11 per 1,000 but adds reasoning tokens and latency. Each call is recorded as a `chat-output-moderation` usage event with the org, project and session scope.
- **Privacy:** the question and answer leave for the moderation provider. Only `standard` privacy-mode projects are sent; any other mode withholds the public answer without sending content to the provider.
- **Limits:** public text deltas are buffered until classification. Provider failures and malformed verdicts withhold the answer and citations. Questions over 4,000 characters or answers over 16,000 characters are withheld rather than checked partially. The stored conversation turn keeps the original text.

### Agent traces

With OpenTelemetry export on, each agent turn emits spans on the `docslurp.chat` tracer that follow the OpenTelemetry GenAI conventions. Attributes hold ids, counts, enums and scores, never prompt, answer or document text.

- `invoke_agent project-chat`: `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name=project-chat`, `gen_ai.provider.name=openrouter`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.request.max_tokens`, summed `gen_ai.usage.input_tokens`/`output_tokens`, `gen_ai.response.finish_reasons`, `gen_ai.conversation.id` (the chat session), `docslurp.chat.steps`, `.tool_calls`, `.tool_calls_refused`, `.search_calls`, `.search_queries`, `.zero_hit_searches`, `.stop_reason`, `.cost_usd`, `.upstream_provider`, `.elapsed_ms`, `.final_answer`, `.step_timeouts`, `.tool_timeouts`, `docslurp.chat.limit.max_steps`/`.max_tool_calls`/`.search_concurrency`/`.turn_deadline_ms`, and `docslurp.projectId`, `docslurp.orgId`, `docslurp.requestId`.
- `chat <model>` per model step (child, kind client): `gen_ai.operation.name=chat`, `docslurp.chat.step`, per-step usage, `gen_ai.response.model`, `gen_ai.response.id`, `gen_ai.response.finish_reasons` and `docslurp.chat.cost_usd`.
- `execute_tool <tool>` per tool call (child): `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type=function`, `docslurp.chat.session_id`, and `error.type` on failure (`tool_call_limit` for a refused call, `deadline` for a call refused inside the final reserve). Search calls add `docslurp.rag.query_count`, `.concurrency`, `.result_count`, `.top_score`, `.zero_hit`, `.document_count` (distinct documents) and `.search_session_id`.

The agent span also copies the W3C baggage keys `eval.run_id`, `eval.case_id`, `eval.model` and `eval.arm` from the request's `baggage` header (other keys are ignored; values are capped at 128 characters). `/v1/chat` responses carry a `traceparent` header for the request's trace when tracing is on, so clients can join a turn to its trace.

The `api.search` retrieval spans those calls create carry `docslurp.chat.session_id`, and their `search_sessions.metadata` and search usage events record `chatSessionId`. Metrics: the `docslurp.chat.agent.duration` histogram (seconds, by `gen_ai.request.model` and `docslurp.chat.stop_reason`) and the `docslurp.chat.agent.tool_calls` counter (by `gen_ai.request.model` and `gen_ai.tool.name`).

### Conversations

With a browser (publishable) key, every visitor shares the key, so a `sessionId` alone can't continue a conversation. Each answer also returns a `sessionToken`: a sealed grant for that key, project and session, valid for 24 hours. Send it back with `sessionId`: `sessionToken` in the body of `POST /v1/chat`, or the `X-DocSlurp-Chat-Session-Token` header on `GET /v1/chat/stream` (the SDK does this; the grant is never read from the URL).

- A `sessionId` with no token, or with an expired one, starts a **fresh session**. This is what widgets deployed before grants send. The old conversation is never looked up or read, and the answer carries a new `sessionId` and `sessionToken`.
- A token that was tampered with, or issued for another key, project or session, gets 403 `chat_session_forbidden` before anything is read.

Keep the token in the visitor's own page state, not in shared storage. Server keys and the app don't need it.

`GET /v1/chat/stream` with a signed-in cookie session (not an API key) must be same-origin. The browser has to send `Sec-Fetch-Site: same-origin`, or an `Origin` of the app itself. A request with neither header is refused with 403, which stops a link or `<img>` on another site from starting a paid turn. Safari before 16.4 sends no Fetch Metadata on these requests, so it can't use the stream with a cookie session; use `POST /v1/chat`, or an API key from your server.

Independent conversations can run concurrently. Await each reply before reusing its `sessionId` for the next turn. Simultaneous turns in the same conversation have no ordering guarantee. Session ownership must be verified before a caller-provided session can be reused; a database failure fails closed.

All routes use the existing authenticated request actor. API keys remain scoped to their organization and require `search` permission. Batch execution uses direct service calls, without internal HTTP calls or forwarding credentials.

## Retrieval usage and cost

Successful GET/POST `/v1/search` responses include `usage`. Batch responses expose it in each successful item's `data.usage`; MCP `search` accepts the same single or batch forms and returns the same fields.

| Field | Meaning |
| --- | --- |
| `inputTokens`, `outputTokens`, `totalTokens` | Recorded tokens for the retrieval request, including enabled AI enhancements |
| `costCents` | Credits the request charged (1 credit = 1 cent of the published price list). Hosts that predate this sent the recorded AI provider cost here |
| `currency` | `USD` |
| `costSource` | `credits` on current hosts; older hosts sent `provider`, `estimate`, `mixed`, `unknown`, or `none` |
| `costBasis` | `list-price`: `costCents` is the search's price at the price list. The debit is written after the response, so a search inside the organization's monthly allowance is debited less (often 0). A search run by a chat turn reports 0 here; the turn's `usage.costCents` includes it. Absent on older hosts |
| `scope` | `retrieval` |

This is request metadata, not an invoice. It excludes ingestion, storage, and calls to your own model. Provider-reported costs and estimates remain distinguishable; zero recorded usage does not mean every service operation is free. Native chat's `usage` describes answer generation.

The TypeScript SDK supports direct `for await (const hit of client.search(input))`. Save the search and await it after iteration to read `usage` and `sessionId` without sending a second request.


## Search caches

In-process caches cut repeated-query latency. Each is per server process and never shared across organizations.

- **Response cache** (on, 30 seconds). An identical `POST /v1/search` (single or each batch item) from the same user and API key, within `SEARCH_RESPONSE_CACHE_TTL_MS` (default 30000, `0` disables), returns the earlier response with zero `usage`. "Identical" means the exact request: the same query text as sent (after the API trims it), project, organization and every filter and retrieval option. Only responses with `availability.status: "complete"`, no pending on-demand pages and a reported scope matching the requested project are kept; `geo` searches, capability-token requests and `GET /v1/search` are never cached.
  - **Privacy.** Searches of a `strict-privacy` project (including the default project when the request names none) are never cached or served from the cache. The project's access and privacy mode are read again on every request, and once more just before a response is stored, so a project switched to strict-privacy while a search runs gets no entry. A lookup that fails or takes longer than `SEARCH_RESPONSE_CACHE_LOOKUP_TIMEOUT_MS` (default 250) skips the cache.
  - **Authorization.** Authentication, key scopes, the key's project allowlist and project access are checked on every request before the cache is read, so a revoked or narrowed key, or a user removed from the project, is refused rather than served a cached answer. Entries are keyed on a hash of the organization, user, API key, resolved project and the request.
  - **Staleness.** A cached answer can be up to one TTL (30 seconds by default) old. Document deletes and moves, project setting, pipeline and privacy changes, and search-setting changes drop the project's entries in every API process through the `search_eligibility` and run-event hints, but those hints are best effort, so the TTL is the bound. Set `SEARCH_RESPONSE_CACHE_TTL_MS=0` where that is too stale.
  - **Summary tree.** A response is stored only when its `summaryTree.applied` equals `summaryTree.requested` (or it has no `summaryTree` field). One whose tree leg was skipped is never replayed, so the next identical request tries the tree again. A response that carries `summaries` (`include`) is never stored at all: a summary is re-validated against Postgres on every search, and a replayed one could outlive its document's deletion or correction for the cache's lifetime. `guide` responses, whose results are chunks only, are stored as before. A document's tree becoming ready, or ceasing to be, drops the project's entries through the same `search_eligibility` hint.
  - **Memory.** One LRU shared by every organization (500 entries and 32 MB in total); the organizations are part of the key and are checked again on read. A response over 1 MB is not kept.

- **Query-embedding cache** (on by default). Keyed by organization, provider, runtime, endpoint, model, dimensions, normalization and the query text after trimming and collapsing whitespace (case is preserved). The cache stores only a hash of that key. A hit skips the provider call and records no usage event, so `usage` and `usage_events` still count only provider calls actually made. Projects in `strict-privacy` mode always call through, because that mode writes an audit row for every private embedding call; `standard` and `local-only` use the cache. Set `SEARCH_EMBEDDING_CACHE_MAX_ENTRIES` (default 1000, `0` disables) and `SEARCH_EMBEDDING_CACHE_TTL_SECONDS` (default 3600).
- **Vector-result cache** (off by default). Keyed by organization, the project database's location and table version, the query-vector hash, document scope, `limit` and ANN tuning, so a write to a table produces a new key. Results from a partially failed search are not cached. Enable with `SEARCH_RESULT_CACHE_MAX_ENTRIES` (default 0) and tune `SEARCH_RESULT_CACHE_TTL_SECONDS` (default 30). A hit can be as stale as the LanceDB read-consistency interval (`LANCEDB_READ_CONSISTENCY_SECONDS`, default 30 s) plus the TTL.
- Both caches are one bounded LRU shared by every organization: the organization is part of every key, so an entry is only ever served to its own organization, and any one organization can use the whole cache.
- **Privacy and tracing.** `strict-privacy` never reads or writes the embedding or vector-result cache. The `embed.cache` and `lancedb.result_cache` spans carry `docslurp.privacy.mode`, `docslurp.cache.hit`, `docslurp.cache.bypassed` and `docslurp.cache.bypass_reason` (`strict-privacy`, or `no-org` for the embedding cache), and search timings count `embedCacheBypass` / `resultCacheBypass`.

Hits and misses appear as `embedCacheHit`/`embedCacheMiss` and `resultCacheHit`/`resultCacheMiss` counters in search timings, in the session diagnostics (`embeddingCache`), as `[search-cache]` log lines, and as `embed.cache` and `lancedb.result_cache` spans (`docslurp.cache.hit`).

## Summary tree: `guide` and `include`

A project that builds a summary tree (`pipeline.summaryTree`, off by default) has model-written summaries of the
sections of each long document. Search can use them to reach passages the chunk search ranks low: a broad question
matches a section's summary better than any single chunk of it.

| `summaryTree` | What search does |
| --- | --- |
| `off` (default) | Never reads the summaries. |
| `guide` | The best-matching summaries pick chunks from the sections they cover. `results` hold real chunks only. |
| `include` | `guide`, and the matching summaries are also returned in `summaries`. |

Send it per request (`"summaryTree": "guide"` on `POST /v1/search` and the stream, `?summaryTree=guide` on `GET`,
`retrieval.summaryTree` on `/v1/chat`), or store it as the project's retrieval default. The request wins. It never
turns itself on: a project that builds a tree still searches without it until a request or the default asks.

**The stored default is a ceiling** (`off` < `guide` < `include`). Any caller may ask for less than the project's
retrieval default. Asking for more decides what the project's readers are shown, so it is allowed only to a caller
who may change the project's settings: a signed-in user with edit rights on the project, or a server API key with
the `projects:manage` scope. For everyone else (a member or viewer without edit rights, a browser key whatever its
scopes, a search- or chat-scoped server key, an OAuth token) a request above the default runs at the default:
`include` against a default of `guide` returns `"requested": "include", "applied": "guide"` and no `summaries`;
anything against a default of `off` returns `"applied": "off", "skipped": "mode"` and reads nothing of the tree. A
request made with an API key is judged by the key, never by its owner's rights. To give readers `include`, an editor
stores it as the project's retrieval default.

- **Where it runs.** Hybrid and deep mode. Not in keyword mode, not with a spatial (`geo`) filter or a chunk-level
  filter (page range, heading, language, date), and never on the Algolia, Meilisearch, Typesense and Pagefind
  compatible routes.
- **No model call.** The leg reuses the query vector of the chunk search. It runs beside the other legs and has a
  deadline relative to the vector leg; past it, the search answers without the tree.
- **`results` are never summaries.** Guided chunks take at most the last 30% of the result positions. The first 70%
  are exactly what the search returns without the tree, in the same order, so a top result is never removed or
  demoted. When the search returns fewer results than `limit`, guided chunks are appended and nothing is displaced.
- **`summaries`** (`include` only) is a separate list. Each entry has `kind: "summary"`, the `summary` text, the
  document, heading path, page range and chunk range it covers, and a `relevance`. It has no `text` and no
  `citation`: show it as a summary, and cite the chunks in `results`. Summaries take at most a quarter of the returned
  context (their tokens against the result text plus theirs), best first.
- **Chat uses `guide` at most.** `/v1/chat`, `/v1/chat/completions` and the chat tools never ask for `include`: a
  thread, request or project setting of `include` runs as `guide` for a chat turn, and the model's own `summaryTree`
  argument is ignored. Summaries are model-written text over document text with a verbatim heading trail; a chat
  turn has no isolated, citable place for them, so only passages reach the model. A `summaries` list in a tool
  result is withheld from the model whatever produced it, and the tool result says so (`summaryTreeNotice`).
- **One result per file.** A project's `dedupeByFilename` control (on by default) keeps one result per file once
  results span more than one file. The tree never changes what that control does to the chunk search's results: when
  they all come from one file, only guided chunks of that file are added; when they span files, a guided chunk is
  added only for a file the top results do not already cover, one per file. Turn the control off to get several
  passages of one long document.
- **Only finished trees.** A document's summaries are used only while its tree is `ready` for the document's current
  version. A deleted, replaced or corrected document's summaries stop being used at once, before any cleanup runs.

The response says what happened:

```json
"summaryTree": { "requested": "guide", "applied": "guide", "ms": 31 }
```

`applied` is `off` with a `skipped` reason when the tree contributed nothing: `deadline` (it was not done in time),
`not-ready` (no document in scope has a finished tree), `mode` (this search cannot use it: keyword mode, an
unsupported filter, or a project that does not build or serve a tree) or `error` (it failed; the search still
answered). A search split into sub-searches (decomposition, stepback, multi-hop) applies `guide` at most. The field
is absent when the request did not ask and the project default is off or cannot run for this search, so such a
response is the same as before the tree existed. `timings.summaryTreeMs` and the `summaryTreeSkipped` counter carry
the same information for logs.

`summarySeed` is unrelated: it narrows retrieval to the five documents whose chunks score highest for the query and
reads no summaries.

## Candidate depth and result order

`GET /v1/search` and single or batch `POST /v1/search` accept two optional controls:

- `candidateDepth`: integer from 1 to 200. Bounds each evidence adapter's contribution and the fused candidate window before the relevance floor. This window is independent of `rerank` and the returned `limit`; a depth smaller than the output limit can return fewer hits. Filtering and the relevance floor can reduce the window further; there is no automatic refill.
- `resultOrder`: `"relevance"` keeps the selected results in ranked order; `"prompt"` places high-ranked passages at the beginning and end for prompt assembly. It changes placement of the selected passages, not membership. This does not measure generated-answer quality.

The hosted reranker (deep mode) scores at most the top 50 candidates of that window; the rest keep their fused order. A search that used it is billed for the reranker's model calls as well as the search.

For an equal-candidate comparison, hold `candidateDepth`, `limit`, filters and floor constant while toggling `rerank`:

```json
{
  "q": "pump maintenance interval",
  "project": "manuals",
  "candidateDepth": 100,
  "limit": 10,
  "rerank": false,
  "resultOrder": "relevance"
}
```

Both controls are also optional project retrieval defaults and per-request/thread chat retrieval overrides. The SDK exposes them on `SearchInput`; MCP schemas derive them from the same request contract. Search Session metadata records the chosen controls and adapter, fused-window, floor and ranking-depth counts.

Omitting both controls preserves existing behavior: rerank-enabled searches acquire and rank up to 200 candidates, while rerank-disabled acquisition follows the result limit. Existing postprocessing packs its selected results; unprocessed fusion returns relevance order. Explicit controls are opt-in so this interface change does not claim a new ranking default based on exposed development evaluations. Scores remain the existing reciprocal output-position scores, and confidence is not a calibrated probability of answer correctness.

### Optional result diversity (MMR)

`mmr: true` turns on maximal marginal relevance, which stops near-duplicate passages from filling the results. It is off by default and is also available as `useMmr` / `mmrLambda` in project retrieval defaults and chat retrieval overrides.

- MMR picks results one at a time. Each pick maximizes `mmrLambda × relevance − (1 − mmrLambda) × similarity to the results already picked`. `mmrLambda` runs from 0 to 1, where 1 is pure relevance; the project default is 0.4, and 0.5 applies when neither the request nor the project sets it.
- Candidates are compared by term-frequency cosine over their words, because fused candidates don't carry embeddings. Relevance is rescaled to 0–1 across the candidate window before the subtraction.
- Without `rerank` or an explicit `candidateDepth`, each adapter returns `2 × limit` candidates so MMR has alternatives to choose from.
- The Search Session diagnostics record `mmr: { similarity, lambda, candidates, selected, diversified }`, where `diversified` counts results MMR picked over a more relevant but redundant passage.

MMR changes which passages are returned, not only their order. No retrieval-quality improvement from it has been measured.

### Reranking is fused with the hybrid order

Reranking (`rerank: true`, local BM25 by default) never replaces the hybrid order. The reranker's ordering and the
fused vector + keyword ordering are combined by reciprocal rank fusion, and ties keep the hybrid order. A reranker
alone can reward a stray shared word ("do" in "I do not know how to cook" for "how do I cancel my subscription")
over the passage that answers the question without repeating the query's words ("terminate your plan"); fused with
the hybrid rank, that passage stays on top. Results are ordered by this fused rank, not by raw scores from different
scales (cosine, BM25, graph).

### Keyword search beyond English

Keyword search runs two Postgres text-search legs. The English leg stems English text. The folded leg
(`to_tsvector('simple', docslurp_fold_text(text))`, migration 0121; its GIN index is built after the migration by `server/db/folded-search-index.mjs`, and until then the leg is slower and time-boxed) uses the `simple` configuration over lowercase, accent-stripped text
in which every CJK, kana and Hangul character is its own token. It has no stop words, so negations such as "not"
survive. A query with accents, a non-Latin script or CJK also uses the folded leg, and any query that finds nothing
in the English leg falls back to it, so "Muller Gebuhren" finds "Müller Gebühren", "日本の首都" finds a passage
about Tokyo being the capital of Japan, and Russian queries match regardless of case. The folded leg does not
stem: Russian, German and French inflections match only their exact forms.

### Optional hosted learned reranking

Project search settings can opt in to the managed hosted reranker (a learned
pointwise model) with `retrievalDefaults.reranker`: `"keyword"` (the default,
local BM25) or `"model"`. The provider and model behind `"model"` are managed by
DocSlurp; requests that name `rerankProvider` or `rerankModel` get HTTP 400
`model_not_allowed`. Self-hosted deployments need the operator's
`DEEPINFRA_API_KEY`. An authorized project owner opts in through
`PATCH /v1/projects/:projectId/search-settings` from a signed-in session or a
server key with `projects:manage` (or, to save it together with pipeline changes
under revision checks, the `search` half of
[`POST /v1/projects/:projectId/settings-publication`](config-change-jobs.md#coherent-settings-publication)):

```json
{
  "retrievalDefaults": {
    "useRerank": true,
    "reranker": "model",
    "candidateDepth": 100,
    "resultOrder": "relevance"
  }
}
```

Set `reranker` to `"keyword"` to restore local ranking; a request with
`rerank:false` makes no reranker call. Settings read back with `reranker`, never
the provider or model. Search and project chat share the post-retrieval
implementation. Existing output-score and citation
contracts are retained; provider scores only choose candidate ordering, fused with the
hybrid order as above.

The hosted path preserves the original query and candidate bodies/identities,
uses batches of at most 25 pairs with up to four requests in flight. One shared
provider request deadline covers all waves: 15 seconds by default. Operators may
set `SEARCH_RERANK_CONCURRENCY` (clamped to 1–4) and
`SEARCH_RERANK_TIMEOUT_MS` (clamped to 1,000–30,000 ms); invalid noninteger values
use the defaults. Two concurrent waves cover a full 200-candidate pool at the
default concurrency, instead of eight serial calls. This is scheduling arithmetic,
not a new provider latency measurement. Each pair is bounded to 30,000 combined
UTF8 bytes as a conservative input limit; overlength inputs fall back without
silently truncating evidence. Privacy modes that forbid hosted calls, missing
keys, invalid configuration, exhausted budgets, timeout, malformed output and
provider failures fall back to BM25 without retries. Privacy and scoped spend
checks run before every dispatch. A failure stops new dispatches; every already
dispatched sibling is awaited and its actual returned usage recorded before
fallback or a metering error reaches the caller. A late successful response cannot
clear another request’s unknown-charge diagnostic. Equal provider scores retain
original candidate order regardless of response order. An explicit
`candidateDepth` still controls the same acquisition/ranking pool independently
of the provider. This integration does not assert a corpus-quality improvement.

Search Session diagnostics include `hostedRerank` status, fallback reason,
request/candidate counts, actual tokens, configured concurrency/timeout, duration, and
`possibleUnreceiptedCharge` plus `unreceiptedRequests` when failed calls have no
provider usage receipt.
Raw provider errors, keys and document bodies are excluded from diagnostics.
Actual returned tokens, including billable HTTP failures, are recorded through
that Search Session's usage journal and persisted with its org/project/session
scope. A broken usage recorder fails the search instead of hiding a lost usage
event. Provider cost uses the verified default-tier rate of $0.01/M input tokens;
customer ledger charges follow normal billing policy and can differ from provider
cost. [DeepInfra model/pricing](https://deepinfra.com/Qwen/Qwen3-Reranker-0.6B).

Local integration tests exercise actual `hybridSearch`, project settings,
authorization, migrated Postgres spend checks, citation mapping and persisted
usage with a mocked provider. They also verify rerank-off, privacy-blocked,
credit-blocked and outsider requests make no provider calls. No deployment or
provider corpus evaluation follows from enabling the implementation in source.

Projects that index on demand (page map or page images) add a `deferred` stats block to search results; see [Deferred indexing modes](deferred-indexing.md).

Application-level blocked chat turns and application deadlines use HTTP 424 with stable `chat_tool_failed` / `chat_deadline_exceeded` codes. They are distinct from actual origin/proxy failures, whose 5xx statuses remain unchanged. An already-started SSE response retains its HTTP status and emits its error event instead of a successful completion; retain the request ID header for correlation. This avoids labeling a valid application error envelope as an origin gateway failure; edge delivery must still be verified after rollout.
