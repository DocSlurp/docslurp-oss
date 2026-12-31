# Quality and visuals

Two project settings say how DocSlurp reads your files:

- **`quality`**: `native` | `ocr` | `vision` (default `native`). How pages are read. The earlier words `fastest`,
  `auto` and `smartest` stay accepted as `native`, `ocr` and `vision`.
- **`visuals`**: `none` | `figures` | `charts` | `charts-ai`. What happens to figures and charts.

They replace `quality: fast|good` and `balanced`/`smart`, `visionFallback`, `figures` and `chartExport.tier`, which
stay accepted during a deprecation window (see [Deprecated names](#deprecated-names)).

## `quality`

| Option | Reads | Billing |
|---|---|---|
| `native` (default) | For digital-native files: native readers extract the existing text layer and document structure, text-layer tables included. Scans and images without text stay page images, unread. | Every page at the Text Extraction price |
| `ocr` | OCR with smart escalation: digital pages are read natively, scanned PDF pages and image files are OCR'd, and table regions on PDF pages get a second read (hosted DocSlurp: up to 25 per document; self-hosted deployments need `DOCSLURP_TABLE_REGION_READS=on`). The second read also gives born-digital tables their row and column structure. Image files get plain OCR text: for tables, charts or math in image files, use `vision`. | Every page at the OCR price |
| `vision` | Native readers for pages with a usable text layer; every page that needs a read (scans, images, hard math, layouts or fonts) goes to a vision model, with no OCR step. | Every page at the Vision Parsing price |

A page bills at its option's list price whatever reader ran on it ([option-page-pricing.md](../billing/option-page-pricing.md)).
The API reads a project back as `quality: "fastest"` (Text Extraction, or OCR with `readScans: true`) or `"smartest"` (Vision Parsing). As an ingest request word, `fastest` without `readScans` is Text Extraction. An estimate reads a bare `fastest` as the OCR profile, so a Text Extraction upload is never under-quoted (hosted DocSlurp also answers an `ambiguous_quality` warning); send `native` or `ocr` to quote exactly what an upload runs.

Stored, an option is `quality: "auto"` plus the ladder's highest rung (`pipeline.ladder.maxRung`): `fast` for Text Extraction,
`ocr` for OCR, `intelligent` for Vision Parsing ([auto-ladder.md](auto-ladder.md)). The retired `good`
(a vision model on every page) is read as Vision Parsing; `balanced` is read as OCR. AI chart reads (`visuals: charts-ai`)
and visual indexing (`indexingMode: visual`) are vision reads, so they run on Vision Parsing only. If vision cannot read a
Vision Parsing run (vision off, or refused by the privacy mode), OCR reads its scans instead, so no scan is left unread.

Pages read at query time (on-demand indexing, `indexingMode: map`) follow the same rule: OCR reads a page without a
text layer with the OCR engine, Vision Parsing with the vision model, and Text Extraction leaves it as a page image.

With Text Extraction and page images enabled, a PDF page with selectable prose can also carry a table
drawn as shapes or embedded as an image. When the PDF provider reports such a table and native
extraction returned no table on that page, the worker can append a link to the rendered page
after its text. The original prose stays searchable. This preview uses the existing page image
limits, requires image preservation and does not run OCR or vision.

**Page images** (`pageImages`, default `true`) store the rendered page images used for thumbnails, the reader and
cited-page previews. `false` (Text Extraction and OCR only) renders no new viewer image; images already stored are still served, and
OCR still renders the pages it reads. **Vision Parsing always keeps page images**: `pageImages: false` on a Vision Parsing project or
request is kept `true`, and a request that sends both gets a `warnings[]` entry `{ "code": "page_images_forced",
"field": "pipeline.pageImages" }` (no `Deprecation` header).

Office, HTML, EPUB, JSON and text files are read from their structure with every option. Audio and video follow
`mediaVideo`. Prices: [docslurp.io/pricing](https://docslurp.io/pricing); estimates quote them before you upload.

## `visuals`

An ordered ladder over the PDF figure pass and chart export. Embedded images in Office/EPUB/HTML output and page
images follow `preserveImages`, not `visuals`.

| Visuals | Adds | Billed |
|---|---|---|
| `none` | nothing | — |
| `figures` | PDF figures (pictures and vector figures) as files, referenced from the Markdown | stored bytes, where storage is billed |
| `charts` | chart data from files that carry it: Office chart parts, embedded chart specs, vector graphics; no model | no |
| `charts-ai` | also reads other charts and diagrams with AI | per chart or diagram a model reads |

**Unset** `visuals` means the deployment's default for the run's origin: `app` (the DocSlurp app) or `machine` (API,
MCP, SDK, CLI). Both are `figures` unless the operator changes them. The project record reports them as
`visualsDefaults: { app, machine, available }`, where `available` lists the rungs a request may choose on this
deployment. `chartExport.formats` and `chartExport.diagrams` keep their names and still choose the export formats.

An explicit `charts` (in a request or saved on a project) is allowed while the deployment runs the free chart steps
inline in its quarantine VM (operator setting `charts.explicitFree`: `auto`, the default, follows inline extraction;
`on`/`off` force it; until the operator config file lands it is `DOCSLURP_CHART_EXPORT_FREE_EXPLICIT`). While refused,
a request for it gets `400 visuals_unavailable`, and a saved `charts` counts as unset.

## Setting them

Project settings (`PATCH /v1/projects/:project`), per request (upload, URL ingest, direct upload sessions, extract and
website ingest take them in the request's `pipeline`; reprocess and the estimate endpoints take top-level `quality` and
`visuals`), MCP (`upload`, `extract`, `uploadEstimate`, `reprocessEstimate`, `proposeProjectSettings`), SDK and CLI:

`PATCH /v1/projects/:project` replaces the stored `pipeline`, so send the project's pipeline as you read it with
`quality` and `visuals` changed; `visuals` wins over the deprecated `figures` and `chartExport.tier` it carries:

```bash
pipeline=$(curl -s "$DOCSLURP_URL/v1/projects/mvidia-shipping-manifests" -H "Authorization: Bearer $DOCSLURP_API_KEY" | jq '.pipeline + { quality: "native", visuals: "charts" }')
curl -X PATCH "$DOCSLURP_URL/v1/projects/mvidia-shipping-manifests" -H "Authorization: Bearer $DOCSLURP_API_KEY" \
  -H "content-type: application/json" -d "{ \"pipeline\": $pipeline }"

curl -X POST "$DOCSLURP_URL/v1/uploads/url" -H "Authorization: Bearer $DOCSLURP_API_KEY" \
  -H "content-type: application/json" \
  -d '{ "urls": ["https://example.com/mvidia-gpu-pallet-manifest.pdf"], "pipeline": { "quality": "vision", "visuals": "charts-ai" } }'

curl -X POST "$DOCSLURP_URL/v1/runs/$RUN_ID/reprocess" -H "Authorization: Bearer $DOCSLURP_API_KEY" \
  -H "content-type: application/json" -d '{ "visuals": "charts" }'
```

```ts
const project = await client.getProject("mvidia-shipping-manifests");
await client.updateProject("mvidia-shipping-manifests", { pipeline: { ...project.pipeline, quality: "native", visuals: "charts" } });
await client.upload({ urls: ["https://example.com/mvidia-gpu-pallet-manifest.pdf"] }, { quality: "vision", visuals: "charts-ai" });
await client.reprocessRun(runId, { visuals: "charts" });
```

```bash
docslurp upload mvidia-gpu-pallet-manifest.pdf --quality vision --visuals charts-ai
docslurp reprocess <runId> --visuals charts --estimate
```

`visuals: null` on a project means "use the deployment default". Chat settings proposals take a rung, not `null`.

## Who may choose what

Every run resolves both settings once, the same way on every surface (`resolveExtractionSettings` in
`@docslurp/shared`):

1. The run asks for `request ?? project ?? origin default`, per setting.
2. A request **above** the project's value is a raise. Raising to `vision` or `charts-ai` needs a project editor's
   session, or an API key whose stored scopes include `pipeline:billed-features` (or `projects:manage`) **and** whose
   owner is a project editor. Otherwise: `403 quality_smart_forbidden` / `403 chart_export_models_forbidden`. A
   revoked or unknown key never qualifies. Raising to `figures` or (where allowed) `charts`, choosing OCR, and every lowering, needs
   nothing.
3. Replays (reprocess, bulk reprocess, reindex, full index) inherit the source run's values, capped at what the project
   allows now: a document read with Vision Parsing before the project moved to Text Extraction is reprocessed with Text Extraction unless the
   request asks for `vision` explicitly (and passes step 2).
4. The result is intersected with the project's `privacyMode`, its `vision.profile` locality and the deployment's
   switches. Scopes never override these.
5. An explicit run request (upload, URL ingest, extract, reprocess, MCP) they rule out gets `400 quality_unavailable` or
   `400 visuals_unavailable` (with `details.reason`: `privacy` or `switch`). A project setting is saved as given and
   lowered for each run, recorded in `capsApplied`; uploads never fail on it. (A project change to a chart rung the
   deployment does not offer at all is refused as before, with `chart_export_tier_unavailable`.)

Under `local-only` or `strict-privacy`, `vision` needs a local vision reader (a `*-local` vision profile or an
operator-registered private route); `charts-ai` (a hosted read) is not available.

Project reads (list, detail, dashboard bootstrap, create and update responses) carry the caller's own
`extractionChoices: { quality: [...], visuals: [...] }`: the rungs this caller may ask for on a new upload, URL ingest
or extract into that project from the caller's origin, computed by the same resolution function. A default-project
member who is not an editor sees `["fastest"]` on a `fastest` project; an editor also sees `smartest`, unless
privacy or a switch rules it out. Clients should offer only these rungs rather than infer rights from roles; the server
still checks every request.

## What a run executed

Every run is stamped with what it executes, `pipeline.effective`:

```json
{ "quality": "fastest", "visuals": "charts", "readsPages": false,
  "capsApplied": [{ "field": "quality", "from": "smartest", "to": "fastest", "reason": "privacy" }] }
```

Run records expose it as `extraction` (`{ quality, visuals, readsPages, capsApplied, legacy }`). Runs created before this
release are mapped on read with `legacy: true`; their stored snapshots are never rewritten, and they keep the rules they
were admitted under until they complete, retries and resumes included. `readsPages` is true when the run may send pages
to OCR or a model reader. The ingest report lists any caps a run recorded under "Settings lowered for these runs".

Run snapshots may carry `pipeline.configVersion` (the semantics version). Absent means the rules a run was admitted
under before this release. Run start fails a run whose version this release does not know, and the worker refuses to
load one; a request that sends an unknown `configVersion` is a `400` validation error.

An upload that creates a project (`newProject`, a new `project` name, `templateKey`) never saves Vision Parsing or `charts-ai`
on the new project: the run still asks for them, and step 2 decides.

Estimates price what you ask for; they do not apply the privacy cap, so under `local-only` or `strict-privacy` they can
quote more than the run will read.

## The page image reader under privacy modes

An operator can enable a page image reader (an operator-run model that re-reads OCR page images in its own isolated
VM). Projects under `local-only` or `strict-privacy` have pages read by it only when its provider declares an
operator-registered private route (`PageImageReaderProvider.privateRoute`, an `llm://private/<alias>/<model>` URI that
resolves in `DOCSLURP_PRIVATE_MODEL_ENDPOINTS` for its capability). Otherwise those projects skip it, before any reader
VM is started, and keep the recogniser's text. See [extractor plugins](extractor-plugins.md).

## Deprecated names

| Deprecated | Current |
|---|---|
| `quality: "fast"` / `"good"`; `"balanced"` / `"smart"` | `quality: "native"` / `"vision"`; `"ocr"` / `"vision"` |
| `quality: "fastest"` (with `readScans`) / `"auto"` / `"smartest"` | `"native"` (`"ocr"`) / `"ocr"` / `"vision"` (accepted without a deprecation warning) |
| `visionFallback` | `quality` (Vision Parsing turns vision on; Text Extraction and OCR never use it) |
| `figures: false` | `visuals: "none"` |
| `chartExport.tier: "off"` / `"free"` / `"models"` | `visuals: "figures"` / `"charts"` / `"charts-ai"` |
| `chartExportDefaults` | `visualsDefaults` |
| reprocess / estimate `chartExport: { tier }` | `visuals` |
| CLI `--chart-export`, `--no-figures`; `--quality fast\|good\|balanced\|smart` | `--visuals`; `--quality native\|ocr\|vision` |

A request that uses a deprecated name still works; its response carries a `Deprecation: true` header and
`warnings: [{ "code": "deprecated_field", "field", "replacement", "message" }]` (a route whose `warnings` are strings
gets the messages). Sending a current name and a deprecated name that disagree is `400 extraction_config_conflict`.
In this release projects are still stored in the deprecated shape and the project's `pipeline` object still shows it;
read `project.extraction` (`{ quality, visuals }`) for the current names. A later release stores the new shape, and
the release after that refuses the deprecated names with a `400` naming the replacement.

## For operators and contributors

- Raw SQL never reads `pipeline->>'quality'`, `'visionFallback'`, `'figures'`, `'chartExport'` or `'visuals'`
  directly: use the fragments in `packages/shared/src/pipeline-sql.ts`, which read the stamped `effective` values first
  and both stored shapes. `server/src/__tests__/raw-pipeline-readers.test.ts` fails on any other raw read.
- Origin defaults and the explicit-charts rule come from today's chart export variables
  (`DOCSLURP_CHART_EXPORT_APP_DEFAULT`, `_API_DEFAULT`, `_FREE_EXPLICIT`, `_INLINE`) until they move to the operator
  config file; `DOCSLURP_CHART_EXPORT=off` / `free` act as the `charts` / `charts-ai` switches.
- **Legible page renders.** A hosted page transcription reads a PDF page rendered at 150 dpi. Two kinds of page are
  rendered larger first, because a reader cannot resolve their text at that size (`worker/src/lib/legible-render.ts`):
  - a page whose text layer, visible or hidden, is dense enough that its lines would render under about 20 px tall
    (roughly 8 pt type filling the page) is rendered until they reach about 24 px;
  - a small-format scan with no text layer (its default render under 1,400 px) is rendered at the scan's own pixels.

  The evidence is the page's size, its text-layer character count and its scan's pixel size, all from the page facts
  measured in the parser VM before the read. A target never exceeds a 2,048 px long edge, the reader's own edge or a
  scan's native pixels (a low-resolution scan is never upsampled), and a change under ten percent is dropped, so
  ordinary pages keep the same render and cache key. At most `DOCSLURP_LEGIBLE_RENDER_MAX_PAGES` pages of one document
  (default 2000) are rendered larger; `DOCSLURP_LEGIBLE_RENDER=off` turns the policy off. Both settings are read
  strictly: the switch is `on` or `off`, the cap is a plain whole number from 0 to 100000, and the worker refuses to
  start on any other value (`false`, `0`, `-1`, `1e3`) instead of falling back to the default. A larger render costs
  more render time and image tokens on the pages it applies to. Page counts and prices do not depend on it.
