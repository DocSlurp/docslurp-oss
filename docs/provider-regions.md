# Provider regions and China-based providers

DocSlurp's default models come mostly from Chinese labs (DeepSeek, Qwen, GLM), and by default those models
may be served by China-based hosts when those hosts are the cheapest that meet quality. Organizations and
projects can turn China-based providers off. This page covers the default, the opt-out, how a provider's
region is decided, and what DocSlurp records.

## Default

China-based providers are **allowed** by default (`allowChinaProviders: true` on organizations and projects).

- **Vision (Vision pages):** the default model is `z-ai/glm-5.3-flash`, served by Wafer US, Pareto Inference,
  Friendli, InferenceNet US, CoreWeave, Particle AI, Inceptron (EU), DeepInfra and Venice. GPT-6 Luna uses
  Amazon Bedrock us-east-1 and Azure US: both are regional endpoints OpenRouter serves without listing them, so
  each is kept on a probe that it serves from its own endpoint. Each model's hosts are listed in
  `packages/shared/src/vision-host-sets.ts` ([vision host sets](model-configuration.md#vision-host-sets)).
- **OpenAI data residency (vision fallback):** with `OPENAI_DATA_RESIDENCY=us` (or `eu`) and `OPENAI_BASE_URL` set to
  exactly that region's endpoint (`https://us.api.openai.com/v1` or `https://eu.api.openai.com/v1`), the vision pool
  reads its GPT-6 Luna fallback step on OpenAI's own regional API (`llm://openai/gpt-6-luna`, member
  `vision.llm.gpt-6-luna+openai.us`) ahead of the OpenRouter Luna member, which stays in the pool without automatic
  failover for projects that pick Luna on OpenRouter. OpenAI bills regional endpoints at a 10% uplift; the price is
  retained in `docs/evals/openai-residency-prices-2026-12-04.json`.
  - **The key's project is checked at startup.** OpenAI's regional endpoint serves a key from a project without data
    residency too, so the endpoint proves nothing on its own; a residency project's key, though, is refused outside its
    region (`docs/evals/openai-residency-key-probe-2026-12-04.json`). Once per process, before the pools are resolved,
    the worker (and its preflight) sends `GET https://api.openai.com/v1/models` (a fixed URL, no tokens billed,
    redirects refused, 5-second timeout) with the platform key. Only a 401 `incorrect_hostname` whose message names the
    attested regional host (`us.api.openai.com`) admits the direct member. Any other answer (200, another error or
    host, a network failure, a timeout) logs an error with the status and error code and keeps GPT-6 Luna on its
    OpenRouter hosts with automatic failover, as without the attestation; the worker still starts.
  - **Startup refuses** a set attestation whose `OPENAI_BASE_URL` (trimmed, trailing slashes ignored) is not exactly
    the region's endpoint, or an empty `OPENAI_API_KEY`. A direct read OpenAI refuses (400, 401, 403, 404) is logged as
    an error and the ladder moves on to the next step; a content-filtered direct read is not resent.
  - **No per-request retention flag:** unlike OpenRouter's `provider.data_collection: "deny"`, the direct request
    carries no no-retention setting; retention follows the OpenAI project's own data controls.
  - **`OPENAI_BASE_URL` is shared** with OpenAI embeddings and chat: setting it to the regional endpoint moves all of
    this deployment's OpenAI traffic to that project and region, not only page reads.
  - Unset, OpenAI's own API (which processes a project without data residency globally) carries no page reads.
    `llm://openai/gpt-6-luna` runs only as the pool's ladder step, never as a project's model or named fallback, and
    explicit `llm://openrouter/openai/gpt-6-luna` choices, chat and the chart generator stay on OpenRouter either way.
  When a project picks `deepseek/deepseek-v4.1-flash-1017`, OpenRouter chooses among Fireworks endpoints based on
  recent latency.
- **Data collection:** every vision read on OpenRouter (page reads, OCR second reads and their retries and fallbacks)
  carries `provider.data_collection: "deny"`, so a page image only reaches hosts whose policy is not to store or
  train on prompts, whatever the routing account's own setting. Every routed vision host serves under it.
- **Text and chat:** GLM and DeepSeek models are sorted by price among hosts serving FP8 or better weights
  (`packages/shared/src/openrouter-routing.ts`). Other models use OpenRouter's default routing.

**Candidate-host evidence (not rollout approval)** (2026-10-29, frozen `tune` and `select` splits, 95 pages, judge v3.6; holdout
not run):

| Host | Region | Content F1 | Tables | Math | Fail rate | p50 / p95 s | USD per 1,000 pages | Pages per $1 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Together (select, 2026-10-29; removed from the pool 2026-11-09) | US | 0.962 | 0.648 | 0.947 | 0% | 2.2 / 5.3 | 1.03 | 972 |
| StreamLake (select) | CN | 0.962 | 0.662 | 0.947 | 0% | 4.3 / 10.6 | 0.51 | 1,940 |
| StreamLake (tune) | CN | 0.970 | 0.677 | 0.968 | 0% | 4.1 / 11.5 | 0.49 | 2,051 |
| DeepSeek (tune, billed at weekday peak) | CN | 0.969 | 0.672 | 0.968 | 0% | 3.3 / 9.8 | 0.98 | 1,023 |

Costs are OpenRouter-reported charges. StreamLake against Together on `select`: no component differs
significantly (95% paired bootstrap CIs include 0). StreamLake roughly doubles per-page latency. DeepSeek's own
endpoint costs $0.15 / $0.60 per million tokens off-peak and $0.30 / $1.20 on weekdays 01:00–04:00 and
06:00–10:00 UTC; the price sort follows that schedule. Raw runs are kept with the maintainers' evaluation
records (`china-ds1017-20261029-{tune,select}`). Endpoint prices: `docs/evals/vision-route-prices-2026-10-29.json`.

## Turning China-based providers off

- **Organization (owners and admins):** `PATCH /v1/organizations/:orgId { "allowChinaProviders": false }`
  (SDK `updateOrganization`).
- **Project:** `PATCH /v1/projects/:project { "allowChinaProviders": false }` (SDK `updateProject`). A
  project can only narrow its organization's setting: a request may use China-based providers only when the
  organization **and** every project whose content the request sends allow them. Setting a project to
  `true` inside an organization that turned them off changes nothing.

Changes apply within 30 seconds on the API and at the next run on the worker.

When the setting is off, every hosted model request made for that organization or project is restricted:

- **OpenRouter:** the request carries `provider.only`, an allowlist of the providers with a known headquarters
  outside China, and `provider.ignore` with every China-based provider. Any `only` or `order` entry the code
  or a model profile set that is not on the allowlist is dropped. A request with no allowed provider left is
  refused before it is sent. This applies to every attempt: first tries, inline retries, alternate routes after
  a refusal or degenerate output, streaming-to-JSON fallbacks, chat, search helpers, summaries and other
  pipeline text, embeddings, output moderation and chat-instructions Improve. Restricted voice transcription
  is refused before sending audio; its endpoint does not have verified provider routing.
- **Direct routes:** a page-router decision model is refused when its upstream (the endpoint's provider, or the
  model's lab behind OpenRouter's `/systemone`) is not on the allowlist, and the page router falls back as it
  does for any unavailable model.
- **Unknown scope fails closed.** Worker calls outside a run's provider scope, API calls with no user,
  organization or project, and a missing organization or project are all treated as turned off.

The vision route keeps the same hosts with either setting. Turning the setting off can make
some text models unavailable:

- **`qwen/qwen3.5-flash-02-23` (the default pipeline text model) is served only by Alibaba.** With China-based
  providers off, OpenRouter answers its requests with 404 "No allowed providers". Pipeline text calls (summaries,
  graph extraction, document maps and other worker text stages, whichever pipeline model is set) and the API's
  helpers on the default search model then fall back to an
  open-weight model with non-China hosts, `openai/gpt-oss-120b` (Apache-2.0; 21 of 26 endpoints outside China on
  2026-11-06), still under the same host restriction and at its lowest reasoning (`minimal`).
  - Only text requests that set no routing of their own fall back. A request that pins providers, a price or
    data policy, or lists `models`, `:free` variants, and requests with images, files or audio are never
    re-targeted.
  - Chat with a model the user chose (including the search-settings step that uses it), and purpose-built
    classifiers such as output moderation, never fall back: another model cannot stand in for them.
  - A speed-boost request first retries its base model, as before.
  - A model found unservable is remembered for 30 minutes, so later restricted requests go straight to the
    fallback. Requests that allow China-based hosts are never affected.
  - Each fallback logs `[openrouter] region_fallback`. The usage record names the model that ran and keeps the
    stage's model as `requestedModel`, with `regionFallback: true`.
  - Set `OPENROUTER_RESTRICTED_FALLBACK_MODEL` to another model, or to `none` to turn the fallback off and fail
    instead; a `:variant` or prohibited model is ignored. To choose the model that runs, set
    `pipeline.textGeneration.model` (a managed setting, set by platform admins) to a model with non-China hosts; it then never needs the fallback.
- Providers whose region is unknown (for example Relace, Typesafe, Liquid, NEAR AI, Makora) are never used
  while the setting is off.

The setting picks hosts. It does not block models built by Chinese labs, which also run on hosts elsewhere.

## Privacy modes win

`pipeline.privacyMode` (`local-only`, `strict-privacy`) is checked first and blocks hosted calls outright,
whatever this setting says. The China-provider setting can only remove hosts; it never re-enables a call a
privacy mode, an operator-registered private endpoint rule or the non-free-software opt-out blocks.

## The provider-region table

`packages/shared/src/provider-regions.ts` lists every provider with its region:

| Region | Rule | Count (2026-10-29) |
|---|---|---:|
| `cn` | Headquartered in China, or a Chinese-owned company listed under an international entity (the owner is named in the row's `basis`) | 13 |
| `other` | OpenRouter lists a headquarters outside China, and the company is not Chinese-owned | 67 |
| `unknown` | OpenRouter lists no headquarters; never guessed, never allowed when the setting is off | 35 |

`cn`: Alibaba, Baidu, DeepSeek, MiniMax, Moonshot AI, Nex AGI, ByteDance Seed, SiliconFlow, StepFun, StreamLake
(Kuaishou), Tencent, Xiaomi and Z.AI.

**Source:** OpenRouter provider metadata, `https://openrouter.ai/api/v1/providers` (`headquarters`,
`datacenters`), fetched 2026-10-29.

**Hosting region of a page-reading host** is a separate, stricter test (`poolHostRegion`,
`packages/shared/src/capability-pools.ts`): the endpoint tag's own region (`wafer/us`), or a provider-level
statement recorded with its source and checked date: the provider's documentation, or OpenRouter `datacenters`
that list only the US or only EU countries (a provider listing a non-EU country beside an EU one, such as
Finland and Iceland, does not qualify). Headquarters never count. Provider-level statements added 2026-12-03
from `datacenters`: Pareto Inference, CoreWeave, Particle AI and Venice (US), Inceptron (Finland, EU); the
listing is retained in `docs/evals/vision-route-prices-2026-12-03.json`, and the 2026-12-04 one (Pareto Inference and Particle AI promoted, GPT-6 Luna's unlisted US endpoints probed) in `docs/evals/vision-route-prices-2026-12-04.json`. A Chinese-owned provider stays `cn` even when its listed datacenters are
outside China (MiniMax and SiliconFlow list US datacenters).

**Refresh:** fetch the providers endpoint, regenerate the rows, keep the Chinese-owned list, review every
changed row, and update the date. A provider missing from the table is `unknown` until a row is added.

## Usage records

Vision and OpenRouter text usage records carry `servedProvider` (the host OpenRouter reported),
`servedProviderSlug` and `servedProviderRegion` in their metadata, so spend can be broken down by host region.
Billing still uses the served host's reported charge (`usage.cost`); list prices only bound requests. A
request re-targeted at the restricted fallback is priced and recorded as the fallback model.

## Public disclosures

Which hosts may process customer content is a subprocessor question. Changes to the privacy policy, DPA or
subprocessor list are decided by the owner and legal@docslurp.io, not by this page.

## Merge and deployment gate

The default vision profile allows Fireworks and Parasail only. Together is omitted: on
2026-11-12 its DeepSeek V4.1 Flash 1017 endpoint returned the right page title followed by invented
body text, scoring 0.565 and then 0.301 on a 67-page development benchmark against Fireworks' 0.786 and
0.784 (hallucinated-token rate 0.50 and 0.76 against 0.23). StreamLake and DeepSeek are **not enabled** by this release. Adding
those hosts requires a separately reviewed rollout after public disclosures,
notice commitments and representative held-out quality evidence are complete.
The default catalog pricing and runtime route use the same two hosts.

Restricted audio transcription is refused before uploading any audio because
provider-routing enforcement on that endpoint has not been verified. Use typed
input or an explicitly configured private transcription service. Request-object
bodies receive the same enforcement as fetch init bodies. Users without an
organization membership fail closed.
